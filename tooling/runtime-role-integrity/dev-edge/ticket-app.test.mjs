import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const packageRoot = process.env.RUNTIME_ROLE_EDGE_PACKAGE;
const regular = "support-create-thread";
const irregular = "support-create-irregular-thread";
const anonymous = "support-create-anon-thread";
const packaged = { skip: !packageRoot };

function load(source, imports, privilegedCall) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  runInNewContext(outputText, {
    require(specifier) {
      assert.ok(Object.hasOwn(imports, specifier), specifier);
      return imports[specifier];
    },
    exports,
    Response,
    crypto: webcrypto,
    TextEncoder,
    Deno: { env: { get: () => undefined } },
    fetch: privilegedCall,
  }, { timeout: 1000 });
  return exports;
}

function createFixture(slug, { role = "cliente", authDenied, lookup, reuse } = {}) {
  const base = join(packageRoot, "candidate", slug, "supabase", "functions");
  const profile = { id: "actor", role, tenant_id: "tenant", public_id: "ACTOR" };
  const target = { id: "target", public_id: "TARGET" };
  const thread = { id: "created", tenant_id: "tenant", public_id: "TICKET", status: "new" };
  const events = [];
  const writes = [];
  const reads = [];
  const unexpected = [];
  const privilegedCall = (...args) => {
    unexpected.push(args);
    throw new Error("Unexpected privileged operation");
  };

  class Query {
    constructor(table) {
      this.table = table;
    }
    select(_columns, options) { this.head = options?.head; return this; }
    eq() { return this; }
    in() { return this; }
    gte() { return this; }
    limit() { return this; }
    order() { return this; }
    contains() { return this; }
    insert(data) { return this.record("insert", data); }
    upsert(data) { return this.record("upsert", data); }
    update(data) { return this.record("update", data); }
    delete() { return privilegedCall("delete", this.table); }
    record(action, data) {
      this.writing = true;
      writes.push({ table: this.table, action, data });
      return this;
    }
    result(single) {
      if (this.head) return { count: 0 };
      if (this.table === "support_agent_profiles") return { data: null };
      if (this.table === "usuarios") return { data: target };
      if (this.table === "anon_support_profiles") return { data: { id: "visitor", public_id: "VISITOR" } };
      if (this.writing) return { data: thread };
      return { data: single ? null : reuse ? [thread] : [] };
    }
    single() { return Promise.resolve(this.result(true)); }
    maybeSingle() { return Promise.resolve(this.result(true)); }
    then(resolve, reject) { return Promise.resolve(this.result(false)).then(resolve, reject); }
  }

  const support = {
    CATEGORY_LABELS: { ayuda: "Ayuda" },
    SUPPORT_FALLBACK_CATEGORY: "ayuda",
    corsHeaders: () => ({}),
    buildSupportMessage: () => "Fixture message",
    jsonResponse: (body, status) => Response.json(body, { status }),
    safeTrim: (value, max) => typeof value === "string" ? value.trim().slice(0, max) : "",
    requireAuthUser: async () => ({ user: { id: "auth-user" } }),
    getUsuarioByAuthId: async () => ({ usuario: profile }),
    resolveSupportThreadCategory: () => ({ category: "ayuda" }),
    supabaseAdmin: {
      functions: { invoke: privilegedCall },
      async rpc(name, payload, options) {
        if (slug === anonymous && name === "resolve_default_tenant_id") return { data: "tenant" };
        if (name !== "support_resolve_cached_app_channel" || options?.get !== true) {
          return privilegedCall("rpc", name);
        }
        events.push("app-cache");
        reads.push({ app: payload.p_value, fallback: payload.p_fallback });
        return lookup ? lookup() : { data: "partner_app" };
      },
      from(table) {
        if (!["support_threads", "support_thread_events", "support_agent_profiles", "usuarios", "anon_support_profiles"].includes(table)) {
          return privilegedCall("table", table);
        }
        return new Query(table);
      },
    },
  };
  const resolver = load(readFileSync(join(base, "_shared", "supportAppIdentity.ts"), "utf8"), {
    "./support.ts": support,
  }, privilegedCall);
  let handler;
  load(readFileSync(join(base, slug, "index.ts"), "utf8"), {
    "https://deno.land/std@0.193.0/http/server.ts": { serve: (fn) => { handler = fn; } },
    "../_shared/support.ts": support,
    "../_shared/supportAppIdentity.ts": resolver,
    "../_shared/supportAutoAssign.ts": { runSupportAutoAssignCycle: async () => {} },
    "../_shared/supportMacroCatalog.ts": {
      categoryLabelForCode: () => "Ayuda",
      listAnonymousMacroCategoriesFromCache: async () => ({ categories: [] }),
      normalizeSupportCategoryCode: () => "",
    },
    "../_shared/staff-runtime.ts": {
      authorizeRuntimeStaff: async (_req, roles) => {
        events.push("staff");
        if (authDenied || !roles.includes(role)) return { ok: false, status: 403, error: "forbidden" };
        return { ok: true, profile };
      },
    },
  }, privilegedCall);
  return {
    events, writes, reads, unexpected,
    get ticket() { return writes.find((op) => op.table === "support_threads" && op.action === "insert")?.data; },
    open(fields = {}) {
      return handler(new Request("https://fixture.invalid/ticket", {
        method: "POST",
        headers: { authorization: "Bearer fixture" },
        body: JSON.stringify({
          summary: "Ayuda", user_public_id: "TARGET", contact: "visitor@fixture.invalid",
          channel: "email", app_channel: "pwa", ...fields,
        }),
      }));
    },
  };
}

