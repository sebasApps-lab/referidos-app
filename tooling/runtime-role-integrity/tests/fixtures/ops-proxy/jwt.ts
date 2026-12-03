import { STAGING_ORIGIN } from "./upstream.ts";

const ISSUER = `${STAGING_ORIGIN}/auth/v1`;
const JWKS_TTL_MS = 60_000;
const MAX_JWKS_KEYS = 32;
const MAX_TOKEN_LENGTH = 16_384;
const INVALID_BASE64URL_CHAR = /[^A-Za-z0-9_-]/;
const INVALID_KID_CHAR = /[^A-Za-z0-9._~-]/;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

export type VerifiedClaims = {
  sub: string;
  sessionId: string;
  expiresAt: number;
  aal?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokenParts(token: string) {
  if (!token || token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split(".");
  if (
    parts.length !== 3 ||
    parts.some((part) => !part || INVALID_BASE64URL_CHAR.test(part))
  ) {
    return null;
  }
  return parts;
}

export function parseBearer(authorization: string | null): string | null {
  if (!authorization || authorization.slice(0, 7).toLowerCase() !== "bearer ") {
    return null;
  }
  const token = authorization.slice(7);
  return tokenParts(token) ? token : null;
}

function decodeBase64Url(value: string) {
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  const canonical = btoa(binary).replaceAll("+", "-").replaceAll("/", "_")
    .replace(/=+$/, "");
  if (canonical !== value) throw new Error("invalid_base64url");
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function validKid(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 &&
    !INVALID_KID_CHAR.test(value);
}

function numericDate(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validTime(
  claims: Record<string, unknown>,
  nowMs: number,
): claims is Record<string, unknown> & { exp: number } {
  const { exp, iat, nbf } = claims;
  const nowSeconds = nowMs / 1000;
  return Number.isFinite(nowSeconds) && numericDate(exp) &&
    Number.isSafeInteger(exp * 1000) && numericDate(iat) &&
    exp > nowSeconds && iat <= nowSeconds && iat < exp &&
    (nbf === undefined || (numericDate(nbf) && nbf <= nowSeconds && nbf < exp));
}

function getClaims(
  claims: Record<string, unknown> & { exp: number },
): VerifiedClaims | null {
  const { iss, aud, role, is_anonymous, sub, session_id: sessionId, aal } =
    claims;
  const validAudience = aud === "authenticated" ||
    (Array.isArray(aud) && aud.length === 1 && aud[0] === "authenticated");
  if (
    iss !== ISSUER || !validAudience || role !== "authenticated" ||
    is_anonymous !== false ||
    typeof sub !== "string" || sub.length !== 36 || !UUID.test(sub) ||
    typeof sessionId !== "string" || sessionId.length !== 36 ||
    !UUID.test(sessionId) ||
    (aal !== undefined && aal !== "aal1" && aal !== "aal2")
  ) {
    return null;
  }
  return {
    sub: sub.toLowerCase(),
    sessionId: sessionId.toLowerCase(),
    expiresAt: claims.exp * 1000,
    ...(typeof aal === "string" ? { aal } : {}),
  };
}

async function importKeys(document: unknown): Promise<Map<string, CryptoKey>> {
  if (
    !isRecord(document) || !Array.isArray(document.keys) ||
    document.keys.length === 0 || document.keys.length > MAX_JWKS_KEYS
  ) {
    throw new Error("jwks_invalid");
  }

  const ids = new Set<string>();
  const keys = new Map<string, CryptoKey>();
  for (const jwk of document.keys) {
    if (
      !isRecord(jwk) || typeof jwk.kty !== "string" ||
      (jwk.kid !== undefined && (!validKid(jwk.kid) || ids.has(jwk.kid)))
    ) {
      throw new Error("jwks_invalid");
    }
    if (typeof jwk.kid === "string") ids.add(jwk.kid);

    if (jwk.kty !== "EC" || jwk.crv !== "P-256" || jwk.use === "enc") continue;
    const { kid, alg, use, key_ops: keyOps, x, y } = jwk;
    if (
      !validKid(kid) || (alg !== undefined && alg !== "ES256") ||
      (use !== undefined && use !== "sig") ||
      (keyOps !== undefined &&
        (!Array.isArray(keyOps) || keyOps.length !== 1 ||
          keyOps[0] !== "verify")) ||
      "d" in jwk || typeof x !== "string" || x.length !== 43 ||
      typeof y !== "string" || y.length !== 43 ||
      decodeBase64Url(x).length !== 32 || decodeBase64Url(y).length !== 32
    ) {
      throw new Error("jwks_invalid");
    }

    const publicKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x, y, alg: "ES256", key_ops: ["verify"] },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    keys.set(kid, publicKey);
  }

  if (keys.size === 0) throw new Error("jwks_invalid");
  return keys;
}

export function createVerifier(
  loadJwks: () => Promise<unknown>,
  now = Date.now,
) {
  let cache: { keys: Map<string, CryptoKey>; expiresAt: number } | null = null;
  let pending: Promise<Map<string, CryptoKey>> | null = null;

  async function refreshKeys() {
    let document: unknown;
    try {
      document = await loadJwks();
    } catch {
      throw new Error("jwks_unavailable");
    }

    try {
      const keys = await importKeys(document);
      cache = { keys, expiresAt: now() + JWKS_TTL_MS };
      return keys;
    } catch {
      throw new Error("jwks_invalid");
    }
  }

  function getKeys() {
    if (cache && now() < cache.expiresAt) return cache.keys;
    if (pending) return pending;
    cache = null;
    pending = refreshKeys().finally(() => {
      pending = null;
    });
    return pending;
  }

  return async (token: string): Promise<VerifiedClaims | null> => {
    const parts = tokenParts(token);
    if (!parts) return null;
    const [encodedHeader, encodedClaims, encodedSignature] = parts;

    let kid: string;
    let claims: Record<string, unknown>;
    let verifiedClaims: VerifiedClaims;
    let signature: ReturnType<typeof decodeBase64Url>;
    try {
      const header: unknown = JSON.parse(
        utf8.decode(decodeBase64Url(encodedHeader)),
      );
      if (
        !isRecord(header) || header.alg !== "ES256" || !validKid(header.kid) ||
        (header.typ !== undefined && header.typ !== "JWT") ||
        ["crit", "b64", "jwk", "jku", "x5u", "x5c"].some((field) =>
          field in header
        )
      ) {
        return null;
      }
      kid = header.kid;
      const decoded: unknown = JSON.parse(
        utf8.decode(decodeBase64Url(encodedClaims)),
      );
      if (!isRecord(decoded) || !validTime(decoded, now())) return null;
      const parsedClaims = getClaims(decoded);
      if (!parsedClaims) return null;
      claims = decoded;
      verifiedClaims = parsedClaims;
      signature = decodeBase64Url(encodedSignature);
      if (signature.length !== 64) return null;
    } catch {
      return null;
    }

    // Unknown key IDs cannot force another transport request while the current key set is fresh.
    const key = (await getKeys()).get(kid);
    if (!key) return null;
    try {
      const valid = await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        signature,
        encoder.encode(`${encodedHeader}.${encodedClaims}`),
      );
      return valid && validTime(claims, now()) ? verifiedClaims : null;
    } catch {
      return null;
    }
  };
}
