export const STAGING_REF = "iegjfeaadayfvqockwov";
export const STAGING_ORIGIN = `https://${STAGING_REF}.supabase.co`;
export const OPS_ORIGIN = "https://ymhaveuksdzlfuecvkmx.supabase.co";

export const OPS_RPC = Object.freeze(
  {
    summary: "ops_telemetry_ingest_dlq_summary_for_next_purge",
    groups: "ops_telemetry_ingest_dlq_groups_for_next_purge",
    events: "ops_telemetry_ingest_dlq_events_for_next_purge",
  } as const,
);

type OpsRpc = typeof OPS_RPC[keyof typeof OPS_RPC];

const OPS_RPCS = new Set<OpsRpc>(Object.values(OPS_RPC));
const REQUEST_TIMEOUT_MS = 5_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMPACT_JWT = /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/;

function runtimeHeaders(token: string, publicKey: string) {
  return { apikey: publicKey, authorization: `Bearer ${token}` };
}

function opsHeaders(opsKey: string): Record<string, string> {
  if (opsKey.startsWith("sb_secret_") && opsKey.length > "sb_secret_".length) {
    return { apikey: opsKey };
  }
  if (COMPACT_JWT.test(opsKey)) {
    return { apikey: opsKey, authorization: `Bearer ${opsKey}` };
  }
  throw new Error("invalid_ops_credential_format");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.ok) throw new Error("upstream_response_failed");
  try {
    return await response.json();
  } catch {
    throw new Error("invalid_upstream_response");
  }
}

export function createUpstream(fetcher: typeof fetch) {
  async function request(
    url: string | URL,
    init: RequestInit,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await fetcher(url.toString(), {
        ...init,
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new Error("upstream_request_failed");
    }
    if (
      response.redirected || (response.status >= 300 && response.status < 400)
    ) {
      throw new Error("upstream_redirect_rejected");
    }
    return response;
  }

  return {
    async loadJwks(): Promise<unknown> {
      const response = await request(
        `${STAGING_ORIGIN}/auth/v1/.well-known/jwks.json`,
        {
          method: "GET",
        },
      );
      return readJson(response);
    },

    async getUser(token: string, publicKey: string): Promise<unknown | null> {
      const response = await request(`${STAGING_ORIGIN}/auth/v1/user`, {
        method: "GET",
        headers: runtimeHeaders(token, publicKey),
      });
      if (response.status === 401 || response.status === 403) return null;
      const user = await readJson(response);
      if (!isRecord(user)) throw new Error("invalid_upstream_user");
      return user;
    },

    async isSessionActive(token: string, publicKey: string): Promise<boolean> {
      const response = await request(
        `${STAGING_ORIGIN}/rest/v1/rpc/is_current_session_valid`,
        {
          method: "GET",
          headers: runtimeHeaders(token, publicKey),
        },
      );
      const active = await readJson(response);
      if (typeof active !== "boolean") {
        throw new Error("invalid_upstream_session_status");
      }
      return active;
    },

    async getProfile(
      token: string,
      publicKey: string,
      userId: string,
    ): Promise<unknown | null> {
      if (!UUID.test(userId)) throw new Error("invalid_profile_user_id");
      const url = new URL("/rest/v1/usuarios", STAGING_ORIGIN);
      url.searchParams.set("select", "role");
      url.searchParams.set("id_auth", `eq.${userId}`);
      url.searchParams.set("order", "id.desc");
      url.searchParams.set("limit", "1");

      const response = await request(url, {
        method: "GET",
        headers: runtimeHeaders(token, publicKey),
      });
      const rows = await readJson(response);
      if (!Array.isArray(rows) || rows.length > 1) {
        throw new Error("invalid_upstream_profile");
      }
      if (rows.length === 0) return null;
      if (!isRecord(rows[0])) throw new Error("invalid_upstream_profile");
      return rows[0];
    },

    async readOpsRpc(
      rpc: OpsRpc,
      body: Record<string, unknown>,
      opsKey: string,
    ): Promise<unknown> {
      if (!OPS_RPCS.has(rpc)) throw new Error("invalid_ops_rpc");
      const response = await request(`${OPS_ORIGIN}/rest/v1/rpc/${rpc}`, {
        method: "POST",
        headers: { ...opsHeaders(opsKey), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return readJson(response);
    },

    async checkOpsPrivilege(opsKey: string): Promise<boolean> {
      const response = await request(
        `${OPS_ORIGIN}/rest/v1/support_apps?select=id&limit=1`,
        {
          method: "HEAD",
          headers: opsHeaders(opsKey),
        },
      );
      return response.status === 200 || response.status === 206;
    },
  };
}
