type Options = {
  authOrigin: string;
  publishableKey: string;
  changePassword?: (request: Request) => Promise<Response>;
  readPasswordState: (id: string) => Promise<
    {
      has_password: boolean | null;
      must_change_password: boolean | null;
    } | null
  >;
};

export function createPasswordHandler({
  authOrigin,
  publishableKey,
  changePassword = fetch,
  readPasswordState,
}: Options) {
  const authEndpoint = new URL("/auth/v1/user", authOrigin);
  if (authEndpoint.protocol !== "https:" || !publishableKey) {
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

    try {
      // Auth actúa como el usuario, aplica la política de contraseña y
      // rechaza repetir la anterior. No se utiliza Auth Admin para modificarla.
      const result = await changePassword(
        new Request(authEndpoint, {
          method: "PUT",
          headers: {
            authorization: bearer,
            apikey: publishableKey,
            "content-type": "application/json",
          },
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
        const status = [400, 401, 403, 422, 429].includes(result.status)
          ? result.status
          : 502;
        return send(false, status, "auth_password_change_rejected");
      }
      const user = await result.json();
      if (
        typeof user?.id !== "string" ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(user.id)
      ) {
        return send(false, 502, "auth_identity_missing");
      }
      const profile = await readPasswordState(user.id);
      if (
        profile && (profile.has_password !== true ||
          profile.must_change_password !== false)
      ) {
        return send(false, 503, "password_profile_sync_not_confirmed");
      }
      return send(true, 200);
    } catch {
      return send(false, 503, "password_change_not_confirmed");
    }
  };
}
