import { createVerifier, parseBearer } from "./jwt.ts";
import {
  createUpstream,
  OPS_ORIGIN,
  OPS_RPC,
  STAGING_ORIGIN,
  STAGING_REF,
} from "./upstream.ts";

type JsonObject = Record<string, unknown>;

export type ProxyConfig = {
  runtimeUrl: string;
  runtimePublicKey: string;
  opsUrl: string;
  opsKey: string;
  diagnosticEnabled?: boolean;
};

type Dependencies = {
  fetcher?: typeof fetch;
  now?: () => number;
};

const STAGING_WEB_ORIGIN = "https://referidosapp-staging.netlify.app";
const PREVIEW = "fetch_dlq_purge_preview";
const DETAIL = "fetch_dlq_purge_events";
const DIAGNOSTIC = "diagnose_ops_service_role";

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function boundedInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number(value);
  return Number.isFinite(parsed)
    ? Math.min(max, Math.max(min, Math.trunc(parsed)))
    : fallback;
}

function isExactOrigin(value: string, origin: string): boolean {
  const normalized = value.trim();
  return normalized === origin || normalized === origin + "/";
}

function isRuntimePublicKey(value: string): boolean {
  if (
    value.startsWith("sb_publishable_") &&
    value.length > "sb_publishable_".length
  ) {
    return true;
  }

  // The legacy key comes from the environment. The API verifies it when used.
  const parts = value.split(".");
  if (parts.length !== 3) return false;
  try {
    const claims = asObject(
      JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"))),
    );
    return claims.role === "anon" && claims.ref === STAGING_REF;
  } catch {
    return false;
  }
}

function responseHeaders(origin: string | null): Headers {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Vary": "Origin",
  });
  if (origin === STAGING_WEB_ORIGIN) {
    headers.set("Access-Control-Allow-Origin", STAGING_WEB_ORIGIN);
    headers.set(
      "Access-Control-Allow-Headers",
      "authorization, x-client-info, apikey, content-type",
    );
    headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  }
  return headers;
}

export function createHandler(
  config: ProxyConfig,
  { fetcher = fetch, now }: Dependencies = {},
) {
  const upstream = createUpstream(fetcher);
  const clock = now ?? Date.now;
  const verifyJwt = createVerifier(upstream.loadJwks, clock);
  const publicKey = config.runtimePublicKey.trim();
  const opsKey = config.opsKey.trim();
  const runtimeConfigured = isExactOrigin(config.runtimeUrl, STAGING_ORIGIN) &&
    isRuntimePublicKey(publicKey);
  const opsConfigured = isExactOrigin(config.opsUrl, OPS_ORIGIN) &&
    opsKey.length > 0;
  const enabled = config.diagnosticEnabled === true;

  return async (req: Request): Promise<Response> => {
    const headers = responseHeaders(req.headers.get("origin"));
    const json = (status: number, body: JsonObject) => {
      const resultHeaders = new Headers(headers);
      resultHeaders.set("Content-Type", "application/json");
      return new Response(JSON.stringify(body), {
        status,
        headers: resultHeaders,
      });
    };
    const reject = (status: number, error: string) =>
      json(status, { ok: false, error });

    if (req.method === "OPTIONS") return new Response("ok", { headers });
    if (req.method !== "POST") return reject(405, "method_not_allowed");

    const authorization = req.headers.get("Authorization");
    if (!authorization) return reject(401, "missing_token");
    const token = parseBearer(authorization);
    if (!token) return reject(401, "unauthorized");
    if (!runtimeConfigured) return reject(503, "runtime_configuration_invalid");

    let expiresAt: number;
    try {
      const claims = await verifyJwt(token);
      if (!claims) return reject(401, "unauthorized");

      const user = asObject(await upstream.getUser(token, publicKey));
      if (user.id !== claims.sub || user.is_anonymous === true) {
        return reject(401, "unauthorized");
      }
      const verifiedFactor = Array.isArray(user.factors) &&
        user.factors.some((factor: unknown) =>
          asObject(factor).status === "verified"
        );
      if (verifiedFactor && claims.aal !== "aal2") {
        return reject(401, "mfa_required");
      }

      if (!await upstream.isSessionActive(token, publicKey)) {
        return reject(401, "session_inactive");
      }
      const profile = await upstream.getProfile(token, publicKey, claims.sub);
      if (!profile) return reject(404, "profile_not_found");
      if (asObject(profile).role !== "admin") return reject(403, "forbidden");
      expiresAt = claims.expiresAt;
    } catch {
      return reject(503, "authorization_unavailable");
    }

    const body = asObject(await req.json().catch(() => null));
    if (clock() >= expiresAt) return reject(401, "unauthorized");
    const action = asString(body.action);
    const isDiagnostic = enabled && action === DIAGNOSTIC;
    if (action !== PREVIEW && action !== DETAIL && !isDiagnostic) {
      return reject(400, "unsupported_action");
    }
    if (!opsConfigured) return reject(503, "ops_configuration_invalid");

    if (isDiagnostic) {
      let confirmed = false;
      try {
        confirmed = await upstream.checkOpsPrivilege(opsKey);
      } catch {
        // Upstream failures leave the privilege unconfirmed.
      }
      return json(confirmed ? 200 : 502, {
        environment: "staging",
        ok: confirmed,
        service_role_confirmed: confirmed,
        ...(confirmed ? {} : { error: "ops_privilege_unconfirmed" }),
      });
    }

    const payload = asObject(body.payload);
    try {
      if (action === PREVIEW) {
        const limit = boundedInteger(payload.limit, 50, 1, 200);
        const [summary, groups] = await Promise.all([
          upstream.readOpsRpc(OPS_RPC.summary, {}, opsKey),
          upstream.readOpsRpc(OPS_RPC.groups, { p_limit: limit }, opsKey),
        ]);
        if (!Array.isArray(summary) || !Array.isArray(groups)) {
          return reject(502, "proxy_action_failed");
        }
        return json(200, {
          ok: true,
          action,
          data: {
            summary: summary[0] ?? {
              next_purge_at: null,
              total_events: 0,
              total_groups: 0,
              approx_raw_event_bytes: 0,
              first_expires_at: null,
              last_expires_at: null,
            },
            groups,
          },
        });
      }

      const rows = await upstream.readOpsRpc(OPS_RPC.events, {
        p_group_key: asString(payload.groupKey) || null,
        p_limit: boundedInteger(payload.limit, 100, 1, 200),
        p_offset: boundedInteger(payload.offset, 0, 0, 2_147_483_647),
      }, opsKey);
      if (!Array.isArray(rows)) return reject(502, "proxy_action_failed");
      const first = asObject(rows[0]);
      const totalCount = Number(first.total_count);
      return json(200, {
        ok: true,
        action,
        data: {
          total_count: Number.isFinite(totalCount) ? totalCount : 0,
          next_purge_at: asString(first.next_purge_at),
          events: rows.map((row) => {
            const event = { ...asObject(row) };
            delete event.total_count;
            return event;
          }),
        },
      });
    } catch {
      return reject(502, "proxy_action_failed");
    }
  };
}
