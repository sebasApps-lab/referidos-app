import { createStaffGate } from "./staff-gate.ts";

export const authorizeRuntimeStaff = createStaffGate({
  runtimeUrl: Deno.env.get("SUPABASE_URL") ?? Deno.env.get("URL") ?? "",
  publicKey: Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ??
    Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("PUBLISHABLE_KEY") ?? "",
});
