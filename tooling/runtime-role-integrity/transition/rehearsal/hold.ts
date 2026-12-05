export function handleStaffHold(request: Request): Response {
  const headers = {
    "Access-Control-Allow-Origin": request.headers.get("origin") || "*",
    "Access-Control-Allow-Headers":
      "authorization, apikey, x-client-info, content-type",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Cache-Control": "no-store",
    "Vary": "Origin",
  };
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  return Response.json({ ok: false, code: "security_transition_paused" }, {
    status: 503,
    headers: { ...headers, "Retry-After": "60" },
  });
}
