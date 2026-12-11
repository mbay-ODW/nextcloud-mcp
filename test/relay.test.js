"use strict";
// File relay: urlAbholen (SSRF, relay rewrite, limit, file name), relayAblegen
// against a fake relay, and upload_from_url / file_link with a fake Nextcloud.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const {
  urlAbholen,
  relayAblegen,
  isPrivateAddress,
  filenameFromDisposition,
  RelayError,
} = require("../build/utils/relay");
const { registerRelayTools } = require("../build/tools/relay");

/** Fake relay on 127.0.0.1; handler(req, body, res). Returns { url, requests, close }. */
async function fakeServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, body, res);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((r) => server.close(r)),
  };
}

const PDF = Buffer.from("%PDF-1.4\n% test\n%%EOF\n");

function relayEnv(url, extra = {}) {
  return { RELAY_INTERN_URL: url, RELAY_PUBLIC_HOST: "relay.bay-ram.de", RELAY_INTERN_TOKEN: "geheim", ...extra };
}

// ---------------------------------------------------------------------------
// urlAbholen
// ---------------------------------------------------------------------------

test("isPrivateAddress: private, loopback, link-local, ULA, mapped", () => {
  for (const ip of [
    "127.0.0.1", "10.1.2.3", "172.20.0.5", "192.168.178.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "224.0.0.1", "255.255.255.255", "::1", "::", "fd00::1", "fc12:3456::1", "fe80::1%eth0", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:192.168.1.1", "64:ff9b::10.0.0.1", "not-an-ip",
  ]) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ["1.1.1.1", "93.184.216.34", "172.32.0.1", "2a00:1450:4001:80b::200e", "::ffff:8.8.8.8"])
    assert.equal(isPrivateAddress(ip), false, ip);
});

test("urlAbholen: only https, private hosts refused (literal, localhost, DNS)", async () => {
  const env = relayEnv("http://127.0.0.1:9");
  await assert.rejects(urlAbholen("http://example.com/a.pdf", 1000, { env }), /Only https/);
  await assert.rejects(urlAbholen("ftp://example.com/a.pdf", 1000, { env }), /Only https/);
  await assert.rejects(urlAbholen("https://127.0.0.1/a.pdf", 1000, { env }), /private or internal/);
  await assert.rejects(urlAbholen("https://[::1]/a.pdf", 1000, { env }), /private or internal/);
  await assert.rejects(urlAbholen("https://[::ffff:10.0.0.1]/a.pdf", 1000, { env }), /private or internal/);
  await assert.rejects(urlAbholen("https://localhost/a.pdf", 1000, { env }), /local address/);
  await assert.rejects(urlAbholen("kein url", 1000, { env }), /Invalid URL/);

  // A public-looking name that resolves to an internal address is refused at connect time.
  const lookups = [];
  const lookup = (host, _opts, cb) => {
    lookups.push(host);
    cb(null, [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }]);
  };
  await assert.rejects(urlAbholen("https://intranet.example/a.pdf", 1000, { env, lookup }), (e) => {
    assert.ok(e instanceof RelayError);
    assert.match(e.message, /intranet\.example resolves to a private or internal address \(10\.0\.0\.5\)/);
    return true;
  });
  assert.deepEqual(lookups, ["intranet.example"]);
});

test("urlAbholen: relay host is fetched over RELAY_INTERN_URL with path and query", async () => {
  const srv = await fakeServer((_req, _b, res) => {
    res.writeHead(200, {
      "Content-Type": "application/pdf; charset=binary",
      "Content-Disposition": `attachment; filename="fallback.pdf"; filename*=UTF-8''Bescheid%20M%C3%A4rz.pdf`,
    });
    res.end(PDF);
  });
  try {
    const f = await urlAbholen("https://relay.bay-ram.de/f/abc123?x=1&y=2", 1000, { env: relayEnv(srv.url) });
    assert.equal(srv.requests[0].url, "/f/abc123?x=1&y=2");
    assert.equal(f.filename, "Bescheid März.pdf");
    assert.equal(f.contentType, "application/pdf");
    assert.equal(f.size, PDF.length);
    assert.ok(f.data.equals(PDF));
    assert.equal(f.viaRelay, true);
    assert.equal(f.host, "relay.bay-ram.de");
  } finally {
    await srv.close();
  }
});

