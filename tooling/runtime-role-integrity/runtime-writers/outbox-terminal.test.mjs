import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { renderOverlay } from "../staff-gate/render-overlay.mjs";
import * as repository from "../../../apps/referidos-app/supabase/functions/ops-telemetry-sync-dispatch/delivery.ts";

const slug = "ops-telemetry-sync-dispatch";
const runtimePath = `supabase/functions/${slug}`;
const priorRetry = "2026-01-01T00:00:00.000Z";
const receiver = { url: "https://receiver.fixture.invalid", token: "synthetic", project: "fixture", environment: "dev" };
const sources = [["repository", repository]];
const devPackage = process.env.RUNTIME_ROLE_EDGE_PACKAGE;
if (devPackage) {
  sources.push(["rebuilt DEV package", await import(pathToFileURL(
    join(devPackage, "candidate", slug, runtimePath, "delivery.ts"),
  ))]);
}

function claim(number, attempts = 1) {
  return {
    id: `row-${number}`,
    source_event_key: `event-${number}`,
    status: "sending",
    dispatch_eligible: true,
    attempts,
    last_attempt_at: priorRetry,
    next_retry_at: priorRetry,
    last_error: null,
  };
}

function reply(rows, { accepted = [], rejected = [], duplicates = 0, ...override } = {}) {
  return Response.json({
    ok: true,
    source_project_ref: receiver.project,
    source_env_key: receiver.environment,
    total_received: rows.length,
    processed_rows: accepted.length + rejected.length,
    accepted_count: accepted.length,
    duplicate_count: duplicates,
    rejected_count: rejected.length,
    accepted_source_event_keys: accepted,
    rejected: rejected.map((source_event_key) => ({ source_event_key })),
    ...override,
  });
}

function store(rows, { writeFault, readFault = false } = {}) {
  const state = new Map(rows.map((row) => [row.id, { ...row }]));
  const writes = [];
  let reads = 0;
  const db = {
    from(table) {
      assert.equal(table, "ops_sync_outbox");
      let patch;
      const predicates = [];
      const query = {
        update(value) { patch = value; return query; },
        eq(column, value) { predicates.push((row) => row[column] === value); return query; },
        is(column, value) { return query.eq(column, value); },
        in(column, values) { predicates.push((row) => values.includes(row[column])); return query; },
        select() { return query; },
        then(resolve, reject) {
          const selected = [...state.values()].filter((row) => predicates.every((check) => check(row)));
          if (patch) {
            writes.push({ patch, ids: selected.map((row) => row.id) });
            if (writeFault === "no-commit") {
              return resolve({ error: { code: "fixture-failure" }, data: null });
            }
            for (const row of selected) {
              const updated = { ...row, ...patch };
              if (updated.next_retry_at == null) return resolve({ error: { code: "23502" }, data: null });
              state.set(row.id, updated);
            }
            if (writeFault === "lost-commit-response") return reject(new Error("synthetic timeout"));
          } else {
            reads++;
            if (readFault) return resolve({ error: { code: "fixture-read-failure" }, data: null });
          }
          return resolve({
            error: null,
            data: selected.map(({ id, source_event_key }) => ({ id, source_event_key })),
          });
        },
      };
      return query;
    },
  };
  return { state, writes, db, reads: () => reads };
}

