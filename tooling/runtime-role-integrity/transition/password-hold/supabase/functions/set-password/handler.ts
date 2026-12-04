export function handlePasswordHold(request: Request): Response {
  const headers = {
    "Access-Control-Allow-Origin": request.headers.get("origin") || "*",
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Cache-Control": "no-store",
    "Vary": "Origin",
  };

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    return Response.json({ ok: false, code: "method_not_allowed" }, {
      status: 405,
      headers: { ...headers, "Allow": "POST, OPTIONS" },
    });
  }
  return Response.json({ ok: false, code: "password_change_paused" }, {
    status: 503,
    headers: {
      ...headers,
      "Access-Control-Expose-Headers": "Retry-After",
      "Retry-After": "60",
    },
  });
}
