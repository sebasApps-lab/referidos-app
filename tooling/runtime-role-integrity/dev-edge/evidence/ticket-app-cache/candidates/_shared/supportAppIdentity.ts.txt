import { safeTrim, supabaseAdmin } from "./support.ts";

function normalizeAppKey(value: unknown, fallback: string) {
  const app = safeTrim(typeof value === "string" ? value : "", 80).toLowerCase();
  if (!app) return fallback;
  if (["app", "pwa", "referidos-pwa", "referidos-app", "support", "soporte", "admin_support", "support_admin"].includes(app)) {
    return "referidos_app";
  }
  if (["prelaunch", "prelaunch-web", "landing"].includes(app)) return "prelaunch_web";
  if (["android", "android-app", "referidos-android"].includes(app)) return "android_app";
  return app;
}

export async function resolveSupportAppChannel(value: unknown, fallback = "referidos_app") {
  const app = normalizeAppKey(value, fallback);
  try {
    const { data, error } = await supabaseAdmin.rpc(
      "support_resolve_cached_app_channel",
      { p_value: app, p_fallback: fallback },
      { get: true },
    );
    if (!error && typeof data === "string") return normalizeAppKey(data, app);
  } catch {
    // La apertura del ticket conserva los alias locales si la caché no responde.
  }
  return app;
}