for (const [label, { dispatchOutbox, validClaims }] of sources) {
  test(`${label}: only guarded, exact, unique claims can be sent`, () => {
    const row = claim(1);
    assert.equal(validClaims([row], 1), true);
    assert.equal(validClaims([row, row], 2), false);
    assert.equal(validClaims([{ ...row, dispatch_eligible: false }], 1), false);
    assert.equal(validClaims([{ ...row, status: "pending" }], 1), false);
    assert.equal(validClaims([{ ...row, last_attempt_at: null }], 1), false);
    assert.equal(validClaims(null, 1), false);
  });

  test(`${label}: explicit rejections retry below eight and preserve next_retry_at when dead`, async () => {
    const rows = [claim(1, 7), claim(2, 8), claim(3, 2339)];
    const fixture = store(rows);
    const result = await dispatchOutbox(fixture.db, rows, receiver, {}, async () => reply(rows, {
      rejected: rows.map((row) => row.source_event_key),
    }));
    assert.equal(result.failed, 3);
    assert.equal(result.persistence_unconfirmed, 0);
    assert.equal(fixture.state.get("row-1").status, "failed");
    assert.ok(new Date(fixture.state.get("row-1").next_retry_at) > new Date(priorRetry));
    for (const id of ["row-2", "row-3"]) {
      assert.equal(fixture.state.get(id).status, "dead");
      assert.equal(fixture.state.get(id).next_retry_at, priorRetry);
    }
    assert.ok(fixture.writes.filter(({ patch }) => patch.status === "dead")
      .every(({ patch }) => !Object.hasOwn(patch, "next_retry_at")));
  });

  test(`${label}: accepted, explicitly rejected, and unresolved rows remain separate`, async () => {
    const rows = [claim(1), claim(2), claim(3)];
    const fixture = store(rows);
    let sends = 0;
    assert.deepEqual(await dispatchOutbox(fixture.db, rows, receiver, {}, async (destination, request) => {
      sends++;
      assert.equal(destination, receiver.url);
      assert.equal(request.redirect, "error");
      return reply(rows, { accepted: ["event-1"], rejected: ["event-2"] });
    }), { sent: 1, failed: 1, unknown: 1, persistence_unconfirmed: 0, remote_accepted: 1 });
    assert.equal(sends, 1);
    assert.equal(fixture.state.get("row-1").status, "sent");
    assert.equal(fixture.state.get("row-2").status, "failed");
    assert.equal(fixture.state.get("row-3").status, "sending");
    assert.equal(fixture.state.get("row-3").next_retry_at, priorRetry);
  });

  test(`${label}: a database write failure cannot count an OPS receipt as sent`, async () => {
    const rows = [claim(1)];
    const fixture = store(rows, { writeFault: "no-commit" });
    const result = await dispatchOutbox(fixture.db, rows, receiver, {}, async () =>
      reply(rows, { accepted: ["event-1"] }));
    assert.deepEqual(result, { sent: 0, failed: 0, unknown: 0, persistence_unconfirmed: 1, remote_accepted: 1 });
    assert.equal(fixture.state.get("row-1").status, "sending");
    assert.equal(fixture.writes.length, 1);
    assert.equal(fixture.reads(), 1);
  });

  test(`${label}: a lost database response only counts an exact verified commit`, async () => {
    const rows = [claim(1)];
    for (const readFault of [false, true]) {
      const fixture = store(rows, { writeFault: "lost-commit-response", readFault });
      const result = await dispatchOutbox(fixture.db, rows, receiver, {}, async () =>
        reply(rows, { accepted: ["event-1"] }));
      assert.equal(result.sent, readFault ? 0 : 1);
      assert.equal(result.persistence_unconfirmed, readFault ? 1 : 0);
      assert.equal(fixture.state.get("row-1").status, "sent");
      assert.equal(fixture.writes.length, 1);
    }
  });

  test(`${label}: a stale worker cannot close a different generation`, async () => {
    const rows = [claim(1)];
    const current = { ...rows[0], attempts: 2, last_attempt_at: "2026-01-02T00:00:00.000Z" };
    const fixture = store([current]);
    const result = await dispatchOutbox(fixture.db, rows, receiver, {}, async () =>
      reply(rows, { accepted: ["event-1"] }));
    assert.equal(result.sent, 0);
    assert.equal(result.persistence_unconfirmed, 1);
    assert.deepEqual(fixture.state.get("row-1"), current);
    assert.deepEqual(fixture.writes[0].ids, []);
  });

  test(`${label}: lost, invalid, conflicting and duplicate acknowledgments stay held`, async () => {
    const rows = [claim(1, 8), claim(2, 1)];
    const replies = [
      () => { throw new Error("lost receiver response"); },
      () => new Response("malformed JSON", { status: 200 }),
      () => new Response("", { status: 503 }),
      () => reply(rows, { accepted: ["event-1", "event-2"], duplicates: 1 }),
      () => reply(rows, { accepted: ["event-1"], rejected: ["event-1"] }),
      () => reply(rows, { accepted: ["event-1"], source_project_ref: "other-project" }),
      () => reply(rows, { accepted: ["event-1"], source_env_key: "other-env" }),
      () => reply(rows, { accepted: ["event-1", "outside-batch"] }),
    ];
    for (const send of replies) {
      const fixture = store(rows);
      assert.deepEqual(await dispatchOutbox(fixture.db, rows, receiver, {}, send), {
        sent: 0, failed: 0, unknown: 2, persistence_unconfirmed: 0, remote_accepted: 0,
      });
      for (const row of fixture.state.values()) {
        assert.equal(row.status, "sending");
        assert.equal(row.next_retry_at, priorRetry);
      }
    }
  });

  test(`${label}: receiver counts include duplicates and preserve exact rejection evidence`, async () => {
    const rows = [claim(1), claim(2), claim(3)];
    const fixture = store(rows);
    const result = await dispatchOutbox(fixture.db, rows, receiver, {}, async () =>
      reply(rows, { accepted: ["event-1", "event-2"], duplicates: 1, rejected: ["event-3"] }));
    assert.deepEqual(result, { sent: 0, failed: 1, unknown: 2, persistence_unconfirmed: 0, remote_accepted: 0 });
    assert.equal(fixture.state.get("row-1").status, "sending");
    assert.equal(fixture.state.get("row-2").status, "sending");
    assert.equal(fixture.state.get("row-3").status, "failed");
  });
}

