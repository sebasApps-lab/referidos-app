import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { applyWriterOverlay } from "./overlay.mjs";

const slug = "ops-telemetry-sync-dispatch";
const path = `supabase/functions/${slug}/index.ts`;
const current = readFileSync(new URL(`../../../apps/referidos-app/${path}`, import.meta.url), "utf8");
const original = readFileSync(new URL(
  `../dev-edge/evidence/dev-ec50613/files/package/restore/${slug}/${path}.txt`,
  import.meta.url,
), "utf8");
const sources = [
  ["repository source", current],
  ["overlay on the preserved DEV source", applyWriterOverlay(slug, original)],
];
const devPackage = process.env.RUNTIME_ROLE_EDGE_PACKAGE;
if (devPackage) {
  sources.push(["generated DEV candidate", readFileSync(join(devPackage, "candidate", slug, path), "utf8")]);
}

for (const [name, source] of sources) {
  test(`${name} preserves the NOT NULL timestamp for terminal rows and still schedules a retry below the limit`, async () => {
    const previous = "2026-01-01T00:00:00.000Z";
    const next = "2026-01-01T01:00:00.000Z";
    const fixtures = [7, 8, 2339].map((attempts) => ({ id: `fixture-${attempts}`, attempts }));
    const rows = new Map(fixtures.map(({ id }) => [id, {
      status: "sending",
      next_retry_at: previous,
    }]));
    const writes = [];
    const errors = [];
    const scheduled = [];
    const start = source.indexOf("async function markRowsFailed(");
    const end = source.indexOf("\nserve(", start);
    assert(start >= 0 && end > start, "Locate the actual writer in the handler source");
    const writer = runInNewContext(
      stripTypeScriptTypes(source.slice(start, end) + "\nmarkRowsFailed;"),
      {
        console: { error: (...args) => errors.push(args) },
        nextRetryIso(attempts) {
          scheduled.push(attempts);
          return next;
        },
        supabaseAdmin: {
          from(table) {
            assert.equal(table, "ops_sync_outbox");
            return {
              update(patch) {
                return {
                  eq(column, id) {
                    assert.equal(column, "id");
                    assert(rows.has(id));
                    writes.push({ id, patch });
                    const updated = { ...rows.get(id), ...patch };
                    if (updated.next_retry_at === null || updated.next_retry_at === undefined) {
                      return Promise.resolve({ error: { code: "23502", message: "fixture NOT NULL constraint" } });
                    }
                    rows.set(id, updated);
                    return Promise.resolve({ error: null });
                  },
                };
              },
            };
          },
        },
      },
    );

    await writer(fixtures, "fixture delivery result");
    assert.deepEqual(errors, []);
    assert.deepEqual(scheduled, [7]);
    assert.deepEqual(writes.map(({ id }) => id), fixtures.map(({ id }) => id));
    assert.equal(rows.get("fixture-7").status, "failed");
    assert.equal(rows.get("fixture-7").next_retry_at, next);
    for (const { id, patch } of writes.slice(1)) {
      assert.equal(rows.get(id).status, "dead");
      assert.equal(rows.get(id).next_retry_at, previous);
      assert.equal(Object.hasOwn(patch, "next_retry_at"), false);
      assert.equal(patch.last_error, "fixture delivery result");
    }
  });
}
