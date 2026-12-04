export const ANONYMOUS_TICKET = "support-create-anon-thread";
export const TICKET_APP_ROUTES = new Set([
  "support-create-thread",
  "support-create-irregular-thread",
  ANONYMOUS_TICKET,
]);

function replaceOnce(source, before, after) {
  const start = source.indexOf(before);
  if (start === -1 || source.indexOf(before, start + before.length) !== -1) {
    throw new Error("Cambió un bloque del handler de tickets: " + before.split("\n")[0]);
  }
  return source.slice(0, start) + after + source.slice(start + before.length);
}

const CHANNEL_DECLARATION = '  const appChannel = await resolveSupportAppChannel(body.app_channel, "referidos_app");';
const LEGACY_LOOKUP = [
  '  const appIdentity = await resolveSupportAppIdentity(body.app_channel, "referidos_app");',
  "  const appChannel = appIdentity.appKey;",
  "",
].join("\n");
const ANONYMOUS_LOOKUP = [
  "  const appIdentity = await resolveSupportAppIdentity(",
  "    safeTrim(body.app_channel, 60) || DEFAULT_APP_CHANNEL,",
  "    DEFAULT_APP_CHANNEL,",
  "  );",
  "  const appChannel = appIdentity.appKey;",
  "",
].join("\n");

export function applyTicketAppOverlay(slug, input) {
  if (!TICKET_APP_ROUTES.has(slug)) throw new Error("Handler de tickets desconocido: " + slug);
  const source = input.replaceAll("\r\n", "\n");
  let result = replaceOnce(
    source,
    'import { resolveSupportAppIdentity } from "../_shared/supportAppIdentity.ts";',
    'import { resolveSupportAppChannel } from "../_shared/supportAppIdentity.ts";',
  );

  if (slug === ANONYMOUS_TICKET) {
    result = replaceOnce(result, ANONYMOUS_LOOKUP, "");
    const tenantLookup = [
      '  const { data: defaultTenantIdRaw } = await supabaseAdmin.rpc("resolve_default_tenant_id");',
      '  const defaultTenantId = typeof defaultTenantIdRaw === "string" ? defaultTenantIdRaw : null;',
      "",
    ].join("\n");
    result = replaceOnce(result, tenantLookup, "");
    const catalogRead = "  const {\n    categories: anonymousCategoryCatalog,";
    return replaceOnce(result, catalogRead,
      "  const appChannel = await resolveSupportAppChannel(\n" +
      "    safeTrim(body.app_channel, 60) || DEFAULT_APP_CHANNEL,\n" +
      "    DEFAULT_APP_CHANNEL,\n" +
      "  );\n" +
      tenantLookup + "\n" +
      catalogRead);
  }

  result = replaceOnce(result, LEGACY_LOOKUP, "");
  if (slug === "support-create-irregular-thread") {
    const assignedQuery = "  const { data: activeAssigned } = await supabaseAdmin";
    return replaceOnce(result, assignedQuery, CHANNEL_DECLARATION + "\n" + assignedQuery);
  }

  const context = result.match(/^  const context = \{\n[\s\S]*?^  };\n\n/m);
  if (!context) throw new Error("Cambió el contexto de creación del ticket");
  result = replaceOnce(result, context[0], "");
  const categoryLabel = "  const categoryLabel = CATEGORY_LABELS[category]";
  return replaceOnce(result, categoryLabel, CHANNEL_DECLARATION + "\n" + context[0] + categoryLabel);
}
