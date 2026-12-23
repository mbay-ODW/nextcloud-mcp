const NON_ACCESS_PREFIXES = ["authelia_rt_", "authelia_ac_"];
const ACCESS_TOKEN_USES = new Set(["access_token", "access"]);

/** Allow-list of client ids. A configured list replaces the default (the server's own client). */
export function allowedClientIds(ownClientId: string, configured = ""): ReadonlySet<string> {
  const ids = new Set(configured.split(",").map((p) => p.trim()).filter(Boolean));
  if (ids.size === 0 && ownClientId.trim()) ids.add(ownClientId.trim());
  return ids;
}

export function looksLikeNonAccessToken(token: string): boolean {
  return NON_ACCESS_PREFIXES.some((p) => token.startsWith(p));
}

/** Decide on an introspection response. Returns [ok, reason]; the reason never contains the token. */
export function checkIntrospection(data: unknown, allowed: ReadonlySet<string>): [boolean, string] {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return [false, "malformed response"];
  const d = data as Record<string, unknown>;
  if (d.active !== true) return [false, "token not active"];
  const tokenUse = d.token_use;
  if (tokenUse !== undefined && tokenUse !== null && !ACCESS_TOKEN_USES.has(tokenUse as string)) {
    return [false, "not an access token"];
  }
  const clientId = d.client_id;
  if (typeof clientId !== "string" || !clientId) return [false, "no client_id in response"];
  if (allowed.size === 0) return [false, "no allowed client configured"];
  if (!allowed.has(clientId)) return [false, `foreign client ${JSON.stringify(clientId)}`];
  return [true, "ok"];
}
