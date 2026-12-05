type Revision = "v1" | "v2";
type Event = "probe" | "admitted" | "completed" | "cancelled";
type Marker = { revision: Revision; event: Event; id: string; at: string };

export const HOLD_MS = 75_000;

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, x-client-info, content-type, x-pilot-mode",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Expose-Headers":
    "sb-request-id, x-deno-execution-id, x-sb-edge-region",
  "Cache-Control": "no-store, no-transform",
};

export function createPilotHandler(
  revision: Revision,
  {
    holdMs = HOLD_MS,
    report = (marker: Marker) => console.info(JSON.stringify(marker)),
  }: { holdMs?: number; report?: (marker: Marker) => void } = {},
) {
  return (request: Request): Response => {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== "POST") {
      return Response.json({ code: "method_not_allowed" }, {
        status: 405,
        headers: { ...headers, "Allow": "POST, OPTIONS" },
      });
    }
    const mode = request.headers.get("x-pilot-mode");
    if (mode !== "probe" && mode !== "hold") {
      return Response.json({ code: "invalid_pilot_mode" }, {
        status: 400,
        headers,
      });
    }
    if (mode === "hold" && revision === "v2") {
      return Response.json({ revision, code: "hold_closed" }, {
        status: 409,
        headers,
      });
    }

    const id = crypto.randomUUID();
    const mark = (event: Event): Marker => {
      const marker = { revision, event, id, at: new Date().toISOString() };
      report(marker);
      return marker;
    };
    if (mode === "probe") return Response.json(mark("probe"), { headers });

    const encode = new TextEncoder();
    let timer: number | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (event: "admitted" | "completed") =>
          controller.enqueue(
            encode.encode(`data: ${JSON.stringify(mark(event))}\n\n`),
          );
        send("admitted");
        timer = setTimeout(() => {
          timer = undefined;
          send("completed");
          controller.close();
        }, holdMs);
      },
      cancel() {
        if (timer === undefined) return;
        clearTimeout(timer);
        timer = undefined;
        mark("cancelled");
      },
    });
    return new Response(stream, {
      headers: {
        ...headers,
        "Content-Type": "text/event-stream; charset=utf-8",
      },
    });
  };
}
