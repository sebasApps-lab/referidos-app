import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { dispatchOutbox } from "../../../../apps/referidos-app/supabase/functions/ops-telemetry-sync-dispatch/delivery.ts";

const legacyPath = "../../dev-edge/evidence/dev-ec50613/files/package/restore/ops-telemetry-sync-dispatch/supabase/functions/ops-telemetry-sync-dispatch/index.ts.txt";
const rows = ["accepted", "unresolved"].map((key) => ({
  id: "row-" + key, source_event_key: key, attempts: 1, last_attempt_at: "2026-12-05T00:00:00Z",
  dispatch_eligible: true, status: "sending", payload: {},
}));
const receipt = {
  ok: true, source_project_ref: "fixture", source_env_key: "dev", total_received: 2, processed_rows: 1,
  unresolved_count: 1, accepted_count: 1, duplicate_count: 0, rejected_count: 0,
  accepted_source_event_keys: ["accepted"], rejected: [],
};
const receiver = { url: "https://receiver.fixture.invalid", token: "fixture", project: "fixture", environment: "dev" };
const respond = async () => Response.json(receipt);

test("archived DEV v39 retries the unacknowledged key even with an HTTP 200", async () => {
  const legacy = ts.transpileModule(readFileSync(new URL(legacyPath, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const env = {
    OPS_TELEMETRY_INGEST_URL: receiver.url, OPS_TELEMETRY_SOURCE_PROJECT_REF: receiver.project,
    OPS_TELEMETRY_SOURCE_ENV_KEY: receiver.environment, OPS_TELEMETRY_SHARED_TOKEN: receiver.token,
    OPS_TELEMETRY_CRON_TOKEN: "fixture-cron",
  };
  const writes = [];
  let handler;
  const modules = {
    "https://deno.land/std@0.193.0/http/server.ts": { serve(fn) { handler = fn; } },
    "../_shared/support.ts": {
      corsHeaders: () => ({}), jsonResponse: (body, status) => Response.json(body, { status }),
      supabaseAdmin: {
        rpc: async () => ({ data: rows, error: null }),
        from: () => ({
          update: (patch) => ({
            async in(_, ids) { writes.push([ids[0], patch.status, patch.last_error]); return { error: null }; },
            async eq(_, id) { writes.push([id, patch.status, patch.last_error]); return { error: null }; },
          }),
        }),
      },
    },
  };
  runInNewContext(legacy, {
    require: (key) => modules[key], exports: {}, Deno: { env: { get: (name) => env[name] } }, fetch: respond, Response, console,
  });
  const response = await handler(new Request("https://sender.fixture.invalid", {
    method: "POST", headers: { "x-ops-sync-cron-token": "fixture-cron" }, body: "{}",
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(writes, [
    ["row-accepted", "sent", null],
    ["row-unresolved", "failed", "not_acked_by_ops_ingest"],
  ]);
});

test("guarded DEV dispatcher holds the same unresolved key", async () => {
  const writes = [];
  const db = {
    from: () => ({
      update(patch) {
        let ids;
        return {
          eq() { return this; },
          in(field, values) { if (field === "id") ids = values; return this; },
          async select() {
            writes.push([ids[0], patch.status]);
            return { error: null, data: rows.filter((row) => ids.includes(row.id)) };
          },
        };
      },
    }),
  };
  const result = await dispatchOutbox(db, rows, receiver, {}, respond);
  assert.equal(result.sent, 1);
  assert.equal(result.unknown, 1);
  assert.equal(result.failed, 0);
  assert.deepEqual(writes, [["row-accepted", "sent"], ["row-unresolved", "sending"]]);
});
