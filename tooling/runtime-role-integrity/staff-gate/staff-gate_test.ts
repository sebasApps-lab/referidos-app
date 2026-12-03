import assert from "node:assert/strict";
import { createStaffGate, RUNTIME_REFS, type StaffRole } from "./staff-gate.ts";

const RUNTIME = "https://" + RUNTIME_REFS.dev + ".supabase.co";
const OTHER_RUNTIME = "https://" + RUNTIME_REFS.staging + ".supabase.co";
const KEY = "sb_publishable_staff_gate_fixture";
const ID = "128d6387-a169-4a08-88d4-f63b2636279a";
const OTHER_ID = "1b8c525d-d3ed-49eb-8808-236a3ac99c2e";
const SESSION_ID = "cb3356fb-1a80-4f98-842a-6faafe21f46b";
const OTHER_SESSION_ID = "62eb7ea1-49c5-4ce8-ac34-194eb7a85e23";
const TENANT_ID = "e954c674-c199-40e0-8470-5b83bce708c5";
const PROFILE_ID = "2e471b31-440c-48b7-9be3-a6543b7373d7";
const NOW = Date.UTC(2026, 11, 3, 17);
const AUTH = "/auth/v1/user";
const SESSION = "/rest/v1/rpc/is_current_session_valid";
const PROFILE = "/rest/v1/usuarios";
const PROFILE_ROW = {
  id: PROFILE_ID,
  id_auth: ID,
  tenant_id: TENANT_ID,
  role: "soporte",
  account_status: "active",
  must_change_password: false,
};

function segment(value: object): string {
  return btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_")
    .replace(/=+$/, "");
}

function fixtureBearer(overrides: Record<string, unknown> = {}): string {
  // This is a synthetic transport fixture. Auth responses, including
  // validation of the bearer, are provided by the injected fetcher.
  return [
    segment({ alg: "ES256", typ: "JWT" }),
    segment({
      iss: RUNTIME + "/auth/v1",
      aud: "authenticated",
      role: "authenticated",
      is_anonymous: false,
      sub: ID,
      session_id: SESSION_ID,
      exp: NOW / 1000 + 120,
      user_metadata: { role: "admin", must_change_password: false },
      ...overrides,
    }),
    "synthetic_signature",
  ].join(".");
}

function fixture(options: {
  bearer?: string;
  profile?: unknown;
  identity?: unknown;
  runtimeUrl?: string;
  key?: string;
  scope?: { userId: string; sessionId: string; revoked: boolean }[];
  override?: (path: string) => Response | undefined;
} = {}) {
  const bearer = options.bearer ?? fixtureBearer();
  const calls: string[] = [];
  let profile: unknown = options.profile === undefined
    ? [PROFILE_ROW]
    : options.profile;
  let clock = NOW;
  const authorize = createStaffGate(
    {
      runtimeUrl: options.runtimeUrl ?? RUNTIME,
      publicKey: options.key ?? KEY,
    },
    {
      now: () => clock,
      fetcher: (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        calls.push(url.pathname);
        assert.equal(url.origin, RUNTIME);
        assert.equal(request.method, "GET");
        assert.equal(request.headers.get("authorization"), "Bearer " + bearer);
        assert.equal(request.headers.get("apikey"), options.key ?? KEY);
        assert.equal(request.body, null);
        assert.equal(request.redirect, "error");
        assert.equal(
          init && "cache" in init ? init.cache : undefined,
          "no-store",
        );
        assert.ok(
          init && "signal" in init && init.signal instanceof AbortSignal,
        );

        const response = options.override?.(url.pathname);
        if (response) return Promise.resolve(response);
        if (url.pathname === AUTH) {
          return Promise.resolve(Response.json(
            options.identity ?? {
              id: ID,
              is_anonymous: false,
              user_metadata: { role: "admin" },
            },
          ));
        }
        if (url.pathname === SESSION) {
          const encodedClaims = bearer.split(".")[1].replaceAll("-", "+")
            .replaceAll("_", "/");
          const claims = JSON.parse(atob(encodedClaims));
          const sessions = options.scope ??
            [{ userId: ID, sessionId: SESSION_ID, revoked: false }];
          assert.equal(url.search, "");
          return Promise.resolve(
            Response.json(
              sessions.some((session) =>
                session.userId === claims.sub &&
                session.sessionId === claims.session_id && !session.revoked
              ),
            ),
          );
        }
        if (url.pathname === PROFILE) {
          assert.deepEqual(Object.fromEntries(url.searchParams), {
            select:
              "id,id_auth,tenant_id,role,account_status,must_change_password",
            id_auth: "eq." + ID,
            limit: "2",
          });
          return Promise.resolve(Response.json(profile));
        }
        throw new Error("unexpected synthetic request");
      },
    },
  );
  return {
    calls,
    updateProfile(value: unknown) {
      profile = value;
    },
    updateClock(value: number) {
      clock = value;
    },
    run(roles: StaffRole[] = ["soporte"], authorization = "Bearer " + bearer) {
      return authorize(
        new Request("https://fixture.invalid/function", {
          method: "POST",
          headers: {
            ...(authorization ? { Authorization: authorization } : {}),
            apikey: "sb_publishable_untrusted_fixture",
          },
        }),
        roles,
      );
    },
  };
}