test("urlAbholen: size limit (Content-Length and while streaming), file name from path, HTTP errors", async () => {
  const srv = await fakeServer((req, _b, res) => {
    if (req.url.startsWith("/gross")) {
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": "5000" });
      return res.end(Buffer.alloc(5000));
    }
    if (req.url.startsWith("/chunked")) {
      res.writeHead(200, { "Content-Type": "application/zip" });
      let n = 0;
      const t = setInterval(() => {
        if (n++ >= 10 || res.destroyed) {
          clearInterval(t);
          return res.end();
        }
        res.write(Buffer.alloc(1000));
      }, 2);
      return;
    }
    if (req.url.startsWith("/weg")) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { "Content-Type": "image/jpeg" });
    res.end(Buffer.from([0xff, 0xd8, 0xff]));
  });
  const env = relayEnv(srv.url);
  try {
    await assert.rejects(urlAbholen("https://relay.bay-ram.de/gross", 1000, { env }), /too large \(5000 bytes, limit 1000\)/);
    await assert.rejects(urlAbholen("https://relay.bay-ram.de/chunked", 2500, { env }), /too large \(more than 2500 bytes\)/);
    const ok = await urlAbholen("https://relay.bay-ram.de/f/Foto%20Typenschild.jpg?t=1", 2500, { env });
    assert.equal(ok.filename, "Foto Typenschild.jpg");
    assert.equal(ok.contentType, "image/jpeg");
    await assert.rejects(urlAbholen("https://relay.bay-ram.de/weg", 1000, { env }), /HTTP 404 – the link is unknown/);
  } finally {
    await srv.close();
  }
});

test("filenameFromDisposition", () => {
  assert.equal(filenameFromDisposition(`attachment; filename*=UTF-8''a%C3%B6.pdf; filename="x.pdf"`), "aö.pdf");
  assert.equal(filenameFromDisposition(`attachment; filename="Rechnung 1.pdf"`), "Rechnung 1.pdf");
  assert.equal(filenameFromDisposition(`attachment; filename=plain.txt`), "plain.txt");
  assert.equal(filenameFromDisposition(`attachment; filename="../../etc/passwd"`), "passwd");
  assert.equal(filenameFromDisposition("attachment"), null);
  assert.equal(filenameFromDisposition(undefined), null);
});

// ---------------------------------------------------------------------------
// relayAblegen
// ---------------------------------------------------------------------------

function ablageAntwort(req, body) {
  const q = new URL(req.url, "http://x").searchParams;
  return {
    upload_id: "u1",
    download_url: "https://relay.bay-ram.de/f/tok123",
    filename: q.get("filename"),
    mime_type: req.headers["content-type"] ?? "application/octet-stream",
    size_bytes: body.length,
    sha256: "abc",
    expires_in_seconds: 3600,
    max_downloads: Number(q.get("max_downloads") ?? 1),
  };
}

