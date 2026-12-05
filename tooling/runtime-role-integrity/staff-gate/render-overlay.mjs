import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = new URL("../../../", import.meta.url);
const FUNCTIONS = "apps/referidos-app/supabase/functions/";
const IMPORT =
  'import { authorizeRuntimeStaff } from "../_shared/staff-runtime.ts";';

const POLICY = {
  admin: ["admin"],
  both: ["admin", "soporte"],
  soporte: ["soporte"],
  registration: ["admin", "soporte", "dev"],
};

function authorizationLines(entry) {
  const roles = JSON.stringify(POLICY[entry.policy]);
  const authorize = "const staffAccess = await authorizeRuntimeStaff(req, " +
    roles + ");";
  if (entry.mode === "mixed") {
    return [
      'if (originSource === "admin_support") {',
      "  " + authorize,
      "  if (!staffAccess.ok) {",
      "    return jsonResponse({ ok: false, error: staffAccess.error }, staffAccess.status, cors);",
      "  }",
      "  if (staffAccess.profile.id !== usuario.id || staffAccess.profile.role !== usuario.role ||",
      "      staffAccess.profile.tenant_id !== usuario.tenant_id) {",
      '    return jsonResponse({ ok: false, error: "forbidden" }, 403, cors);',
      "  }",
      "}",
    ];
  }
  if (entry.mode === "observability") {
    return [
      authorize,
      "if (!staffAccess.ok) {",
      '  return jsonResponse({ ok: false, code: staffAccess.error, message: "Staff authorization failed" },',
      "    staffAccess.status, cors);",
      "}",
      "const { role: actorRole, tenant_id: actorTenantId, id: actorUserId } = staffAccess.profile;",
      'const isAdmin = actorRole === "admin";',
      'const isSupport = actorRole === "soporte";',
    ];
  }
  const response = entry.policy === "registration"
    ? "return json({ ok: false, code: staffAccess.error, message: staffAccess.error }, staffAccess.status, corsHeaders);"
    : "return jsonResponse({ ok: false, error: staffAccess.error }, staffAccess.status, cors);";
  return [
    authorize,
    "if (!staffAccess.ok) {",
    "  " + response,
    "}",
    ...(entry.profile ? ["const usuario = staffAccess.profile;"] : []),
    ...(entry.user ? ["const user = staffAccess.user;"] : []),
  ];
}

function removeUnusedProfileImports(source) {
  const obsolete = [
    "requireAuthUser",
    "getUsuarioByAuthId",
    "resolveUsuarioProfileFailure",
    "getOptionalAuthedUser",
  ];
  for (const name of obsolete) {
    const declaration = new RegExp("^  " + name + ",\\n", "m");
    const withoutImport = source.replace(declaration, "");
    if (!new RegExp("\\b" + name + "\\b").test(withoutImport)) {
      source = withoutImport;
    }
  }
  return source;
}

export function replaceGate(source, entry) {
  const normalized = source.replace(/\r\n/g, "\n");
  const fingerprint = createHash("sha256").update(normalized).digest("hex");
  if (fingerprint !== entry.sourceSha256) {
    throw new Error(
      "Source changed for " + entry.slug + "; review and repin this entry.",
    );
  }
  const lines = normalized.split("\n");
  const indent = " ".repeat(entry.indent ?? 2);
  lines.splice(
    entry.start - 1,
    entry.end - entry.start + 1,
    ...authorizationLines(entry).map((line) => indent + line),
  );
  let updated = lines.join("\n");
  if (entry.policy === "registration") {
    updated = updated
      .replace(/^const ADMIN_ROLES = new Set\([^\n]+\);\n/m, "")
      .replace(/^const supabasePublic = createClient\([^\n]+\);\n/m, "")
      .replace(/^const publishableKey = [\s\S]*?;\n/m, "")
      .replace(
        'Deno.env.get("URL") ?? Deno.env.get("SUPABASE_URL")',
        'Deno.env.get("SUPABASE_URL") ?? Deno.env.get("URL")',
      )
      .replace(" || !publishableKey", "")
      .replace(/^async function getAuthUser\([\s\S]*?\n}\n\n/m, "");
  }
  updated = removeUnusedProfileImports(updated);
  return IMPORT + "\n" + updated;
}

export async function renderOverlay(repository = ROOT) {
  const plan = JSON.parse(
    await readFile(new URL("./overlay-plan.json", import.meta.url), "utf8"),
  );
  const files = new Map();
  for (const entry of plan) {
    const file = FUNCTIONS + entry.slug + "/index.ts";
    const source = await readFile(new URL(file, repository), "utf8");
    files.set(file, replaceGate(source, entry));
    if (entry.slug === "ops-telemetry-sync-dispatch") {
      const dependency = FUNCTIONS + entry.slug + "/delivery.ts";
      files.set(dependency, await readFile(new URL(dependency, repository), "utf8"));
    }
  }
  for (const filename of ["staff-gate.ts", "staff-runtime.ts"]) {
    files.set(
      FUNCTIONS + "_shared/" + filename,
      await readFile(new URL("./" + filename, import.meta.url), "utf8"),
    );
  }
  return { plan, files };
}

async function main() {
  if (
    process.argv.length > 3 ||
    (process.argv[2] && !["--check", "--emit"].includes(process.argv[2]))
  ) {
    throw new Error("Usage: node render-overlay.mjs [--check|--emit]");
  }
  const { plan, files } = await renderOverlay();
  console.log(
    "Verified " + plan.length + " handlers and " + (files.size - plan.length) +
      " shared modules.",
  );
  if (process.argv[2] === "--emit") {
    const output = await mkdtemp(join(HERE, ".overlay-"));
    for (const [file, contents] of files) {
      const target = join(output, file);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, contents, { encoding: "utf8", flag: "wx" });
    }
    console.log("Isolated overlay: " + output);
  }
}

if (
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
) {
  await main();
}
