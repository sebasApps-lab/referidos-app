import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { applyWriterOverlay } from "./overlay.mjs";

const user = { id: "actor", email: "actor@example.invalid" };
const profile = { id: "profile", id_auth: user.id, nombre: "Nombre", apellido: "Apellido",
  fecha_nacimiento: "2000-01-01", genero: "otro" };
const devPackage = process.env.RUNTIME_ROLE_EDGE_PACKAGE;

function loadWriter(slug, path) {
  if (devPackage) {
    return readFileSync(join(devPackage, "candidate", slug, "supabase", "functions", path), "utf8");
  }
  const file = new URL("../../../apps/referidos-app/supabase/functions/" + path, import.meta.url);
  const overlayName = path.startsWith("_shared/") ? path : slug;
  return applyWriterOverlay(overlayName, readFileSync(file, "utf8"));
}

function load(name, resultFor) {
  const transformed = loadWriter(name, name + "/index.ts");
  const imports = /^import \{ (serve|createClient) \} from "https:\/\/[^"\n]+";\r?$/gm;
  assert.equal([...transformed.matchAll(imports)].length, 2);
  const calls = [];
  let handle;

  class Query {
    constructor(table) {
      this.call = { table, action: "select", filters: [] };
    }
    select() { return this; }
    order() { return this; }
    limit() { return this; }
    eq(column, value) { this.call.filters.push([column, value]); return this; }
    in(column, value) { this.call.filters.push([column, value]); return this; }
    delete() { this.call.action = "delete"; return this; }
    update(values) { this.call.action = "update"; this.call.values = values; return this; }
    async result() {
      calls.push(this.call);
      return { error: null, ...resultFor(this.call) };
    }
    maybeSingle() { return this.result(); }
    then(resolve, reject) { return this.result().then(resolve, reject); }
  }

  const admin = {
    from(table) { return new Query(table); },
    auth: { admin: { async deleteUser(id) { calls.push({ action: "deleteAuth", id }); return {}; } } },
  };
  const publicClient = { auth: { async getUser() { return { data: { user }, error: null }; } } };
  runInNewContext(stripTypeScriptTypes(transformed.replace(imports, "")), {
    Deno: { env: { get: (name) => name } },
    createClient: (_url, key) => key === "SECRET_KEY" ? admin : publicClient,
    serve: (handler) => { handle = handler; },
    Response,
  });
  assert.equal(typeof handle, "function");
  return { calls, send(body) {
    return handle(new Request("https://edge.example.invalid", {
      method: "POST", headers: { Authorization: "Bearer synthetic" },
      body: body ? JSON.stringify(body) : undefined,
    }));
  } };
}

test("denies ineligible account states before additional reads or writes", async () => {
  for (const account_status of [null, "blocked", "suspended", "deleted"]) {
    for (const role of ["cliente", "negocio"]) {
      const { calls, send } = load("validate-registration", () => ({ data: { ...profile, role, account_status } }));
      const response = await send();
      assert.equal(response.status, 200);
      assert.equal((await response.json()).valid, false);
      assert.deepEqual(calls, [{ table: "usuarios", action: "select", filters: [["id_auth", user.id]] }]);
    }
  }
});

test("binds client activation to its identity, role and pending state", async () => {
  const { calls, send } = load("validate-registration", (call) => ({
    data: call.action === "select" ? { ...profile, role: "cliente", account_status: "pending" } : { id: profile.id },
  }));
  assert.deepEqual(await (await send()).json(), { ok: true, valid: true });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].filters, [
    ["id", profile.id], ["id_auth", user.id], ["role", "cliente"], ["account_status", "pending"],
  ]);
});

test("rechecks a concurrent activation without reverting a moderation change", async () => {
  for (const alreadyActive of [null, { id: profile.id }]) {
    const { calls, send } = load("validate-registration", (call) => ({
      data: call.action === "update" ? null : call.filters.length === 1
        ? { ...profile, role: "cliente", account_status: "pending" } : alreadyActive,
    }));
    assert.equal((await (await send()).json()).valid, Boolean(alreadyActive));
    assert.deepEqual(calls[2].filters, [
      ["id", profile.id], ["id_auth", user.id], ["role", "cliente"], ["account_status", "active"],
    ]);
  }
});

test("keeps the active client response without rewriting its profile", async () => {
  const client = load("validate-registration", () => ({ data: { ...profile, role: "cliente", account_status: "active" } }));
  assert.deepEqual(await (await client.send()).json(), { ok: true, valid: true });
  assert.equal(client.calls.length, 1);
});

