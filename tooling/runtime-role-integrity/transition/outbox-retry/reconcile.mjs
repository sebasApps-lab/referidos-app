import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const project = "btvrtxdizqsqrzdsgvsj";
const environment = "dev";
const sha256 = /^[0-9a-f]{64}$/;
const allowedStatus = new Set(["pending", "sending", "failed", "sent", "dead"]);

// This is a review list, not a permission to write or send. The operator must
// independently verify the provenance and coverage of the supplied evidence.
export function reconcile(snapshot, evidence = []) {
  if (snapshot?.source_project_ref !== project || snapshot.source_env_key !== environment ||
    snapshot.read_only !== "on" || snapshot.rls_active !== false ||
    !Array.isArray(snapshot.rows) || snapshot.rows.length !== snapshot.expected_count ||
    !Number.isFinite(Date.parse(snapshot.captured_at)) || !Array.isArray(evidence)) {
    throw new Error("Se requiere una captura íntegra y de solo lectura de DEV.");
  }

  const byKey = new Map();
  for (const item of evidence) {
    const key = item?.source_event_key;
    if (typeof key !== "string" || !key) throw new Error("Referencia de evidencia inválida.");
    const matches = byKey.get(key);
    if (matches) matches.push(item);
    else byKey.set(key, [item]);
  }

  const ids = new Set();
  const keys = new Set();
  const summary = { confirmed: 0, not_delivered: 0, unknown: 0 };
  const decisions = snapshot.rows.map((row) => {
    if (!row.id || !row.tenant_id || !row.source_event_key || ids.has(row.id) || keys.has(row.source_event_key) ||
      !allowedStatus.has(row.status) || !Number.isSafeInteger(row.attempts) || row.attempts < 0 ||
      !sha256.test(row.payload_sha256) || !sha256.test(row.logical_group_sha256)) {
      throw new Error("Identidad o generación no válida en la captura.");
    }
    ids.add(row.id);
    keys.add(row.source_event_key);
    const matches = byKey.get(row.source_event_key) ?? [];
    const verified = new Set();
    let ambiguous = false;
    for (const item of matches) {
      if (item.source_project_ref !== project || item.source_env_key !== environment ||
        item.tenant_id !== row.tenant_id || item.payload_sha256 !== row.payload_sha256 ||
        item.logical_group_sha256 !== row.logical_group_sha256 ||
        typeof item.evidence_ref !== "string" || !item.evidence_ref.trim()) {
        ambiguous = true;
      } else if (item.result === "confirmed") {
        verified.add(item.result);
      } else if (item.result === "not_delivered" && item.covers_all_attempts === true &&
        item.attempts === row.attempts && item.last_attempt_at === row.last_attempt_at) {
        verified.add(item.result);
      }
    }
    const result = !ambiguous && verified.size === 1 ? [...verified][0] : "unknown";
    summary[result]++;
    return {
      id: row.id, source_event_key: row.source_event_key, status: row.status,
      attempts: row.attempts, last_attempt_at: row.last_attempt_at, result,
      reason: ambiguous || verified.size > 1 ? "incompatible_evidence" :
        result === "unknown" ? "insufficient_evidence" : "reviewed_identity_match",
    };
  });
  return { summary, decisions };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , snapshotFile, evidenceFile, extra] = process.argv;
  if (!snapshotFile || extra) throw new Error("Uso: node reconcile.mjs <captura privada> [evidencia privada]");
  const input = JSON.parse(await readFile(snapshotFile, "utf8"));
  const snapshot = Array.isArray(input) && input.length === 1 ? input[0].snapshot : input;
  const evidence = evidenceFile ? JSON.parse(await readFile(evidenceFile, "utf8")) : [];
  // Never print event identifiers or evidence references to the terminal.
  console.log(JSON.stringify(reconcile(snapshot, evidence).summary));
}
