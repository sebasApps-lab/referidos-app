import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { prepareSource } from "./prepare-edge.mjs";

const image = "docker.io/library/postgres@sha256:00bc86618629af00d2937fdc5a5d63db3ff8450acf52f0636ec813c7f4902929";
const [captureDir, capturedEdge, mode, extra] = process.argv.slice(2);
assert(captureDir && capturedEdge && !extra && (mode === undefined || mode === "--mutation-acl-only"),
  "Use the private OPS SQL capture and Edge functions directory, optionally with --mutation-acl-only.");
const slug = "ops-telemetry-ingest";
const label = "com.referidos.test.telemetry";
const identity = randomUUID();
const container = "referidos-ops-telemetry-" + identity;
const database = "ops_telemetry_fixture";
const decoder = { encoding: "utf8", windowsHide: true };
const docker = (args, input) => execFileSync("docker", ["--context", "desktop-linux", ...args], { ...decoder, input }).trim();
const psqlArgs = ["exec", "-i", container, "psql", "-X", "-qAt", "--set=ON_ERROR_STOP=1", "-U", "postgres", "-d", database];
const sql = (statement) => docker(psqlArgs, statement);
const applyMigration = (statement) => sql("begin;\n" + statement + "\ncommit;");
const concurrentSql = (statement) => new Promise((resolve, reject) => {
  const child = execFile("docker", ["--context", "desktop-linux", ...psqlArgs], decoder, (error, stdout) =>
    error ? reject(error) : resolve(stdout.trim()));
  child.stdin.end(statement);
});

const quote = (value) => "'" + String(value).replaceAll("'", "''") + "'";
const id = (value) => '"' + value.replaceAll('"', '""') + '"';
const hash = (text) => createHash("sha256").update(text).digest("hex");
const readSnapshot = async (file) => {
  const rows = JSON.parse(await readFile(join(captureDir, file), "utf8"));
  assert(Array.isArray(rows) && rows.length === 1);
  const [row] = rows;
  assert.equal(row.read_only, "on");
  assert.equal(row.reader, "supabase_read_only_user");
  return row;
};
const [snapshot, groupKey] = await Promise.all([
  readSnapshot("active-ops-catalog.json"), readSnapshot("active-dlq-helper.json"),
]);
const evidence = JSON.parse(await readFile(new URL("./evidence.json", import.meta.url), "utf8"));
const opsDirectory = new URL("../../../../apps/referidos-ops/supabase/", import.meta.url);
const aggregateMigration = await readFile(new URL(
  "migrations/20261128_000046_ops_telemetry_dlq_aggregate_and_rpc_security.sql", opsDirectory), "utf8");
const fromHistory = async (path, names) => {
  const source = (await readFile(new URL(path, opsDirectory), "utf8")).replaceAll("\r\n", "\n");
  return names.map((name) => {
    const pattern = new RegExp("^create or replace function public\\." + name + "\\([\\s\\S]*?\\n\\$\\$;", "gim");
    const definitions = [...source.matchAll(pattern)];
    assert.equal(definitions.length, 1, "Expected one historical definition for " + name);
    return definitions[0][0];
  });
};
const projectionWriters = [
  "ops_telemetry_ingest_dlq_purge_groups_upsert_row",
  "ops_telemetry_ingest_dlq_purge_groups_remove_row",
];
const projectionDefinitions = [
  ...await fromHistory("migrations/20260414_000042_ops_telemetry_dlq_preview_aggregate.sql",
    ["ops_telemetry_ingest_dlq_purge_bucket_date", ...projectionWriters]),
  ...await fromHistory("migration-history/20260415_000043_ops_telemetry_dlq_metadata_only.sql",
    [...projectionWriters, "trg_ops_telemetry_ingest_dlq_purge_groups_sync"]),
];
assert.equal(snapshot.server_version, "17.6");
assert.equal(snapshot.tables.length, 6);
assert.deepEqual(snapshot.telemetry_cron.map(({ name, owner, matches_expected }) => [name, owner, matches_expected]),
  [["ops_telemetry_rollover_q15m", "postgres", true], ["ops_telemetry_purge_daily", "postgres", true]]);
assert.equal(hash(groupKey.definition), "071502b9ded270f08b54319de893a45e76b7a57a6dbee4b72d87983346fd01ef");
const activeReadRpcs = snapshot.functions.filter((f) => f.proname.includes("dlq") && f.proname.endsWith("_for_next_purge"));

