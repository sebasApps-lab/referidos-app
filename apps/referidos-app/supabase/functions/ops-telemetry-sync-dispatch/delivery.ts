import type { supabaseAdmin } from "../_shared/support.ts";

export type OutboxClaim = {
  id: string;
  source_event_key: string;
  attempts: number;
  last_attempt_at: string;
  status: "sending";
  dispatch_eligible: true;
};

type Client = Pick<typeof supabaseAdmin, "from">;
type Result = "accepted" | "rejected" | "unknown";
type Patch = {
  status: "sent" | "failed" | "dead" | "sending";
  last_error: string | null;
  next_retry_at?: string;
  sent_at?: string;
};

export function validClaims(
  rows: unknown,
  limit: number,
): rows is OutboxClaim[] {
  if (!Array.isArray(rows) || rows.length > limit) return false;
  const ids = new Set<string>();
  const keys = new Set<string>();
  for (const row of rows) {
    if (
      row?.dispatch_eligible !== true || row.status !== "sending" ||
      typeof row.id !== "string" || !row.id ||
      typeof row.source_event_key !== "string" || !row.source_event_key ||
      !Number.isSafeInteger(row.attempts) || row.attempts < 1 ||
      typeof row.last_attempt_at !== "string" ||
      !Number.isFinite(Date.parse(row.last_attempt_at)) ||
      ids.has(row.id) || keys.has(row.source_event_key)
    ) return false;
    ids.add(row.id);
    keys.add(row.source_event_key);
  }
  return true;
}

function acknowledged(
  body: unknown,
  rows: OutboxClaim[],
  project: string,
  environment: string,
): Map<string, Result> {
  const results = new Map<string, Result>();
  if (!body || typeof body !== "object") return results;
  const envelope = body as Record<string, unknown>;
  const accepted = envelope.accepted_source_event_keys;
  const rejected = envelope.rejected;
  const duplicates = envelope.duplicate_count;
  if (
    envelope.ok !== true || envelope.source_project_ref !== project ||
    envelope.source_env_key !== environment ||
    envelope.total_received !== rows.length ||
    !Array.isArray(accepted) || !Array.isArray(rejected) ||
    typeof duplicates !== "number" || !Number.isSafeInteger(duplicates) ||
    duplicates < 0 || duplicates > accepted.length ||
    envelope.accepted_count !== accepted.length ||
    envelope.rejected_count !== rejected.length ||
    envelope.processed_rows !== accepted.length + rejected.length
  ) return results;

  const expected = new Set(rows.map((row) => row.source_event_key));
  for (const key of accepted) {
    if (typeof key !== "string" || !expected.has(key) || results.has(key)) {
      return new Map();
    }
    // The receiver combines new accepts and duplicates without identifying
    // each duplicate's tenant or project. A mixed list requires reconciliation.
    results.set(key, duplicates === 0 ? "accepted" : "unknown");
  }
  for (const row of rejected) {
    const key = row?.source_event_key;
    if (typeof key !== "string" || !expected.has(key) || results.has(key)) {
      return new Map();
    }
    results.set(key, "rejected");
  }
  return results;
}

function pendingPatch(result: Result, attempts: number, now: number): Patch {
  if (result === "accepted") {
    return {
      status: "sent",
      sent_at: new Date(now).toISOString(),
      last_error: null,
    };
  }
  if (result === "unknown") {
    return { status: "sending", last_error: "ops_delivery_unknown" };
  }
  if (attempts >= 8) {
    // Preserve the existing timestamp on terminal rows. The column is NOT NULL.
    return { status: "dead", last_error: "ops_ingest_rejected" };
  }
  const wait = Math.min(180, 2 ** attempts) * 60_000;
  return {
    status: "failed",
    next_retry_at: new Date(now + wait).toISOString(),
    last_error: "ops_ingest_rejected",
  };
}

