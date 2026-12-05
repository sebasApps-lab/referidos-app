import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const activeHashes = {
  "ops-telemetry-ingest/index.ts": "6a03945a8411f12b891f26a43cc63282e6880fc85d98b1a48b4fb9988a2ea693",
  "_shared/support.ts": "36b19e77d39439650f889b13846e99282aff0d830eea4f6b380c8b260b32c992",
};
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function prepareSource(baseline) {
  const files = new Map();
  for (const [path, digest] of Object.entries(activeHashes)) {
    const contents = await readFile(join(baseline, path));
    assert.equal(sha(contents), digest, "Captured Edge source changed: " + path);
    files.set(path, contents);
  }

  const entry = "ops-telemetry-ingest/index.ts";
  let source = files.get(entry).toString("utf8").replaceAll("\r\n", "\n");
  const replaceOnce = (before, after) => {
    assert.equal(source.split(before).length, 2, "Expected one exact Edge anchor");
    source = source.replace(before, after);
  };
  replaceOnce(
    '  const rejectedRows = rows.filter((row) => asString(row.status) === "rejected");',
    [
      '  const rejectedRows = rows.filter((row) => asString(row.status) === "rejected");',
      '  const unresolvedRows = rows.filter((row) => asString(row.status) === "unresolved");',
      '  const processed = acceptedRows.length + rejectedRows.length;',
      '  if (processed + unresolvedRows.length !== rows.length) {',
      '    return jsonResponse({ ok: false, error: "ingest_result_invalid" }, 502, cors);',
      '  }',
    ].join("\n"),
  );
  replaceOnce(
    "      processed_rows: rows.length,",
    "      processed_rows: processed,\n      unresolved_count: unresolvedRows.length,",
  );
  const publishedSource = await readFile(new URL("./edge-candidate/index.ts", import.meta.url), "utf8");
  assert.equal(publishedSource.replaceAll("\r\n", "\n"), source, "Published Edge candidate differs from the verified overlay");
  files.set(entry, Buffer.from(source));
  return files;
}

async function main(baseline, output, extra) {
  assert(baseline && output && !extra, "Usage: node prepare-edge.mjs <private captured functions directory> <new ignored directory>");
  const root = await realpath(dirname(resolve(output)));
  assert(root.split(sep).includes(".android-local"), "The Edge package belongs under .android-local");
  const target = join(root, basename(output));
  const candidate = await prepareSource(baseline);
  const metadata = JSON.parse(await readFile(new URL("./evidence.json", import.meta.url), "utf8"));
  const active = metadata.active_edge;
  assert.equal(metadata.project_ref, "ymhaveuksdzlfuecvkmx");
  assert.equal(active.slug, "ops-telemetry-ingest");
  assert.equal(active.status, "ACTIVE");
  assert.equal(active.verify_jwt, false);
  assert.equal(active.import_map, false);
  assert.match(active.hosted_bundle_sha256, /^[a-f0-9]{64}$/);
  const config = [
    'project_id = "referidos-ops-telemetry-review"',
    '',
    '[functions.ops-telemetry-ingest]',
    'verify_jwt = false',
    'entrypoint = "./functions/ops-telemetry-ingest/index.ts"',
    '',
  ].join("\n");
  await mkdir(target);
  const files = new Map([["supabase/config.toml", Buffer.from(config)]]);
  for (const [path, contents] of candidate) {
    files.set("supabase/functions/" + path, contents);
  }
  const hashes = {};
  for (const [path, contents] of files) {
    const to = join(target, path);
    await mkdir(dirname(to), { recursive: true });
    await writeFile(to, contents, { flag: "wx" });
    hashes[path] = sha(contents);
  }
  const from = { project_ref: metadata.project_ref, version: active.version, hosted_bundle_sha256: active.hosted_bundle_sha256 };
  await writeFile(join(target, "SHA256.json"), JSON.stringify({ from, original: activeHashes, candidate: hashes }, null, 2) + "\n", { flag: "wx" });
  console.log(JSON.stringify(hashes));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(...process.argv.slice(2));
}
