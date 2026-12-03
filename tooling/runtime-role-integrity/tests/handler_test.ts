import assert from "node:assert/strict";
import { createHandler } from "./fixtures/ops-proxy/handler.ts";

const STAGING_SITE = "https://referidosapp-staging.netlify.app";
const STAGING = "https://iegjfeaadayfvqockwov.supabase.co";
const OPS = "https://ymhaveuksdzlfuecvkmx.supabase.co";
const PROXY = `${STAGING}/functions/v1/ops-telemetry-admin-proxy`;
const PUBLIC_KEY = "sb_publishable_offline_fixture_only";
const OPS_KEY = "sb_secret_offline_fixture_only";
const NOW = Date.UTC(2026, 11, 1, 17);
const NOW_SECONDS = NOW / 1000;
const USER_ID = "44f3fb66-193a-44d8-85c9-70cbe6828ec2";
const OTHER_USER_ID = "790ec435-0448-4bad-91b0-e803aaf9cc44";
const SESSION_ID = "01403d00-4873-4c09-9b98-51fcc9f675dc";
const OTHER_SESSION_ID = "8773bbe6-de56-4e90-8a5c-854bf4f37f28";
const KEY_ID = "local-es256-fixture";
const PREVIEW = "fetch_dlq_purge_preview";
const DETAIL = "fetch_dlq_purge_events";
const DIAGNOSTIC = "diagnose_ops_service_role";
const JWKS = "/auth/v1/.well-known/jwks.json";
const AUTH = "/auth/v1/user";
const SESSION = "/rest/v1/rpc/is_current_session_valid";
const PROFILE = "/rest/v1/usuarios";
const SUMMARY = "/rest/v1/rpc/ops_telemetry_ingest_dlq_summary_for_next_purge";
const GROUPS = "/rest/v1/rpc/ops_telemetry_ingest_dlq_groups_for_next_purge";
const EVENTS = "/rest/v1/rpc/ops_telemetry_ingest_dlq_events_for_next_purge";
const SUPPORT = "/rest/v1/support_apps";
const AUTHORIZATION_STEPS = [JWKS, AUTH, SESSION, PROFILE];
const PRIVATE_MARKER = "fixture-upstream-content-must-stay-private";

const encoder = new TextEncoder();
const signingKeys = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"],
);
const unrelatedKeys = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  false,
  ["sign", "verify"],
);
const jwk = {
  ...await crypto.subtle.exportKey("jwk", signingKeys.publicKey),
  kid: KEY_ID,
  alg: "ES256",
  use: "sig",
};

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(
    /\//g,
    "_",
  ).replace(/=+$/, "");
}

function encodeJson(value: object): string {
  return base64url(encoder.encode(JSON.stringify(value)));
}

async function makeToken(
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
  signingKey = signingKeys.privateKey,
): Promise<string> {
  const signingInput = `${
    encodeJson({ alg: "ES256", typ: "JWT", kid: KEY_ID, ...header })
  }.${
    encodeJson({
      sub: USER_ID,
      session_id: SESSION_ID,
      iss: `${STAGING}/auth/v1`,
      aud: "authenticated",
      role: "authenticated",
      is_anonymous: false,
      aal: "aal1",
      exp: NOW_SECONDS + 300,
      nbf: NOW_SECONDS - 10,
      iat: NOW_SECONDS - 5,
      ...claims,
    })
  }`;
  if (header.alg === "none") return `${signingInput}.`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signingKey,
    encoder.encode(signingInput),
  );
  return `${signingInput}.${base64url(new Uint8Array(signature))}`;
}

const goodToken = await makeToken();

type Config = Parameters<typeof createHandler>[0];
type SessionRow = {
  userId: string;
  sessionId: string;
  revokedAt: string | null;
};
const ACTIVE_SESSION: SessionRow = {
  userId: USER_ID,
  sessionId: SESSION_ID,
  revokedAt: null,
};

