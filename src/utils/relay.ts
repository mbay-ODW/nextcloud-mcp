// ---------------------------------------------------------------------------
// File relay: hand binary files between systems as short-lived links instead
// of base64 in the chat.
//
//   relayAblegen  – store a file in the relay (POST /intern/ablegen), returns
//                   the download link.
//   urlAbholen    – fetch a file from a URL with SSRF protection and a size
//                   limit. Links on RELAY_PUBLIC_HOST are fetched internally
//                   over RELAY_INTERN_URL (plain http in the Docker network).
//
// Environment (contract of the file relay):
//   RELAY_INTERN_URL   default http://file-relay:8000
//   RELAY_INTERN_TOKEN bearer token for /intern/* (RELAY_INTERN_TOKEN_FILE is
//                      loaded by env-secrets.sh)
//   RELAY_PUBLIC_HOST  default relay.bay-ram.de
// ---------------------------------------------------------------------------
import * as dns from "node:dns";
import * as http from "node:http";
import * as https from "node:https";
import { isIP } from "node:net";

export const RELAY_QUELLE = "nextcloud-mcp";
export const DEFAULT_MAX_FETCH_BYTES = 100 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 120_000;

export interface RelayConfig {
  internUrl: string;
  token: string;
  publicHost: string;
}

export function relayConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  return {
    internUrl: (env.RELAY_INTERN_URL || "http://file-relay:8000").replace(/\/+$/, ""),
    token: (env.RELAY_INTERN_TOKEN || "").trim(),
    publicHost: (env.RELAY_PUBLIC_HOST || "relay.bay-ram.de").trim().toLowerCase(),
  };
}

export class RelayError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
    this.name = "RelayError";
  }
}

// ---------------------------------------------------------------------------
// relayAblegen
// ---------------------------------------------------------------------------

export interface RelayAblage {
  upload_id: string;
  download_url: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  expires_in_seconds: number;
  max_downloads: number;
}

export async function relayAblegen(
  data: Buffer,
  filename: string,
  contentType?: string,
  maxDownloads?: number,
  deps: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {}
): Promise<RelayAblage> {
  const cfg = relayConfig(deps.env ?? process.env);
  if (!cfg.token) {
    throw new RelayError(
      "File relay is not configured on this server (RELAY_INTERN_TOKEN missing) – no download links can be created."
    );
  }
  const params = new URLSearchParams({ filename, quelle: RELAY_QUELLE });
  if (maxDownloads !== undefined && maxDownloads !== null) {
    params.set("max_downloads", String(Math.min(3, Math.max(1, Math.trunc(maxDownloads)))));
  }
  const headers: Record<string, string> = { Authorization: `Bearer ${cfg.token}` };
  if (contentType) headers["Content-Type"] = contentType;
  let resp: Response;
  try {
    resp = await (deps.fetch ?? fetch)(`${cfg.internUrl}/intern/ablegen?${params}`, {
      method: "POST",
      headers,
      body: new Uint8Array(data),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e: any) {
    throw new RelayError(`File relay not reachable at ${cfg.internUrl}: ${e?.cause?.code ?? e?.message ?? e}`);
  }
  const text = await resp.text();
  if (resp.status !== 201 && !resp.ok) {
    const detail = relayDetail(text);
    const reason: Record<number, string> = {
      401: "token rejected (RELAY_INTERN_TOKEN wrong)",
      413: "file too large for the relay",
      415: "file type not allowed by the relay (HTML, SVG and scripts are refused)",
      503: "relay is full, try again in a few minutes",
    };
    throw new RelayError(
      `File relay refused the file: HTTP ${resp.status}${reason[resp.status] ? ` – ${reason[resp.status]}` : ""}${detail ? ` (${detail})` : ""}`,
      resp.status
    );
  }
  try {
    return JSON.parse(text) as RelayAblage;
  } catch {
    throw new RelayError(`File relay sent an unexpected answer: ${text.slice(0, 200)}`);
  }
}

function relayDetail(text: string): string {
  try {
    const v = JSON.parse(text);
    const d = v?.detail ?? v?.error ?? v?.message;
    return typeof d === "string" ? d.slice(0, 300) : "";
  } catch {
    return text.trim().slice(0, 300);
  }
}

// ---------------------------------------------------------------------------
// Address checks (SSRF)
// ---------------------------------------------------------------------------

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, p) => acc * 256 + Number(p), 0);
}

