const origin = "https://btvrtxdizqsqrzdsgvsj.supabase.co";
const slug = "runtime-role-drain-pilot";

function readMarker(value, event) {
  if (
    value?.event !== event ||
    !["v1", "v2"].includes(value.revision) ||
    !/^[a-f0-9-]{36}$/i.test(value.id) ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.at)
  ) {
    throw new Error("Unexpected pilot marker");
  }
  return { event, revision: value.revision, id: value.id, at: value.at };
}

async function* markers(response) {
  let pending = "";
  for await (
    const chunk of response.body.pipeThrough(new TextDecoderStream())
  ) {
    pending += chunk;
    if (pending.length > 4096) {
      throw new Error(
        "Pilot stream exceeded its expected size",
      );
    }
    let separator;
    while ((separator = pending.indexOf("\n\n")) >= 0) {
      const frame = pending.slice(0, separator);
      pending = pending.slice(separator + 2);
      if (!frame.startsWith("data: ")) {
        throw new Error(
          "Unexpected pilot frame",
        );
      }
      yield JSON.parse(frame.slice(6));
    }
  }
  if (pending.length) {
    throw new Error("Pilot stream ended with a partial frame");
  }
}

export function createDevPilotObserver(supabase) {
  if (supabase?.supabaseUrl?.replace(/\/$/, "") !== origin) {
    throw new Error("Expected the existing DEV Supabase client");
  }

  async function invoke(mode, timeout) {
    const { data, error, response } = await supabase.functions.invoke(slug, {
      method: "POST",
      headers: { "x-pilot-mode": mode },
      signal: AbortSignal.timeout(timeout),
    });
    const http = response?.status ?? error?.context?.status;
    if (error || http !== 200) {
      throw new Error(
        `Pilot HTTP ${Number.isInteger(http) ? http : "unknown"}`,
      );
    }
    return {
      data,
      metadata: {
        http,
        requestId: response.headers.get("sb-request-id"),
        executionId: response.headers.get("x-deno-execution-id"),
        region: response.headers.get("x-sb-edge-region"),
      },
    };
  }

  return {
    async probe() {
      const { data, metadata } = await invoke("probe", 5000);
      return {
        ...metadata,
        ...readMarker(data, "probe"),
        receivedAt: new Date().toISOString(),
      };
    },
    async hold() {
      const { data, metadata } = await invoke("hold", 90_000);
      const stream = markers(data);
      const first = await stream.next();
      const admitted = {
        ...metadata,
        ...readMarker(first.value, "admitted"),
        receivedAt: new Date().toISOString(),
      };
      if (admitted.revision !== "v1") {
        throw new Error("Expected a v1 admission");
      }
      const finished = (async () => {
        try {
          const { value } = await stream.next();
          const completed = readMarker(value, "completed");
          if (
            completed.id !== admitted.id ||
            completed.revision !== admitted.revision
          ) {
            return { outcome: "marker_mismatch", id: admitted.id };
          }
          return {
            outcome: "completed",
            ...completed,
            receivedAt: new Date().toISOString(),
          };
        } catch {
          return { outcome: "completion_unobserved", id: admitted.id };
        } finally {
          await stream.return().catch(() => {});
        }
      })();
      return { admitted, finished };
    },
  };
}
