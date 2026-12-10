"use strict";
// Image tools end-to-end with a fake Nextcloud API and a fake Paperless.
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const sharp = require("sharp");
const { registerMediaTools } = require("../build/tools/media");
const { makePdf, makePdfWithJpeg } = require("./fixtures");

const hasPoppler = (() => {
  try {
    execFileSync("pdftoppm", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

function photo({ w = 400, h = 300, color = "#3a7", date, orientation } = {}) {
  let img = sharp({ create: { width: w, height: h, channels: 3, background: color } });
  if (date) img = img.withExif({ IFD0: { Make: "TestCam" }, IFD2: { DateTimeOriginal: date } });
  if (orientation) img = img.withMetadata({ orientation });
  return img.jpeg().toBuffer();
}

function setup(files, { previews = {}, env = {}, fetch } = {}) {
  const tools = {};
  const server = { registerTool: (name, _config, handler) => (tools[name] = handler) };
  const ids = {};
  let nextId = 100;
  for (const p of Object.keys(files)) ids[p] = nextId++;
  const stat = (p) => {
    if (p.endsWith("/")) p = p.slice(0, -1);
    const isDir = Object.keys(files).some((f) => f.startsWith(p + "/"));
    if (!files[p] && !isDir) throw new Error("404 Not Found");
    const name = p.split("/").pop();
    const ct = /\.jpe?g$/i.test(name) ? "image/jpeg" : /\.mp4$/i.test(name) ? "video/mp4" : /\.pdf$/i.test(name) ? "application/pdf" : "application/octet-stream";
    return {
      name,
      path: p,
      size: isDir ? 0 : files[p].length,
      content_type: isDir ? "httpd/unix-directory" : ct,
      modified: "",
      etag: "e-" + p,
      is_directory: isDir,
      file_id: ids[p] ?? null,
      taken_at_unix: null,
    };
  };
  const api = {
    getFileInfo: async (p) => stat(p),
    statMedia: async (p) => stat(p),
    getFileBuffer: async (p) => {
      if (!files[p]) throw new Error("404 Not Found");
      return files[p];
    },
    getFileHead: async (p, n) => files[p].subarray(0, n),
    getPreview: async (id) => previews[id] ?? null,
    pathForFileId: async (id) => {
      const hit = Object.entries(ids).find(([, v]) => v === id);
      if (!hit) throw new Error("404 Not Found");
      return hit[0];
    },
    listMedia: async (dir) => {
      const prefix = dir.replace(/\/$/, "") + "/";
      const names = new Set();
      for (const f of Object.keys(files)) {
        if (!f.startsWith(prefix)) continue;
        const rest = f.slice(prefix.length);
        names.add(prefix + rest.split("/")[0]);
      }
      return [...names].map(stat);
    },
  };
  registerMediaTools(server, api, { env, fetch, pollMs: 5 });
  return { tools, ids };
}

const textOf = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
const images = (r) => r.content.filter((c) => c.type === "image");
const dims = async (c) => sharp(Buffer.from(c.data, "base64")).metadata();

test("get_image: scaled JPEG with EXIF date, crop, rotation, file_id", async () => {
  const big = await photo({ w: 4000, h: 3000, date: "2026:11:16 12:09:42" });
  const { tools, ids } = setup({ "/B/20261116_120942.jpg": big });
  const r = await tools.get_image({ path: "/B/20261116_120942.jpg", max_px: 1600, rotate: "auto" });
  assert.ok(!r.isError, textOf(r));
  const [img] = images(r);
  assert.equal(img.mimeType, "image/jpeg");
  const m = await dims(img);
  assert.equal(m.width, 1600);
  assert.equal(m.height, 1200);
  assert.ok(textOf(r).includes("2026-11-16 12:09:42 (EXIF)"));
  assert.ok(textOf(r).includes("original: 4000×3000 px"));
  assert.ok(img.data.length <= 1_500_000);

  const c = await tools.get_image({ file_id: ids["/B/20261116_120942.jpg"], max_px: 2400, crop: [50, 50, 75, 100], rotate: "auto" });
  const cm = await dims(images(c)[0]);
  assert.deepEqual([cm.width, cm.height], [1000, 1500]);

  const rot = await tools.get_image({ path: "/B/20261116_120942.jpg", max_px: 800, rotate: 90 });
  const rm = await dims(images(rot)[0]);
  assert.deepEqual([rm.width, rm.height], [600, 800]);

  const bad = await tools.get_image({ path: "/B/20261116_120942.jpg", max_px: 800, crop: [80, 0, 20, 100] });
  assert.equal(bad.isError, true);
  const both = await tools.get_image({ path: "/B/20261116_120942.jpg", file_id: 100, max_px: 800 });
  assert.equal(both.isError, true);
});

test("get_image: EXIF orientation is applied", async () => {
  const { tools } = setup({ "/p.jpg": await photo({ w: 400, h: 200, orientation: 6 }) });
  const r = await tools.get_image({ path: "/p.jpg", max_px: 400, rotate: "auto" });
  const m = await dims(images(r)[0]);
  assert.deepEqual([m.width, m.height], [200, 400]);
});

test("get_image rejects images over 20 MB and non-images", async () => {
  const { tools } = setup({ "/huge.jpg": Buffer.alloc(21 * 1024 * 1024), "/a.pdf": makePdf([["x"]]) });
  const r = await tools.get_image({ path: "/huge.jpg", max_px: 1600 });
  assert.equal(r.isError, true);
  assert.ok(textOf(r).includes("20 MB"));
  const p = await tools.get_image({ path: "/a.pdf", max_px: 1600 });
  assert.ok(p.isError && textOf(p).includes("pdf_page_image"));
});

test("contact_sheet: numbered pages of 36 sorted by capture time, videos listed", async () => {
  const files = {};
  // 40 photos whose names are in reverse order of their EXIF time
  for (let i = 0; i < 40; i++) {
    const min = String(i).padStart(2, "0");
    files[`/Begehung/foto_${String(99 - i).padStart(2, "0")}.jpg`] = await photo({ w: 64, h: 48, date: `2026:11:16 10:${min}:00` });
  }
  files["/Begehung/rundgang.mp4"] = Buffer.from("video");
  files["/Begehung/unter/x.jpg"] = await photo({ w: 64, h: 48 });
  const { tools } = setup(files, { previews: { 100: await photo({ w: 256, h: 192, color: "#00f" }) } });

  const p1 = await tools.contact_sheet({ path: "/Begehung", columns: 6, thumb_px: 240, page: 1, recursive: false });
  assert.ok(!p1.isError, textOf(p1));
  const t1 = textOf(p1);
  assert.ok(t1.startsWith("Contact sheet 1/2 of /Begehung: pictures 1–36 of 40"), t1.slice(0, 100));
  assert.ok(t1.includes("| 1 | foto_99.jpg | 100 | 2026-11-16 10:00:00 |"), t1);
  assert.ok(t1.includes("| 36 | foto_64.jpg |"));
  assert.ok(t1.includes("| rundgang.mp4 |") && t1.includes("| Video |"));
  assert.ok(!t1.includes("x.jpg"));
  const m = await dims(images(p1)[0]);
  assert.equal(m.width, 6 * 240 + 7 * 6);

  const p2 = await tools.contact_sheet({ path: "/Begehung", columns: 6, thumb_px: 240, page: 2, recursive: true });
  const t2 = textOf(p2);
  assert.ok(t2.includes("pictures 37–41 of 41"), t2.slice(0, 120));
  assert.ok(t2.includes("unter/x.jpg"));

  const p3 = await tools.contact_sheet({ path: "/Begehung", columns: 6, thumb_px: 240, page: 3, recursive: false });
  assert.equal(p3.isError, true);
});

test("pdf_page_image: renders a page, extracts embedded photos", { skip: !hasPoppler && "poppler-utils not installed" }, async () => {
  const embedded = await photo({ w: 1200, h: 900, color: "#c33" });
  const { tools } = setup({
    "/Form.pdf": makePdfWithJpeg(embedded, 1200, 900),
    "/Scan.pdf": makePdf([["Seite eins"], ["Jahresverbrauch 12345 kWh"]]),
  });
  const r = await tools.pdf_page_image({ path: "/Scan.pdf", page: 2, dpi: 100, max_px: 2000, extract_images: false });
  assert.ok(!r.isError, textOf(r));
  const m = await dims(images(r)[0]);
  assert.deepEqual([m.width, m.height], [827, 1170]);
  assert.ok(textOf(r).includes("page 2 of 2"));

  const ex = await tools.pdf_page_image({ path: "/Form.pdf", page: 1, dpi: 150, max_px: 2000, extract_images: true });
  assert.ok(!ex.isError, textOf(ex));
  assert.ok(textOf(ex).includes("1 embedded picture(s)"), textOf(ex));
  const em = await dims(images(ex)[0]);
  assert.deepEqual([em.width, em.height], [1200, 900]);

  const fallback = await tools.pdf_page_image({ path: "/Scan.pdf", page: 1, dpi: 72, max_px: 2000, extract_images: true });
  assert.ok(textOf(fallback).includes("rendered the page instead"));

  const out = await tools.pdf_page_image({ path: "/Scan.pdf", page: 5, dpi: 72, max_px: 2000 });
  assert.equal(out.isError, true);
});

function fakePaperless(taskResult) {
  const calls = [];
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  const fetch = async (url, opts = {}) => {
    calls.push({ url, opts });
    const u = new URL(url);
    if (u.pathname === "/api/documents/post_document/") return json("task-123");
    if (u.pathname === "/api/tasks/") return json([taskResult]);
    if (u.pathname === "/api/correspondents/") return json({ results: [{ id: 7, name: "Stadtwerke Dortmund" }] });
    if (u.pathname === "/api/tags/") return json({ results: u.searchParams.get("name__iexact") === "Energieaudit" ? [{ id: 3, name: "Energieaudit" }] : [] });
    return json({}, 404);
  };
  return { fetch, calls };
}

const PAPERLESS_ENV = { PAPERLESS_GEB_URL: "http://paperless-geb:8000/", PAPERLESS_GEB_TOKEN: "t" };

test("send_to_paperless: upload with names resolved, wait for the document id", async () => {
  const { fetch, calls } = fakePaperless({ status: "SUCCESS", result: "Success. New document id 42 created", related_document: "42" });
  const { tools } = setup({ "/Kaltbandstr. 7 Gas Jahresabrechnung 2025.pdf": makePdf([null]) }, { env: PAPERLESS_ENV, fetch });
  const r = await tools.send_to_paperless({
    path: "/Kaltbandstr. 7 Gas Jahresabrechnung 2025.pdf",
    correspondent: "Stadtwerke Dortmund",
    tags: ["Energieaudit", 9],
    wait: true,
  });
  assert.ok(!r.isError, textOf(r));
  const out = JSON.parse(textOf(r));
  assert.equal(out.task_id, "task-123");
  assert.equal(out.document_id, 42);
  assert.equal(out.instance, "geb");
  assert.ok(out.next.includes("get_document_content(42)"));
  const post = calls.find((c) => c.url.endsWith("/post_document/"));
  assert.equal(post.opts.headers.Authorization, "Token t");
  const form = post.opts.body;
  assert.equal(form.get("correspondent"), "7");
  assert.deepEqual(form.getAll("tags"), ["3", "9"]);
  assert.equal(form.get("document").name, "Kaltbandstr. 7 Gas Jahresabrechnung 2025.pdf");
});

test("send_to_paperless: duplicate is reported, unknown tag and instance are errors", async () => {
  const { fetch } = fakePaperless({ status: "FAILURE", result: "Not consuming x.pdf: It is a duplicate of Gas 2025 (#17).", related_document: null });
  const { tools } = setup({ "/x.pdf": makePdf([["a"]]) }, { env: PAPERLESS_ENV, fetch });
  const out = JSON.parse(textOf(await tools.send_to_paperless({ path: "/x.pdf", wait: true })));
  assert.equal(out.status, "failure");
  assert.equal(out.duplicate_of, 17);

  const tag = await tools.send_to_paperless({ path: "/x.pdf", tags: ["Gibtsnicht"], wait: false });
  assert.ok(tag.isError && textOf(tag).includes("Gibtsnicht"));

  const inst = await tools.send_to_paperless({ path: "/x.pdf", instance: "privat", wait: false });
  assert.ok(inst.isError && textOf(inst).includes("Available: geb"));

  const queued = JSON.parse(textOf(await tools.send_to_paperless({ path: "/x.pdf", wait: false })));
  assert.equal(queued.status, "queued");
});

test("send_to_paperless: Paperless 3.x task format (result_data, related_document_ids)", async () => {
  const dup = fakePaperless({
    status: "failure",
    result_data: { duplicate_of: 371, duplicate_in_trash: false },
    related_document_ids: [371],
  });
  const a = setup({ "/x.pdf": makePdf([["a"]]) }, { env: PAPERLESS_ENV, fetch: dup.fetch });
  const out = JSON.parse(textOf(await a.tools.send_to_paperless({ path: "/x.pdf", wait: true })));
  assert.equal(out.duplicate_of, 371);
  assert.equal(out.document_id, null);
  assert.ok(out.message.includes("371"));
  assert.ok(out.next.includes("get_document_content(371)"));

  const ok = fakePaperless({ status: "success", result_data: { document_id: 512 }, related_document_ids: [512] });
  const b = setup({ "/x.pdf": makePdf([["a"]]) }, { env: PAPERLESS_ENV, fetch: ok.fetch });
  const out2 = JSON.parse(textOf(await b.tools.send_to_paperless({ path: "/x.pdf", wait: true })));
  assert.equal(out2.document_id, 512);
});
