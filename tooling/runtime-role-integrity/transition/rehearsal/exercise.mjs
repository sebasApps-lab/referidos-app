import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { setTimeout } from "node:timers/promises";

const url = "https://ri9752lab.invalid:9443";
const saved = JSON.parse(readFileSync("/lab/status.json", "utf8"));
const functions = JSON.parse(readFileSync("/lab/functions.json", "utf8"));
assert.equal(new URL(saved.API_URL).hostname, "127.0.0.1");
const service = saved.SERVICE_ROLE_KEY;
const anonymous = saved.ANON_KEY;
const passwords = {
  temporary: "LocalFixture-Temporary-1!",
  changed: "LocalFixture-Rotated-2!",
  lost: "LocalFixture-LostResponse-3!",
  recovery: "LocalFixture-Recovered-4!",
};
const dev = "browser-fixture-9752";
const stateFile = "/lab/output/session.local.json";
const evidenceFile = "/lab/output/local-results.json";
const phase = process.argv[2];
let evidence = [];
let step = "initial verification";
let accounts = {};
const report = (name, detail = {}) => {
  const result = { name, status: "pass", ...detail };
  evidence = evidence.filter((entry) => entry.name !== name);
  evidence.push(result);
  console.log(JSON.stringify(result));
};

async function req(
  path,
  { method = "GET", token = anonymous, data, prefer } = {},
) {
  assert(path.startsWith("/") && !path.startsWith("//"));
  const response = await fetch(url + path, {
    method,
    headers: {
      "authorization": "Bearer " + token,
      "apikey": saved.PUBLISHABLE_KEY,
      "content-type": "application/json",
      ...(prefer ? { prefer } : {}),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
    redirect: "error",
    signal: AbortSignal.timeout(16000),
  });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, body };
}
function expect(result, code, error) {
  assert.equal(
    result.status,
    code,
    `status at ${step} (code ${
      result.body?.code ?? result.body?.error ?? "-"
    })`,
  );
  if (error) assert.equal(result.body?.code ?? result.body?.error, error);
  return result.body;
}
const control = async (data) =>
  expect(await req("/__lab/control", { method: "POST", data }), 200);
const routing = async () => expect(await req("/__lab/state"), 200);
const rpc = (name, token) => req("/rest/v1/rpc/" + name, { token });
const fx = (name, token, data = {}) =>
  req("/functions/v1/" + name, { method: "POST", token, data });
const adminRead = (token) =>
  fx("ops-telemetry-admin-proxy", token, { action: "fetch_dlq_purge_preview" });
const register = async (token, deviceId) =>
  expect(
    await fx("session-register", token, {
      device_id: deviceId,
      platform: "web",
    }),
    200,
  );
const login = async (email, password = passwords.temporary) =>
  expect(
    await req("/auth/v1/token?grant_type=password", {
      method: "POST",
      data: { email, password },
    }),
    200,
  );
const tokenOf = (session) => session.access_token;
const claim = (session) =>
  JSON.parse(Buffer.from(tokenOf(session).split(".")[1], "base64url"));

async function signup(label, options = {}) {
  step = "sign up " + label;
  const email = `${label}-${randomUUID().slice(0, 8)}@example.com`;
  const reply = expect(
    await req("/auth/v1/signup", {
      method: "POST",
      data: { email, password: passwords.temporary },
    }),
    200,
  );
  const session = tokenOf(reply) ? reply : await login(email);
  assert.equal(claim(session).iss, "http://127.0.0.1:55441/auth/v1");
  const userId = session.user.id;
  await register(tokenOf(session), dev + "-" + label);
  const role = options.role || "cliente";
  const entry = {
    id_auth: userId,
    email,
    nombre: "Fixture",
    apellido: "Synthetic",
    role,
    account_status: role === "negocio" ? "pending" : "active",
  };
  await expect(
    await req("/rest/v1/usuarios", {
      method: "POST",
      token: tokenOf(session),
      data: entry,
      prefer: "return=minimal",
    }),
    201,
  );
  if (options.staff) {
    await changeProfile(userId, {
      role: options.staff,
      must_change_password: options.rotate ?? false,
    });
  }
  return { email, userId, session };
}