Deno.test("Valid staff reaches a fresh own profile using only the configured public key", async () => {
  for (const role of ["admin", "soporte", "dev", "empleado"] as const) {
    const scenario = fixture({ profile: [{ ...PROFILE_ROW, role }] });
    const result = await scenario.run([role]);
    assert.deepEqual(result, {
      ok: true,
      user: { id: ID },
      profile: { ...PROFILE_ROW, role },
    });
    assert.deepEqual(scenario.calls, [AUTH, SESSION, PROFILE]);
  }
});

Deno.test("Missing, expired, foreign, malformed, anonymous or service credentials stop before upstream", async () => {
  const absent = fixture();
  assert.deepEqual(await absent.run(["admin"], ""), {
    ok: false,
    status: 401,
    error: "missing_token",
  });
  assert.deepEqual(absent.calls, []);
  for (
    const bearer of [
      KEY,
      "sb_secret_synthetic_only",
      fixtureBearer({ iss: OTHER_RUNTIME + "/auth/v1" }),
      fixtureBearer({ exp: NOW / 1000 }),
      fixtureBearer({ session_id: null }),
      fixtureBearer({ is_anonymous: true }),
      fixtureBearer({ role: "service_role" }),
      fixtureBearer({ aud: "anon" }),
    ]
  ) {
    const scenario = fixture({ bearer });
    assert.deepEqual(await scenario.run(), {
      ok: false,
      status: 401,
      error: "unauthorized",
    });
    assert.deepEqual(scenario.calls, []);
  }
});

Deno.test("Malformed destination or privileged project key never sends a request", async () => {
  const legacy = [
    segment({ alg: "HS256" }),
    segment({ role: "anon", ref: RUNTIME_REFS.dev }),
    "fixture",
  ].join(
    ".",
  );
  const validLegacy = fixture({ key: legacy });
  assert.equal((await validLegacy.run()).ok, true);
  for (
    const config of [
      { runtimeUrl: RUNTIME + "/untrusted" },
      { runtimeUrl: "https://fixture.invalid" },
      { key: "sb_secret_synthetic_only" },
      {
        key: legacy.replace(
          segment({ role: "anon", ref: RUNTIME_REFS.dev }),
          segment({
            role: "anon",
            ref: RUNTIME_REFS.staging,
          }),
        ),
      },
    ]
  ) {
    const scenario = fixture(config);
    assert.deepEqual(await scenario.run(), {
      ok: false,
      status: 503,
      error: "authorization_unavailable",
    });
    assert.deepEqual(scenario.calls, []);
  }
});