test("candidate authorization precedes every claim, and an unconfirmed write cannot return HTTP 200", async () => {
  const indexPath = `apps/referidos-app/${runtimePath}/index.ts`;
  const source = devPackage
    ? readFileSync(join(devPackage, "candidate", slug, runtimePath, "index.ts"), "utf8")
    : (await renderOverlay()).files.get(indexPath);
  const compiled = ts.transpileModule(source, {
    fileName: indexPath, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const rows = [claim(1)];
  for (const kind of ["nonstaff", "rotation", "cron", "authorized", "old-schema"]) {
    const fixture = store(rows, { writeFault: "no-commit" });
    let served;
    let claimCalls = 0;
    let receiverCalls = 0;
    let staffCalls = 0;
    const modules = {
      "./delivery.ts": {
        ...repository,
        dispatchOutbox: (...args) => repository.dispatchOutbox(...args, async () => {
          receiverCalls++;
          return reply(rows, { accepted: ["event-1"] });
        }),
      },
      "../_shared/staff-runtime.ts": {
        authorizeRuntimeStaff(_req, roles) {
          staffCalls++;
          assert.deepEqual([...roles], ["admin", "soporte"]);
          if (kind === "rotation" || kind === "nonstaff") return { ok: false, status: 403, error: kind };
          return { ok: true, profile: { id: "fixture", role: "soporte" }, user: { id: "fixture" } };
        },
      },
      "../_shared/support.ts": {
        supabaseAdmin: {
          ...fixture.db,
          rpc(name, args) {
            claimCalls++;
            assert.equal(name, "ops_sync_claim_outbox");
            assert.equal(args.p_safe_protocol, 1);
            return kind === "old-schema" ? { data: null, error: { code: "PGRST202" } } : { data: rows };
          },
        },
        corsHeaders: () => ({}),
        jsonResponse: (body, status) => Response.json(body, { status }),
      },
    };
    runInNewContext(compiled, {
      exports: {},
      require(specifier) {
        if (specifier.startsWith("https://deno.land/std@")) return { serve(handler) { served = handler; } };
        assert.ok(modules[specifier], specifier);
        return modules[specifier];
      },
      console: { error() {} },
      Deno: { env: { get: (name) => ({
        OPS_TELEMETRY_INGEST_URL: receiver.url, OPS_TELEMETRY_SHARED_TOKEN: receiver.token,
        OPS_TELEMETRY_SOURCE_PROJECT_REF: receiver.project, OPS_TELEMETRY_SOURCE_ENV_KEY: receiver.environment,
        OPS_TELEMETRY_CRON_TOKEN: "fixture-cron",
      })[name] } },
    });
    const response = await served(new Request("https://runtime.fixture.invalid/dispatch", {
      method: "POST", body: "{}", headers: kind === "cron" ? { "x-ops-sync-cron-token": "fixture-cron" } : {},
    }));
    const payload = await response.json();
    if (kind === "nonstaff" || kind === "rotation" || kind === "old-schema") {
      assert.equal(response.status, kind === "old-schema" ? 500 : 403);
      assert.equal(claimCalls, kind === "old-schema" ? 1 : 0);
      assert.equal(receiverCalls, 0);
      assert.equal(fixture.writes.length, 0);
    } else {
      assert.equal(response.status, 503);
      assert.equal(payload.ok, false);
      assert.equal(payload.sent, 0);
      assert.equal(payload.remote_accepted, 1);
      assert.equal(payload.persistence_unconfirmed, 1);
      assert.equal(claimCalls, 1);
      assert.equal(receiverCalls, 1);
    }
    assert.equal(staffCalls, kind === "cron" ? 0 : 1);
  }
});
