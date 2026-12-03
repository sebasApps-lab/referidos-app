import assert from "node:assert/strict";
import { createPasswordHandler } from "../server/set-password/handler.ts";

const userId = "60000000-0000-4000-8000-000000000001";
const origin = "https://fixture.invalid";
const fixturePassword = "Fixture-password-93";
const request = (body: object = { password: fixturePassword }, token = true) =>
  new Request(origin + "/functions/v1/set-password", {
    method: "POST",
    headers: token ? { Authorization: "Bearer fixture-token" } : {},
    body: JSON.stringify(body),
  });

Deno.test("isolated password route changes only the current Auth user and confirms the profile", async () => {
  let profileReads = 0;
  const handler = createPasswordHandler({
    authOrigin: origin,
    publishableKey: "fixture-public-key",
    changePassword: async (upstream) => {
      assert.equal(upstream.url, origin + "/auth/v1/user");
      assert.equal(upstream.method, "PUT");
      assert.equal(upstream.redirect, "error");
      assert.equal(
        upstream.headers.get("authorization"),
        "Bearer fixture-token",
      );
      assert.equal(upstream.headers.get("apikey"), "fixture-public-key");
      assert.deepEqual(await upstream.json(), {
        password: fixturePassword,
      });
      return Response.json({ id: userId });
    },
    readPasswordState: (id) => {
      profileReads += 1;
      assert.equal(id, userId);
      return Promise.resolve({
        has_password: true,
        must_change_password: false,
      });
    },
  });
  const response = await handler(
    request({ password: fixturePassword, id: "not-the-caller" }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(profileReads, 1);
});

Deno.test("invalid, unauthorized and unchanged password never complete rotation", async () => {
  let calls = 0;
  const handler = createPasswordHandler({
    authOrigin: origin,
    publishableKey: "fixture-public-key",
    changePassword: () => {
      calls += 1;
      return Promise.resolve(Response.json(
        { code: "same_password", detail: "private fixture" },
        {
          status: 422,
        },
      ));
    },
    readPasswordState: () => {
      throw new Error("Auth refusal cannot read the profile");
    },
  });
  assert.equal((await handler(request({}, false))).status, 401);
  assert.equal((await handler(request({ password: "" }))).status, 400);
  assert.equal(calls, 0);
  const refused = await handler(request());
  assert.equal(refused.status, 422);
  assert.deepEqual(await refused.json(), {
    ok: false,
    code: "auth_password_change_rejected",
  });
  assert.equal(calls, 1);
});

Deno.test("an unconfirmed profile fails closed and signup without a profile can continue", async () => {
  for (
    const [profile, status] of [
      [{ has_password: true, must_change_password: true }, 503],
      [null, 200],
    ] as const
  ) {
    const handler = createPasswordHandler({
      authOrigin: origin,
      publishableKey: "fixture-public-key",
      changePassword: () => Promise.resolve(Response.json({ id: userId })),
      readPasswordState: () => Promise.resolve(profile),
    });
    assert.equal((await handler(request())).status, status);
  }
});
