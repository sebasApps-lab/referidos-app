import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { applyWriterOverlay } from "../runtime-writers/overlay.mjs";
import { replaceGate } from "../staff-gate/render-overlay.mjs";
import { ANONYMOUS_TICKET, applyTicketAppOverlay, TICKET_APP_ROUTES } from "./ticket-app-overlay.mjs";

const ROOT = new URL("../", import.meta.url);
const MIGRATION = "migration/20261202000001_runtime_usuario_authority.sql";
const SESSION_ROUTES = ["session-list", "session-register", "session-revoke", "session-revoke-all"];
const PROFILE_WRITERS = ["delete-account", "validate-registration"];
const TICKET_CAPTURE = new URL("./evidence/ticket-app-cache/capture/", import.meta.url);
const DEV_PROXY_GATES = {
  "ops-telemetry-sync-dispatch": {
    start: 182,
    end: 199,
    sourceSha256: "f11b028381bb2c8df95d6f9148790f42133a6af04f7ad16b7744843c956d5a89",
  },
  "ops-telemetry-admin-proxy": {
    start: 147,
    end: 164,
    sourceSha256: "35211b2213a455539d88d73ac92ed0e9a39291367f6f69836fa5c4c0cc5a6829",
  },
  "versioning-ops-proxy": {
    start: 1274,
    end: 1296,
    sourceSha256: "222b6941cf10ecaaf699dbaac4e125a24cefa9b865dafd586e217cfdfc321726",
  },
};

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readTracked(path) {
  return Buffer.from((await readFile(path, "utf8")).replaceAll("\r\n", "\n"));
}

function requireSource(files, name) {
  const source = files.get(name);
  if (!source) throw new Error("Falta el archivo de origen " + name);
  return source.toString("utf8");
}