function reconstruct() {
  const ddl = [
    "create role anon; create role authenticated; create role service_role bypassrls;",
    // Membership functions use users data outside the captured telemetry schema.
    // Anonymous fixture users have no admission through these policies.
    "create function public.is_admin() returns boolean language sql as 'select false';",
    "create function public.is_support() returns boolean language sql as 'select false';",
    "create function public.current_usuario_tenant_id() returns uuid language sql as 'select null::uuid';",
    "set check_function_bodies = off;",
  ];
  for (const table of snapshot.tables) {
    assert.equal(table.nspname, "public");
    assert.equal(table.owner, "postgres");
    const columns = table.columns.map((column) => {
      assert(!column.generated && !column.identity, "Unexpected captured identity/generated column");
      return id(column.name) + " " + column.type +
        (column.default === null ? "" : " default " + column.default) + (column.not_null ? " not null" : "");
    });
    ddl.push("create table public." + id(table.name) + " (" + columns.join(",") + ");");
  }
  for (const kind of ["local", "foreign"]) {
    for (const table of snapshot.tables) {
      for (const constraint of table.constraints ?? []) {
        if ((constraint.type === "f") !== (kind === "foreign")) continue;
        ddl.push("alter table public." + id(table.name) + " add constraint " + id(constraint.name) + " " + constraint.definition + ";");
      }
    }
  }
  ddl.push(groupKey.definition + ";", ...projectionDefinitions);
  for (const name of projectionWriters) {
    for (const signature of Object.keys(evidence.active_sql).filter((signature) => signature.startsWith(name + "("))) {
      ddl.push("grant execute on function public." + signature + " to anon, authenticated, service_role;");
    }
  }
  for (const routine of snapshot.functions) {
    assert.equal(routine.owner, "postgres");
    assert(routine.definition && hash(routine.definition) === routine.sha256, "Captured routine checksum changed");
    ddl.push(routine.definition + ";");
    if (!routine.public_execute) ddl.push("revoke execute on function public." + routine.signature + " from public;");
    for (const [role, allowed] of Object.entries(routine.effective_execute)) {
      if (allowed) ddl.push("grant execute on function public." + routine.signature + " to " + id(role) + ";");
    }
  }

  const policyCommands = { "*": "all", r: "select", a: "insert", w: "update", d: "delete" };
  for (const table of snapshot.tables) {
    const name = "public." + id(table.name);
    for (const index of table.indexes ?? []) ddl.push(index + ";");
    for (const trigger of table.triggers ?? []) {
      assert.equal(trigger.state, "O", "Unexpected live trigger state");
      ddl.push(trigger.definition + ";");
    }
    for (const policy of table.policies ?? []) {
      ddl.push("create policy " + id(policy.name) + " on " + name + " as " + (policy.permissive ? "permissive" : "restrictive") +
        " for " + policyCommands[policy.command] + " to " + policy.roles.map((role) => role === "public" ? role : id(role)).join(",") +
        (policy.using ? " using (" + policy.using + ")" : "") + (policy.with_check ? " with check (" + policy.with_check + ")" : "") + ";");
    }
    if (table.rls) ddl.push("alter table " + name + " enable row level security;");
    if (table.force_rls) ddl.push("alter table " + name + " force row level security;");
    for (const [role, rights] of Object.entries(table.effective_table_access)) {
      const privileges = Object.entries(rights).filter(([, enabled]) => enabled).map(([grant]) => grant);
      if (privileges.length) ddl.push("grant " + privileges.join(", ") + " on " + name + " to " + id(role) + ";");
    }
  }

  for (const row of snapshot.retention) {
    const days = [row.hot_ttl_days, row.cold_ttl_days, row.key_ttl_days];
    assert(days.every((value) => Number.isInteger(value) && value > 0));
    ddl.push("insert into public.ops_telemetry_retention_policies (domain,retention_tier,hot_ttl_days,cold_ttl_days,key_ttl_days) values (" +
      [quote(row.domain), quote(row.retention_tier), ...days].join(",") + ");");
  }
  ddl.push("set check_function_bodies = on;");
  return ddl.join("\n");
}

