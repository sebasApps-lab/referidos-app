import assert from "node:assert/strict";
import { ADMIN_TOKEN, captureTransport, type FixtureOptions, installFixture, makeFixture } from "./edge-fixture.ts";

const OPS_ORIGIN = "https://ymhaveuksdzlfuecvkmx.supabase.co";
const RUNTIMES = {
  dev: "https://btvrtxdizqsqrzdsgvsj.supabase.co",
  staging: "https://iegjfeaadayfvqockwov.supabase.co",
  prod: "https://ztcsrfwvjgqnmhnlpeye.supabase.co",
};
const PROBE = "diagnose_ops_service_role";
const MODERN_KEY = "sb_secret_offline_fixture_never_valid";
const LEGACY_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.synthetic_signature";
const SENSITIVE = "synthetic-untrusted-upstream-details";
const handlerUrl = new URL(
  "../../../apps/referidos-app/supabase/functions/ops-telemetry-admin-proxy/index.ts",
  import.meta.url,
);
const httpUrl = "https://edge-fixture.example/functions/v1/ops-telemetry-admin-proxy";
let nextFixture = 0;

type RequestOptions = { method?: string; token?: string | null; action?: string; payload?: Record<string, unknown> };

async function runFixture(
  options: FixtureOptions & {
    runtimeUrl?: string | null;
    opsUrl?: string | null;
    key?: string | null;
    flag?: string | null;
  },
  exercise: (
    fixture: ReturnType<typeof makeFixture>,
    request: (options?: RequestOptions) => Promise<Response>,
  ) => Promise<void>,
) {
  const { runtimeUrl = RUNTIMES.dev, opsUrl = OPS_ORIGIN, key = MODERN_KEY, flag = "true" } = options;
  for (
    const [name, value] of Object.entries({
      SUPABASE_URL: runtimeUrl,
      SUPPORT_OPS_URL: opsUrl,
      SUPPORT_OPS_SECRET_KEY: key,
      SUPPORT_OPS_ROLE_DIAGNOSTIC_ENABLED: flag,
    })
  ) {
    if (value === null) Deno.env.delete(name);
    else Deno.env.set(name, value);
  }
  const fixture = makeFixture(options);
  installFixture(fixture);
  const fetchBeforeTest = globalThis.fetch;
  globalThis.fetch = captureTransport;
  try {
    const moduleUrl = new URL(handlerUrl);
    moduleUrl.searchParams.set("fixture", String(++nextFixture));
    await import(moduleUrl.href);
    const handler = fixture.handler;
    assert.ok(handler, "The actual Edge entry point must register a handler");
    const request = async ({ method = "POST", token = ADMIN_TOKEN, action = PROBE, payload }: RequestOptions = {}) => {
      const headers = new Headers({ "Content-Type": "application/json" });
      if (token !== null) headers.set("Authorization", `Bearer ${token}`);
      const body = method === "POST" ? JSON.stringify({ action, payload }) : undefined;
      return await handler(new Request(httpUrl, { method, headers, body }));
    };
    await exercise(fixture, request);
  } finally {
    globalThis.fetch = fetchBeforeTest;
  }
}

function assertNoOps(fixture: ReturnType<typeof makeFixture>) {
  assert.deepEqual(fixture.reads, []);
  assert.deepEqual(fixture.rpcCalls, []);
  assert.deepEqual(fixture.requests, []);
}

async function assertResult(response: Response, status: number, expected: Record<string, unknown>) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), expected);
}

const unconfirmed = (environment: string | null, error: string) => ({
  environment,
  ok: false,
  service_role_confirmed: false,
  error,
});

for (const [environment, runtimeUrl] of Object.entries(RUNTIMES)) {
  Deno.test(`${environment} confirms its own runtime with one bounded HEAD to the same OPS client`, async () => {
    const key = environment === "staging" ? LEGACY_KEY : MODERN_KEY;
    const upstreamStatus = environment === "prod" ? 206 : 200;
    await runFixture({
      runtimeUrl,
      key,
      requestInput: environment === "staging",
      transport: () => new Response(null, { status: upstreamStatus }),
    }, async (fixture, request) => {
      const response = await request({
        payload: { environment: "wrong", table: "do_not_query", url: "https://bad.example", limit: 999 },
      });
      await assertResult(response, 200, { environment, ok: true, service_role_confirmed: true });
      assert.deepEqual(fixture.clients, [{ url: OPS_ORIGIN, key }]);
      assert.deepEqual(fixture.authTokens, [ADMIN_TOKEN]);
      assert.deepEqual(fixture.profiles, ["fixture-user-id"]);
      assert.equal(fixture.reads.length, 1);
      const [read] = fixture.reads;
      assert.deepEqual({ table: read.table, columns: read.columns, head: read.head, limit: read.limit }, {
        table: "support_apps",
        columns: "id",
        head: true,
        limit: 1,
      });
      assert.ok(read.signal instanceof AbortSignal);
      assert.deepEqual(fixture.rpcCalls, []);
      assert.equal(fixture.requests.length, 1);
      const [{ request: sent, cache }] = fixture.requests;
      const target = new URL(sent.url);
      assert.equal(target.origin, OPS_ORIGIN);
      assert.equal(target.pathname, "/rest/v1/support_apps");
      assert.deepEqual(Object.fromEntries(target.searchParams), { select: "id", limit: "1" });
      assert.equal(sent.method, "HEAD");
      assert.equal(sent.body, null);
      assert.equal(sent.redirect, "error");
      assert.equal(cache, "no-store");
      assert.equal(sent.headers.get("apikey"), key);
      assert.equal(sent.headers.get("authorization"), `Bearer ${key}`);
    });
  });
}

