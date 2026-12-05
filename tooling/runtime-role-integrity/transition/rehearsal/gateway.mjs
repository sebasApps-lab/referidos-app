import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

const manifest = JSON.parse(readFileSync("/lab/functions.json", "utf8"));
const local = JSON.parse(readFileSync("/lab/status.json", "utf8"));
if (new URL(local.API_URL).origin !== "http://127.0.0.1:55441") {
  throw new Error("Expected local Supabase status");
}
const auth = "http://supabase_auth_ri9752lab:9999";
const rest = "http://supabase_rest_ri9752lab:3000";
const edge = "http://ri9752lab-edge:9000";
const modes = new Set(["baseline", "hold", "sql", "final"]);
let phase = "hold";
let inflight = 0;
let opsCalls = 0;
let blockedOps = null;
let pauseNextOps = false;
let dropNextAuthResponse = false;
let droppedAuthResponses = 0;

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function snapshot() {
  return {
    phase,
    inflight,
    opsCalls,
    opsWaiting: blockedOps !== null,
    droppedAuthResponses,
  };
}

async function selectPhase(next) {
  if (!modes.has(next)) return false;
  if (next === "hold") {
    phase = next;
    return true;
  }
  if (inflight !== 0) return false;
  const check = await fetch(
    rest + "/usuarios?select=password_rotation_version&limit=0",
    {
      headers: { authorization: "Bearer " + local.SERVICE_ROLE_KEY },
      signal: AbortSignal.timeout(5000),
    },
  );
  const details = await check.json();
  if (next === "baseline" ? details?.code !== "42703" : !check.ok) return false;
  phase = next;
  return true;
}

async function body(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 65536) throw new Error("lab_request_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function proxy(req, res, url, loseResponse = false) {
  const headers = new Headers();
  for (
    const name of [
      "apikey",
      "authorization",
      "content-type",
      "accept",
      "prefer",
      "origin",
      "user-agent",
    ]
  ) {
    if (req.headers[name]) headers.set(name, req.headers[name]);
  }
  const data = ["HEAD", "GET", "OPTIONS"].includes(req.method)
    ? undefined
    : await body(req);
  const result = await fetch(url, {
    method: req.method,
    headers,
    body: data,
    redirect: "error",
    signal: AbortSignal.timeout(12000),
  });
  if (loseResponse && result.ok) {
    await result.arrayBuffer();
    droppedAuthResponses += 1;
    res.destroy();
    return;
  }
  const output = new Headers(result.headers);
  for (
    const name of [
      "transfer-encoding",
      "content-encoding",
      "content-length",
      "connection",
    ]
  ) {
    output.delete(name);
  }
  res.writeHead(result.status, Object.fromEntries(output));
  res.end(Buffer.from(await result.arrayBuffer()));
}

async function handle(req, res) {
  if (!req.url?.startsWith("/") || req.url.startsWith("//")) {
    return json(res, 400, {});
  }
  const { pathname, search } = new URL(
    req.url,
    "https://ri9752lab.invalid:9443",
  );
  if (req.headers.host === "ops.ri9752lab.invalid:9443") {
    opsCalls += 1;
    if (pauseNextOps) {
      pauseNextOps = false;
      await new Promise((resolve) => {
        blockedOps = resolve;
      });
    }
    if (pathname.startsWith("/rest/v1/rpc/ops_telemetry_ingest_dlq_")) {
      return json(res, 200, []);
    }
    return json(res, 200, { ok: true });
  }
  if (req.headers.host !== "ri9752lab.invalid:9443") return json(res, 400, {});
  if (pathname === "/__lab/state" && req.method === "GET") {
    return json(res, 200, snapshot());
  }
  if (pathname === "/__lab/control" && req.method === "POST") {
    const control = JSON.parse(await body(req));
    if (control.phase && !(await selectPhase(control.phase))) {
      return json(res, 409, { code: "lab_transition_blocked" });
    }
    if (control.pauseNextOps === true) pauseNextOps = true;
    if (control.dropNextAuthResponse === true) dropNextAuthResponse = true;
    if (control.releaseOps === true && blockedOps) {
      blockedOps();
      blockedOps = null;
    }
    return json(res, 200, snapshot());
  }
  if (pathname.startsWith("/auth/v1/")) {
    const lose = dropNextAuthResponse && pathname === "/auth/v1/user" &&
      req.method === "PUT";
    if (lose) dropNextAuthResponse = false;
    return await proxy(req, res, auth + pathname.slice(8) + search, lose);
  }
  if (pathname.startsWith("/rest/v1/")) {
    return await proxy(req, res, rest + pathname.slice(8) + search);
  }
  const match = /^\/functions\/v1\/([a-z][a-z0-9-]*)$/.exec(pathname);
  if (!match || !Object.hasOwn(manifest, match[1])) return json(res, 404, {});
  const [, slug] = match;
  if (manifest[slug].verifyJwt && req.method !== "OPTIONS") {
    const user = await fetch(auth + "/user", {
      headers: { authorization: req.headers.authorization ?? "" },
      redirect: "error",
      signal: AbortSignal.timeout(4000),
    });
    await user.body?.cancel();
    if (!user.ok) return json(res, 401, { code: "lab_gateway_jwt" });
  }
  const allowLegacyRead = phase === "baseline" &&
    slug === "ops-telemetry-admin-proxy";
  const activeCandidate = manifest[slug].early || phase === "final" ||
    phase === "sql" && slug !== "set-password";
  const variant = allowLegacyRead
    ? "restore"
    : activeCandidate
    ? "candidate"
    : "hold";
  inflight += Number(variant === "restore");
  try {
    await proxy(req, res, edge + "/" + variant + "/" + slug);
  } finally {
    inflight -= Number(variant === "restore");
  }
}

createServer({
  key: readFileSync("/lab/tls/key.pem"),
  cert: readFileSync("/lab/tls/server.pem"),
}, (req, res) => {
  handle(req, res).catch(() => {
    if (!res.headersSent && !res.destroyed) {
      return json(res, 502, { code: "lab_upstream_failed" });
    }
    res.destroy();
  });
}).listen(9443);