async function verifyWrite(
  client: Client,
  rows: OutboxClaim[],
  patch: Patch,
): Promise<number> {
  const { attempts, last_attempt_at: claim } = rows[0];
  const identities = new Map(rows.map((row) => [row.id, row.source_event_key]));
  const keys = [...identities.values()];
  const saved = new Set<string>();
  const collect = (data: { id: string; source_event_key: string }[] | null) => {
    for (const row of data ?? []) {
      if (identities.get(row.id) === row.source_event_key) saved.add(row.id);
    }
  };
  // A worker may only close the precise generation it claimed. Old workers
  // cannot close a row moved by reconciliation or already closed by another run.
  try {
    const write = await client.from("ops_sync_outbox").update(patch)
      .eq("status", "sending").eq("dispatch_eligible", true)
      .eq("attempts", attempts).eq("last_attempt_at", claim)
      .in("id", [...identities.keys()]).in("source_event_key", keys).select(
        "id,source_event_key",
      );
    if (!write.error) collect(write.data);
  } catch {
    // The database may have committed before the response was lost.
  }

  if (saved.size < rows.length) {
    try {
      let readback = client.from("ops_sync_outbox").select(
        "id,source_event_key",
      )
        .eq("status", patch.status).eq("dispatch_eligible", true)
        .eq("attempts", attempts).eq("last_attempt_at", claim)
        .in("id", [...identities.keys()].filter((id) => !saved.has(id))).in(
          "source_event_key",
          keys,
        );
      readback = patch.last_error === null
        ? readback.is("last_error", null)
        : readback.eq("last_error", patch.last_error);
      if (patch.sent_at) readback = readback.eq("sent_at", patch.sent_at);
      if (patch.next_retry_at) {
        readback = readback.eq("next_retry_at", patch.next_retry_at);
      }
      const written = await readback;
      if (!written.error) collect(written.data);
    } catch {
      // Keep the write outcome unknown. Never issue a second write or resend.
    }
  }
  return saved.size;
}

export async function dispatchOutbox(
  client: Client,
  rows: OutboxClaim[],
  receiver: {
    url: string;
    token: string;
    project: string;
    environment: string;
  },
  payload: Record<string, unknown>,
  send: typeof fetch = fetch,
) {
  let receipt = new Map<string, Result>();
  try {
    const response = await send(receiver.url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(45_000),
      headers: {
        "Content-Type": "application/json",
        "x-ops-telemetry-token": receiver.token,
      },
      body: JSON.stringify(payload),
    });
    if (response.ok) {
      receipt = acknowledged(
        await response.json(),
        rows,
        receiver.project,
        receiver.environment,
      );
    } else {
      await response.body?.cancel();
    }
  } catch {
    // An HTTP or transport error is not a receipt of non-delivery.
  }

  const groups = new Map<string, { rows: OutboxClaim[]; result: Result }>();
  for (const row of rows) {
    const result = receipt.get(row.source_event_key) ?? "unknown";
    const groupKey = JSON.stringify([
      result,
      row.attempts,
      row.last_attempt_at,
    ]);
    const group = groups.get(groupKey);
    if (group) group.rows.push(row);
    else groups.set(groupKey, { rows: [row], result });
  }

  const summary = {
    sent: 0,
    failed: 0,
    unknown: 0,
    persistence_unconfirmed: 0,
    remote_accepted: 0,
  };
  const now = Date.now();
  for (const group of groups.values()) {
    const count = group.rows.length;
    const patch = pendingPatch(group.result, group.rows[0].attempts, now);
    let saved = 0;
    // Bound the size of PostgREST filters independently of the ingest batch.
    for (let offset = 0; offset < count; offset += 20) {
      saved += await verifyWrite(
        client,
        group.rows.slice(offset, offset + 20),
        patch,
      );
    }
    summary.persistence_unconfirmed += count - saved;
    if (group.result === "accepted") {
      summary.remote_accepted += count;
      summary.sent += saved;
    } else if (group.result === "rejected") {
      summary.failed += saved;
    } else {
      summary.unknown += count;
    }
  }
  return summary;
}
