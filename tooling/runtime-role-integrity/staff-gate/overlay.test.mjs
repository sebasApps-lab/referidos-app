import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { renderOverlay } from "./render-overlay.mjs";

const ROOT = new URL("../../../", import.meta.url);
const FUNCTIONS = "apps/referidos-app/supabase/functions/";
const { plan, files } = await renderOverlay();
const devPackage = process.env.RUNTIME_ROLE_EDGE_PACKAGE;
function packaged(slug, side) {
  return join(devPackage, side, slug, "supabase", "functions", slug, "index.ts");
}

if (devPackage) {
  for (const { slug } of plan) {
    files.set(FUNCTIONS + slug + "/index.ts", await readFile(packaged(slug, "candidate"), "utf8"));
  }
}

function compile(file, source) {
  const result = ts.transpileModule(source, {
    fileName: file,
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  assert.deepEqual(
    result.diagnostics.map((diagnostic) =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")
    ),
    [],
    file,
  );
  return result.outputText;
}

test("all pinned sources render syntactically and recovery/public/callback handlers stay outside the overlay", () => {
  for (const [file, source] of files) compile(file, source);
  for (
    const slug of [
      "onboarding",
      "set-password",
      "session-register",
      "session-list",
      "session-revoke",
      "session-revoke-all",
      "support-create-anon-thread",
      "support-anon-thread-status",
      "support-anon-cancel-thread",
      "support-retake-thread",
      "support-cancel-thread",
      "support-webhook-whatsapp",
      "validate-registration-code",
      "validate-registration",
      "versioning-deploy-callback",
      "versioning-runtime-migrations",
    ]
  ) {
    assert.equal(files.has(FUNCTIONS + slug + "/index.ts"), false, slug);
  }
  assert.ok([...files.keys()].every((file) => file.startsWith(FUNCTIONS)));
  assert.ok(
    plan.every(({ slug }) =>
      files.get(FUNCTIONS + slug + "/index.ts").includes(
        "await authorizeRuntimeStaff(req,",
      )
    ),
  );
});

test("validated machine branches and owner-only ticket creation retain their existing flow", async () => {
  const humanBranch = {
    "ops-telemetry-sync-dispatch": "if (!internalCronCall) {",
    "ops-support-apps-sync-dispatch": "if (!internalProxyCall) {",
    "ops-support-macros-sync-dispatch": "if (!internalAuthCall) {",
  };
  for (const [slug, marker] of Object.entries(humanBranch)) {
    const file = FUNCTIONS + slug + "/index.ts";
    const source = await readFile(devPackage ? packaged(slug, "restore") : new URL(file, ROOT), "utf8");
    const oldPrefix = source.replace(/\r\n/g, "\n").split(marker)[0];
    const newSource = files.get(file);
    assert.ok(
      newSource.includes(
        marker + "\n    const staffAccess = await authorizeRuntimeStaff",
      ),
    );
    const machineAuthorization = slug === "ops-telemetry-sync-dispatch"
      ? oldPrefix.slice(oldPrefix.indexOf("async function validateCronToken("), oldPrefix.indexOf("async function claimRows("))
      : oldPrefix;
    for (const line of machineAuthorization.split("\n")) {
      if (!/\b(requireAuthUser|getUsuarioByAuthId)\b/.test(line)) {
        assert.ok(newSource.includes(line));
      }
    }
  }
  const mixed = files.get(FUNCTIONS + "support-create-thread/index.ts");
  assert.ok(
    mixed.includes(
      'if (originSource === "admin_support") {\n    const staffAccess = await authorizeRuntimeStaff',
    ),
  );
  assert.ok(
    mixed.includes(
      "const { user, error: authErr } = await requireAuthUser(token);",
    ),
  );
});

function activateProxy(slug, decision) {
  const file = FUNCTIONS + slug + "/index.ts";
  let handler;
  const authorizationPolicies = [];
  let privilegedCalls = 0;
  const preventUpstream = () => {
    privilegedCalls++;
    throw new Error("Unexpected privileged call in local test");
  };
  const fakeEnvironment = {
    SUPPORT_OPS_URL: "https://fixture.invalid",
    SUPPORT_OPS_SECRET_KEY: "sb_secret_fixture_only",
    SUPPORT_OPS_SHARED_TOKEN: "fixture-shared-token",
    VERSIONING_OPS_URL: "https://fixture.invalid",
    VERSIONING_OPS_SECRET_KEY: "sb_secret_fixture_only",
    VERSIONING_PROXY_SHARED_TOKEN: "fixture-shared-token",
  };
  const moduleStubs = {
    "../_shared/staff-runtime.ts": {
      authorizeRuntimeStaff(_request, roles) {
        authorizationPolicies.push([...roles]);
        return Promise.resolve(decision);
      },
    },
    "https://deno.land/std@0.193.0/http/server.ts": {
      serve(implementation) {
        handler = implementation;
      },
    },
    "https://esm.sh/@supabase/supabase-js@2": {
      createClient() {
        return { from: preventUpstream, rpc: preventUpstream };
      },
    },
    "../_shared/support.ts": {
      corsHeaders: () => ({}),
      jsonResponse: (body, status) => Response.json(body, { status }),
    },
  };
  runInNewContext(compile(file, files.get(file)), {
    exports: {},
    require(specifier) {
      assert.ok(Object.hasOwn(moduleStubs, specifier), specifier);
      return moduleStubs[specifier];
    },
    Deno: { env: { get: (name) => fakeEnvironment[name] } },
    Request,
    Response,
    URL,
    fetch: preventUpstream,
  }, { filename: file, timeout: 1_000 });
  assert.equal(typeof handler, "function");
  return {
    authorizationPolicies,
    privilegedCalls: () => privilegedCalls,
    handle(action) {
      return handler(
        new Request("https://fixture.invalid/function", {
          method: "POST",
          headers: { Authorization: "Bearer fixture" },
          body: JSON.stringify({ action }),
        }),
      );
    },
  };
}

test("runtime DLQ, Support and versioning proxies return the staff denial before calling Ops", async () => {
  const routes = [
    ["ops-telemetry-admin-proxy", "fetch_dlq_purge_preview"],
    ["support-ops-proxy", "list_catalog"],
    ["versioning-ops-proxy", "fetch_deploy_requests"],
  ];
  for (const [slug, action] of routes) {
    for (
      const decision of [
        { ok: false, status: 401, error: "session_inactive" },
        { ok: false, status: 403, error: "password_change_required" },
      ]
    ) {
      const fixture = activateProxy(slug, decision);
      const result = await fixture.handle(action);
      assert.equal(result.status, decision.status, slug);
      assert.deepEqual(await result.json(), {
        ok: false,
        error: decision.error,
      }, slug);
      assert.deepEqual(fixture.authorizationPolicies, [["admin"]]);
      assert.equal(fixture.privilegedCalls(), 0);
    }
  }
});

test("the DEV DLQ replacement keeps the existing action list without the diagnostic", {
  skip: !devPackage,
}, async () => {
  const slug = "ops-telemetry-admin-proxy";
  const fixture = activateProxy(slug, { ok: true, profile: { id: "admin-fixture" } });
  const response = await fixture.handle("diagnose_ops_service_role");
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "unsupported_action");
  assert.equal(fixture.privilegedCalls(), 0);
});
