import { serve } from "https://deno.land/std@0.193.0/http/server.ts";
import { corsHeaders, jsonResponse, safeTrim, supabaseAdmin } from "../_shared/support.ts";
import {
  listAnonymousMacroCategoriesFromCache,
  normalizeSupportAppChannel,
} from "../_shared/supportMacroCatalog.ts";

const DEFAULT_APP_CHANNEL = "prelaunch_web";

async function resolveCachedAppChannel(value: string) {
  try {
    const { data, error } = await supabaseAdmin.rpc("support_resolve_cached_app_channel", {
      p_value: value,
    });
    if (!error && typeof data === "string" && data) return data;
  } catch {
    // Los alias conocidos siguen disponibles ante un fallo de lectura.
  }
  const normalized = value.toLowerCase();
  if (["support", "soporte", "admin_support", "support_admin"].includes(normalized)) {
    return "referidos_app";
  }
  return normalizeSupportAppChannel(normalized, DEFAULT_APP_CHANNEL);
}

serve(async (req) => {
  const cors = corsHeaders(req.headers.get("origin"));
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") {
    return jsonResponse({ ok: false, error: "method_not_allowed" }, 405, cors);
  }

  const body = await req.json().catch(() => null);
  const requestedApp = safeTrim(body?.app_channel, 60) || DEFAULT_APP_CHANNEL;
  const appChannel = await resolveCachedAppChannel(requestedApp);
  const { categories, error } = await listAnonymousMacroCategoriesFromCache({ appChannel });
  if (error) return jsonResponse({ ok: false, error: "category_catalog_unavailable" }, 500, cors);

  return jsonResponse({ ok: true, app_channel: appChannel, categories }, 200, cors);
});