test("an ordinary ticket uses the cached app and keeps ownership even with a staff origin hint", packaged, async () => {
  const fixture = createFixture(regular);
  assert.equal((await fixture.open({ origin_source: "admin_support" })).status, 200);
  assert.equal(fixture.ticket.user_id, "actor");
  assert.equal(fixture.ticket.origin_source, "user");
  assert.equal(fixture.ticket.app_channel, "partner_app");
  assert.equal(fixture.ticket.context.app_channel, "partner_app");
  assert.deepEqual(fixture.events, ["app-cache"]);
  assert.deepEqual(fixture.unexpected, []);
});

test("cache misses and resolution failures still open a normal ticket with a local alias", packaged, async () => {
  for (const lookup of [
    () => ({ data: null }),
    () => ({ error: { message: "cache unavailable" } }),
    () => { throw new Error("transport unavailable"); },
  ]) {
    const fixture = createFixture(regular, { lookup });
    assert.equal((await fixture.open({ app_channel: "android" })).status, 200);
    assert.equal(fixture.ticket.app_channel, "android_app");
    assert.deepEqual(fixture.reads, [{ app: "android_app", fallback: "referidos_app" }]);
    assert.deepEqual(fixture.unexpected, []);
  }
});

test("staff denial precedes app resolution and every ticket write", packaged, async () => {
  const registered = createFixture(regular, { role: "admin", authDenied: true });
  const customer = createFixture(irregular);
  const deniedStaff = createFixture(irregular, { role: "soporte", authDenied: true });
  for (const fixture of [registered, customer, deniedStaff]) {
    assert.equal((await fixture.open({ origin_source: "admin_support" })).status, 403);
    assert.deepEqual(fixture.events, ["staff"]);
    assert.deepEqual(fixture.reads, []);
    assert.deepEqual(fixture.writes, []);
    assert.deepEqual(fixture.unexpected, []);
  }
});

test("authorized staff retain regular and irregular creation with a read-only catalog", packaged, async () => {
  for (const slug of [regular, irregular]) {
    const fixture = createFixture(slug, { role: "soporte", lookup: () => ({ data: null }) });
    assert.equal((await fixture.open({ origin_source: "admin_support" })).status, 200);
    assert.equal(fixture.ticket.origin_source, "admin_support");
    assert.equal(fixture.ticket.user_id, slug === irregular ? "target" : "actor");
    assert.equal(fixture.ticket.app_channel, "referidos_app");
    assert.deepEqual(fixture.events, ["staff", "app-cache"]);
    assert.deepEqual(fixture.unexpected, []);
  }
});

test("anonymous creation retains its fallback and tracking token when app resolution fails", packaged, async () => {
  for (const [input, app] of [["landing", "prelaunch_web"], [undefined, "undetermined"]]) {
    const fixture = createFixture(anonymous, { lookup: () => ({ error: { message: "cache unavailable" } }) });
    const response = await fixture.open({ app_channel: input });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.thread_public_id, "TICKET");
    assert.ok(result.tracking_token);
    assert.equal(result.wa_link, null);
    assert.equal(fixture.ticket.app_channel, app);
    assert.equal(fixture.ticket.is_anonymous, true);
    assert.deepEqual(fixture.reads, [{ app, fallback: "undetermined" }]);
    assert.deepEqual(fixture.unexpected, []);
  }
});

test("reused and invalid registered tickets skip the app lookup", packaged, async () => {
  const existing = createFixture(regular, { reuse: true });
  assert.equal((await (await existing.open()).json()).reused, true);
  const invalid = createFixture(regular);
  assert.equal((await invalid.open({ summary: "" })).status, 400);
  for (const fixture of [existing, invalid]) {
    assert.deepEqual(fixture.reads, []);
    assert.deepEqual(fixture.writes, []);
    assert.deepEqual(fixture.unexpected, []);
  }
});
