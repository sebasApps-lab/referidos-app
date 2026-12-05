import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");
const [pkg, workdir, deno = "deno"] = process.argv.slice(2);
if (
  !pkg || !workdir ||
  !/^ri9752lab$/i.test(resolve(workdir).split(/[\\/]/).at(-1))
) {
  throw new Error(
    "Usage: node prepare.mjs <verified package> <isolated ri9752lab directory> [deno]",
  );
}

const config = join(workdir, "supabase/config.toml");
if (
  !readFileSync(config, "utf8").includes('project_id = "ri9752lab"') ||
  existsSync(join(workdir, "supabase/.temp/project-ref"))
) throw new Error("Unexpected lab configuration");
const assets = join(workdir, "assets");
mkdirSync(assets, { recursive: true });
const manifest = JSON.parse(
  readFileSync(
    join(root, "tooling/runtime-role-integrity/dev-edge/manifest.json"),
    "utf8",
  ),
);
const entries = Object.entries(manifest.functions);
const hash = (data) => createHash("sha256").update(data).digest("hex");
const migrations = join(root, "apps/referidos-app/supabase/migrations");
const slices = {
  tenant_migration: "20260303_000025_usuarios_auto_tenant.sql",
  session_migration: "20260206_000001_user_session_devices.sql",
  session_metadata_migration:
    "20260207_000002_user_session_devices_ua_hash_only.sql",
  session_hardening_migration:
    "20260208_000003_user_session_devices_hardening.sql",
  versioning_system: "20260220_000014_versioning_system.sql",
  versioning_deploy_gate: "20260221_000015_versioning_deploy_gate.sql",
  versioning_request_env_guard:
    "20260223_000017_versioning_request_deploy_env_guard.sql",
  versioning_finalize:
    "20260224_000018_versioning_deploy_artifact_finalize.sql",
};
const fixture = readFileSync(
  join(root, "tooling/runtime-role-integrity/tests/fixture.sql"),
  "utf8",
);
const first = fixture.indexOf("CREATE TABLE public.tenants");
const last = fixture.indexOf("-- Patches run after fixture setup.");
if (first < 0 || last <= first) {
  throw new Error("Expected public fixture boundaries");
}
const projection = fixture.slice(first, last)
  .replace(/^CREATE SCHEMA extensions;\r?$/m, "")
  .replace(
    /^\\ir :(\w+)\r?$/gm,
    (_, name) => readFileSync(join(migrations, slices[name]), "utf8"),
  );
writeFileSync(
  join(assets, "base.sql"),
  [
    "\\set ON_ERROR_STOP on",
    "\\set legacy_dev true",
    projection,
    readFileSync(join(here, "tickets.sql"), "utf8"),
    "notify pgrst, 'reload schema';",
  ].join("\n"),
);

const migration = readFileSync(
  join(pkg, "sql/20261202000001_runtime_usuario_authority.sql"),
);
if (hash(migration) !== manifest.sqlSha256) {
  throw new Error("Unexpected SQL hash");
}
writeFileSync(join(assets, "candidate.sql"), migration);
const sourceDir = join(assets, "sources");
const bundleState = {};
const trustedOrigin = "https://ri9752lab.invalid:9443";
const earlyRoutes = new Set([
  "session-register",
  "session-list",
  "session-revoke",
  "session-revoke-all",
  "support-anon-categories",
]);
let holds = 0;
for (const [slug, entry] of entries) {
  const required = { ...entry.restore, ...entry.changed };
  for (const removed of entry.removed) delete required[removed];
  for (
    const [variant, expected] of [["candidate", required], [
      "restore",
      entry.restore,
    ]]
  ) {
    for (const [file, sha] of Object.entries(expected)) {
      if (hash(readFileSync(join(pkg, variant, slug, file))) !== sha) {
        throw new Error(`Unexpected ${variant} ${slug}/${file}`);
      }
    }
  }
  bundleState[slug] = {
    verifyJwt: entry.verifyJwt,
    early: earlyRoutes.has(slug),
  };
  if (earlyRoutes.has(slug)) continue;
  const holdDir = join(assets, "holds", slug, "supabase");
  const handlerDir = join(holdDir, "functions", slug);
  mkdirSync(handlerDir, { recursive: true });
  copyFileSync(
    join(pkg, "candidate", slug, "supabase/config.toml"),
    join(holdDir, "config.toml"),
  );
  if (slug === "set-password") {
    cpSync(
      join(here, "../password-hold/supabase/functions/set-password"),
      handlerDir,
      { recursive: true },
    );
  } else {
    copyFileSync(join(here, "hold.ts"), join(handlerDir, "hold.ts"));
    writeFileSync(
      join(handlerDir, "index.ts"),
      'import { handleStaffHold } from "./hold.ts";\n\nDeno.serve(handleStaffHold);\n',
    );
  }
  holds += 1;
}
writeFileSync(
  join(assets, "functions.json"),
  JSON.stringify(bundleState, null, 2),
);

