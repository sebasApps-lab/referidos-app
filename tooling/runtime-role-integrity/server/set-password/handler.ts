type Options = {
  authOrigin: string;
  publishableKey: string;
  requestAuth?: (request: Request) => Promise<Response>;
  readRotationVersion: (id: string) => Promise<string | null>;
  confirmRotation: (id: string, version: string) => Promise<boolean>;
};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const safeAuthErrors = new Set([
  "same_password",
  "weak_password",
  "reauthentication_needed",
  "reauthentication_not_valid",
  "current_password_required",
  "current_password_mismatch",
]);

export function createPasswordHandler({
  authOrigin,
  publishableKey,
  requestAuth = fetch,
  readRotationVersion,
  confirmRotation,
}: Options) {
  const authEndpoint = new URL("/auth/v1/user", authOrigin);
  const sessionEndpoint = new URL(
    "/rest/v1/rpc/is_current_session_valid",
    authEndpoint,
  );
  if (
    authEndpoint.protocol !== "https:" || authEndpoint.username ||
    authEndpoint.password || !publishableKey
  ) {
    throw new Error("Invalid Auth configuration");
  }

  return async (request: Request) => {
    const headers = {
      "Access-Control-Allow-Origin": request.headers.get("origin") || "*",
      "Access-Control-Allow-Headers":
        "authorization, x-client-info, apikey, content-type",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Vary": "Origin",
    };
    const send = (ok: boolean, status: number, code?: string) =>
      new Response(JSON.stringify(code ? { ok, code } : { ok }), {
        status,
        headers,
      });
    if (request.method === "OPTIONS") return send(true, 200);
    if (request.method !== "POST") {
      return send(false, 405, "method_not_allowed");
    }

    const bearer = request.headers.get("Authorization") ?? "";
    if (!/^Bearer [^\s,]+$/i.test(bearer)) {
      return send(false, 401, "unauthorized");
    }
    const input = await request.json().catch(() => null);
    if (typeof input?.password !== "string" || input.password.length < 8) {
      return send(false, 400, "invalid_password");
    }

    const authHeaders = {
      authorization: bearer,
      apikey: publishableKey,
      "content-type": "application/json",
    };
    let userId: string;
    let version: string | null;
    try {
      const lookup = await requestAuth(
        new Request(authEndpoint, {
          headers: authHeaders,
          redirect: "error",
          signal: AbortSignal.timeout(5_000),
        }),
      );
      if (lookup.status === 401 || lookup.status === 403) {
        return send(false, 401, "unauthorized");
      }
      if (!lookup.ok) return send(false, 503, "auth_unavailable");
      const user = await lookup.json();
      if (
        typeof user?.id !== "string" || !uuid.test(user.id) ||
        user.is_anonymous === true
      ) {
        return send(false, 401, "unauthorized");
      }
      userId = user.id;
      version = await readRotationVersion(userId);
      if (version !== null && !uuid.test(version)) {
        return send(false, 503, "password_profile_state_unavailable");
      }
      if (version !== null) {
        const session = await requestAuth(
          new Request(sessionEndpoint, {
            headers: authHeaders,
            redirect: "error",
            signal: AbortSignal.timeout(5_000),
          }),
        );
        if (!session.ok) return send(false, 503, "device_check_unavailable");
        if (await session.json() !== true) {
          return send(false, 403, "device_session_required");
        }
      }
    } catch {
      return send(false, 503, "password_profile_state_unavailable");
    }

    try {
      // Sólo el API documentado de usuario modifica la credencial propia.
      const result = await requestAuth(
        new Request(authEndpoint, {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify({
            password: input.password,
            ...(typeof input.current_password === "string"
              ? { current_password: input.current_password }
              : {}),
            ...(typeof input.nonce === "string" ? { nonce: input.nonce } : {}),
          }),
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        }),
      );
      if (!result.ok) {
        if (![400, 401, 403, 422, 429].includes(result.status)) {
          return send(false, 503, "password_change_outcome_unknown");
        }
        const payload = await result.json().catch(() => null);
        const code = [payload?.error_code, payload?.code].find((value) =>
          safeAuthErrors.has(value)
        );
        return send(
          false,
          result.status,
          code ?? "auth_password_change_rejected",
        );
      }
      const user = await result.json();
      if (user?.id !== userId) {
        return send(false, 503, "password_change_outcome_unknown");
      }
    } catch {
      // Una respuesta perdida de Auth no es una confirmación.
      return send(false, 503, "password_change_outcome_unknown");
    }

    if (version === null) return send(true, 200);

    // Sólo se reintenta el reconocimiento SQL de un éxito de Auth observado.
    try {
      const confirmed = await confirmRotation(userId, version).catch(() =>
        confirmRotation(userId, version)
      );
      if (confirmed) return send(true, 200);
    } catch {
      // En ausencia de confirmación la obligación no se libera desde Edge.
    }
    return send(false, 503, "password_profile_sync_not_confirmed");
  };
}
