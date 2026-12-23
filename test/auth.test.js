"use strict";
// The HTTP server must refuse to start without auth and check every configured kind.
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");

let nextPort = 46000 + (process.pid % 5000);

function start(extra) {
  const port = nextPort++;
  const env = { ...process.env, NEXTCLOUD_URL: "http://127.0.0.1:9", NEXTCLOUD_USERNAME: "user", NEXTCLOUD_APP_PASSWORD: "password" };
  for (const k of ["MCP_API_KEY", "ALLOW_NO_AUTH", "OIDC_INTROSPECTION_URL", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"]) {
    delete env[k];
  }
  const child = spawn(
    process.execPath,
    [path.join(__dirname, "../build/index.js"), "--http", "--port", String(port)],
    { env: { ...env, ...extra }, stdio: ["ignore", "ignore", "pipe"] }
  );
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise((r) => child.on("close", (code) => r(code)));
  return { port, child, exited, stderr: () => stderr };
}

async function status(port, auth) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (auth !== undefined) headers.Authorization = auth;
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
  });
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers, body });
      await res.body?.cancel();
      return res.status;
    } catch (e) {
      if (i >= 300) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

const REFUSED = [
  ["nothing set", {}],
  ["empty key", { MCP_API_KEY: "" }],
  ["OIDC without secret", { OIDC_INTROSPECTION_URL: "http://127.0.0.1:9/", OIDC_CLIENT_ID: "x" }],
];
for (const [name, extra] of REFUSED) {
  test(`refuses to start: ${name}`, { timeout: 60000 }, async (t) => {
    const s = start(extra);
    t.after(() => s.child.kill());
    assert.notEqual(await s.exited, 0);
    assert.match(s.stderr(), /refusing to start/);
  });
}

test("static key only", async (t) => {
  const s = start({ MCP_API_KEY: "secret" });
  t.after(() => s.child.kill());
  assert.equal(await status(s.port), 401);
  assert.equal(await status(s.port, "Bearer wrong"), 401);
  assert.equal(await status(s.port, "Bearer secret"), 200);
});

test("OIDC only: tokens are introspected, nothing passes unchecked", async (t) => {
  const introspection = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ active: body === "token=good" }));
    });
  });
  await new Promise((r) => introspection.listen(0, "127.0.0.1", () => r()));
  const s = start({
    OIDC_INTROSPECTION_URL: `http://127.0.0.1:${introspection.address().port}/`,
    OIDC_CLIENT_ID: "c",
    OIDC_CLIENT_SECRET: "s",
  });
  t.after(() => {
    s.child.kill();
    introspection.closeAllConnections();
    introspection.close();
  });
  assert.equal(await status(s.port), 401);
  assert.equal(await status(s.port, "Bearer "), 401);
  assert.equal(await status(s.port, "Bearer bad"), 401);
  assert.equal(await status(s.port, "Bearer good"), 200);
});

test("ALLOW_NO_AUTH=true is the explicit way out", async (t) => {
  const s = start({ ALLOW_NO_AUTH: "true" });
  t.after(() => s.child.kill());
  assert.equal(await status(s.port), 200);
});