async function changeProfile(id, data) {
  return expect(
    await req("/rest/v1/usuarios?id_auth=eq." + id, {
      method: "PATCH",
      token: service,
      data,
      prefer: "return=minimal",
    }),
    204,
  );
}
async function profile(id) {
  const rows = expect(
    await req(
      "/rest/v1/usuarios?id_auth=eq." + id +
        "&select=role,account_status,must_change_password,has_password,nombre",
      {
        token: service,
      },
    ),
    200,
  );
  assert.equal(rows.length, 1);
  return rows[0];
}

async function baseline() {
  await control({ phase: "baseline" });
  accounts.admin = await signup("admin-fixture", { staff: "admin" });
  accounts.support = await signup("support-fixture", {
    staff: "soporte",
    rotate: true,
  });
  const admin = tokenOf(accounts.admin.session);
  step = "legacy privileged read already in flight";
  const initialCalls = (await routing()).opsCalls;
  const expectedCalls = initialCalls + 2;
  await control({ pauseNextOps: true });
  const pending = adminRead(admin);
  try {
    let active;
    for (let n = 0; n < 40; n += 1) {
      active = await routing();
      if (active.opsWaiting && active.opsCalls === expectedCalls) break;
      await setTimeout(100);
    }
    assert.equal(active.opsWaiting, true);
    assert.equal(active.inflight, 1);
    await control({ phase: "hold" });
    expect(await adminRead(admin), 503, "security_transition_paused");
    expect(
      await req("/__lab/control", { method: "POST", data: { phase: "sql" } }),
      409,
      "lab_transition_blocked",
    );
    expect(
      await fx("support-ops-proxy", admin),
      503,
      "security_transition_paused",
    );
    expect(
      await fx("support-admin-create-user", admin),
      503,
      "security_transition_paused",
    );
    expect(
      await fx("set-password", admin, { password: passwords.changed }),
      503,
      "password_change_paused",
    );
    const held = await routing();
    assert.equal(held.opsCalls, expectedCalls);
    assert.equal(held.inflight, 1);
  } finally {
    await control({ phase: "hold", releaseOps: true });
  }
  expect(await pending, 200);
  assert.equal((await routing()).inflight, 0);
  step = "deny every affected route while the SQL is pending";
  const heldRoutes = Object.entries(functions).filter(([, config]) =>
    !config.early
  );
  for (const [slug] of heldRoutes) {
    const code = slug === "set-password"
      ? "password_change_paused"
      : "security_transition_paused";
    expect(await fx(slug, admin), 503, code);
  }
  assert.equal((await routing()).opsCalls, expectedCalls);
  await login(accounts.support.email);
  report("hold_and_legacy_drain", {
    oldRequest: 200,
    newRequests: 503,
    inflightAfter: 0,
    heldRoutes: heldRoutes.length,
  });
}