function sessionMatches(request: Request, rows: SessionRow[]): boolean {
  const encodedPayload = request.headers.get("Authorization")?.split(".")[1];
  assert.ok(
    encodedPayload,
    "The read-only session RPC must receive the original user JWT",
  );
  const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(
    atob(encodedPayload.replace(/-/g, "+").replace(/_/g, "/")),
    (char) => char.charCodeAt(0),
  )));
  return rows.some((row) =>
    row.userId === payload.sub &&
    row.sessionId === payload.session_id && row.revokedAt === null
  );
}

type FixtureOptions = {
  config?: Partial<Config>;
  authStatus?: number;
  authUser?: Record<string, unknown>;
  authThrows?: boolean;
  jwksStatus?: number;
  sessionStatus?: number;
  sessionBody?: unknown;
  sessionRows?: SessionRow[];
  profile?: { role: string }[];
  profileStatus?: number;
  expireAfterProfile?: boolean;
  opsStatus?: number;
  opsRedirect?: boolean;
};

function makeFixture(options: FixtureOptions = {}) {
  const config: Config = {
    runtimeUrl: STAGING,
    runtimePublicKey: PUBLIC_KEY,
    opsUrl: OPS,
    opsKey: OPS_KEY,
    diagnosticEnabled: true,
    ...options.config,
  };
  const calls: Request[] = [];
  const callCacheModes: unknown[] = [];
  let clock = NOW;
  const fetcher: typeof fetch = (input, init) => {
    const incoming = new Request(input, init);
    calls.push(incoming);
    callCacheModes.push(init && "cache" in init ? init.cache : undefined);
    const url = new URL(incoming.url);
    const { pathname } = url;
    if (url.origin === STAGING) {
      switch (pathname) {
        case JWKS:
          return Promise.resolve(
            Response.json({ keys: [jwk] }, {
              status: options.jwksStatus ?? 200,
            }),
          );
        case AUTH:
          if (options.authThrows) {
            return Promise.reject(new TypeError(PRIVATE_MARKER));
          }
          return Promise.resolve(Response.json(
            options.authUser ?? {
              id: USER_ID,
              is_anonymous: false,
            },
            { status: options.authStatus ?? 200 },
          ));
        case SESSION:
          return Promise.resolve(
            Response.json(
              options.sessionBody ??
                sessionMatches(
                  incoming,
                  options.sessionRows ?? [ACTIVE_SESSION],
                ),
              {
                status: options.sessionStatus ?? 200,
              },
            ),
          );
        case PROFILE:
          if (options.expireAfterProfile) clock = NOW + 300_000;
          return Promise.resolve(
            Response.json(options.profile ?? [{ role: "admin" }], {
              status: options.profileStatus ?? 200,
            }),
          );
        default:
          assert.fail("Unexpected STAGING path in offline fixture");
      }
    }
    assert.equal(
      url.origin,
      OPS,
      "Fixture transport only permits exact synthetic upstreams",
    );
    if (options.opsRedirect) {
      return Promise.resolve(
        new Response(null, {
          status: 307,
          headers: { Location: "https://invalid.example/" },
        }),
      );
    }
    if (
      options.opsStatus !== undefined && options.opsStatus !== 200 &&
      options.opsStatus !== 206
    ) {
      return Promise.resolve(
        Response.json({ message: PRIVATE_MARKER, key: OPS_KEY }, {
          status: options.opsStatus,
        }),
      );
    }
    switch (pathname) {
      case SUMMARY:
        return Promise.resolve(Response.json([{ total_events: 1 }]));
      case GROUPS:
        return Promise.resolve(Response.json([{ group_key: "fixture" }]));
      case EVENTS:
        return Promise.resolve(Response.json([{
          total_count: 1,
          next_purge_at: "2026-12-04T01:00:00Z",
          group_key: "fixture",
        }]));
      case SUPPORT:
        return Promise.resolve(
          new Response(null, { status: options.opsStatus ?? 200 }),
        );
      default:
        assert.fail("Unexpected OPS path in offline fixture");
    }
  };
  const handler = createHandler(config, { fetcher, now: () => clock });
  function send({
    authorization = `Bearer ${goodToken}`,
    action = DIAGNOSTIC,
    payload,
    method = "POST",
    origin = STAGING_SITE,
  }: {
    authorization?: string | null;
    action?: string;
    payload?: Record<string, unknown>;
    method?: string;
    origin?: string;
  } = {}) {
    const headers = new Headers({
      "Content-Type": "application/json",
      apikey: PUBLIC_KEY,
      origin,
    });
    if (authorization !== null) headers.set("Authorization", authorization);
    return handler(
      new Request(PROXY, {
        method,
        headers,
        body: method === "POST"
          ? JSON.stringify({ action, payload })
          : undefined,
      }),
    );
  }
  return {
    calls,
    callCacheModes,
    send,
    advanceTime: (ms: number) => {
      clock += ms;
    },
  };
}