const origins = {
  dev: "btvrtxdizqsqrzdsgvsj",
  staging: "iegjfeaadayfvqockwov",
  prod: "ztcsrfwvjgqnmhnlpeye",
};
const sample = (key) => ({
  tenant_id: "11111111-1111-4111-8111-111111111111", source_event_key: key,
  source_table: "fixture", source_row_id: key, source_app_id: "fixture", domain: "support",
  event_type: "fixture", retention_tier: "short", occurred_at: "2026-12-04T12:00:00Z",
  payload: { fixture: true },
});
const call = (origin, env, batch) =>
  "public.ops_telemetry_ingest_batch(" + [quote(origin), quote(env), "'fixture'", "'fixture'", "'cold'", quote(JSON.stringify(batch)) + "::jsonb"].join(",") + ")";
const statuses = (origin, env, batch) => "select string_agg(r.status,',' order by r.source_event_key) from " + call(origin, env, batch) + " r;";
const role = "set role service_role;\n";

async function concurrentBatches() {
  const first = concurrentSql(role + "set application_name='hold-telemetry-fixture'; begin;\n" +
    statuses(origins.dev, "dev", [sample("race-b"), sample("race-a")]) +
    "\nselect pg_sleep(1.75); commit;");
  let inFlight = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    inFlight = sql("select exists(select 1 from pg_stat_activity where application_name='hold-telemetry-fixture' and wait_event='PgSleep');") === "t";
    if (inFlight) break;
    await delay(65);
  }
  assert(inFlight, "Concurrent receiver was never observed in flight");
  const second = concurrentSql(role + statuses(origins.dev, "dev", [sample("race-a"), sample("race-b")]));
  const collision = concurrentSql(role + statuses(origins.staging, "staging", [sample("race-a")]));
  const results = await Promise.all([first, second, collision]);
  assert.deepEqual(results, ["accepted,accepted", "duplicate,duplicate", "rejected"]);
  assert.equal(sql("select count(*) from public.ops_telemetry_events_hot where source_event_key in ('race-a','race-b');"), "2");
  assert.equal(sql("select count(*) from public.ops_telemetry_ingested_keys where source_event_key in ('race-a','race-b') and source_env_key='dev';"), "2");
  console.log("PASS concurrent batches, reverse key order and cross-origin collision");
}

async function edgeContract() {
  const edge = await prepareSource(capturedEdge);
  const name = slug + "/index.ts";
  let handler;
  let writes = 0;
  const fixtureToken = "fixture-telemetry-token";
  const bindings = {
    OPS_TELEMETRY_SHARED_TOKEN: fixtureToken,
    OPS_TELEMETRY_ALLOWED_SOURCE_REFS: Object.values(origins).join(","),
    OPS_TELEMETRY_MAX_BATCH_SIZE: "3",
  };
  const imports = {
    "https://deno.land/std@0.193.0/http/server.ts": { serve(fn) { handler = fn; } },
    "../_shared/support.ts": {
      corsHeaders: () => ({}),
      jsonResponse: (body, status) => Response.json(body, { status }),
      supabaseAdmin: { async rpc(name, params) {
        assert.equal(name, "ops_telemetry_ingest_batch");
        writes++;
        const result = sql(role + "select coalesce(jsonb_agg(r),'[]'::jsonb) from " +
          call(params.p_source_project_ref, params.p_source_env_key, params.p_batch) + " r;");
        return { data: JSON.parse(result), error: null };
      } },
    },
  };
  const emitted = ts.transpileModule(edge.get(name).toString(), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: name, reportDiagnostics: true,
  });
  assert.deepEqual(emitted.diagnostics, []);
  runInNewContext(emitted.outputText, { require: (name) => imports[name], Deno: { env: { get: (key) => bindings[key] } }, Response, exports: {} });
  const send = (origin, env, batch, token = fixtureToken) => handler(new Request("https://receiver.fixture.invalid", {
    method: "POST", headers: { "x-ops-telemetry-token": token },
    body: JSON.stringify({ source_project_ref: origin, source_env_key: env, batch }),
  }));

  assert.equal((await send(origins.dev, "dev", [sample("no-token")], "")).status, 403);
  assert.equal((await send("fixture-other-origin", "dev", [sample("no-origin")])).status, 403);
  assert.equal(writes, 0);
  for (const [env, origin] of Object.entries(origins)) {
    const response = await send(origin, env, [sample("edge-" + env)]);
    assert.equal(response.status, 200);
    const receipt = await response.json();
    assert.equal(receipt.source_project_ref, origin);
    assert.equal(receipt.source_env_key, env);
    assert.equal(receipt.accepted_count, 1);
    assert.equal(receipt.unresolved_count, 0);
    assert.deepEqual(receipt.accepted_source_event_keys, ["edge-" + env]);
  }

  sql("update public.ops_telemetry_ingested_keys set event_sha256=null where source_event_key='edge-dev';\n" +
    "delete from public.ops_telemetry_events_hot where source_event_key='edge-dev';");
  const receipt = await (await send(origins.dev, "dev", [
    sample("edge-dev"), sample("with-mixed-new"), {...sample("with-mixed-invalid"), tenant_id: "invalid"},
  ])).json();
  assert.equal(receipt.total_received, 3);
  assert.equal(receipt.processed_rows, 2);
  assert.equal(receipt.unresolved_count, 1);
  assert.equal(receipt.rejected_count, 1);
  assert.deepEqual(receipt.accepted_source_event_keys, ["with-mixed-new"]);
  assert.deepEqual(receipt.rejected.map(({ source_event_key }) => source_event_key), ["with-mixed-invalid"]);
  console.log("PASS Edge contract for three origins, authorization and mixed unresolved evidence");
}

