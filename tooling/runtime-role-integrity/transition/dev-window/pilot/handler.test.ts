import assert from "node:assert/strict";
import { createPilotHandler } from "./handler.ts";

const url = "https://fixture.invalid/functions/v1/runtime-role-drain-pilot";
const post = (mode: string) =>
  new Request(url, { method: "POST", headers: { "x-pilot-mode": mode } });
const quiet = { report: () => {} };

Deno.test("only explicit pilot operations reach the handler", async () => {
  const pilot = createPilotHandler("v1", quiet);
  const cors = pilot(new Request(url, { method: "OPTIONS" }));
  assert.equal(cors.status, 204);
  assert.match(
    cors.headers.get("access-control-allow-headers")!,
    /x-pilot-mode/,
  );
  assert.equal(pilot(new Request(url)).status, 405);
  assert.deepEqual(await pilot(post("unexpected")).json(), {
    code: "invalid_pilot_mode",
  });
});

Deno.test("both variants identify fresh probes and the replacement closes held requests", async () => {
  const first = createPilotHandler("v1", quiet)(post("probe"));
  const second = createPilotHandler("v2", quiet)(post("probe"));
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.match(second.headers.get("cache-control")!, /no-store/);
  const v1 = await first.json();
  const v2 = await second.json();
  assert.equal(v1.revision, "v1");
  assert.equal(v2.revision, "v2");
  assert.notEqual(v1.id, v2.id);
  const held = createPilotHandler("v2", quiet)(post("hold"));
  assert.equal(held.status, 409);
  assert.deepEqual(await held.json(), { revision: "v2", code: "hold_closed" });
});

Deno.test("a held request first yields admission and finishes under the same revision and id", async () => {
  const markers: string[] = [];
  const pilot = createPilotHandler("v1", {
    holdMs: 15,
    report: (m) => markers.push(m.event),
  });
  const response = pilot(post("hold"));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type")!, /^text\/event-stream/);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const admitted = JSON.parse(
    decoder.decode((await reader.read()).value).slice(6),
  );
  assert.deepEqual(markers, ["admitted"]);
  assert.equal(admitted.revision, "v1");
  assert.equal(admitted.event, "admitted");
  const completed = JSON.parse(
    decoder.decode((await reader.read()).value).slice(6),
  );
  assert.equal(completed.id, admitted.id);
  assert.equal(completed.revision, admitted.revision);
  assert.equal(completed.event, "completed");
  assert.equal((await reader.read()).done, true);
});

Deno.test("cancelling a held stream clears the timer and records cancellation", async () => {
  const markers: string[] = [];
  const response = createPilotHandler("v1", {
    report: (m) => markers.push(m.event),
  })(post("hold"));
  const reader = response.body!.getReader();
  await reader.read();
  await reader.cancel();
  assert.deepEqual(markers, ["admitted", "cancelled"]);
});
