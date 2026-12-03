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
Deno.serve(createPasswordHandler({
  authOrigin: url,
  publishableKey,
  readPasswordState: async (id) => {
    const { data, error } = await backend.from("usuarios")
      .select("has_password,must_change_password")
      .eq("id_auth", id)
      .abortSignal(AbortSignal.timeout(5_000))
      .maybeSingle();
    if (error) throw error;
    return data;
  },
}));