async function projectionAndPanelAccess() {
  sql(`insert into public.ops_telemetry_ingest_dlq
    (source_project_ref,source_env_key,domain,reason,source_event_key,raw_event_size_bytes,payload_size_bytes)
    values ('projection-fixture','dev','support','preexisting fixture','projection-dlq',120,45);`);
  const prior = sql("select md5(jsonb_agg(d order by d.id)::text) from public.ops_telemetry_ingest_dlq d;");
  applyMigration(aggregateMigration);
  assert.equal(sql("select md5(jsonb_agg(d order by d.id)::text) from public.ops_telemetry_ingest_dlq d;"), prior);
  // Reuse the regression for the aggregate against this captured schema, not the old fixture.
  const tests = await readFile(new URL("../../../versioning/sql/ops-dlq-aggregate-and-rpc-security.test.sql", import.meta.url), "utf8");
  sql(tests);
  applyMigration(await readFile(new URL("./dlq-panel-acl.sql", import.meta.url), "utf8"));
  for (const routine of activeReadRpcs) {
    const name = quote("public." + routine.signature) + "::regprocedure";
    assert.equal(sql("select encode(sha256(convert_to(pg_get_functiondef(" + name + "), 'UTF8')),'hex')," +
      "has_function_privilege('anon'," + name + ",'EXECUTE')," +
      "has_function_privilege('authenticated'," + name + ",'EXECUTE')," +
      "has_function_privilege('service_role'," + name + ",'EXECUTE');"), routine.sha256 + "|f|f|t");
  }
  const reads = {
    "summary_for_next_purge": "",
    "groups_for_next_purge": "1",
    "events_for_next_purge": "null, 1, 0",
  };
  for (const [name, args] of Object.entries(reads)) {
    assert.match(sql(role + "select count(*) from public.ops_telemetry_ingest_dlq_" + name + "(" + args + ");"), /^[0-9]+$/);
  }
  console.log("PASS 000046 backfill and trigger, preserved DLQ rows and exclusive panel RPC ACL");
}

