#!/usr/bin/env node
import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
} from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  isInitializeRequest,
  isLegacyRequest,
  McpServer,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { randomUUID } from "node:crypto";
import express from "express";
import { parseArgs } from "node:util";
import { NextcloudAPI } from "./api/NextcloudAPI";
import { allowedClientIds, checkIntrospection, looksLikeNonAccessToken } from "./oidcGuard";
import { registerFileTools } from "./tools/files";
import { registerMediaTools } from "./tools/media";
import { registerRelayTools } from "./tools/relay";
const { version } = require("../package.json") as { version: string };

// ---------------------------------------------------------------------------
// Logging – LOG_LEVEL env var: error|warn|info|debug|trace (default: info)
// ---------------------------------------------------------------------------
const LOG_LEVELS = ["error", "warn", "info", "debug", "trace"] as const;
type LogLevel = (typeof LOG_LEVELS)[number];
const requestedLevel = (process.env.LOG_LEVEL ?? "info").toLowerCase() as LogLevel;
const activeLevelIdx = Math.max(
  0,
  LOG_LEVELS.indexOf(LOG_LEVELS.includes(requestedLevel) ? requestedLevel : "info")
);
function lvlEnabled(l: LogLevel): boolean {
  return LOG_LEVELS.indexOf(l) <= activeLevelIdx;
}
const ts = () => new Date().toISOString();
const log = {
  error: (...a: unknown[]) =>
    lvlEnabled("error") && console.error(`[${ts()}] ERROR`, ...a),
  warn: (...a: unknown[]) =>
    lvlEnabled("warn") && console.warn(`[${ts()}] WARN `, ...a),
  info: (...a: unknown[]) =>
    lvlEnabled("info") && console.log(`[${ts()}] INFO `, ...a),
  debug: (...a: unknown[]) =>
    lvlEnabled("debug") && console.log(`[${ts()}] DEBUG`, ...a),
  trace: (...a: unknown[]) =>
    lvlEnabled("trace") && console.log(`[${ts()}] TRACE`, ...a),
};

const {
  values: { http: useHttp, port },
} = parseArgs({
  options: {
    http: { type: "boolean", default: false },
    port: { type: "string" },
  },
  allowPositionals: true,
});

const resolvedPort = port ? parseInt(port, 10) : 3000;

const nextcloudUrl = process.env.NEXTCLOUD_URL;
const nextcloudUsername = process.env.NEXTCLOUD_USERNAME;
const nextcloudAppPassword = process.env.NEXTCLOUD_APP_PASSWORD;

if (!nextcloudUrl || !nextcloudUsername || !nextcloudAppPassword) {
  console.error(
    "Missing required environment variables: NEXTCLOUD_URL, NEXTCLOUD_USERNAME, NEXTCLOUD_APP_PASSWORD"
  );
  process.exit(1);
}

