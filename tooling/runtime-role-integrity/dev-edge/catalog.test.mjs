import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const packageRoot = process.env.RUNTIME_ROLE_EDGE_PACKAGE;
const slug = "support-anon-categories";

function source(file, fallback) {
  return readFileSync(
    packageRoot
      ? join(packageRoot, "candidate", slug, "supabase", "functions", file)
      : new URL(fallback, import.meta.url),
    "utf8",
  );
}

function loadTypescript(input, dependencies) {
  const { outputText } = ts.transpileModule(input, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  runInNewContext(outputText, {
    exports,
    require(specifier) {
      assert.ok(Object.hasOwn(dependencies, specifier), specifier);
      return dependencies[specifier];
    },
    Response,
  }, { timeout: 1_000 });
  return exports;
}

function setup({ app = "prelaunch_web", macros = [], readError = false } = {}) {
  const calls = [];
  let handler;
  const common = {
    CATEGORY_LABELS: { ayuda: "Ayuda" },
    corsHeaders: () => ({}),
    jsonResponse: (body, status) => Response.json(body, { status }),
    safeTrim: (value, max) => typeof value === "string" ? value.trim().slice(0, max) : "",
    supabaseAdmin: {
      async rpc(name, params) {
        assert.equal(name, "support_resolve_cached_app_channel");
        calls.push(["read-alias", params.p_value]);
        return { data: app };
      },
      from(table) {
        assert.ok(["support_macros_cache", "support_macro_categories_cache"].includes(table));
        return {
          select() {
            return {
              async in(column, values) {
                assert.equal(column, "status");
                assert.equal(values.join(","), "published,active");
                calls.push(["read-cache", table]);
                return table === "support_macros_cache"
                  ? { data: macros, error: readError ? { message: "fixture database error" } : null }
                  : { data: [], error: null };
              },
            };
          },
        };
      },
    },
  };
  const catalog = loadTypescript(
    source("_shared/supportMacroCatalog.ts", "../../../apps/referidos-app/supabase/functions/_shared/supportMacroCatalog.ts"),
    { "./support.ts": common },
  );
  loadTypescript(source(slug + "/index.ts", "./support-anon-categories.ts"), {
    "https://deno.land/std@0.193.0/http/server.ts": { serve: (implementation) => { handler = implementation; } },
    "../_shared/support.ts": common,
    "../_shared/supportMacroCatalog.ts": catalog,
  });
  return {
    calls,
    send(body, method = "POST") {
      return handler(new Request("https://fixture.invalid/categories", {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
      }));
    },
  };
}

test("the public category handler uses only local reads and retains anonymous audience filtering", async () => {
  const fixture = setup({ macros: [
    { id: "public", category_code: "ayuda", audience_roles: ["anonimo"], app_targets: ["prelaunch_web"] },
    { id: "staff", category_code: "interno", audience_roles: ["admin"], app_targets: ["prelaunch_web"] },
  ] });
  const response = await fixture.send({ app_channel: "landing", force_full: true });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).categories.map(({ code }) => code), ["ayuda"]);
  assert.deepEqual(fixture.calls, [
    ["read-alias", "landing"],
    ["read-cache", "support_macros_cache"],
    ["read-cache", "support_macro_categories_cache"],
  ]);
});

test("cache misses and errors never dispatch jobs and preflight performs no reads", async () => {
  const empty = setup({ app: null });
  assert.equal((await empty.send(undefined, "OPTIONS")).status, 200);
  assert.equal((await empty.send(undefined, "GET")).status, 405);
  assert.deepEqual(empty.calls, []);
  const fallback = await empty.send({ app_channel: "android" });
  assert.equal(fallback.status, 200);
  assert.deepEqual(await fallback.json(), { ok: true, app_channel: "android_app", categories: [] });
  assert.equal(empty.calls.length, 3);
  const failing = setup({ readError: true });
  const unavailable = await failing.send(null);
  assert.equal(unavailable.status, 500);
  assert.deepEqual(await unavailable.json(), { ok: false, error: "category_catalog_unavailable" });
  assert.equal(failing.calls.length, 3);
});
