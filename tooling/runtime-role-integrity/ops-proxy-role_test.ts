import assert from "node:assert/strict";
import { createHandler } from "./tests/fixtures/ops-proxy/handler.ts";

const STAGING = "https://iegjfeaadayfvqockwov.supabase.co";
const OPS = "https://ymhaveuksdzlfuecvkmx.supabase.co";
const PROXY = STAGING + "/functions/v1/ops-telemetry-admin-proxy";
const PUBLIC_KEY = "sb_publishable_role_integrity_fixture";
const OPS_KEY = "sb_secret_role_integrity_fixture";
const USER_ID = "44f3fb66-193a-44d8-85c9-70cbe6828ec2";
const SESSION_ID = "01403d00-4873-4c09-9b98-51fcc9f675dc";
const KEY_ID = "synthetic-role-integrity";
const NOW = Date.UTC(2026, 11, 2, 17);
const JWKS = "/auth/v1/.well-known/jwks.json";
const AUTH = "/auth/v1/user";
const SESSION = "/rest/v1/rpc/is_current_session_valid";
const PROFILE = "/rest/v1/usuarios";
const PROBE = "/rest/v1/support_apps";
const DIAGNOSTIC = "diagnose_ops_service_role";
const ACTIONS = [
  "fetch_dlq_purge_preview",
  "fetch_dlq_purge_events",
  DIAGNOSTIC,
];

const signingKeys = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"],
);
const jwk = {
  ...await crypto.subtle.exportKey("jwk", signingKeys.publicKey),
  alg: "ES256",
  kid: KEY_ID,
  use: "sig",
};
const encoder = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(
    /\//g,
    "_",
  ).replace(/=+$/, "");
}

async function makeToken(): Promise<string> {
  const jwtHeader = { alg: "ES256", typ: "JWT", kid: KEY_ID };
  const claims = {
    iss: STAGING + "/auth/v1",
    aud: "authenticated",
    role: "authenticated",
    sub: USER_ID,
    session_id: SESSION_ID,
    is_anonymous: false,
    aal: "aal2",
    iat: NOW / 1000 - 10,
    exp: NOW / 1000 + 300,
    user_metadata: { role: "admin" },
  };
  const input = [jwtHeader, claims].map((part) =>
    base64Url(encoder.encode(JSON.stringify(part)))
  ).join(".");
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signingKeys.privateKey,
    encoder.encode(input),
  );
  return input + "." + base64Url(new Uint8Array(signature));
}

const token = await makeToken();

function fixture(initialProfile: unknown) {
  let profile = initialProfile;
  const calls: { origin: string; path: string }[] = [];
  const fetcher: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    calls.push({ origin: url.origin, path: url.pathname });

    if (url.origin === OPS && url.pathname === PROBE) {
      assert.equal(request.method, "HEAD");
      assert.equal(request.headers.get("apikey"), OPS_KEY);
      assert.equal(request.headers.has("authorization"), false);
      return Promise.resolve(new Response(null, { status: 200 }));
    }
    assert.equal(url.origin, STAGING);
    assert.equal(request.method, "GET");
    if (url.pathname === JWKS) {
      assert.equal(request.headers.has("authorization"), false);
      assert.equal(request.headers.has("apikey"), false);
      return Promise.resolve(Response.json({ keys: [jwk] }));
    }
    assert.equal(request.headers.get("authorization"), "Bearer " + token);
    assert.equal(request.headers.get("apikey"), PUBLIC_KEY);
    switch (url.pathname) {
      case AUTH:
        return Promise.resolve(Response.json({
          id: USER_ID,
          is_anonymous: false,
          user_metadata: { role: "admin" },
          app_metadata: { role: "admin" },
          factors: [{ status: "verified" }],
        }));
      case SESSION:
        return Promise.resolve(Response.json(true));
      case PROFILE:
        assert.equal(url.searchParams.get("id_auth"), "eq." + USER_ID);
        return Promise.resolve(Response.json(profile));
      default:
        throw new Error("Unexpected call in synthetic transport");
    }
  };
  const handler = createHandler({
    runtimeUrl: STAGING,
    runtimePublicKey: PUBLIC_KEY,
    opsUrl: OPS,
    opsKey: OPS_KEY,
    diagnosticEnabled: true,
  }, { fetcher, now: () => NOW });
  return {
    calls,
    setProfile(profileRows: unknown) {
      profile = profileRows;
    },
    send(action: string) {
      return handler(
        new Request(PROXY, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ action }),
        }),
      );
    },
  };
}

function assertNoOps(
  calls: { origin: string; path: string }[],
  expected: string[],
) {
  assert.ok(calls.every(({ origin }) => origin === STAGING));
  assert.deepEqual(calls.map(({ path }) => path), expected);
}

Deno.test("Ops actions require the current exact admin profile even with role hints in session metadata", async () => {
  for (
    const role of [
      "cliente",
      "negocio",
      "soporte",
      "dev",
      "empleado",
      "Admin",
      "admin ",
      null,
    ]
  ) {
    const test = fixture([{ role }]);
    for (const [index, action] of ACTIONS.entries()) {
      const start = test.calls.length;
      const response = await test.send(action);
      assert.equal(response.status, 403, action + " role=" + role);
      assert.deepEqual(await response.json(), {
        ok: false,
        error: "forbidden",
      });
      assertNoOps(
        test.calls.slice(start),
        index === 0 ? [JWKS, AUTH, SESSION, PROFILE] : [AUTH, SESSION, PROFILE],
      );
    }
  }
});

Deno.test("Missing and malformed profile results cannot authorize any Ops action", async () => {
  for (
    const { profile, status, error } of [
      { profile: [], status: 404, error: "profile_not_found" },
      { profile: [{}], status: 403, error: "forbidden" },
      { profile: null, status: 503, error: "authorization_unavailable" },
      {
        profile: [{ role: "admin" }, { role: "cliente" }],
        status: 503,
        error: "authorization_unavailable",
      },
    ]
  ) {
    const test = fixture(profile);
    for (const [index, action] of ACTIONS.entries()) {
      const start = test.calls.length;
      const response = await test.send(action);
      assert.equal(response.status, status, action);
      assert.deepEqual(await response.json(), { ok: false, error });
      assertNoOps(
        test.calls.slice(start),
        index === 0 ? [JWKS, AUTH, SESSION, PROFILE] : [AUTH, SESSION, PROFILE],
      );
    }
  }
});

Deno.test("Requests recheck the current profile after an admin role is withdrawn", async () => {
  const test = fixture([{ role: "admin" }]);
  const before = await test.send(DIAGNOSTIC);
  assert.equal(before.status, 200);
  assert.deepEqual(await before.json(), {
    environment: "staging",
    ok: true,
    service_role_confirmed: true,
  });
  assertNoOps(test.calls.slice(0, -1), [JWKS, AUTH, SESSION, PROFILE]);
  assert.deepEqual(test.calls.at(-1), { origin: OPS, path: PROBE });

  test.setProfile([{ role: "soporte" }]);
  for (const action of ACTIONS) {
    const start = test.calls.length;
    const response = await test.send(action);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { ok: false, error: "forbidden" });
    assertNoOps(test.calls.slice(start), [AUTH, SESSION, PROFILE]);
  }
});
