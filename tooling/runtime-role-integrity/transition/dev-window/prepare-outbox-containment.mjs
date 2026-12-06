import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { deriveMachinePackages } from "../outbox-retry/prepare-machine.mjs";
import { devProject } from "../outbox-retry/machine-gate.ts";

const [approvedPackage, output, extra] = process.argv.slice(2);
assert(approvedPackage && output && !extra,
  "Usage: node prepare-outbox-containment.mjs <approved Edge package> <new ignored directory>");
const parent = await realpath(dirname(resolve(output)));
assert(parent.split(sep).includes(".android-local"), "Use a new directory under .android-local");
const destination = join(parent, basename(output));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const read = (path) => readFile(new URL(path, import.meta.url));

const [cron, guarded, holdSql, manifestBytes, authority] = await Promise.all([
  read("./cron-transition.plan.sql"), read("../outbox-retry/guarded-dispatch.sql"),
  read("./outbox-containment.sql"), read("../../dev-edge/manifest.json"),
  read("../../migration/20261202000001_runtime_usuario_authority.sql"),
]);
const manifest = JSON.parse(manifestBytes);
assert.equal(sha256(authority), manifest.sqlSha256, "Authority migration differs from the approved manifest");

const modeMarker = "operation text := 'review';";
const cronText = cron.toString("utf8");
assert.equal(cronText.split(modeMarker).length, 2, "Expected one cron mode marker");
const mode = (name) => cronText.replace(modeMarker, "operation text := '" + name + "';");

function transactionBody(sql) {
  const match = /^(.*?)^begin;\r?\n(.*)^commit;\s*$/ms.exec(sql);
  assert(match, "Expected a single top-level transaction");
  return match[1] + match[2];
}
const containment = "begin;\n" + transactionBody(mode("pause-outbox")) +
  transactionBody(guarded.toString("utf8")) + holdSql.toString("utf8") + "\ncommit;\n";

const telemetry = "ops-telemetry-sync-dispatch";
const password = "set-password";
const early = ["session-register", "session-list", "session-revoke", "session-revoke-all", "support-anon-categories"];
const slugs = Object.keys(manifest.functions);
assert.equal(slugs.length, 45);
assert([telemetry, password, ...early].every((slug) => slugs.includes(slug)));
const rest = slugs.filter((slug) => slug !== telemetry && !early.includes(slug));
const reopen = rest.filter((slug) => slug !== password);
assert.equal(reopen.length, 38);

const { hold } = await deriveMachinePackages(approvedPackage);
const outputFiles = new Map([
  ["containment.sql", containment],
  // The Supabase migration runner supplies the outer transaction and history write.
  ["authority-migration/20261202000001_runtime_usuario_authority.sql", transactionBody(authority.toString("utf8"))],
  ...["pause-integral", "restore-integral-dispatch", "restore-integral-retention", "rehold-integral-dispatch"]
    .map((name) => ["cron/" + name + ".sql", mode(name)]),
  ...[...hold].map(([path, bytes]) => ["hold/" + path, bytes]),
]);

await mkdir(destination);
const files = {};
for (const [path, bytes] of outputFiles) {
  const target = join(destination, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes, { flag: "wx" });
  files[path] = sha256(bytes);
}
const plan = {
  projectRef: devProject,
  authoritySha256: manifest.sqlSha256,
  approvedManifestSha256: sha256(manifestBytes),
  guardedDispatchSha256: sha256(guarded),
  separatelyHeld: { slug: telemetry, verifyJwt: manifest.functions[telemetry].verifyJwt, cronJobs: [5, 6] },
  early,
  temporaryHolds: rest,
  afterAuthority: reopen,
  final: [password],
  files,
};
await writeFile(join(destination, "SHA256.json"), JSON.stringify(plan, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify({ projectRef: devProject, held: telemetry, early: early.length,
  temporaryHolds: rest.length, afterAuthority: reopen.length, final: password }));