type Fixture = ReturnType<typeof makeFixture>;

function assertSteps(fixture: Fixture, expected: string[]) {
  assert.deepEqual(
    fixture.calls.map((req) => new URL(req.url).pathname),
    expected,
  );
  for (const req of fixture.calls) {
    assert.equal(
      req.redirect,
      "error",
      "No credentials follow an upstream redirect",
    );
  }
  assert.deepEqual(fixture.callCacheModes, expected.map(() => "no-store"));
}

async function responseJson(response: Response, expected: number) {
  assert.equal(response.status, expected);
  const raw = await response.text();
  assert.ok(!raw.includes(PRIVATE_MARKER));
  assert.ok(!raw.includes(OPS_KEY));
  assert.ok(!raw.includes(PUBLIC_KEY));
  assert.ok(!raw.includes(goodToken));
  return JSON.parse(raw);
}

Deno.test("anonymous, public-key-only, and malformed Bearer requests reach no upstream", async () => {
  for (
    const authorization of [
      null,
      "",
      "Bearer",
      "Bearer not.a.token",
      PUBLIC_KEY,
      `Bearer ${PUBLIC_KEY}`,
      goodToken,
    ]
  ) {
    for (const action of [PREVIEW, DETAIL, DIAGNOSTIC]) {
      const fixture = makeFixture();
      await responseJson(await fixture.send({ authorization, action }), 401);
      assertSteps(fixture, []);
    }
  }
});

Deno.test("unsigned or claim-incompatible JWTs are rejected before Auth, profiles, or OPS", async () => {
  const cases = [
    { claims: {}, header: { alg: "none" } },
    { claims: { exp: NOW_SECONDS } },
    { claims: { nbf: NOW_SECONDS + 60 } },
    { claims: { iat: NOW_SECONDS + 60 } },
    { claims: { iss: "https://btvrtxdizqsqrzdsgvsj.supabase.co/auth/v1" } },
    { claims: { aud: "anon" } },
    { claims: { role: "service_role" } },
    { claims: { is_anonymous: true } },
    { claims: { session_id: undefined } },
    { claims: { session_id: "not-a-session-id" } },
    { claims: { sub: "not-an-auth-uuid" } },
  ];
  for (const { claims, header } of cases) {
    const fixture = makeFixture();
    const jwt = await makeToken(claims, header);
    await responseJson(
      await fixture.send({ authorization: `Bearer ${jwt}` }),
      401,
    );
    assert.ok(fixture.calls.length <= 1);
    if (fixture.calls.length) assertSteps(fixture, [JWKS]);
  }
});

Deno.test("bad signatures and unknown signing keys stop at JWKS", async () => {
  const [header, payload, signature] = goodToken.split(".");
  const originalClaims = JSON.parse(
    atob(payload.replace(/-/g, "+").replace(/_/g, "/")),
  );
  const alteredClaims = encodeJson({ ...originalClaims, aal: "aal2" });
  for (
    const jwt of [
      await makeToken({}, {}, unrelatedKeys.privateKey),
      await makeToken({}, { kid: "unknown-key" }),
      [header, alteredClaims, signature].join("."),
    ]
  ) {
    const fixture = makeFixture();
    await responseJson(
      await fixture.send({ authorization: `Bearer ${jwt}` }),
      401,
    );
    assertSteps(fixture, [JWKS]);
  }
});