function verifyImports(slug, files) {
  for (const [name, bytes] of files) {
    if (!name.endsWith(".ts")) continue;
    const source = bytes.toString("utf8");
    const { diagnostics } = ts.transpileModule(source, {
      fileName: name,
      reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    if (diagnostics.length) throw new Error(`TypeScript inválido en ${slug}/${name}`);
    for (const { fileName: specifier } of ts.preProcessFile(source, true).importedFiles) {
      if (specifier.startsWith("https://") || specifier.startsWith("npm:")) continue;
      const dependency = posix.normalize(posix.join(posix.dirname(name), specifier));
      if (!specifier.startsWith(".") || !files.has(dependency)) {
        throw new Error(`Dependencia no resuelta en ${slug}/${name}: ${specifier}`);
      }
    }
  }
}

function packageHashes(files) {
  return Object.fromEntries(
    [...files.keys()].sort().map((path) => [path, sha256(files.get(path))]),
  );
}

function pack(slug, sources, verifyJwt) {
  const config = `project_id = "referidos-dev-role-integrity"

[functions.${slug}]
verify_jwt = ${verifyJwt}
entrypoint = "./functions/${slug}/index.ts"
`;
  return new Map([
    ...[...sources].map(([name, bytes]) => ["supabase/functions/" + name, bytes]),
    ["supabase/config.toml", Buffer.from(config)],
  ]);
}

export async function describeDevPackage(snapshotPath) {
  const snapshotFile = await readFile(join(snapshotPath, "snapshot.json"));
  const snapshot = JSON.parse(snapshotFile);
  const ticketSnapshotFile = await readFile(new URL("snapshot.json.txt", TICKET_CAPTURE));
  const ticketSnapshot = JSON.parse(ticketSnapshotFile);
  const plan = JSON.parse(await readFile(new URL("staff-gate/overlay-plan.json", ROOT), "utf8"));
  const staff = new Map(plan.map((entry) => [entry.slug, entry]));
  const baselineSlugs = [
    ...staff.keys(), ...PROFILE_WRITERS, ...SESSION_ROUTES, "set-password", "support-anon-categories",
  ].sort();
  if (snapshot.schema !== 1 || ticketSnapshot.schema !== 1) throw new Error("Formato de la captura no admitido");
  assert.deepEqual(Object.keys(snapshot.functions).sort(), baselineSlugs, "Inventario de DEV distinto");
  assert.deepEqual(Object.keys(ticketSnapshot.functions), [ANONYMOUS_TICKET], "Captura de tickets distinta");
  const slugs = [...baselineSlugs, ANONYMOUS_TICKET].sort();

  const sharedGate = await Promise.all(["staff-runtime.ts", "staff-gate.ts"].map(async (name) =>
    ["_shared/" + name, await readTracked(new URL("staff-gate/" + name, ROOT))]
  ));
  const password = await Promise.all(["handler.ts", "index.ts"].map(async (name) =>
    ["set-password/" + name, await readTracked(new URL("server/set-password/" + name, ROOT))]
  ));
  const categories = await readTracked(new URL("./support-anon-categories.ts", import.meta.url));
  const ticketAppChannel = await readTracked(new URL("./support-app-channel.ts", import.meta.url));
  const migration = await readTracked(new URL(MIGRATION, ROOT));
  const manifest = {
    schema: 1,
    snapshotSha256: sha256(snapshotFile),
    ticketSnapshotSha256: sha256(ticketSnapshotFile),
    sqlSha256: sha256(migration),
    functions: {},
  };
  const files = new Map([["sql/" + posix.basename(MIGRATION), migration]]);

  for (const slug of slugs) {
    const active = (slug === ANONYMOUS_TICKET ? ticketSnapshot : snapshot).functions[slug];
    assert.ok(Number.isSafeInteger(active.version) && active.version > 0, slug);
    assert.equal(typeof active.verifyJwt, "boolean", slug);
    assert.match(active.hostedBundleSha256, /^[0-9a-f]{64}$/);
    const originals = new Map();
    for (const name of Object.keys(active.files).sort()) {
      const [folder, ...rest] = name.split("/");
      if (![slug, "_shared"].includes(folder) || rest.length === 0 ||
          !rest.every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part))) {
        throw new Error("Ruta inesperada en la captura para " + slug);
      }
      // Reusar dependencias del respaldo histórico sólo si coinciden por ruta y huella.
      const sourceSlug = slug === ANONYMOUS_TICKET
        ? baselineSlugs.find((base) => snapshot.functions[base].files[name] === active.files[name])
        : slug;
      const bytes = await readFile(sourceSlug
        ? join(snapshotPath, sourceSlug, name)
        : new URL(name + ".txt", TICKET_CAPTURE));
      assert.equal(sha256(bytes), active.files[name], `Cambió la copia de ${slug}/${name}`);
      originals.set(name, bytes);
    }
    const entrypoint = slug + "/index.ts";
    const entrySource = requireSource(originals, entrypoint);
    const candidate = new Map(originals);
    let reason;
    if (staff.has(slug)) {
      const gate = { ...staff.get(slug), ...DEV_PROXY_GATES[slug] };
      const guarded = replaceGate(entrySource, gate);
      let updated = guarded;
      if (slug === "ops-telemetry-sync-dispatch") {
        updated = applyWriterOverlay(slug, guarded);
        const delivery = new URL(
          "../../../apps/referidos-app/supabase/functions/ops-telemetry-sync-dispatch/delivery.ts",
          import.meta.url,
        );
        candidate.set(slug + "/delivery.ts", await readTracked(delivery));
      }
      candidate.set(entrypoint, Buffer.from(updated));
      for (const [path, data] of sharedGate) candidate.set(path, data);
      reason = "staff-authorization:" + gate.policy;
    } else if (SESSION_ROUTES.includes(slug)) {
      const dependency = "_shared/session.ts";
      const source = requireSource(originals, dependency);
      candidate.set(dependency, Buffer.from(applyWriterOverlay(dependency, source)));
      reason = "canonical-device-identity";
    } else if (PROFILE_WRITERS.includes(slug)) {
      candidate.set(entrypoint, Buffer.from(applyWriterOverlay(slug, entrySource)));
      reason = "profile-writer-identity";
    } else if (slug === "set-password") {
      for (const [path, data] of password) candidate.set(path, data);
      reason = "password-rotation";
    } else if (slug === "support-anon-categories") {
      candidate.set(entrypoint, categories);
      assert.ok(candidate.delete("_shared/supportAppIdentity.ts"), "Falta el resolutor original");
      reason = "read-only-public-catalog";
    }

    if (TICKET_APP_ROUTES.has(slug)) {
      const dependency = "_shared/supportAppIdentity.ts";
      assert.ok(originals.has(dependency), "Falta el resolutor original para " + slug);
      candidate.set(dependency, ticketAppChannel);
      candidate.set(entrypoint, Buffer.from(applyTicketAppOverlay(slug, requireSource(candidate, entrypoint))));
      reason = reason ? reason + "+read-only-app-catalog" : "public-ticket-read-only-app-catalog";
    }

    if (slug === "ops-telemetry-admin-proxy" && /diagnose_ops_service_role/.test(requireSource(candidate, entrypoint))) {
      throw new Error("El paquete de recuperación de roles no incluye el diagnóstico DLQ");
    }
    verifyImports(slug, originals);
    verifyImports(slug, candidate);

    const restore = pack(slug, originals, active.verifyJwt);
    const replacement = pack(slug, candidate, active.verifyJwt);
    const originalHashes = packageHashes(restore);
    const replacementHashes = packageHashes(replacement);
    manifest.functions[slug] = {
      version: active.version,
      verifyJwt: active.verifyJwt,
      hostedBundleSha256: active.hostedBundleSha256,
      reason,
      restore: originalHashes,
      changed: Object.fromEntries(Object.entries(replacementHashes)
        .filter(([name, hash]) => hash !== originalHashes[name])),
      removed: Object.keys(originalHashes).filter((name) => !(name in replacementHashes)),
    };
    for (const [name, data] of restore) files.set("restore/" + slug + "/" + name, data);
    for (const [name, data] of replacement) files.set("candidate/" + slug + "/" + name, data);
  }
  return { manifest, files };
}

export async function prepareDevPackage(snapshot, output, verify = false) {
  const approved = JSON.parse(await readFile(new URL("./manifest.json", import.meta.url), "utf8"));
  const { manifest, files } = await describeDevPackage(snapshot);
  assert.deepEqual(manifest, approved, "Las fuentes, cambios o configuraciones difieren del manifiesto aprobado");

  const folder = resolve(output);
  if (verify) {
    const entries = await readdir(folder, { recursive: true, withFileTypes: true });
    const filesOnDisk = entries.filter((entry) => !entry.isDirectory());
    if (filesOnDisk.length !== files.size || filesOnDisk.some((entry) => !entry.isFile())) {
      throw new Error("El paquete en disco contiene archivos inesperados");
    }
    for (const [path, expected] of files) {
      assert.equal(sha256(await readFile(join(folder, path))), sha256(expected), "Cambió " + path);
    }
  } else {
    await mkdir(folder);
    for (const [path, data] of files) {
      const destination = join(folder, path);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, data, { flag: "wx" });
    }
  }
  return Object.keys(manifest.functions).length;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , snapshot, output, option, ...unrecognized] = process.argv;
  if (!snapshot || !output || (option && option !== "--verify") || unrecognized.length) {
    throw new Error("Uso: node prepare.mjs <captura> <paquete> [--verify]");
  }
  const count = await prepareDevPackage(snapshot, output, option === "--verify");
  console.log(`Paquete verificado para ${count} funciones. Sin operaciones de red.`);
}
