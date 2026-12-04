export const RUNTIME_REFS = Object.freeze({
  dev: "btvrtxdizqsqrzdsgvsj",
  staging: "iegjfeaadayfvqockwov",
  prod: "ztcsrfwvjgqnmhnlpeye",
});

export type StaffRole = "admin" | "soporte" | "dev" | "empleado";

export type StaffProfile = {
  id: string;
  id_auth: string;
  tenant_id: string;
  role: StaffRole;
  account_status: "active";
  must_change_password: false;
};

type Result =
  | { ok: true; user: { id: string }; profile: StaffProfile }
  | { ok: false; status: number; error: string };

type Config = { runtimeUrl: string; publicKey: string };
type Dependencies = { fetcher?: typeof fetch; now?: () => number };
type ObjectValue = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMPACT_JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_TOKEN_LENGTH = 8192;
const UPSTREAM_TIMEOUT_MS = 5000;
const PUBLIC_KEY_PATTERN = /^sb_publishable_[A-Za-z0-9_-]+$/;

function record(value: unknown): ObjectValue | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as ObjectValue
    : null;
}

function decodePayload(token: string): ObjectValue | null {
  if (token.length > MAX_TOKEN_LENGTH || !COMPACT_JWT.test(token)) return null;
  try {
    const segment = token.split(".")[1].replaceAll("-", "+").replaceAll(
      "_",
      "/",
    );
    const bytes = Uint8Array.from(
      atob(segment.padEnd(Math.ceil(segment.length / 4) * 4, "=")),
      (c) => c.charCodeAt(0),
    );
    return record(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
  } catch {
    return null;
  }
}

function configuredOrigin(runtimeUrl: string) {
  const origin = runtimeUrl.trim().replace(/\/$/, "");
  const ref = Object.values(RUNTIME_REFS).find((value) =>
    origin === "https://" + value + ".supabase.co"
  );
  return ref ? { origin, ref } : null;
}

function validPublicKey(key: string, projectRef: string): boolean {
  if (PUBLIC_KEY_PATTERN.test(key)) return true;
  const legacyKey = decodePayload(key);
  return legacyKey?.role === "anon" && legacyKey.ref === projectRef;
}

function reject(status: number, error: string): Result {
  return { ok: false, status, error };
}

function uuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function sessionClaims(token: string, issuer: string, now: number) {
  // These decoded fields restrict shape and select the expected identity. Auth
  // still verifies the exact bearer before any session or profile is accepted.
  const claims = decodePayload(token);
  if (!claims) return null;
  const { sub, session_id, exp, aud } = claims;
  if (
    claims.iss !== issuer || claims.role !== "authenticated" ||
    claims.is_anonymous === true ||
    (aud !== "authenticated" &&
      !(Array.isArray(aud) && aud.includes("authenticated"))) ||
    !uuid(sub) || !uuid(session_id) ||
    typeof exp !== "number" || !Number.isSafeInteger(exp) || exp <= now / 1000
  ) return null;
  return { sub: sub.toLowerCase(), expiresAt: exp };
}

export function createStaffGate(
  config: Config,
  { fetcher = fetch, now = Date.now }: Dependencies = {},
) {
  const runtime = configuredOrigin(config.runtimeUrl);
  const publicKey = config.publicKey.trim();
  const configured = runtime && validPublicKey(publicKey, runtime.ref);

  async function get(
    origin: string,
    path: string,
    token: string,
  ): Promise<Response> {
    const response = await fetcher(origin + path, {
      method: "GET",
      headers: { apikey: publicKey, authorization: "Bearer " + token },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (
      response.redirected || (response.status >= 300 && response.status < 400)
    ) {
      throw new Error("staff_upstream_redirect");
    }
    return response;
  }

  async function json(response: Response): Promise<unknown> {
    if (response.status !== 200) throw new Error("staff_upstream_unavailable");
    return await response.json();
  }

  return async function authorizeStaff(
    request: Request,
    allowedRoles: readonly StaffRole[],
  ): Promise<Result> {
    const auth = request.headers.get("authorization");
    if (!auth) return reject(401, "missing_token");
    const token = auth.match(/^Bearer ([A-Za-z0-9_.-]+)$/i)?.[1];
    if (!token) return reject(401, "unauthorized");
    if (!configured || !runtime) {
      return reject(503, "authorization_unavailable");
    }

    const claims = sessionClaims(token, runtime.origin + "/auth/v1", now());
    if (!claims) return reject(401, "unauthorized");

    try {
      const identity = await get(runtime.origin, "/auth/v1/user", token);
      if (identity.status === 401 || identity.status === 403) {
        return reject(401, "unauthorized");
      }
      const user = record(await json(identity));
      if (!user) return reject(503, "authorization_unavailable");
      if (
        !uuid(user.id) || user.id.toLowerCase() !== claims.sub ||
        user.is_anonymous === true
      ) {
        return reject(401, "unauthorized");
      }

      const session = await get(
        runtime.origin,
        "/rest/v1/rpc/is_current_session_valid",
        token,
      );
      if (session.status === 401 || session.status === 403) {
        return reject(401, "session_inactive");
      }
      const isActive = await json(session);
      if (isActive === false) return reject(401, "session_inactive");
      if (isActive !== true) return reject(503, "authorization_unavailable");

      const query = new URLSearchParams({
        select: "id,id_auth,tenant_id,role,account_status,must_change_password",
        id_auth: "eq." + claims.sub,
        limit: "2",
      });
      const rows = await json(
        await get(runtime.origin, "/rest/v1/usuarios?" + query, token),
      );
      if (!Array.isArray(rows) || rows.length > 1) {
        return reject(503, "authorization_unavailable");
      }
      if (rows.length === 0) return reject(404, "profile_not_found");
      const profile = record(rows[0]);
      if (
        !profile || !uuid(profile.id) || !uuid(profile.id_auth) ||
        profile.id_auth.toLowerCase() !== claims.sub || !uuid(profile.tenant_id)
      ) {
        return reject(503, "authorization_unavailable");
      }
      const role = allowedRoles.find((allowed) => allowed === profile.role);
      if (!role || profile.account_status !== "active") {
        return reject(403, "forbidden");
      }
      if (profile.must_change_password === true) {
        return reject(403, "password_change_required");
      }
      if (profile.must_change_password !== false) {
        return reject(503, "authorization_unavailable");
      }
      if (now() >= claims.expiresAt * 1000) return reject(401, "unauthorized");

      return {
        ok: true,
        user: { id: claims.sub },
        profile: {
          id: profile.id,
          id_auth: claims.sub,
          tenant_id: profile.tenant_id,
          role,
          account_status: "active",
          must_change_password: false,
        },
      };
    } catch {
      return reject(503, "authorization_unavailable");
    }
  };
}
