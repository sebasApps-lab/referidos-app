import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { devProject } from "./machine-gate.ts";

const slug = "ops-telemetry-sync-dispatch";
const directory = "supabase/functions/" + slug + "/";
const entrypoint = directory + "index.ts";
const config = "supabase/config.toml";
const staffRuntime = "supabase/functions/_shared/staff-runtime.ts";
const staffGate = "supabase/functions/_shared/staff-gate.ts";
const manifestUrl = new URL("../../dev-edge/manifest.json", import.meta.url);
const readText = async (url) => (await readFile(url, "utf8")).replaceAll("\r\n", "\n");
const hash = (value) => createHash("sha256").update(value).digest("hex");

function replaceSection(source, start, end, replacement) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert(first >= 0 && last > first, "Approved dispatcher section changed");
  return source.slice(0, first) + replacement + source.slice(last);
}

function machineSource(approved) {
  const staffImport = 'import { authorizeRuntimeStaff } from "../_shared/staff-runtime.ts";\n';
  assert(approved.startsWith(staffImport), "Unexpected approved dispatcher import");
  let source = approved.replace(staffImport, 'import { authorizeOutboxMachine, devProject } from "./machine-gate.ts";\n');
  source = replaceSection(source, "type RuntimeConfigRow =", "function isObject(", "");
  source = replaceSection(source, "const ingestUrl =", "async function claimRows(", "");
  return replaceSection(source, "  const envCheck =", "  let claimedRows:", [
    "  const access = authorizeOutboxMachine(req, (name) => Deno.env.get(name));",
    "  if (!access.ok) return jsonResponse({ ok: false, error: access.error }, access.status, cors);",
    "  const { ingestUrl, sharedToken, limit } = access;",
    '  const sourceProjectRef = devProject;',
    '  const sourceEnvKey = "dev";',
    '  const actor = "system:cold-cron";',
    '  const mode = "cold";',
    '  const panelKey = "outbox-dev-machine";',
    "  const force = false;",
    "",
    "",
  ].join("\n"));
}

export async function deriveMachinePackages(approvedDir) {
  const manifest = JSON.parse(await readText(manifestUrl));
  const approved = manifest.functions[slug];
  assert.equal(approved.verifyJwt, false);
  assert.deepEqual(approved.removed, []);
  const files = new Map();
  for (const [path, expected] of Object.entries({ ...approved.restore, ...approved.changed })) {
    const data = await readFile(join(approvedDir, "candidate", slug, path));
    assert.equal(hash(data), expected, "Approved hash mismatch in " + path);
    files.set(path, data);
  }
  files.delete(staffRuntime);
  files.delete(staffGate);
  files.set(entrypoint, machineSource(files.get(entrypoint).toString("utf8")));
  files.set(directory + "machine-gate.ts", await readText(new URL("./machine-gate.ts", import.meta.url)));

  const hold = new Map([
    [config, files.get(config)],
    [entrypoint, [
      "Deno.serve(() => new Response(JSON.stringify({ ok: false, error: 'outbox_paused' }), {",
      "  status: 503, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },",
      "}));",
      "",
    ].join("\n")],
  ]);
  return { machine: files, hold };
}

async function main(approvedDir, output, extra) {
  assert(approvedDir && output && !extra, "Usage: node prepare-machine.mjs <approved package> <new ignored directory>");
  const parent = await realpath(dirname(resolve(output)));
  assert(parent.split(sep).includes(".android-local"), "Use a new directory under .android-local");
  const target = join(parent, basename(output));
  const packages = await deriveMachinePackages(approvedDir);

  await mkdir(target);
  const hashes = {};
  for (const [name, files] of Object.entries(packages)) {
    hashes[name] = {};
    for (const [path, data] of files) {
      const file = join(target, name, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, data, { flag: "wx" });
      hashes[name][path] = hash(data);
    }
  }
  const review = { projectRef: devProject, slug, verifyJwt: false, sha256: hashes };
  await writeFile(join(target, "SHA256.json"), JSON.stringify(review, null, 2) + "\n", { flag: "wx" });
  console.log("Prepared machine-only and hold bundles for review. No deployments were requested.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(...process.argv.slice(2));
}