async function main() {
  log.info(
    `nextcloud-mcp v${version} starting – LOG_LEVEL=${LOG_LEVELS[activeLevelIdx]} transport=${useHttp ? "http" : "stdio"} port=${resolvedPort}`
  );
  log.debug(
    `nextcloud: url=${nextcloudUrl} username=${nextcloudUsername}`
  );

  const api = new NextcloudAPI(nextcloudUrl!, nextcloudUsername!, nextcloudAppPassword!);

  // Each transport connection needs its own McpServer instance — the SDK
  // only allows a single active transport per server object.
  function createMcpServer(): McpServer {
    const s = new McpServer(
      { name: "nextcloud-mcp", version },
      {
        instructions: `
Nextcloud MCP Server

Provides access to files and folders in a Nextcloud instance via WebDAV.

Available operations:
- list_files: List contents of a directory
- get_file: Read text file content (Excel .xlsx files are auto-converted to Markdown tables)
- read_spreadsheet: Read Excel files (.xlsx/.xlsm) as Markdown/CSV/JSON with sheet and range selection
- read_document: Read the text of PDF, Word, OpenDocument, PowerPoint, Excel or text files without loading the whole file: windows (offset/max_chars, default 15000), pages="2-5", or query="…" for matching passages with page numbers. Prefer pages/query for large documents.
- get_file_info: Get file/folder metadata
- upload_file: Create or overwrite a text file
- create_folder: Create a new directory
- delete_file: Delete a file or folder
- move_file: Move or rename a file/folder
- copy_file: Copy a file/folder
- search_files: Search by filename (case-insensitive)
- get_image: Look at a picture (JPEG/PNG/HEIC/WebP) as an image, scaled (max_px) and optionally cropped (percent box) – e.g. to read type plates
- contact_sheet: Numbered thumbnail grid of all pictures in a folder (36 per sheet, sorted by capture time) plus a table with file_id – find the right photo, then open it with get_image
- pdf_page_image: Render a PDF page (or a cut-out) as an image; extract_images=true returns the photos embedded in the page
- send_to_paperless: Hand a file to Paperless for OCR (wait=true returns the document id); then read the text with the Paperless MCP
- upload_from_url: Save a binary file from an https URL (e.g. a download_url from the file relay) into Nextcloud, server to server; a folder path keeps the original file name, overwrite=false by default
- file_link: Short-lived download link for a Nextcloud file via the file relay – pass download_url to Paperless post_document (url), Mail attach_from (url), HERO hero_upload_document (source_url) or another Nextcloud's upload_from_url

Binary files between systems: use file_link / upload_from_url instead of base64 in the chat (upload_file writes text only).

Text tools (get_file, read_document) cannot see pictures or scans – use the image tools above for those.

All paths are relative to the Nextcloud user's home directory root (/).
        `.trim(),
      }
    );
    registerFileTools(s, api);
    registerMediaTools(s, api);
    registerRelayTools(s, api);
    return s;
  }

  log.info("McpServer factory ready (18 tools per session)");

  if (useHttp) {
    const app = express();
    // The body limit stays with Express. The SDK defaults to 4 MiB when it
    // reads or classifies a body itself; isLegacyRequest would classify a
    // larger legacy request as modern, so it gets the same bound.
    const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;
    app.use(express.json({ limit: MAX_REQUEST_BODY_BYTES }));

    // Generic request log – sees EVERY incoming request before routing.
    app.use((req, _res, next) => {
      const auth = req.headers.authorization ?? "";
      const authPreview = auth
        ? auth.slice(0, 20) + (auth.length > 20 ? "…" : "")
        : "(none)";
      log.debug(
        `→ ${req.method} ${req.originalUrl}  auth=${authPreview}  ip=${req.ip}`
      );
      next();
    });

    // ------------------------------------------------------------------
    // OIDC / Bearer auth middleware
    //   1. Neither MCP_API_KEY nor OIDC configured → refuse to start
    //      (ALLOW_NO_AUTH=true lets all requests pass, local dev only)
    //   2. Bearer == MCP_API_KEY → ok
    //   3. Bearer token → introspect against Authelia → active access token
    //      of an allowed client → ok
    //   4. Otherwise → 401
    // ------------------------------------------------------------------
    const mcpApiKey = process.env.MCP_API_KEY ?? "";
    const oidcIntrospectionUrl = process.env.OIDC_INTROSPECTION_URL ?? "";
    const oidcClientId = process.env.OIDC_CLIENT_ID ?? "";
    const oidcClientSecret = process.env.OIDC_CLIENT_SECRET ?? "";
    const allowedClients = allowedClientIds(oidcClientId, process.env.OIDC_ALLOWED_CLIENT_IDS ?? "");
    const oauthIssuer = process.env.OAUTH_ISSUER ?? "";
    const mcpServerUrl = process.env.MCP_SERVER_URL ?? "";

    log.info(
      `[auth] config: MCP_API_KEY=${mcpApiKey ? `set(${mcpApiKey.length} chars)` : "NOT SET"} OIDC_INTROSPECTION_URL=${oidcIntrospectionUrl || "NOT SET"} OIDC_CLIENT_ID=${oidcClientId || "NOT SET"} OIDC_CLIENT_SECRET=${oidcClientSecret ? `set(${oidcClientSecret.length} chars)` : "NOT SET"}`
    );
    log.info(
      `[oauth-discovery] OAUTH_ISSUER=${oauthIssuer || "NOT SET"} MCP_SERVER_URL=${mcpServerUrl || "NOT SET"}`
    );
    const authConfigured =
      !!mcpApiKey || !!(oidcIntrospectionUrl && oidcClientId && oidcClientSecret);
    // Fail closed: without any credentials configured the server must not start.
    if (!authConfigured) {
      if (!["1", "true", "yes"].includes((process.env.ALLOW_NO_AUTH ?? "").toLowerCase())) {
        console.error(
          "[auth] Neither MCP_API_KEY nor a complete OIDC triple configured - refusing to start (set ALLOW_NO_AUTH=true for local dev only)."
        );
        process.exit(1);
      }
      log.warn("[auth] ALLOW_NO_AUTH set - ALL requests pass unauthenticated.");
    }

    type AuthResult = { ok: true } | { ok: false; reason: "no_header" | "invalid_token" };

    const isAuthorized = async (req: express.Request): Promise<AuthResult> => {
      const tag = `${req.method} ${req.path}`;
      if (!authConfigured) {
        log.debug(`[auth] ${tag} – ALLOW_NO_AUTH, passing through`);
        return { ok: true };
      }

      const auth = req.headers.authorization ?? "";

      if (!auth) {
        log.warn(`[auth] ${tag} – DENY: no Authorization header`);
        return { ok: false, reason: "no_header" };
      }

      if (mcpApiKey && auth === `Bearer ${mcpApiKey}`) {
        log.info(`[auth] ${tag} – OK: static MCP_API_KEY matched`);
        return { ok: true };
      }

      if (!auth.startsWith("Bearer ")) {
        log.warn(`[auth] ${tag} – DENY: Authorization is not a Bearer scheme`);
        return { ok: false, reason: "invalid_token" };
      }

      // Bearer ≠ MCP_API_KEY → try OIDC introspection.
      if (!oidcIntrospectionUrl || !oidcClientId || !oidcClientSecret) {
        log.warn(
          `[auth] ${tag} – DENY: Bearer JWT presented but OIDC introspection not fully configured (url=${
            oidcIntrospectionUrl ? "ok" : "MISSING"
          } id=${oidcClientId ? "ok" : "MISSING"} secret=${
            oidcClientSecret ? "ok" : "MISSING"
          })`
        );
        return { ok: false, reason: "invalid_token" };
      }

      const jwtToken = auth.slice(7);
      const deny = (reason: string): AuthResult => {
        log.warn(`[auth] DENY: ${reason} (${tag})`);
        return { ok: false, reason: "invalid_token" };
      };
      if (looksLikeNonAccessToken(jwtToken)) return deny("not an access token");

      log.debug(
        `[auth] ${tag} – introspecting token (len=${jwtToken.length}) against ${oidcIntrospectionUrl}`
      );
      const startedAt = Date.now();
      try {
        const credentials = Buffer.from(
          `${oidcClientId}:${oidcClientSecret}`
        ).toString("base64");
        const resp = await fetch(oidcIntrospectionUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Authorization: `Basic ${credentials}`,
          },
          body: `token=${encodeURIComponent(jwtToken)}&token_type_hint=access_token`,
          signal: AbortSignal.timeout(5000),
        });
        log.debug(
          `[auth] ${tag} – introspection HTTP ${resp.status} in ${Date.now() - startedAt}ms`
        );
        if (resp.status !== 200) {
          await resp.body?.cancel();
          return deny(`introspection returned non-200 (${resp.status})`);
        }
        const data: unknown = await resp.json();
        const [ok, reason] = checkIntrospection(data, allowedClients);
        if (!ok) return deny(reason);
        const { sub, scope } = data as { sub?: string; scope?: string };
        log.info(
          `[auth] ${tag} – OK: OIDC token active sub=${sub ?? "?"} scope=${scope ?? "?"}`
        );
        return { ok: true };
      } catch (e) {
        // Name only: a JSON parse error message quotes the response body.
        return deny(`introspection failed (${e instanceof Error ? e.name : "unknown error"})`);
      }
    };

    /**
     * Send a 401.
     *   - reason "invalid_token" → emit an RFC 6750 WWW-Authenticate
     *     `Bearer error="invalid_token"` challenge. This triggers
     *     Claude.ai's silent refresh-token flow.
     *   - reason "no_header" → emit a "naked" 401 WITHOUT a
     *     WWW-Authenticate header. Sending `Bearer realm="…"` here
     *     would short-circuit Claude.ai's OAuth discovery.
     */
    const sendUnauthorized = (
      res: express.Response,
      reason: "no_header" | "invalid_token" = "no_header"
    ) => {
      if (reason === "invalid_token") {
        res.set(
          "WWW-Authenticate",
          'Bearer realm="nextcloud-mcp", error="invalid_token", error_description="The access token expired or is invalid"'
        );
      }
      res.status(401).json({ error: "Unauthorized" });
    };

    const authMiddleware: express.RequestHandler = async (req, res, next) => {
      const result = await isAuthorized(req);
      if (result.ok) return next();
      sendUnauthorized(res, result.reason);
    };

    // ------------------------------------------------------------------
    // Public OAuth discovery endpoints (RFC 9728 + RFC 8414).
    // Mounted BEFORE auth so Claude.ai can bootstrap the OAuth flow.
    // ------------------------------------------------------------------
    if (oauthIssuer && mcpServerUrl) {
      app.get("/.well-known/oauth-protected-resource", (_req, res) => {
        log.info("[discovery] /.well-known/oauth-protected-resource hit");
        res.json({
          resource: mcpServerUrl,
          authorization_servers: [oauthIssuer],
          bearer_methods_supported: ["header"],
          scopes_supported: ["openid", "profile", "email"],
        });
      });
    }
    if (oauthIssuer) {
      app.get("/.well-known/oauth-authorization-server", async (_req, res) => {
        log.info("[discovery] /.well-known/oauth-authorization-server hit");
        try {
          const upstream = await fetch(
            `${oauthIssuer}/.well-known/oauth-authorization-server`,
            { signal: AbortSignal.timeout(5000) }
          );
          if (upstream.ok) {
            const data = await upstream.json();
            return res.json(data);
          }
        } catch (e) {
          log.warn("[discovery] upstream oauth-authorization-server fetch failed, using built-in response:", e);
        }
        // Fallback: build from known Authelia endpoints
        res.json({
          issuer: oauthIssuer,
          authorization_endpoint: `${oauthIssuer}/api/oidc/authorization`,
          token_endpoint: `${oauthIssuer}/api/oidc/token`,
          jwks_uri: `${oauthIssuer}/jwks.json`,
          introspection_endpoint: `${oauthIssuer}/api/oidc/introspection`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: ["openid", "profile", "email"],
        });
      });
    }

    // ------------------------------------------------------------------
    // Streamable HTTP transport (current MCP spec) – STATEFUL.
    // Mounted on BOTH /mcp and /sse (POST) for compatibility.
    // ------------------------------------------------------------------
    const streamableTransports: Record<string, NodeStreamableHTTPServerTransport> = {};
    // Last-seen per session for the idle reaper: transport.onclose does not
    // fire when a connection dies uncleanly (proxy timeout, client gone).
    const streamableLastSeen: Record<string, number> = {};
    const SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
    const SESSION_REAP_INTERVAL_MS = 5 * 60 * 1000;
    const reapTimer = setInterval(() => {
      const now = Date.now();
      for (const [sid, lastSeen] of Object.entries(streamableLastSeen)) {
        if (now - lastSeen <= SESSION_IDLE_TIMEOUT_MS) continue;
        const t = streamableTransports[sid];
        log.warn(`[reaper] closing idle session ${sid} (idle ${Math.round((now - lastSeen) / 1000)}s)`);
        delete streamableTransports[sid];
        delete streamableLastSeen[sid];
        try {
          t?.close();
        } catch (error) {
          log.error(`[reaper] error closing idle session ${sid}:`, error);
        }
      }
    }, SESSION_REAP_INTERVAL_MS);
    reapTimer.unref();

    const streamableHandler: express.RequestHandler = async (req, res) => {
      const tag = `[stream POST ${req.path}]`;
      const incomingSessionId = (req.headers["mcp-session-id"] as
        | string
        | undefined) ?? undefined;
      log.debug(
        `${tag} session=${incomingSessionId ?? "(new)"} body keys=${Object.keys(req.body ?? {}).join(",")}`
      );
      log.trace(`${tag} body: ${JSON.stringify(req.body).slice(0, 500)}`);

      try {
        let transport: NodeStreamableHTTPServerTransport;

        if (incomingSessionId && streamableTransports[incomingSessionId]) {
          transport = streamableTransports[incomingSessionId];
          streamableLastSeen[incomingSessionId] = Date.now();
        } else if (isInitializeRequest(req.body)) {
          // New session. A stale session id on an initialize call is ignored
          // (client re-initializing after a 404).
          if (incomingSessionId) {
            log.info(`${tag} initialize with unknown session id ${incomingSessionId} – starting a new session`);
            delete req.headers["mcp-session-id"];
          }
          transport = new NodeStreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sid) => {
              log.info(`${tag} session initialized: ${sid} (active: ${Object.keys(streamableTransports).length + 1})`);
              streamableTransports[sid] = transport;
              streamableLastSeen[sid] = Date.now();
            },
          });
          await createMcpServer().connect(transport);
          // Chain cleanup AFTER connect(): older SDK versions overwrite an
          // onclose that was set before connecting.
          const protocolOnClose = transport.onclose;
          transport.onclose = () => {
            protocolOnClose?.();
            const sid = transport.sessionId;
            if (sid && streamableTransports[sid]) {
              delete streamableTransports[sid];
              delete streamableLastSeen[sid];
              log.info(`${tag} session closed: ${sid} (remaining: ${Object.keys(streamableTransports).length})`);
            }
          };
        } else if (incomingSessionId) {
          // Unknown/expired session (closed, reaped or server restarted).
          // MCP spec: 404 so the client starts a new session; 400 left
          // clients retrying a dead session.
          log.warn(`${tag} unknown or expired session ${incomingSessionId} – 404, client must re-initialize`);
          res.status(404).json({
            jsonrpc: "2.0",
            error: { code: -32001, message: "Session not found" },
            id: null,
          });
          return;
        } else {
          log.warn(
            `${tag} bad request – no session id and not an initialize call`
          );
          res.status(400).json({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Bad Request: no session id and not an initialize call",
            },
            id: null,
          });
          return;
        }

        await transport.handleRequest(req, res, req.body);
        log.debug(`${tag} handled, response status=${res.statusCode}`);
      } catch (error) {
        log.error(`${tag} handler error:`, error);
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null,
          });
        }
      }
    };

    const streamableSessionLookupHandler: express.RequestHandler = async (
      req,
      res
    ) => {
      const sid = req.headers["mcp-session-id"] as string | undefined;
      if (!sid) {
        res.status(400).json({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Missing session id" },
          id: null,
        });
        return;
      }
      if (!streamableTransports[sid]) {
        res.status(404).json({
          jsonrpc: "2.0",
          error: { code: -32001, message: "Session not found" },
          id: null,
        });
        return;
      }
      streamableLastSeen[sid] = Date.now();
      await streamableTransports[sid].handleRequest(req, res);
    };

    // ------------------------------------------------------------------
    // Protocol 2026-07-28: per request, no sessions. Requests carrying the
    // per-request _meta envelope go to this handler; everything else keeps
    // the sessionful 2025-era path above. isLegacyRequest is the handler's
    // own classification, so the branch cannot disagree with it.
    // ------------------------------------------------------------------
    const logHandlerError = (e: Error) => log.error("[modern] handler error:", e);
    const modernHandler = toNodeHandler(
      createMcpHandler(() => createMcpServer(), {
        legacy: "reject",
        maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
        onerror: logHandlerError,
      }),
      { maxRequestBodySize: MAX_REQUEST_BODY_BYTES, onerror: logHandlerError }
    );

    const postHandler: express.RequestHandler = async (req, res, next) => {
      // No parsed body (not application/json): nothing to classify, the
      // 2025-era path answers it as before.
      if (req.body === undefined) return streamableHandler(req, res, next);
      try {
        const probe = await toWebRequest(req, req.body, {
          maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
        });
        const legacy = await isLegacyRequest(probe, req.body, {
          maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
        });
        if (legacy) return streamableHandler(req, res, next);
        log.debug(`[modern POST ${req.path}] body keys=${Object.keys(req.body ?? {}).join(",")}`);
        await modernHandler(req, res, req.body);
        log.debug(`[modern POST ${req.path}] handled, response status=${res.statusCode}`);
      } catch (error) {
        log.error(`[POST ${req.path}] routing error:`, error);
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null,
          });
        }
      }
    };

    app.post("/mcp", authMiddleware, postHandler);
    app.post("/sse", authMiddleware, postHandler);
    app.get("/mcp", authMiddleware, streamableSessionLookupHandler);
    app.delete("/mcp", authMiddleware, streamableSessionLookupHandler);
    // The HTTP+SSE transport is gone (no GET /sse or POST /messages traffic
    // left). /sse stays a Streamable HTTP alias for connectors configured
    // with that URL, including GET and DELETE for their sessions.
    app.get("/sse", authMiddleware, streamableSessionLookupHandler);
    app.delete("/sse", authMiddleware, streamableSessionLookupHandler);

    // Catch-all for unmatched routes
    app.use((req, res) => {
      log.warn(
        `[404] ${req.method} ${req.originalUrl} – no route matched. Headers: ${JSON.stringify(req.headers).slice(0, 300)}`
      );
      res.status(404).json({ error: "Not found", path: req.originalUrl });
    });

    app.listen(resolvedPort, () => {
      log.info(
        `MCP server listening on :${resolvedPort} (routes: /mcp /sse /.well-known/*)`
      );
    });
  } else {
    // stdio mode (for local/Claude Desktop use)
    log.info("starting on stdio");
    serveStdio(() => createMcpServer());
  }
}

main().catch((e) => {
  log.error("fatal:", e);
  process.exit(1);
});