test("relayAblegen: posts to /intern/ablegen with token, quelle and max_downloads", async () => {
  const srv = await fakeServer((req, body, res) => {
    if (req.headers.authorization !== "Bearer geheim") {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ detail: "token" }));
    }
    if (req.headers["content-type"] === "text/html") {
      res.writeHead(415, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ detail: "Typ nicht erlaubt" }));
    }
    res.writeHead(201, { "Content-Type": "application/json" });
    res.end(JSON.stringify(ablageAntwort(req, body)));
  });
  try {
    const env = relayEnv(srv.url);
    const r = await relayAblegen(PDF, "Bescheid März.pdf", "application/pdf", 2, { env });
    const req = srv.requests[0];
    assert.equal(req.method, "POST");
    const u = new URL(req.url, "http://x");
    assert.equal(u.pathname, "/intern/ablegen");
    assert.equal(u.searchParams.get("filename"), "Bescheid März.pdf");
    assert.equal(u.searchParams.get("quelle"), "nextcloud-mcp");
    assert.equal(u.searchParams.get("max_downloads"), "2");
    assert.ok(req.body.equals(PDF));
    assert.equal(r.download_url, "https://relay.bay-ram.de/f/tok123");
    assert.equal(r.max_downloads, 2);

    await relayAblegen(PDF, "a.pdf", undefined, undefined, { env });
    assert.equal(new URL(srv.requests[1].url, "http://x").searchParams.has("max_downloads"), false);

    await assert.rejects(relayAblegen(PDF, "a.html", "text/html", 1, { env }), /HTTP 415 – file type not allowed.*Typ nicht erlaubt/);
    await assert.rejects(relayAblegen(PDF, "a.pdf", null, 1, { env: relayEnv(srv.url, { RELAY_INTERN_TOKEN: "falsch" }) }), /HTTP 401/);
    await assert.rejects(relayAblegen(PDF, "a.pdf", null, 1, { env: relayEnv(srv.url, { RELAY_INTERN_TOKEN: "" }) }), /RELAY_INTERN_TOKEN missing/);
    await assert.rejects(relayAblegen(PDF, "a.pdf", null, 1, { env: relayEnv("http://127.0.0.1:9") }), /not reachable/);
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// Tools with a fake Nextcloud
// ---------------------------------------------------------------------------

function setup(files, env) {
  const tools = {};
  const server = { registerTool: (name, _config, handler) => (tools[name] = handler) };
  const dirs = new Set(["/Eingang", "/Projekte"]);
  const writes = [];
  const api = {
    async getFileInfo(p) {
      p = p.replace(/\/+$/, "");
      if (dirs.has(p))
        return { name: p.split("/").pop(), path: p, size: 0, content_type: "httpd/unix-directory", etag: "d", is_directory: true };
      const f = files[p];
      if (!f) throw new Error("404 Not Found");
      return { name: p.split("/").pop(), path: p, size: f.length, content_type: p.endsWith(".pdf") ? "application/pdf" : "application/octet-stream", etag: "e", is_directory: false };
    },
    async getFileBuffer(p) {
      if (!files[p]) throw new Error("404 Not Found");
      return files[p];
    },
    async uploadBuffer(p, data, overwrite) {
      writes.push({ p, data, overwrite });
      const parent = p.slice(0, p.lastIndexOf("/")) || "/";
      if (parent !== "/" && !dirs.has(parent)) throw new Error("Invalid response: 409 Conflict");
      if (files[p] && !overwrite) throw new Error("412 Precondition Failed");
      files[p] = data;
    },
  };
  registerRelayTools(server, api, { env });
  return { tools, files, writes };
}

const textOf = (r) => r.content.map((c) => c.text).join("\n");

test("upload_from_url: folder target keeps the name, overwrite protection, binary write", async () => {
  const srv = await fakeServer((_req, _b, res) => {
    res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="Angebot.pdf"` });
    res.end(PDF);
  });
  try {
    const { tools, files, writes } = setup({ "/Eingang/alt.pdf": Buffer.from("alt") }, relayEnv(srv.url));
    const up = tools.upload_from_url;

    // existing folder without trailing slash
    let r = await up({ url: "https://relay.bay-ram.de/f/t1", path: "/Eingang", overwrite: false });
    assert.ok(!r.isError, textOf(r));
    const out = JSON.parse(textOf(r));
    assert.deepEqual(out, {
      path: "/Eingang/Angebot.pdf",
      size_bytes: PDF.length,
      content_type: "application/pdf",
      filename: "Angebot.pdf",
      source: "file relay (relay.bay-ram.de)",
    });
    assert.ok(files["/Eingang/Angebot.pdf"].equals(PDF));
    assert.equal(writes[0].overwrite, false);

    // trailing slash, file now exists → error without overwrite, ok with overwrite
    r = await up({ url: "https://relay.bay-ram.de/f/t2", path: "/Eingang/", overwrite: false });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /already exists: \/Eingang\/Angebot\.pdf/);
    r = await up({ url: "https://relay.bay-ram.de/f/t3", path: "/Eingang/", overwrite: true });
    assert.ok(!r.isError, textOf(r));

    // explicit existing file: refused before downloading
    const before = srv.requests.length;
    r = await up({ url: "https://relay.bay-ram.de/f/t4", path: "/Eingang/alt.pdf", overwrite: false });
    assert.equal(r.isError, true);
    assert.equal(srv.requests.length, before, "no download when the target exists");

    // explicit new file name
    r = await up({ url: "https://relay.bay-ram.de/f/t5", path: "/Projekte/neu.pdf", overwrite: false });
    assert.equal(JSON.parse(textOf(r)).path, "/Projekte/neu.pdf");

    // missing folder / missing parent
    r = await up({ url: "https://relay.bay-ram.de/f/t6", path: "/Fehlt/", overwrite: false });
    assert.match(textOf(r), /Folder not found/);
    r = await up({ url: "https://relay.bay-ram.de/f/t7", path: "/Fehlt/x.pdf", overwrite: false });
    assert.match(textOf(r), /Parent folder .* does not exist/);

    // SSRF error comes back as tool error
    r = await up({ url: "http://example.com/x.pdf", path: "/Eingang/", overwrite: false });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Only https/);
  } finally {
    await srv.close();
  }
});

test("file_link: Nextcloud file into the relay, with hint; errors", async () => {
  const srv = await fakeServer((req, body, res) => {
    res.writeHead(201, { "Content-Type": "application/json" });
    res.end(JSON.stringify(ablageAntwort(req, body)));
  });
  try {
    const { tools } = setup({ "/Projekte/Bescheid.pdf": PDF }, relayEnv(srv.url));
    let r = await tools.file_link({ path: "/Projekte/Bescheid.pdf", max_downloads: 3 });
    assert.ok(!r.isError, textOf(r));
    const out = JSON.parse(textOf(r));
    assert.equal(out.path, "/Projekte/Bescheid.pdf");
    assert.equal(out.download_url, "https://relay.bay-ram.de/f/tok123");
    assert.equal(out.max_downloads, 3);
    assert.match(out.next, /post_document/);
    assert.match(out.next, /attach_from/);
    assert.match(out.next, /source_url/);
    const req = srv.requests[0];
    assert.equal(req.headers["content-type"], "application/pdf");
    assert.ok(req.body.equals(PDF));

    r = await tools.file_link({ path: "/Projekte" });
    assert.match(textOf(r), /is a folder/);
    r = await tools.file_link({ path: "/fehlt.pdf" });
    assert.match(textOf(r), /File not found/);

    const noToken = setup({ "/a.pdf": PDF }, relayEnv(srv.url, { RELAY_INTERN_TOKEN: "" }));
    r = await noToken.tools.file_link({ path: "/a.pdf" });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /not configured/);
  } finally {
    await srv.close();
  }
});
