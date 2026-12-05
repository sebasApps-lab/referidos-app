import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { authorizeOutboxMachine } from "./machine-gate.ts";
import { deriveMachinePackages } from "./prepare-machine.mjs";

const url = "https://ymhaveuksdzlfuecvkmx.supabase.co/functions/v1/ops-telemetry-ingest";
const legacyOnly = "f".repeat(64);
const fixture = {
  SUPABASE_URL: "https://btvrtxdizqsqrzdsgvsj.supabase.co",
  OPS_TELEMETRY_SOURCE_PROJECT_REF: "btvrtxdizqsqrzdsgvsj",
  OPS_TELEMETRY_SOURCE_ENV_KEY: "dev",
  OPS_TELEMETRY_INGEST_URL: url,
  OPS_TELEMETRY_SHARED_TOKEN: "synthetic-ingest-credential",
  OPS_TELEMETRY_CRON_TOKEN: legacyOnly,
  OPS_OUTBOX_DEV_MACHINE_TOKEN: "a".repeat(64),
};
const machineHeader = "x-ops-outbox-machine-token";
const request = (headers, body) => new Request("https://fixture.invalid", { method: "POST", headers, body });
const valid = { [machineHeader]: fixture.OPS_OUTBOX_DEV_MACHINE_TOKEN };

test("machine gate rejects user sessions, the shared legacy route and absent local configuration", () => {
  for (const headers of [
    {},
    { Authorization: "Bearer synthetic.staff.session" },
    { "x-ops-sync-cron-token": legacyOnly },
    { [machineHeader]: legacyOnly },
    { [machineHeader]: fixture.OPS_OUTBOX_DEV_MACHINE_TOKEN + ", second-value" },
  ]) {
    assert.equal(authorizeOutboxMachine(request(headers), (name) => fixture[name]).status, 403);
  }
  assert.equal(authorizeOutboxMachine(request(valid), () => undefined).status, 403);
  assert.equal(authorizeOutboxMachine(request(valid), (name) =>
    name === "OPS_OUTBOX_DEV_MACHINE_TOKEN" ? fixture[name] + "\n" : fixture[name]).status, 403);
});

test("machine gate limits access to the fixed DEV identity, OPS destination and server batch size", () => {
  const accepted = authorizeOutboxMachine(request(valid), (name) => fixture[name]);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.limit, 1);
  for (const overrides of [
    { SUPABASE_URL: "https://runtime.fixture.invalid" },
    { OPS_TELEMETRY_SOURCE_PROJECT_REF: "different-project" },
    { OPS_TELEMETRY_SOURCE_ENV_KEY: "staging" },
    { OPS_TELEMETRY_INGEST_URL: url + "?redirect=fixture" },
    { OPS_TELEMETRY_INGEST_URL: url.replace("https:", "http:") },
    { OPS_TELEMETRY_SHARED_TOKEN: "" },
    { OPS_OUTBOX_DEV_MACHINE_BATCH_LIMIT: "1001" },
  ]) {
    const bindings = { ...fixture, ...overrides };
    assert.equal(authorizeOutboxMachine(request(valid), (name) => bindings[name]).status, 503);
  }
});

const packageDir = process.env.RUNTIME_ROLE_EDGE_PACKAGE;
test("generated Edge reaches the reviewed claim only for the dedicated credential", { skip: !packageDir }, async () => {
  const slug = "ops-telemetry-sync-dispatch";
  const entry = "supabase/functions/" + slug + "/index.ts";
  const { machine, hold } = await deriveMachinePackages(packageDir);
  assert.equal(machine.has("supabase/functions/_shared/staff-runtime.ts"), false);
  assert.equal(machine.has("supabase/functions/_shared/staff-gate.ts"), false);
  assert.match(machine.get("supabase/config.toml").toString(), /verify_jwt = false/);

  let served;
  const claims = [];
  const mocks = {
    "https://deno.land/std@0.193.0/http/server.ts": { serve(fn) { served = fn; } },
    "../_shared/support.ts": {
      corsHeaders: () => ({}),
      jsonResponse: (body, status) => Response.json(body, { status }),
      supabaseAdmin: { async rpc(name, args) { claims.push([name, args]); return { data: [], error: null }; } },
    },
    "./delivery.ts": {
      validClaims: Array.isArray,
      dispatchOutbox() { throw new Error("Empty fixture must not send"); },
    },
    "./machine-gate.ts": { authorizeOutboxMachine, devProject: fixture.OPS_TELEMETRY_SOURCE_PROJECT_REF },
  };
  const compiled = ts.transpileModule(machine.get(entry), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  runInNewContext(compiled, {
    require(module) { return mocks[module]; },
    Deno: { env: { get: (name) => fixture[name] } },
    exports: {},
  });
  assert.equal((await served(request({ Authorization: "Bearer synthetic.staff.session" }))).status, 403);
  assert.equal((await served(request({ "x-ops-sync-cron-token": legacyOnly }))).status, 403);
  assert.equal(claims.length, 0);
  assert.equal((await served(request(valid, JSON.stringify({ mode: "hot", limit: 1000 })))).status, 200);
  assert.equal(claims.length, 1);
  assert.equal(claims[0][0], "ops_sync_claim_outbox");
  assert.equal(claims[0][1].p_safe_protocol, 1);
  assert.equal(claims[0][1].p_limit, 1);

  runInNewContext(hold.get(entry), { Deno: { serve(fn) { served = fn; } }, Response });
  assert.equal(served(request(valid)).status, 503);
  assert.equal(claims.length, 1);
  await assert.rejects(() => deriveMachinePackages(join(packageDir, "not-a-package")));
});
