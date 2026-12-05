import assert from "node:assert/strict";
import test from "node:test";
import { reconcile } from "./reconcile.mjs";

const origin = { source_project_ref: "btvrtxdizqsqrzdsgvsj", source_env_key: "dev" };
const time = "2026-12-04T21:00:00.123456Z";
const payload = "a".repeat(64);
const event = {
  id: "synthetic-id",
  tenant_id: "synthetic-tenant",
  source_event_key: "synthetic-key",
  payload_sha256: payload,
  logical_group_sha256: "b".repeat(64),
  status: "sending",
  attempts: 2339,
  last_attempt_at: time,
};
const snapshot = { ...origin, captured_at: time, read_only: "on", rls_active: false, expected_count: 1, rows: [event] };
const receipt = {
  ...origin, tenant_id: event.tenant_id, source_event_key: event.source_event_key,
  payload_sha256: payload, logical_group_sha256: event.logical_group_sha256, evidence_ref: "synthetic-receipt-1",
};
const result = (evidence, capture = snapshot) => reconcile(capture, evidence).decisions[0].result;

test("no receipt, pending without attempts and a historical sent flag do not prove delivery", () => {
  assert.equal(result([]), "unknown");
  assert.equal(result([], { ...snapshot, rows: [{ ...event, status: "pending", attempts: 0 }] }), "unknown");
  assert.equal(result([], { ...snapshot, rows: [{ ...event, status: "sent" }] }), "unknown");
});

test("exact positive evidence excludes a mismatched environment, tenant, payload or event provenance", () => {
  const good = { ...receipt, result: "confirmed" };
  assert.equal(result([good]), "confirmed");
  assert.equal(result([{ ...good, source_project_ref: "other-project" }]), "unknown");
  assert.equal(result([{ ...good, tenant_id: "another-tenant" }, good]), "unknown");
  assert.equal(result([{ ...good, payload_sha256: "b".repeat(64) }]), "unknown");
  assert.equal(result([{ ...good, logical_group_sha256: payload }]), "unknown");
});

test("negative evidence must cover the exact generation and cannot override conflicting proof", () => {
  const negative = { ...receipt, result: "not_delivered", attempts: event.attempts, last_attempt_at: time, covers_all_attempts: true };
  assert.equal(result([negative]), "not_delivered");
  assert.equal(result([{ ...negative, attempts: event.attempts - 1 }]), "unknown");
  assert.equal(result([{ ...negative, last_attempt_at: time.replace("123456", "123457") }]), "unknown");
  assert.equal(result([{ ...negative, covers_all_attempts: false }]), "unknown");
  assert.equal(result([negative, { ...receipt, result: "confirmed" }]), "unknown");
});

test("truncated captures, restricted RLS or duplicated identifiers cannot be reconciled", () => {
  assert.throws(() => reconcile({ ...snapshot, expected_count: 2 }));
  assert.throws(() => reconcile({ ...snapshot, rls_active: true }));
  assert.throws(() => reconcile({ ...snapshot, expected_count: 2, rows: [event, event] }));
});