// Only handlers exercised over HTTP need live workers. The manifest still checks all packages.
const exercise = [
  "ops-telemetry-admin-proxy",
  "support-ops-proxy",
  "support-admin-create-user",
  "session-register",
  "session-list",
  "session-revoke",
  "session-revoke-all",
  "support-create-thread",
  "support-create-irregular-thread",
  "support-anon-categories",
  "set-password",
];
const lock = join(assets, "deno.lock");
const savedLock = join(
  root,
  "tooling/runtime-role-integrity/dev-edge/evidence/dev-ec50613/files/review/deno.lock.txt",
);
copyFileSync(savedLock, lock);
const bundles = [];
for (const variant of ["candidate", "restore", "hold"]) {
  const slugs = variant === "candidate"
    ? exercise
    : variant === "restore"
    ? ["ops-telemetry-admin-proxy"]
    : ["set-password"];
  for (const slug of slugs) {
    const from = variant === "hold"
      ? join(here, "../password-hold/supabase/functions")
      : join(pkg, variant, slug, "supabase/functions");
    const source = join(sourceDir, variant, slug);
    cpSync(from, source, { recursive: true });
    const gatePath = join(source, "_shared/staff-gate.ts");
    if (existsSync(gatePath)) {
      const gate = readFileSync(gatePath, "utf8");
      const oldOrigin =
        'const ref = Object.values(RUNTIME_REFS).find((value) =>\n    origin === "https://" + value + ".supabase.co"\n  );';
      const oldIssuer =
        'sessionClaims(token, runtime.origin + "/auth/v1", now())';
      if (
        !gate.replaceAll("\r\n", "\n").includes(oldOrigin) ||
        !gate.includes(oldIssuer)
      ) {
        throw new Error("Unexpected staff-gate fixture transform");
      }
      writeFileSync(
        gatePath,
        gate.replaceAll("\r\n", "\n")
          .replace(
            oldOrigin,
            `const ref = origin === "${trustedOrigin}" ? "ri9752lab" : undefined;`,
          )
          .replace(
            oldIssuer,
            'sessionClaims(token, "http://127.0.0.1:55441/auth/v1", now())',
          ),
      );
    }
    const output = join(assets, "edge", variant, slug, "index.js");
    mkdirSync(dirname(output), { recursive: true });
    const run = spawnSync(deno, [
      "bundle",
      "--no-config",
      "--platform=deno",
      "--lock",
      lock,
      "--output",
      output,
      join(source, slug, "index.ts"),
    ], { cwd: assets, encoding: "utf8", windowsHide: true });
    if (run.status !== 0) {
      throw new Error(`Bundle failed ${variant}/${slug}: ${run.stderr}`);
    }
    writeFileSync(join(dirname(output), "index.ts"), 'import "./index.js";\n');
    bundles.push({ variant, slug, sha256: hash(readFileSync(output)) });
  }
}
for (const name of ["gateway.mjs", "exercise.mjs", "hold.ts"]) {
  copyFileSync(join(here, name), join(assets, name));
}
mkdirSync(join(assets, "edge/main"), { recursive: true });
copyFileSync(join(here, "edge-main.ts"), join(assets, "edge/main/index.ts"));
copyFileSync(join(here, "hold.ts"), join(assets, "edge/main/hold.ts"));
writeFileSync(join(assets, "bundles.json"), JSON.stringify(bundles, null, 2));
console.log(
  JSON.stringify({
    packagesVerified: entries.length,
    bundles: bundles.length,
    holds,
    sqlSha256: manifest.sqlSha256,
  }),
);
