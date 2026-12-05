import assert from "node:assert/strict";
import { createDevPilotObserver } from "./observe.mjs";

const origin = "https://btvrtxdizqsqrzdsgvsj.supabase.co";
const base = {
  revision: "v1",
  id: "10000000-0000-4000-8000-000000000001",
  at: "2026-12-05T00:00:00.000Z",
};

Deno.test("the observer binds to DEV and only sends the appropriate pilot operation", async () => {
  assert.throws(
    () => createDevPilotObserver({ supabaseUrl: "https://fixture.invalid" }),
    /DEV/,
  );
  const client = {
    supabaseUrl: origin,
    functions: {
      invoke(slug, options) {
        assert.equal(slug, "runtime-role-drain-pilot");
        assert.equal(options.method, "POST");
        assert.deepEqual(options.headers, { "x-pilot-mode": "probe" });
        return Promise.resolve({
          data: { ...base, event: "probe", revision: "v2" },
          response: new Response(null, {
            headers: { "sb-request-id": "fixture" },
          }),
        });
      },
    },
  };
  const result = await createDevPilotObserver(client).probe();
  assert.equal(result.revision, "v2");
  assert.equal(result.requestId, "fixture");
});

Deno.test("the observer handles split frames and reports an unobserved completion", async () => {
  function clientFor(finish) {
    const encode = new TextEncoder();
    const admitted = `data: ${
      JSON.stringify({ ...base, event: "admitted" })
    }\n\n`;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encode.encode(admitted.slice(0, 13)));
        controller.enqueue(encode.encode(admitted.slice(13)));
        if (finish) {
          controller.enqueue(encode.encode(
            `data: ${JSON.stringify({ ...base, event: "completed" })}\n\n`,
          ));
        }
        controller.close();
      },
    });
    const response = new Response(stream, {
      headers: { "Content-Type": "text/event-stream" },
    });
    return {
      supabaseUrl: origin,
      functions: {
        invoke: () => Promise.resolve({ data: response, response }),
      },
    };
  }
  const observed = await createDevPilotObserver(clientFor(true)).hold();
  assert.equal(observed.admitted.id, base.id);
  assert.equal((await observed.finished).outcome, "completed");
  const interrupted = await createDevPilotObserver(clientFor(false)).hold();
  assert.deepEqual(await interrupted.finished, {
    outcome: "completion_unobserved",
    id: base.id,
  });
});