Deno.test("diagnostic accepts POST only and blocks anonymous, invalid JWT, absent profiles and non-admins", async () => {
  await runFixture({}, async (fixture, request) => {
    for (const method of ["GET", "HEAD", "DELETE"]) assert.equal((await request({ method })).status, 405);
    assert.equal((await request({ method: "OPTIONS" })).status, 200);
    const anonymous = await request({ token: null });
    assert.equal(anonymous.status, 401);
    assert.equal((await anonymous.json()).error, "missing_token");
    const invalid = await request({ token: "fixture-invalid-jwt" });
    assert.equal(invalid.status, 401);
    assert.equal((await invalid.json()).error, "unauthorized");
    assert.deepEqual(fixture.profiles, []);
    assertNoOps(fixture);
  });
  await runFixture({ role: "cliente" }, async (fixture, request) => {
    const response = await request();
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, "forbidden");
    assertNoOps(fixture);
  });
  await runFixture({ profileMissing: true }, async (fixture, request) => {
    assert.equal((await request()).status, 404);
    assertNoOps(fixture);
  });
});

Deno.test("retirement gate accepts only literal true and stays unavailable regardless of OPS configuration", async () => {
  for (const flag of [null, "false", "TRUE", "true "]) {
    await runFixture({ flag }, async (fixture, request) => {
      const response = await request();
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error, "unsupported_action");
      assertNoOps(fixture);
    });
  }
  await runFixture({ flag: null, opsUrl: null, key: null }, async (fixture, request) => {
    const response = await request();
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, "unsupported_action");
    assertNoOps(fixture);
  });
});

Deno.test("unknown runtime or wrong OPS configuration produces no transport or database read", async () => {
  const badRuntimes = [null, "not a URL", OPS_ORIGIN, `${RUNTIMES.dev}.invalid.example`, `${RUNTIMES.dev}/rest/v1`];
  for (const runtimeUrl of badRuntimes) {
    await runFixture({ runtimeUrl }, async (fixture, request) => {
      await assertResult(await request(), 503, unconfirmed(null, "diagnostic_configuration_invalid"));
      assertNoOps(fixture);
    });
  }
  const badDestinations = [
    null,
    "not a URL",
    RUNTIMES.prod,
    OPS_ORIGIN.replace("https:", "http:"),
    `${OPS_ORIGIN}/rest/v1`,
    `${OPS_ORIGIN}?wrong=true`,
    `${OPS_ORIGIN}#wrong`,
    `${OPS_ORIGIN}.invalid.example`,
    OPS_ORIGIN.replace("https://", "https://user:synthetic@"),
  ];
  for (const opsUrl of badDestinations) {
    await runFixture({ runtimeUrl: RUNTIMES.staging, opsUrl }, async (fixture, request) => {
      await assertResult(await request(), 503, unconfirmed("staging", "diagnostic_configuration_invalid"));
      assertNoOps(fixture);
    });
  }
  await runFixture({ key: null }, async (fixture, request) => {
    await assertResult(await request(), 503, unconfirmed("dev", "diagnostic_configuration_invalid"));
    assertNoOps(fixture);
  });
});

Deno.test("HEAD wrapper independently rejects wrong upstream origin and table path", async () => {
  for (const overrideHeadUrl of [`${RUNTIMES.dev}/rest/v1/support_apps`, `${OPS_ORIGIN}/rest/v1/wrong_table`]) {
    await runFixture({ overrideHeadUrl }, async (fixture, request) => {
      await assertResult(await request(), 502, unconfirmed("dev", "ops_privilege_unconfirmed"));
      assert.equal(fixture.reads.length, 1);
      assert.deepEqual(fixture.rpcCalls, []);
      assert.deepEqual(fixture.requests, []);
    });
  }
});

Deno.test("upstream failures, malformed success status and timeouts return the same sanitized result", async () => {
  const fixtures: FixtureOptions[] = [
    { transport: () => Response.json({ message: SENSITIVE, details: MODERN_KEY }, { status: 403 }) },
    { transport: () => new Response(null, { status: 204 }) },
    { overrideResult: { status: "200", error: null, data: SENSITIVE } },
    { overrideResult: { status: 200, error: { message: SENSITIVE } } },
    {
      transport: (req) => {
        assert.ok(req.signal instanceof AbortSignal);
        throw new DOMException(SENSITIVE, "TimeoutError");
      },
    },
  ];
  for (const options of fixtures) {
    await runFixture(options, async (fixture, request) => {
      await assertResult(await request(), 502, unconfirmed("dev", "ops_privilege_unconfirmed"));
      assert.equal(fixture.requests.length, 1);
      assert.deepEqual(fixture.rpcCalls, []);
    });
  }
});

Deno.test("disabling the diagnostic preserves normal preview and detail POST RPCs", async () => {
  await runFixture({ flag: "false" }, async (fixture, request) => {
    for (const action of ["fetch_dlq_purge_preview", "fetch_dlq_purge_events"]) {
      const response = await request({ action, payload: { limit: 5 } });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).action, action);
    }
    assert.deepEqual(fixture.reads, []);
    assert.deepEqual(fixture.rpcCalls, [
      "ops_telemetry_ingest_dlq_summary_for_next_purge",
      "ops_telemetry_ingest_dlq_groups_for_next_purge",
      "ops_telemetry_ingest_dlq_events_for_next_purge",
    ]);
    assert.equal(fixture.requests.length, 3);
    for (const { request: sent, cache } of fixture.requests) {
      assert.equal(sent.method, "POST");
      assert.equal(sent.redirect, "follow");
      assert.equal(cache, "default");
    }
  });
});