Deno.test("Auth must accept the bearer and return the matching non-anonymous identity", async () => {
  for (
    const options of [
      { authStatus: 401 },
      { authUser: { id: OTHER_USER_ID, is_anonymous: false } },
      { authUser: { id: USER_ID, is_anonymous: true } },
    ]
  ) {
    const fixture = makeFixture(options);
    await responseJson(await fixture.send(), 401);
    assertSteps(fixture, [JWKS, AUTH]);
  }
});

Deno.test("required MFA is enforced before checking the registered session", async () => {
  const authUser = {
    id: USER_ID,
    is_anonymous: false,
    factors: [{ status: "verified", factor_type: "totp" }],
  };
  const insufficient = makeFixture({ authUser });
  await responseJson(await insufficient.send(), 401);
  assertSteps(insufficient, [JWKS, AUTH]);

  const jwt = await makeToken({ aal: "aal2" });
  const verified = makeFixture({ authUser });
  await responseJson(
    await verified.send({ authorization: `Bearer ${jwt}` }),
    200,
  );
  assertSteps(verified, [...AUTHORIZATION_STEPS, SUPPORT]);
});

Deno.test("unregistered, revoked, and mismatched sessions cannot reach profiles, actions, or OPS", async () => {
  const otherSessionToken = await makeToken({ session_id: OTHER_SESSION_ID });
  const scenarios: { jwt: string; rows: SessionRow[] }[] = [
    { jwt: goodToken, rows: [] },
    {
      jwt: goodToken,
      rows: [{ ...ACTIVE_SESSION, revokedAt: new Date(NOW).toISOString() }],
    },
    {
      jwt: otherSessionToken,
      rows: [{
        ...ACTIVE_SESSION,
        sessionId: OTHER_SESSION_ID,
        userId: OTHER_USER_ID,
      }],
    },
  ];
  for (const { jwt, rows } of scenarios) {
    for (const action of [PREVIEW, DETAIL, DIAGNOSTIC]) {
      const fixture = makeFixture({ sessionRows: rows });
      await responseJson(
        await fixture.send({ authorization: `Bearer ${jwt}`, action }),
        401,
      );
      assertSteps(fixture, [JWKS, AUTH, SESSION]);
    }
  }
});

Deno.test("a bearer that expires during authorization cannot reach OPS", async () => {
  const fixture = makeFixture({ expireAfterProfile: true });
  await responseJson(await fixture.send({ action: DETAIL }), 401);
  assertSteps(fixture, AUTHORIZATION_STEPS);
});

Deno.test("JWKS requests share a fresh cache and refresh after its configured lifetime", async () => {
  const fixture = makeFixture();
  const invalid = await makeToken({}, { kid: "unrecognized-fixture-key" });
  const concurrent = await Promise.all([
    fixture.send({ action: "invalid_action" }),
    fixture.send({ action: "invalid_action" }),
    fixture.send({ authorization: `Bearer ${invalid}` }),
  ]);
  assert.deepEqual(concurrent.map((response) => response.status), [
    400,
    400,
    401,
  ]);
  assert.equal(
    fixture.calls.filter((request) => new URL(request.url).pathname === JWKS)
      .length,
    1,
  );
  assert.ok(
    fixture.calls.every((request) => new URL(request.url).origin === STAGING),
  );

  fixture.advanceTime(60_000);
  await responseJson(await fixture.send({ action: "invalid_action" }), 400);
  assert.equal(
    fixture.calls.filter((request) => new URL(request.url).pathname === JWKS)
      .length,
    2,
  );
  assert.ok(
    fixture.calls.every((request) => new URL(request.url).origin === STAGING),
  );
});