Deno.test("Auth denial and identity mismatch stop before session validation", async () => {
  for (
    const scenario of [
      fixture({ identity: { id: OTHER_ID } }),
      fixture({ identity: { id: ID, is_anonymous: true } }),
      fixture({
        override: () => new Response("private fixture", { status: 401 }),
      }),
    ]
  ) {
    assert.deepEqual(await scenario.run(), {
      ok: false,
      status: 401,
      error: "unauthorized",
    });
    assert.deepEqual(scenario.calls, [AUTH]);
  }
});

Deno.test("Session belonging to the same user on another device or to another user cannot authorize", async () => {
  for (
    const scope of [
      [],
      [{ userId: ID, sessionId: OTHER_SESSION_ID, revoked: false }],
      [{ userId: OTHER_ID, sessionId: SESSION_ID, revoked: false }],
      [{ userId: ID, sessionId: SESSION_ID, revoked: true }],
    ]
  ) {
    const scenario = fixture({ scope });
    assert.deepEqual(await scenario.run(), {
      ok: false,
      status: 401,
      error: "session_inactive",
    });
    assert.deepEqual(scenario.calls, [AUTH, SESSION]);
  }
});

Deno.test("Required rotation cannot be cleared by metadata or an earlier successful authorization", async () => {
  const scenario = fixture();
  assert.equal((await scenario.run()).ok, true);
  scenario.updateProfile([{ ...PROFILE_ROW, must_change_password: true }]);
  assert.deepEqual(await scenario.run(), {
    ok: false,
    status: 403,
    error: "password_change_required",
  });
  scenario.updateProfile([{ ...PROFILE_ROW, must_change_password: null }]);
  assert.deepEqual(await scenario.run(), {
    ok: false,
    status: 503,
    error: "authorization_unavailable",
  });
  assert.deepEqual(scenario.calls, [
    AUTH,
    SESSION,
    PROFILE,
    AUTH,
    SESSION,
    PROFILE,
    AUTH,
    SESSION,
    PROFILE,
  ]);
});

Deno.test("Role, account status, subject and profile cardinality are authoritative", async () => {
  const cases = [
    {
      rows: [{ ...PROFILE_ROW, role: "dev" }],
      status: 403,
      error: "forbidden",
    },
    {
      rows: [{ ...PROFILE_ROW, role: "empleado" }],
      status: 403,
      error: "forbidden",
    },
    {
      rows: [{ ...PROFILE_ROW, account_status: "blocked" }],
      status: 403,
      error: "forbidden",
    },
    { rows: [], status: 404, error: "profile_not_found" },
    {
      rows: [PROFILE_ROW, PROFILE_ROW],
      status: 503,
      error: "authorization_unavailable",
    },
    {
      rows: [{ ...PROFILE_ROW, id_auth: OTHER_ID }],
      status: 503,
      error: "authorization_unavailable",
    },
  ];
  for (const { rows, status, error } of cases) {
    const scenario = fixture({ profile: rows });
    assert.deepEqual(await scenario.run(["soporte"]), {
      ok: false,
      status,
      error,
    });
    assert.deepEqual(scenario.calls, [AUTH, SESSION, PROFILE]);
  }
});

Deno.test("Unexpected responses remain opaque and cannot authorize", async () => {
  for (
    const [path, response, expected] of [
      [AUTH, new Response("private fixture", { status: 502 }), [AUTH]],
      [SESSION, Response.json({ active: true }), [AUTH, SESSION]],
      [
        PROFILE,
        new Response("private fixture", {
          status: 302,
          headers: { Location: "https://fixture.invalid" },
        }),
        [AUTH, SESSION, PROFILE],
      ],
    ] as const
  ) {
    const scenario = fixture({
      override: (target) => target === path ? response : undefined,
    });
    assert.deepEqual(await scenario.run(), {
      ok: false,
      status: 503,
      error: "authorization_unavailable",
    });
    assert.deepEqual(scenario.calls, expected);
  }
});
