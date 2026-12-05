import assert from "node:assert/strict";
import { createPasswordHandler } from "../server/set-password/handler.ts";

const id = "60000000-0000-4000-8000-000000000001";
const version = "60000000-0000-4000-8000-000000000002";
const origin = "https://fixture.invalid";
const password = "Fixture-password-93";

function probe({
  authResult = () => Response.json({ id }),
  lookup = () => Response.json({ id }),
  profileExists = true,
  readError,
  activeSession = true,
  confirm = () => Promise.resolve(true),
}: {
  authResult?: (request: Request) => Response | Promise<Response>;
  lookup?: () => Response;
  profileExists?: boolean;
  readError?: Error;
  activeSession?: boolean;
  confirm?: () => Promise<boolean>;
} = {}) {
  const calls: string[] = [];
  const handler = createPasswordHandler({
    authOrigin: origin,
    publishableKey: "fixture-public-key",
    requestAuth: async (upstream) => {
      assert.equal(upstream.redirect, "error");
      assert.equal(
        upstream.headers.get("authorization"),
        "Bearer fixture-token",
      );
      assert.equal(upstream.headers.get("apikey"), "fixture-public-key");
      if (upstream.url === origin + "/rest/v1/rpc/is_current_session_valid") {
        assert.equal(upstream.method, "GET");
        calls.push("session");
        return Response.json(activeSession);
      }
      calls.push(upstream.method);
      assert.equal(upstream.url, origin + "/auth/v1/user");
      if (upstream.method === "GET") return lookup();
      return await authResult(upstream);
    },
    readRotationVersion: (authId) => {
      calls.push("read");
      assert.equal(authId, id);
      if (readError) return Promise.reject(readError);
      return Promise.resolve(profileExists ? version : null);
    },
    confirmRotation: (authId, generation) => {
      calls.push("confirm");
      assert.equal(authId, id);
      assert.equal(generation, version);
      return confirm();
    },
  });
  const send = (body: object = { password }, token = true) =>
    handler(
      new Request(origin + "/functions/v1/set-password", {
        method: "POST",
        headers: token ? { Authorization: "Bearer fixture-token" } : {},
        body: JSON.stringify(body),
      }),
    );
  return { calls, send };
}

Deno.test("legacy PWA password payload is scoped to the Auth identity", async () => {
  const { calls, send } = probe({
    authResult: async (upstream) => {
      assert.deepEqual(await upstream.json(), { password });
      return Response.json({ id });
    },
  });
  const response = await send({ password, id: "not-the-caller" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(calls, ["GET", "read", "session", "PUT", "confirm"]);
});

Deno.test("temporary credential and nonce are forwarded to Auth without a caller email or role", async () => {
  const { send } = probe({
    authResult: async (upstream) => {
      assert.deepEqual(await upstream.json(), {
        password,
        current_password: "fixture-temporary",
        nonce: "fixture-nonce",
      });
      return Response.json({ id });
    },
  });
  assert.equal(
    (await send({
      password,
      current_password: "fixture-temporary",
      nonce: "fixture-nonce",
      email: "ignored",
      role: "ignored",
    })).status,
    200,
  );
});

Deno.test("Google account accepted by Auth can add a first password before signup creates a profile", async () => {
  const { calls, send } = probe({
    profileExists: false,
    lookup: () => Response.json({ id, app_metadata: { provider: "google" } }),
  });
  assert.equal((await send()).status, 200);
  assert.deepEqual(calls, ["GET", "read", "PUT"]);
});

Deno.test("missing bearer, denied Auth session and anonymous Auth users cannot write", async () => {
  const denied = probe({ lookup: () => new Response(null, { status: 401 }) });
  assert.equal((await denied.send({}, false)).status, 401);
  assert.equal((await denied.send({ password: "" })).status, 400);
  assert.deepEqual(denied.calls, []);
  assert.equal((await denied.send()).status, 401);
  assert.deepEqual(denied.calls, ["GET"]);
  const anonymous = probe({
    lookup: () => Response.json({ id, is_anonymous: true }),
  });
  assert.equal((await anonymous.send()).status, 401);
  assert.deepEqual(anonymous.calls, ["GET"]);
});

Deno.test("same password, missing current credential and reauthentication never confirm rotation", async () => {
  for (
    const code of [
      "same_password",
      "current_password_required",
      "current_password_mismatch",
      "reauthentication_needed",
    ]
  ) {
    const { calls, send } = probe({
      authResult: () =>
        Response.json({ code, detail: "fixture private detail" }, {
          status: 422,
        }),
    });
    const response = await send();
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), { ok: false, code });
    assert.deepEqual(calls, ["GET", "read", "session", "PUT"]);
  }
});

Deno.test("GoTrue numeric status and named error_code preserve the safe password error", async () => {
  const { calls, send } = probe({
    authResult: () =>
      Response.json({
        code: 422,
        error_code: "same_password",
        msg: "fixture detail",
      }, { status: 422 }),
  });
  const response = await send();
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), { ok: false, code: "same_password" });
  assert.deepEqual(calls, ["GET", "read", "session", "PUT"]);
});

Deno.test("lost Auth response and mismatched Auth identity leave rotation pending", async () => {
  for (
    const authResult of [
      () => Promise.reject(new Error("fixture connection lost")),
      () => Response.json({ id: version }),
    ]
  ) {
    const { calls, send } = probe({ authResult });
    const response = await send();
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      ok: false,
      code: "password_change_outcome_unknown",
    });
    assert.deepEqual(calls, ["GET", "read", "session", "PUT"]);
  }
});

Deno.test("lost SQL response retries only confirmation, while a superseded version is denied", async () => {
  let attempts = 0;
  const retry = probe({
    confirm: () =>
      ++attempts === 1
        ? Promise.reject(new Error("fixture SQL response lost"))
        : Promise.resolve(true),
  });
  assert.equal((await retry.send()).status, 200);
  assert.deepEqual(retry.calls, [
    "GET",
    "read",
    "session",
    "PUT",
    "confirm",
    "confirm",
  ]);
  const superseded = probe({ confirm: () => Promise.resolve(false) });
  assert.equal((await superseded.send()).status, 503);
  assert.deepEqual(superseded.calls, [
    "GET",
    "read",
    "session",
    "PUT",
    "confirm",
  ]);
});

Deno.test("a known profile with a revoked or unregistered device cannot change its password through Edge", async () => {
  const { calls, send } = probe({ activeSession: false });
  assert.equal((await send()).status, 403);
  assert.deepEqual(calls, ["GET", "read", "session"]);
});

Deno.test("an unavailable rotation schema is distinct from a missing profile and blocks the Auth write", async () => {
  const { calls, send } = probe({
    readError: new Error(
      "fixture: password_rotation_version column unavailable",
    ),
  });
  const response = await send();
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    ok: false,
    code: "password_profile_state_unavailable",
  });
  assert.deepEqual(calls, ["GET", "read"]);
});
