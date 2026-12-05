import { timingSafeEqual } from "node:crypto";

const tokenFormat = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
export const devProject = "btvrtxdizqsqrzdsgvsj";
const devOrigin = "https://" + devProject + ".supabase.co";
const opsReceiver =
  "https://ymhaveuksdzlfuecvkmx.supabase.co/functions/v1/ops-telemetry-ingest";

type ReadEnv = (name: string) => string | undefined;

export function authorizeOutboxMachine(req: Request, readEnv: ReadEnv) {
  const supplied = req.headers.get("x-ops-outbox-machine-token") ?? "";
  const expected = readEnv("OPS_OUTBOX_DEV_MACHINE_TOKEN") ?? "";
  if (
    supplied.length !== 64 || expected.length !== 64 ||
    !tokenFormat.test(supplied) || !tokenFormat.test(expected) ||
    !timingSafeEqual(encoder.encode(supplied), encoder.encode(expected))
  ) {
    return {
      ok: false,
      status: 403,
      error: "outbox_machine_required",
    } as const;
  }

  const runtimeUrl = readEnv("SUPABASE_URL");
  const sourceRef = readEnv("OPS_TELEMETRY_SOURCE_PROJECT_REF");
  const sourceEnv = readEnv("OPS_TELEMETRY_SOURCE_ENV_KEY") ?? "dev";
  const ingestUrl = readEnv("OPS_TELEMETRY_INGEST_URL");
  const sharedToken = readEnv("OPS_TELEMETRY_SHARED_TOKEN")?.trim();
  const batchSize = readEnv("OPS_OUTBOX_DEV_MACHINE_BATCH_LIMIT") ?? "1";
  if (
    runtimeUrl !== devOrigin || sourceRef !== devProject ||
    sourceEnv !== "dev" ||
    ingestUrl !== opsReceiver || !sharedToken ||
    !/^(?:[1-9][0-9]{0,2}|1000)$/.test(batchSize)
  ) {
    return { ok: false, status: 503, error: "outbox_machine_config" } as const;
  }

  return {
    ok: true,
    limit: Number(batchSize),
    ingestUrl,
    sharedToken,
  } as const;
}
