import assert from "node:assert/strict";
import { handlePasswordHold } from "../transition/password-hold/supabase/functions/set-password/handler.ts";

const endpoint = "https://fixture.invalid/functions/v1/set-password";
const origin = "https://app.fixture.invalid";

Deno.test("password hold accepts browser preflight without caching", () => {
  const response = handlePasswordHold(
    new Request(endpoint, {
      method: "OPTIONS",
      headers: {
        "Origin": origin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization, apikey, content-type",
      },
    }),
  );
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), origin);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

Deno.test("password hold denies POST for any caller without reading the body", async () => {
  for (const authorization of [null, "Bearer fixture-session"]) {
    const headers = new Headers({ "Origin": origin });
    if (authorization) headers.set("Authorization", authorization);
    const request = new Request(endpoint, {
      method: "POST",
      headers,
      body: "fixture-body-that-must-stay-unread",
    });

    const response = handlePasswordHold(request);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      ok: false,
      code: "password_change_paused",
    });
    assert.equal(response.headers.get("retry-after"), "60");
    assert.equal(response.headers.get("access-control-allow-origin"), origin);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(request.bodyUsed, false);
  }
});

Deno.test("password hold rejects other HTTP methods", async () => {
  const response = handlePasswordHold(new Request(endpoint));
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "POST, OPTIONS");
  assert.deepEqual(await response.json(), {
    ok: false,
    code: "method_not_allowed",
  });
});