const BLOCKED_V4: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

function isBlockedV4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  return BLOCKED_V4.some(([net, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((ipv4ToInt(net) & mask) >>> 0);
  });
}

/** Eight 16-bit groups of an IPv6 address (with optional dotted IPv4 tail). */
function expandIPv6(ip: string): number[] | null {
  let s = ip.split("%")[0].toLowerCase();
  const tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    if (isIP(tail[1]) !== 4) return null;
    const n = ipv4ToInt(tail[1]);
    s = s.slice(0, -tail[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...Array(fill).fill("0"), ...rest].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isFinite(g)) ? groups : null;
}

/** True for loopback, private, link-local, ULA, multicast and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip.split("%")[0]);
  if (kind === 4) return isBlockedV4(ip);
  if (kind !== 6) return true;
  const g = expandIPv6(ip);
  if (!g) return true;
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (g.slice(0, 7).every((x) => x === 0) && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d), NAT64 (64:ff9b::a.b.c.d)
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return isBlockedV4(v4(g[6], g[7]));
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isBlockedV4(v4(g[6], g[7]));
  if ((g[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true; // site-local (deprecated)
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

export type LookupFn = (
  hostname: string,
  options: dns.LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void
) => void;

/**
 * lookup for http(s).request: resolves the host and refuses it if any address
 * is not public. Checked at connect time, so DNS rebinding cannot slip through.
 */