async function sqlActive() {
  step = "privileged holds during SQL verification";
  const admin = tokenOf(accounts.admin.session);
  const current = (await routing()).phase;
  assert(current === "hold" || current === "sql");
  await control({ phase: "hold" });
  expect(
    await req("/__lab/control", {
      method: "POST",
      data: { phase: "baseline" },
    }),
    409,
    "lab_transition_blocked",
  );
  expect(await adminRead(admin), 503, "security_transition_paused");
  expect(
    await fx("set-password", admin, { password: passwords.changed }),
    503,
    "password_change_paused",
  );
  const state = expect(
    await req("/rest/v1/usuarios?select=password_rotation_version&limit=0", {
      token: service,
    }),
    200,
  );
  assert.deepEqual(state, []);
  await control({ phase: "sql" });
  accounts.client = await signup("client-fixture");
  accounts.business = await signup("business-fixture", { role: "negocio" });
  const client = tokenOf(accounts.client.session);
  assert.equal((await profile(accounts.client.userId)).role, "cliente");
  assert.equal(
    (await profile(accounts.business.userId)).account_status,
    "pending",
  );
  step = "direct PostgreSQL permissions through PostgREST";
  expect(
    await req("/rest/v1/usuarios?id_auth=eq." + accounts.client.userId, {
      method: "PATCH",
      token: client,
      data: { nombre: "Edited fixture" },
      prefer: "return=minimal",
    }),
    204,
  );
  assert.equal(
    (await profile(accounts.client.userId)).nombre,
    "Edited fixture",
  );
  expect(
    await req("/rest/v1/usuarios?id_auth=eq." + accounts.client.userId, {
      method: "PATCH",
      token: client,
      data: { role: "admin" },
    }),
    403,
  );
  expect(
    await req("/rest/v1/usuarios?id_auth=eq." + accounts.support.userId, {
      method: "PATCH",
      token: tokenOf(accounts.support.session),
      data: { must_change_password: false },
    }),
    403,
  );
  expect(
    await req(
      "/rest/v1/user_session_devices?user_id=eq." + accounts.client.userId,
      {
        method: "PATCH",
        token: client,
        data: { revoked_at: null },
      },
    ),
    403,
  );
  expect(
    await req("/rest/v1/rpc/support_cleanup", {
      method: "POST",
      token: client,
      data: {},
    }),
    403,
  );
  expect(
    await req("/rest/v1/rpc/support_macros_trigger_cold_dispatch", {
      method: "POST",
      token: client,
      data: {},
    }),
    403,
  );
  const result = await req("/rest/v1/rpc/runtime_confirm_password_rotation", {
    method: "POST",
    token: client,
    data: {
      p_auth_user_id: accounts.client.userId,
      p_password_rotation_version: "00000000-0000-0000-0000-000000000000",
    },
  });
  expect(result, 403);
  expect(
    await req("/auth/v1/user", {
      method: "PUT",
      token: client,
      data: { data: { role: "admin" } },
    }),
    200,
  );
  assert.equal((await profile(accounts.client.userId)).role, "cliente");
  report("real_auth_registration_and_rest_permissions", {
    cliente: 201,
    negocio: 201,
    profileEdit: 204,
    unauthorizedWrites: 403,
  });
  step = "privileged Edge authorization and ordinary ticket";
  const calls = (await routing()).opsCalls;
  expect(await adminRead(client), 403);
  expect(await fx("support-ops-proxy", client), 403);
  expect(await fx("support-admin-create-user", client), 403);
  expect(
    await fx("support-admin-create-user", tokenOf(accounts.support.session)),
    403,
  );
  expect(
    await fx("support-create-thread", tokenOf(accounts.support.session), {
      summary: "Pending fixture staff ticket",
      origin_source: "admin_support",
    }),
    403,
    "password_change_required",
  );
  const catalog = expect(
    await fx("support-anon-categories", undefined, { app_channel: "pwa" }),
    200,
  );
  assert.deepEqual(catalog.categories, []);
  const ticket = expect(
    await fx("support-create-thread", client, { summary: "Synthetic ticket" }),
    200,
  );
  assert.equal(ticket.ok, true);
  assert.equal((await routing()).opsCalls, calls);
  expect(await adminRead(admin), 200);
  step = "authorized staff provisioning through Auth Admin";
  const email = `staff-fixture-${randomUUID().slice(0, 8)}@example.com`;
  const provisioned = expect(
    await fx("support-admin-create-user", admin, {
      email,
      nombre: "Fixture",
      apellido: "Provisioned",
      role: "soporte",
    }),
    200,
  );
  assert.equal(provisioned.ok, true);
  const session = await login(email, provisioned.password);
  await register(tokenOf(session), dev + "-provisioned");
  const userId = session.user.id;
  const issued = await profile(userId);
  assert.equal(issued.role, "soporte");
  assert.equal(issued.must_change_password, true);
  accounts.newStaff = { userId, email, session };
  report("staff_gates_and_user_ticket", {
    unauthorizedOpsCalls: 0,
    ticket: 200,
    adminRead: 200,
    adminProvisioned: true,
    temporaryPasswordAccepted: true,
  });
}