Deno.test("JWKS, Auth, or session unavailability fail closed without contacting OPS", async () => {
  const scenarios: [FixtureOptions, string[]][] = [
    [{ jwksStatus: 503 }, [JWKS]],
    [{ authStatus: 503 }, [JWKS, AUTH]],
    [{ authThrows: true }, [JWKS, AUTH]],
    [{ sessionStatus: 503 }, [JWKS, AUTH, SESSION]],
    [{ sessionBody: { message: PRIVATE_MARKER } }, [JWKS, AUTH, SESSION]],
    [{ profileStatus: 503 }, AUTHORIZATION_STEPS],
  ];
  for (const [options, expectedSteps] of scenarios) {
    const fixture = makeFixture(options);
    await responseJson(await fixture.send(), 503);
    assertSteps(fixture, expectedSteps);
  }
});

Deno.test("only the user's matching admin profile can run any OPS action", async () => {
  for (const action of [PREVIEW, DETAIL, DIAGNOSTIC]) {
    const nonAdmin = makeFixture({ profile: [{ role: "cliente" }] });
    const rejected = await responseJson(await nonAdmin.send({ action }), 403);
    assert.equal(rejected.error, "forbidden");
    assertSteps(nonAdmin, AUTHORIZATION_STEPS);

    const absent = makeFixture({ profile: [] });
    await responseJson(await absent.send({ action }), 404);
    assertSteps(absent, AUTHORIZATION_STEPS);
  }
});

Deno.test("all runtime checks use read-only requests scoped to the authenticated STAGING user", async () => {
  const fixture = makeFixture();
  const body = await responseJson(await fixture.send(), 200);
  assert.deepEqual(body, {
    environment: "staging",
    ok: true,
    service_role_confirmed: true,
  });
  assertSteps(fixture, [...AUTHORIZATION_STEPS, SUPPORT]);
  assert.equal(fixture.calls[0].method, "GET");
  assert.equal(fixture.calls[0].headers.has("Authorization"), false);
  assert.equal(fixture.calls[0].headers.has("apikey"), false);
  for (const upstream of fixture.calls.slice(1, 4)) {
    assert.equal(new URL(upstream.url).origin, STAGING);
    assert.equal(upstream.method, "GET");
    assert.equal(upstream.headers.get("Authorization"), `Bearer ${goodToken}`);
    assert.equal(upstream.headers.get("apikey"), PUBLIC_KEY);
    assert.equal(upstream.body, null);
  }
  const profile = new URL(fixture.calls[3].url);
  assert.deepEqual(Object.fromEntries(profile.searchParams), {
    select: "role",
    id_auth: `eq.${USER_ID}`,
    order: "id.desc",
    limit: "1",
  });
  const probe = fixture.calls[4];
  assert.equal(new URL(probe.url).origin, OPS);
  assert.deepEqual(Object.fromEntries(new URL(probe.url).searchParams), {
    select: "id",
    limit: "1",
  });
  assert.equal(probe.method, "HEAD");
  assert.equal(probe.body, null);
  assert.equal(probe.headers.get("apikey"), OPS_KEY);
  assert.equal(probe.headers.has("Authorization"), false);
});

