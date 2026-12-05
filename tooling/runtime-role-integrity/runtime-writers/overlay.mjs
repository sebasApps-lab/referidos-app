import { readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

function replaceOnce(source, before, after) {
  const position = source.indexOf(before);
  if (position < 0 || source.indexOf(before, position + before.length) >= 0) {
    throw new Error("El código base cambió. Revisa el parche antes de aplicarlo.");
  }
  return source.slice(0, position) + after + source.slice(position + before.length);
}

const registrationClientBlock = `  const role = (usuario.role || "").toLowerCase();
  if (role === "cliente") {
    const { error: statusErr } = await supabaseAdmin
      .from("usuarios")
      .update({ account_status: "active" })
      .eq("id", usuario.id);
    if (statusErr) {
      return json(
        { ok: false, message: "No se pudo activar la cuenta" },
        500,
        corsHeaders,
      );
    }
    return json({ ok: true, valid: true }, 200, corsHeaders);
  }`;

const registrationClientReplacement = `  if (usuario.account_status !== "pending" && usuario.account_status !== "active") {
    return json({ ok: true, valid: false, message: "no cumple" }, 200, corsHeaders);
  }

  const role = (usuario.role || "").toLowerCase();
  if (role === "cliente") {
    const activationFailure = await activatePendingProfile(usuario, auth.id, corsHeaders);
    return activationFailure ?? json({ ok: true, valid: true }, 200, corsHeaders);
  }`;

const registrationBusinessBlock = `  const { error: statusErr } = await supabaseAdmin
    .from("usuarios")
    .update({ account_status: "active" })
    .eq("id", usuario.id);
  if (statusErr) {
    return json(
      { ok: false, message: "No se pudo activar la cuenta" },
      500,
      corsHeaders,
    );
  }`;

const activationHelper = `async function activatePendingProfile(
  usuario: UsuarioRow,
  authId: string,
  corsHeaders: Record<string, string>,
): Promise<Response | null> {
  if (usuario.account_status === "active") return null;

  const { data: activated, error } = await supabaseAdmin
    .from("usuarios")
    .update({ account_status: "active" })
    .eq("id", usuario.id)
    .eq("id_auth", authId)
    .eq("role", usuario.role ?? "")
    .eq("account_status", "pending")
    .select("id")
    .maybeSingle();
  if (!error && activated) return null;

  // Una solicitud concurrente puede haber completado el alta del mismo perfil.
  // Si cambió la identidad, el rol o el estado a uno no elegible, se conserva.
  if (!error) {
    const { data: alreadyActive, error: lookupError } = await supabaseAdmin
      .from("usuarios")
      .select("id")
      .eq("id", usuario.id)
      .eq("id_auth", authId)
      .eq("role", usuario.role ?? "")
      .eq("account_status", "active")
      .maybeSingle();
    if (!lookupError) {
      return alreadyActive
        ? null
        : json({ ok: true, valid: false, message: "no cumple" }, 200, corsHeaders);
    }
  }

  return json({ ok: false, message: "No se pudo activar la cuenta" }, 500, corsHeaders);
}

async function getAuthUser(`;

const sessionAuthProbe = `  const headerApiKey = req.headers.get("apikey")?.trim() || null;
  let requestOrigin: string | null = null;
  try {
    requestOrigin = new URL(req.url).origin;
  } catch {
    requestOrigin = null;
  }
  const authProbeUrls = Array.from(new Set([
    requestOrigin,
    SUPABASE_URL,
  ].filter((value): value is string => Boolean(value && value.length > 0))));
  const authProbeKeys = Array.from(new Set([
    headerApiKey,
    SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY,
  ].filter((value): value is string => Boolean(value && value.length > 0))));

  let resolvedUser: { id: string } | null = null;
  for (const url of authProbeUrls) {
    for (const key of authProbeKeys) {
      const probeClient = createClient(url, key);
      const {
        data: { user },
        error,
      } = await probeClient.auth.getUser(token);
      if (!error && user) {
        resolvedUser = user;
        break;
      }
    }
    if (resolvedUser) {
      break;
    }
  }

  if (!resolvedUser) {`;

const canonicalSessionAuth = `  const {
    data: { user },
    error,
  } = await supabasePublic.auth.getUser(token);
  if (error || !user || user.id !== decodeJwtPayload(token)?.sub) {`;

const gatewaySessionFallback = `    // Edge gateway already enforces JWT validity before invoking the function.
    // If Auth lookup is temporarily inconsistent (e.g. session_not_found), we
    // still proceed with JWT claims for bootstrap/session flows.
    const fallbackUserId = getUserIdFromToken(token);
    if (fallbackUserId && tokenLooksLikeAuthenticatedSession(token)) {
      return {
        ok: true as const,
        token,
        user: { id: fallbackUserId },
      };
    }

`;

function dispatchSection(source, first, last) {
  const start = source.indexOf(first);
  const end = last ? source.indexOf(last, start + first.length) : source.length;
  if (start < 0 || end <= start || source.indexOf(first, start + first.length) >= 0) {
    throw new Error("Cambió la estructura del despachador.");
  }
  return source.slice(start, end);
}

export function applyWriterOverlay(name, sourceText) {
  const lineEnding = sourceText.includes("\r\n") ? "\r\n" : "\n";
  let source = sourceText.replaceAll("\r\n", "\n");

  if (name === "validate-registration") {
    source = replaceOnce(source, registrationClientBlock, registrationClientReplacement);
    source = replaceOnce(source, registrationBusinessBlock, `  const activationFailure = await activatePendingProfile(usuario, auth.id, corsHeaders);
  if (activationFailure) return activationFailure;`);
    source = replaceOnce(source, "async function getAuthUser(", activationHelper);
  } else if (name === "delete-account") {
    source = replaceOnce(source, '  const email = user.email ?? "";\n  \n', "");
    const mixedIdentityFilter = '.or(`id_auth.eq.${userId}${email ? `,email.eq.${email}` : ""}`);';
    source = replaceOnce(source, `.select("id")\n      ${mixedIdentityFilter}`, '.select("id")\n      .eq("id_auth", user.id);');
    source = replaceOnce(source, `.delete()\n      ${mixedIdentityFilter}`, '.delete()\n      .eq("id_auth", user.id);');
  } else if (name === "_shared/session.ts") {
    if (source.includes("function tokenLooksLikeAuthenticatedSession(")) {
      source = replaceOnce(source, gatewaySessionFallback, "");
      const legacyClaimCheck = source.match(/^function tokenLooksLikeAuthenticatedSession\([\s\S]*?\n}\n\n/m);
      if (!legacyClaimCheck) throw new Error("Cambió el fallback de autenticación.");
      source = replaceOnce(source, legacyClaimCheck[0], "");
    }
    source = replaceOnce(source, sessionAuthProbe, canonicalSessionAuth);
    source = replaceOnce(source, "    user: resolvedUser,", "    user,");
  } else if (name === "ops-telemetry-sync-dispatch") {
    const canonical = readFileSync(new URL(
      "../../../apps/referidos-app/supabase/functions/ops-telemetry-sync-dispatch/index.ts",
      import.meta.url,
    ), "utf8").replaceAll("\r\n", "\n");
    const cronCheck = ["async function validateCronToken(", "async function claimRows("];
    if (dispatchSection(source, ...cronCheck) !== dispatchSection(canonical, ...cronCheck)) {
      throw new Error("Cambió la autorización de cron de DEV.");
    }
    source = replaceOnce(
      source,
      '} from "../_shared/support.ts";\n',
      '} from "../_shared/support.ts";\nimport { dispatchOutbox, type OutboxClaim, validClaims } from "./delivery.ts";\n',
    );
    for (const anchors of [["type JsonObject =", "\nserve("], ["  let claimedRows: OutboxRow[]"]]) {
      source = replaceOnce(source, dispatchSection(source, ...anchors), dispatchSection(canonical, ...anchors));
    }
  } else {
    throw new Error(`Función no incluida en el overlay: ${name}`);
  }

  return source.replaceAll("\n", lineEnding);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(applyWriterOverlay(process.argv[2], readFileSync(0, "utf8")));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