async function mutationAclOnly() {
  const candidate = await readFile(new URL("./mutation-acl.sql", import.meta.url), "utf8");
  const signatures = Object.keys(evidence.active_sql).filter((signature) =>
    /^(ops_telemetry_ingest_batch|ops_telemetry_rollover_hot_to_cold|ops_telemetry_purge_expired|ops_telemetry_ingest_dlq_purge_groups_(upsert|remove)_row)\(/.test(signature));
  assert.equal(signatures.length, 7);

  const fingerprint = () => sql("select jsonb_object_agg(p.oid::regprocedure::text," +
      "encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex')) from pg_proc p where" +
      " p.pronamespace='public'::regnamespace;");
  const before = fingerprint();
  const roleAccess = (name) => sql("select has_function_privilege('anon'," + name + ",'EXECUTE')," +
      "has_function_privilege('authenticated'," + name + ",'EXECUTE')," +
      "has_function_privilege('service_role'," + name + ",'EXECUTE')," +
      "has_function_privilege('postgres'," + name + ",'EXECUTE');");
  const asRegprocedure = (signature) => quote("public." + signature) + "::regprocedure";

  sql("create role fixture_inherited; grant fixture_inherited to authenticated;" +
    " grant execute on function public.ops_telemetry_purge_expired() to fixture_inherited;");
  assert.throws(() => applyMigration(candidate), /Unexpected OPS telemetry mutator ACL/);
  for (const signature of signatures) assert.equal(roleAccess(asRegprocedure(signature)), "t|t|t|t");
  sql("revoke fixture_inherited from authenticated;");

  applyMigration(candidate);
  for (const signature of signatures) assert.equal(roleAccess(asRegprocedure(signature)), "f|f|t|t");
  for (const routine of activeReadRpcs) assert.equal(roleAccess(asRegprocedure(routine.signature)), "t|t|t|t");
  assert.equal(fingerprint(), before, "ACL-only candidate changed a function definition");
  assert.equal(sql(role + "select count(*) from " + call(origins.dev, "dev", []) + ";"), "0");
  assert.equal(sql("select jsonb_typeof(public.ops_telemetry_rollover_hot_to_cold(20000))," +
    "jsonb_typeof(public.ops_telemetry_purge_expired());"), "object|object");
  console.log("PASS independent mutation ACL, inherited ACL rollback, unchanged RPC bodies and existing machine/cron identities");

  applyMigration(await readFile(new URL("./receiver.sql", import.meta.url), "utf8"));
  for (const signature of signatures) assert.equal(roleAccess(asRegprocedure(signature)), "f|f|t|t");
  for (const routine of activeReadRpcs) assert.equal(roleAccess(asRegprocedure(routine.signature)), "t|t|t|t");
  assert.equal(sql(role + "select r.status from " +
    call(origins.dev, "dev", [sample("acl-cutover")]) + " r;"), "accepted");
  console.log("PASS receiver candidate follows mutation ACL with no dependency on 000046 or DLQ reader closure");
}

async function tests() {
  sql(reconstruct());
  for (const [name, expected] of Object.entries(evidence.active_sql)) {
    assert.equal(sql("select encode(sha256(convert_to(pg_get_functiondef(" +
      quote("public." + name) + "::regprocedure), 'UTF8')), 'hex');"), expected, name);
  }
  if (mode === "--mutation-acl-only") return await mutationAclOnly();

  const originalResult = sql(role + "select r.status || '|' || position('ambiguous' in r.detail) from " +
    call(origins.dev, "dev", [sample("baseline-probe")]) + " r;");
  assert.match(originalResult, /^rejected\|[1-9][0-9]*$/);
  console.log("PASS active baseline reproduces the name conflict on PostgreSQL 17.6");

  applyMigration(await readFile(new URL("./receiver.sql", import.meta.url), "utf8"));
  for (const routine of activeReadRpcs) {
    const key = "'public." + routine.signature + "'::regprocedure";
    const actual = sql("select encode(sha256(convert_to(pg_get_functiondef(" + key + "), 'UTF8')),'hex')," +
      "has_function_privilege('anon'," + key + ",'EXECUTE')," +
      "has_function_privilege('authenticated'," + key + ",'EXECUTE')," +
      "has_function_privilege('service_role'," + key + ",'EXECUTE');");
    const flag = (name) => routine.effective_execute[name] ? "t" : "f";
    assert.equal(actual, [routine.sha256, flag("anon"), flag("authenticated"), flag("service_role")].join("|"));
  }
  assert.match(sql(await readFile(new URL("./receiver.test.sql", import.meta.url), "utf8")), /PASS telemetry SQL/);
  console.log("PASS PostgreSQL 17.6 behavior, ACL, preserved DLQ RPCs and retention");
  await concurrentBatches();
  await edgeContract();
  await projectionAndPanelAccess();
}

assert.match(docker(["context", "inspect", "desktop-linux", "--format", "{{.Endpoints.docker.Host}}"]), /^npipe:.*dockerDesktopLinuxEngine$/);
let created = false;
try {
  docker(["run", "--pull=never", "-d", "--rm", "--network", "none",
    "--tmpfs", "/var/lib/postgresql/data", "--name", container, "--label", label + "=" + identity,
    "-e", "POSTGRES_DB=" + database, "-e", "POSTGRES_HOST_AUTH_METHOD=trust", image]);
  created = true;
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const result = sql("select current_database(), current_setting('server_version_num');");
      assert.equal(result, database + "|170006");
      break;
    } catch (error) {
      if (attempt === 24 || error instanceof assert.AssertionError) throw error;
      await delay(350);
    }
  }

  await tests();
} finally {
  if (created) {
    assert.equal(docker(["inspect", "--format", "{{ index .Config.Labels \"" + label + "\" }}", container]), identity);
    docker(["stop", container]);
  }
}