Deno.test("normal preview and detail still read only the named OPS RPCs with bounded payloads", async () => {
  const preview = makeFixture({ config: { diagnosticEnabled: false } });
  const summary = await responseJson(
    await preview.send({ action: PREVIEW, payload: { limit: 10000 } }),
    200,
  );
  assert.deepEqual(summary, {
    ok: true,
    action: PREVIEW,
    data: { summary: { total_events: 1 }, groups: [{ group_key: "fixture" }] },
  });
  assert.deepEqual(
    preview.calls.slice(0, 4).map((req) => new URL(req.url).pathname),
    AUTHORIZATION_STEPS,
  );
  assert.deepEqual(
    preview.calls.slice(4).map((req) => new URL(req.url).pathname).sort(),
    [GROUPS, SUMMARY].sort(),
  );
  const groupsRequest = preview.calls.find((req) =>
    new URL(req.url).pathname === GROUPS
  );
  assert.ok(groupsRequest);
  assert.deepEqual(await groupsRequest.json(), { p_limit: 200 });

  const detail = makeFixture({ config: { diagnosticEnabled: false } });
  const events = await responseJson(
    await detail.send({
      action: DETAIL,
      payload: { groupKey: " fixture ", limit: -5, offset: -9 },
    }),
    200,
  );
  assert.deepEqual(events, {
    ok: true,
    action: DETAIL,
    data: {
      total_count: 1,
      next_purge_at: "2026-12-04T01:00:00Z",
      events: [{ next_purge_at: "2026-12-04T01:00:00Z", group_key: "fixture" }],
    },
  });
  assertSteps(detail, [...AUTHORIZATION_STEPS, EVENTS]);
  assert.deepEqual(await detail.calls[4].json(), {
    p_group_key: "fixture",
    p_limit: 1,
    p_offset: 0,
  });
  for (const upstream of [...preview.calls.slice(4), detail.calls[4]]) {
    assert.equal(upstream.method, "POST");
    assert.equal(upstream.redirect, "error");
    assert.equal(upstream.headers.get("apikey"), OPS_KEY);
    assert.equal(upstream.headers.has("Authorization"), false);
  }
});

Deno.test("unknown actions and disabled diagnostic do not contact OPS", async () => {
  for (const action of [DIAGNOSTIC, "unknown_action"]) {
    const fixture = makeFixture({ config: { diagnosticEnabled: false } });
    const result = await responseJson(await fixture.send({ action }), 400);
    assert.equal(result.error, "unsupported_action");
    assertSteps(fixture, AUTHORIZATION_STEPS);
  }
});

Deno.test("wrong destinations and invalid key classes fail closed", async () => {
  for (
    const config of [
      { runtimeUrl: "https://btvrtxdizqsqrzdsgvsj.supabase.co" },
      { opsUrl: "https://ymhaveuksdzlfuecvkmx.supabase.co.evil.example" },
      { opsUrl: `${OPS}/not-the-ops-root` },
      { runtimePublicKey: OPS_KEY },
    ]
  ) {
    const fixture = makeFixture({ config });
    await responseJson(await fixture.send(), 503);
    assert.ok(
      fixture.calls.every((req) => new URL(req.url).origin === STAGING),
    );
    assert.ok(
      fixture.calls.length === 0 ||
        fixture.calls.length === AUTHORIZATION_STEPS.length,
    );
  }
  const publishableKeyForOps = makeFixture({ config: { opsKey: PUBLIC_KEY } });
  await responseJson(await publishableKeyForOps.send(), 502);
  assertSteps(publishableKeyForOps, AUTHORIZATION_STEPS);
});

Deno.test("OPS errors and redirects are sanitized without forwarding credentials", async () => {
  for (const options of [{ opsStatus: 403 }, { opsRedirect: true }]) {
    for (const [action, path] of [[DETAIL, EVENTS], [DIAGNOSTIC, SUPPORT]]) {
      const fixture = makeFixture(options);
      await responseJson(await fixture.send({ action }), 502);
      assertSteps(fixture, [...AUTHORIZATION_STEPS, path]);
    }
  }
});

Deno.test("OPTIONS and unsupported methods perform no upstream access", async () => {
  const fixture = makeFixture();
  const options = await fixture.send({
    method: "OPTIONS",
    authorization: null,
  });
  assert.equal(options.status, 200);
  assert.equal(
    options.headers.get("Access-Control-Allow-Origin"),
    STAGING_SITE,
  );
  const otherOrigin = await fixture.send({
    method: "OPTIONS",
    authorization: null,
    origin: "https://invalid.example",
  });
  assert.equal(otherOrigin.headers.get("Access-Control-Allow-Origin"), null);
  for (const method of ["GET", "HEAD", "DELETE"]) {
    const response = await fixture.send({ method });
    assert.equal(response.status, 405);
  }
  assertSteps(fixture, []);
});