function guardedLookup(resolve: LookupFn) {
  return (hostname: string, options: any, callback: (...args: any[]) => void) => {
    resolve(hostname, { all: true, family: options?.family ?? 0 } as dns.LookupAllOptions, (err, addresses) => {
      if (err) return callback(err);
      if (!addresses?.length) return callback(Object.assign(new Error(`no address for ${hostname}`), { code: "ENOTFOUND" }));
      const bad = addresses.find((a) => isPrivateAddress(a.address));
      if (bad) {
        return callback(
          new RelayError(`Refused: ${hostname} resolves to a private or internal address (${bad.address}).`)
        );
      }
      if (options?.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

// ---------------------------------------------------------------------------
// urlAbholen
// ---------------------------------------------------------------------------

export interface AbgeholteDatei {
  data: Buffer;
  filename: string;
  contentType: string;
  size: number;
  /** Host of the URL as given (no path or query – those may carry tokens). */
  host: string;
  /** true when the file came from the relay via RELAY_INTERN_URL */
  viaRelay: boolean;
}

/** File name from a Content-Disposition header (filename* first), or null. */
export function filenameFromDisposition(header: string | null | undefined): string | null {
  if (!header) return null;
  const star = header.match(/filename\*\s*=\s*([^;]+)/i);
  if (star) {
    let v = star[1].trim().replace(/^"(.*)"$/, "$1");
    const m = v.match(/^([^']*)'[^']*'(.*)$/);
    if (m) v = m[2];
    try {
      const charset = (m?.[1] || "utf-8").toLowerCase();
      const decoded =
        charset === "iso-8859-1" || charset === "latin1"
          ? Buffer.from(unescape(v), "latin1").toString("latin1")
          : decodeURIComponent(v);
      const name = sanitizeFilename(decoded);
      if (name) return name;
    } catch {
      /* fall through to filename= */
    }
  }
  const plain = header.match(/(?:^|;)\s*filename\s*=\s*("(?:[^"\\]|\\.)*"|[^;]+)/i);
  if (plain) {
    let v = plain[1].trim();
    if (v.startsWith('"')) v = v.slice(1, -1).replace(/\\(.)/g, "$1");
    const name = sanitizeFilename(v);
    if (name) return name;
  }
  return null;
}

/** Last path segment of a URL, decoded, or null. */
export function filenameFromUrl(url: URL): string | null {
  const seg = url.pathname.split("/").filter(Boolean).pop();
  if (!seg) return null;
  try {
    return sanitizeFilename(decodeURIComponent(seg));
  } catch {
    return sanitizeFilename(seg);
  }
}

/** Strip directories and control characters; null if nothing usable remains. */
export function sanitizeFilename(name: string): string | null {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!clean || clean === "." || clean === "..") return null;
  return clean.slice(0, 255);
}

interface FetchTarget {
  requestUrl: URL;
  viaRelay: boolean;
}

function targetFor(url: URL, cfg: RelayConfig): FetchTarget {
  if (url.hostname.toLowerCase() === cfg.publicHost && (url.protocol === "https:" || url.protocol === "http:")) {
    return { requestUrl: new URL(`${cfg.internUrl}${url.pathname}${url.search}`), viaRelay: true };
  }
  if (url.protocol !== "https:") {
    throw new RelayError(`Only https:// URLs are allowed (got ${url.protocol.replace(":", "")}).`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && isPrivateAddress(host)) {
    throw new RelayError(`Refused: ${host} is a private or internal address.`);
  }
  if (host.toLowerCase() === "localhost" || host.toLowerCase().endsWith(".localhost")) {
    throw new RelayError(`Refused: ${host} is a local address.`);
  }
  return { requestUrl: url, viaRelay: false };
}

/**
 * Fetch a file from a URL. Only https; links on RELAY_PUBLIC_HOST are fetched
 * internally over RELAY_INTERN_URL with the same path and query. Other hosts
 * must resolve to public addresses only. The size limit is enforced while
 * streaming.
 */
export async function urlAbholen(
  url: string,
  maxBytes: number = DEFAULT_MAX_FETCH_BYTES,
  deps: { env?: NodeJS.ProcessEnv; lookup?: LookupFn; timeoutMs?: number } = {}
): Promise<AbgeholteDatei> {
  const cfg = relayConfig(deps.env ?? process.env);
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    throw new RelayError("Invalid URL.");
  }
  const originalHost = current.host;
  const lookup = guardedLookup(deps.lookup ?? (dns.lookup as unknown as LookupFn));

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const target = targetFor(current, cfg);
    const res = await request(target, lookup, deps.timeoutMs ?? FETCH_TIMEOUT_MS);
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      current = new URL(res.headers.location, current);
      continue;
    }
    if (status < 200 || status >= 300) {
      res.resume();
      const hint = status === 404 || status === 410 ? " – the link is unknown, used up or expired" : "";
      throw new RelayError(`Download failed: HTTP ${status}${hint}.`, status);
    }
    const declared = Number(res.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      res.destroy();
      throw new RelayError(`File too large (${declared} bytes, limit ${maxBytes}).`, 413);
    }
    const data = await readLimited(res, maxBytes);
    const contentType = String(res.headers["content-type"] ?? "application/octet-stream").split(";")[0].trim() ||
      "application/octet-stream";
    const filename =
      filenameFromDisposition(res.headers["content-disposition"] as string | undefined) ??
      filenameFromUrl(current) ??
      "download";
    return { data, filename, contentType, size: data.length, host: originalHost, viaRelay: target.viaRelay };
  }
  throw new RelayError(`Too many redirects (more than ${MAX_REDIRECTS}).`);
}

function request(target: FetchTarget, lookup: any, timeoutMs: number): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const u = target.requestUrl;
    const mod = u.protocol === "https:" ? https : http;
    const opts: http.RequestOptions = {
      method: "GET",
      headers: { "User-Agent": "nextcloud-mcp", Accept: "*/*" },
      timeout: timeoutMs,
    };
    // The relay is internal by design; everything else goes through the guarded lookup.
    if (!target.viaRelay) opts.lookup = lookup;
    const req = mod.request(u, opts, resolve);
    req.on("timeout", () => req.destroy(new RelayError("Download timed out.")));
    req.on("error", (e: any) => {
      if (e instanceof RelayError) return reject(e);
      const where = target.viaRelay ? `file relay (${u.origin})` : u.host;
      reject(new RelayError(`Download from ${where} failed: ${e?.code ?? e?.message ?? e}`));
    });
    req.end();
  });
}

function readLimited(res: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    res.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        res.destroy();
        reject(new RelayError(`File too large (more than ${maxBytes} bytes).`, 413));
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    res.on("error", (e) => {
      if (done) return;
      done = true;
      reject(new RelayError(`Download aborted: ${e.message}`));
    });
    res.on("aborted", () => {
      if (done) return;
      done = true;
      reject(new RelayError("Download aborted by the server."));
    });
  });
}
