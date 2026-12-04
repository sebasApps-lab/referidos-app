import { serve } from "https://deno.land/std@0.193.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { createPasswordHandler } from "./handler.ts";

const url = Deno.env.get("URL") ?? Deno.env.get("SUPABASE_URL");
const publishableKey = Deno.env.get("PUBLISHABLE_KEY") ??
  Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
const secretKey = Deno.env.get("SECRET_KEY") ??
  Deno.env.get("SUPABASE_SECRET_KEY");

if (!url || !publishableKey || !secretKey) {
  throw new Error("Missing Supabase configuration");
}

const backend = createClient(url, secretKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});
serve(createPasswordHandler({
  authOrigin: url,
  publishableKey,
  readRotationVersion: async (id) => {
    const { data, error } = await backend.from("usuarios")
      .select("password_rotation_version")
      .eq("id_auth", id)
      .abortSignal(AbortSignal.timeout(5_000))
      .maybeSingle();
    if (error) throw error;
    return data?.password_rotation_version ?? null;
  },
  confirmRotation: async (id, version) => {
    const { data, error } = await backend.rpc(
      "runtime_confirm_password_rotation",
      {
        p_auth_user_id: id,
        p_password_rotation_version: version,
      },
    ).abortSignal(AbortSignal.timeout(5_000));
    if (error) throw error;
    return data === true;
  },
}));