async function final() {
  const staff = accounts.newStaff;
  let session = staff.session;
  let token = tokenOf(session);
  step = "temporary password and held profile";
  assert.equal((await profile(staff.userId)).must_change_password, true);
  expect(
    await fx("set-password", token, { password: passwords.changed }),
    503,
    "password_change_paused",
  );
  expect(
    await req("/auth/v1/user", {
      method: "PUT",
      token,
      data: { password: passwords.changed },
    }),
    200,
  );
  assert.equal((await profile(staff.userId)).must_change_password, true);
  session = await login(staff.email, passwords.changed);
  token = tokenOf(session);
  await register(token, dev + "-direct-auth");
  await control({ phase: "final" });
  expect(
    await fx("set-password", token, { password: passwords.changed }),
    422,
    "same_password",
  );
  assert.equal((await profile(staff.userId)).must_change_password, true);
  const droppedBefore = (await routing()).droppedAuthResponses;
  await control({ dropNextAuthResponse: true });
  step = "lost Auth response after committed password";
  expect(
    await fx("set-password", token, { password: passwords.lost }),
    503,
    "password_change_outcome_unknown",
  );
  assert.equal((await routing()).droppedAuthResponses, droppedBefore + 1);
  assert.equal((await profile(staff.userId)).must_change_password, true);
  session = await login(staff.email, passwords.lost);
  token = tokenOf(session);
  await register(token, dev + "-recovery");
  step = "valid recovery change releases rotation";
  expect(
    await fx("set-password", token, { password: passwords.recovery }),
    200,
  );
  const profileState = await profile(staff.userId);
  assert.equal(profileState.must_change_password, false);
  assert.equal(profileState.has_password, true);
  const recovered = await login(staff.email, passwords.recovery);
  await register(tokenOf(recovered), dev + "-post-rotation");
  const staffTicket = expect(
    await fx("support-create-thread", tokenOf(recovered), {
      summary: "Authorized fixture staff ticket",
      origin_source: "admin_support",
    }),
    200,
  );
  assert.equal(staffTicket.ok, true);
  report("real_password_change_recovery", {
    directAuthStillPending: true,
    duplicatePassword: 422,
    unknown: 503,
    recovered: 200,
    rotationCleared: true,
    staffTicket: 200,
  });

  step = "refresh and device revoke";
  const admin = accounts.admin;
  const refreshed = expect(
    await req("/auth/v1/token?grant_type=refresh_token", {
      method: "POST",
      data: { refresh_token: admin.session.refresh_token },
    }),
    200,
  );
  assert.equal(claim(refreshed).session_id, claim(admin.session).session_id);
  const tokenAdmin = tokenOf(refreshed);
  assert.equal(
    expect(await rpc("is_current_session_valid", tokenAdmin), 200),
    true,
  );
  const another = await login(admin.email);
  await register(tokenOf(another), dev + "-second-admin-device");
  expect(await fx("session-list", tokenAdmin), 200);
  expect(
    await fx("session-revoke", tokenAdmin, {
      session_id: claim(another).session_id,
    }),
    200,
  );
  assert.equal(
    expect(await rpc("is_current_session_valid", tokenOf(another)), 200),
    false,
  );
  const before = (await routing()).opsCalls;
  expect(await adminRead(tokenOf(another)), 401);
  assert.equal((await routing()).opsCalls, before);
  expect(await adminRead(tokenAdmin), 200);
  report("real_auth_refresh_and_edge_device_revocation", {
    sameSessionId: true,
    revokedProxy: 401,
    activeProxy: 200,
    deniedOpsCalls: 0,
  });
}

try {
  if (phase === "baseline") await baseline();
  else if (phase === "sql" || phase === "final") {
    ({ evidence, accounts } = JSON.parse(readFileSync(stateFile, "utf8")));
    if (phase === "sql") await sqlActive();
    else await final();
  } else throw new Error("Choose baseline, sql or final");
  writeFileSync(stateFile, JSON.stringify({ evidence, accounts }), {
    mode: 0o600,
  });
  writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2));
} catch (error) {
  console.error(
    JSON.stringify({
      failed: step,
      kind: error.name,
      assertion: error.message.split("\n")[0],
    }),
  );
  process.exitCode = 1;
}