test("refreshes an active business and activates a pending business within the same ownership scope", async () => {
  for (const account_status of ["active", "pending"]) {
    const business = load("validate-registration", ({ table }) => ({ data: {
      usuarios: { ...profile, role: "negocio", account_status },
      negocios: { id: "business", nombre: "Negocio", categoria: "categoria" },
      direcciones: [{ id: "address", status: "draft", calles: "Calle", ciudad: "Ciudad", sector: "Centro",
        provincia_id: "province", canton_id: "district", lat: 0, lng: 0 }],
      sucursales: [{ id: "branch", status: "draft", direccion_id: "address", horarios: ["lunes"], tipo: "local" }],
      verificacion_negocio: null,
    }[table] }));
    assert.deepEqual(await (await business.send()).json(), { ok: true, valid: true });
    const writes = business.calls.filter(({ action }) => action === "update");
    assert.deepEqual(writes.map(({ table }) => table), account_status === "active"
      ? ["sucursales", "direcciones"]
      : ["sucursales", "direcciones", "usuarios"]);
    if (account_status === "pending") {
      assert.deepEqual(writes[2].filters, [
        ["id", profile.id], ["id_auth", user.id], ["role", "negocio"], ["account_status", "pending"],
      ]);
    }
  }
});

test("deletion uses the Auth principal for related records and the profile", async () => {
  const { calls, send } = load("delete-account", (call) => ({
    data: call.action === "select" ? [{ id: profile.id }] : null,
  }));
  assert.equal((await (await send({ userId: "another-user" })).json()).ok, false);
  assert.deepEqual(calls, []);
  assert.equal((await (await send({ userId: user.id })).json()).ok, true);
  assert.deepEqual(calls, [
    { table: "usuarios", action: "select", filters: [["id_auth", user.id]] },
    { table: "negocios", action: "delete", filters: [["usuarioid", [profile.id]]] },
    { table: "usuarios", action: "delete", filters: [["id_auth", user.id]] },
    { action: "deleteAuth", id: user.id },
  ]);
});

test("session authentication validates only against the runtime and binds the verified bearer subject", async () => {
  const source = loadWriter("session-register", "_shared/session.ts");
  const imports = /^import \{ createClient \} from "https:\/\/[^"\n]+";\r?$/gm;
  assert.equal([...source.matchAll(imports)].length, 1);
  const calls = [];
  const clients = [];
  const runtimeUrl = "https://runtime.example.invalid";
  const env = { SUPABASE_URL: runtimeUrl, SUPABASE_ANON_KEY: "runtime-public",
    SUPABASE_SERVICE_ROLE_KEY: "unused-for-auth" };
  let response = { data: { user }, error: null };
  const getAuthedUser = runInNewContext(
    `${stripTypeScriptTypes(source.replace(imports, "")).replace(/^export /gm, "")}\ngetAuthedUser;`,
    {
      atob,
      Response,
      Deno: { env: { get: (name) => env[name] } },
      createClient(url, key) {
        clients.push([url, key]);
        return { auth: { async getUser(token) {
          calls.push([url, key, token]);
          return response;
        } } };
      },
    },
  );

  function request(token) {
    const headers = { apikey: "caller-public" };
    if (token) headers.Authorization = `Bearer ${token}`;
    return new Request("https://ingress.example.invalid", { headers });
  }

  const claims = { sub: user.id, aud: "authenticated", session_id: "synthetic-session" };
  const bearer = `synthetic.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.stub`;
  assert.equal((await getAuthedUser(request(), {})).response.status, 401);
  assert.deepEqual(calls, []);
  const accepted = await getAuthedUser(request(bearer), {});
  assert.equal(accepted.ok, true);
  assert.equal(accepted.user.id, user.id);
  response = { data: { user: { id: "different-actor" } }, error: null };
  assert.equal((await getAuthedUser(request(bearer), {})).response.status, 401);
  response = { data: { user: null }, error: new Error("Invalid token") };
  assert.equal((await getAuthedUser(request(bearer), {})).response.status, 401);
  assert.deepEqual(clients, [[runtimeUrl, "runtime-public"], [runtimeUrl, "unused-for-auth"]]);
  assert.deepEqual(calls, Array.from({ length: 3 }, () => [runtimeUrl, "runtime-public", bearer]));
});
