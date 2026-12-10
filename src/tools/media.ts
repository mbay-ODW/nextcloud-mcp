// @ts-nocheck
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NextcloudAPI } from "../api/NextcloudAPI";
import { isPdfFile } from "../utils/documents";
import {
  buildContactSheet,
  checkCrop,
  dateFromFilename,
  dateFromUnix,
  decodeImage,
  encodeJpeg,
  isHeic,
  isImageFile,
  isVideoFile,
  makeThumb,
  mapLimit,
  MAX_IMAGE_BYTES,
  MAX_REPLY_IMAGE_B64,
  readExif,
} from "../utils/images";
import { extractPageImages, pdfPageCount, renderPage, withPdf } from "../utils/pdfImages";
import { defaultInstanceName, PaperlessClient, paperlessInstances } from "../utils/paperless";

const MAX_PDF_BYTES = 80 * 1024 * 1024;
const MAX_PAPERLESS_BYTES = 100 * 1024 * 1024;
const SHEET_PER_PAGE = 36;
/** Above this many images a folder is still delivered page by page, but without reading EXIF from every file. */
const MAX_EXIF_SCAN = 500;
/** Hard limit for (recursive) folder scans. */
const MAX_SCAN_ENTRIES = 5000;
const EXIF_HEAD_BYTES = 256 * 1024;

const fileIdSchema = z
  .union([z.number().int().positive(), z.string().regex(/^\d+$/)])
  .optional()
  .describe("Nextcloud file id (instead of path)");

const cropSchema = z
  .array(z.number())
  .length(4)
  .optional()
  .describe("Cut-out before scaling: [x0, y0, x1, y1] in percent of width/height (0–100), e.g. [40, 30, 75, 60] for a type plate");

const rotateSchema = z
  .union([z.enum(["auto", "0", "90", "180", "270"]), z.literal(0), z.literal(90), z.literal(180), z.literal(270)])
  .optional()
  .default("auto")
  .describe("auto = EXIF orientation (default); 90/180/270 = additionally turn clockwise after that");

function err(text: string) {
  return { content: [{ type: "text", text: `Error: ${text}` }], isError: true };
}

function normRotate(r: any): "auto" | 0 | 90 | 180 | 270 {
  if (r === undefined || r === "auto") return "auto";
  const n = Number(r);
  return n === 90 || n === 180 || n === 270 ? (n as any) : 0;
}

function kb(n: number) {
  return `${Math.round(n / 1024)} KB`;
}

function imageContent(data: Buffer) {
  return { type: "image", data: data.toString("base64"), mimeType: "image/jpeg" };
}

/** Path from either path or file_id (exactly one). */
async function resolveSource(api: NextcloudAPI, path?: string, fileId?: number | string): Promise<{ path?: string; error?: string }> {
  const hasPath = typeof path === "string" && path.trim() !== "";
  const hasId = fileId !== undefined && fileId !== null && fileId !== "";
  if (hasPath === hasId) return { error: "give exactly one of path or file_id" };
  if (hasPath) return { path };
  try {
    return { path: await api.pathForFileId(Number(fileId)) };
  } catch (e: any) {
    return { error: (e?.message ?? String(e)).includes("404") ? `no file with file_id ${fileId}` : `file_id lookup failed: ${e?.message ?? e}` };
  }
}

function notFound(path: string, e: any) {
  const msg = e?.message ?? String(e);
  if (msg.includes("404") || msg.includes("Not Found")) return err(`File not found: ${path}`);
  return err(msg);
}

// ---------------------------------------------------------------------------
// Capture dates for sorting, cached per file version
// ---------------------------------------------------------------------------

const dateCache = new Map<string, string | null>();

async function captureDate(api: NextcloudAPI, item: any, readFiles: boolean): Promise<{ taken: string | null; source: string | null }> {
  if (item.taken_at_unix) return { taken: dateFromUnix(item.taken_at_unix), source: "exif" };
  const key = `${item.path}|${item.etag}`;
  if (dateCache.has(key)) {
    const taken = dateCache.get(key)!;
    if (taken) return { taken, source: "exif" };
  } else if (readFiles) {
    let taken: string | null = null;
    try {
      taken = (await readExif(await api.getFileHead(item.path, EXIF_HEAD_BYTES))).taken;
    } catch {
      taken = null;
    }
    if (dateCache.size > 20000) dateCache.clear();
    dateCache.set(key, taken);
    if (taken) return { taken, source: "exif" };
  }
  const fromName = dateFromFilename(item.name);
  return fromName ? { taken: fromName, source: "filename" } : { taken: null, source: null };
}

async function scanFolder(api: NextcloudAPI, root: string, recursive: boolean) {
  const files: any[] = [];
  const queue = [root];
  let seen = 0;
  while (queue.length) {
    const dir = queue.shift()!;
    const items = await api.listMedia(dir);
    seen += items.length;
    if (seen > MAX_SCAN_ENTRIES)
      throw new Error(
        `folder has more than ${MAX_SCAN_ENTRIES} entries${recursive ? " (recursive)" : ""} – pick a sub-folder`
      );
    for (const it of items) {
      if (it.is_directory) {
        if (recursive) queue.push(it.path);
      } else files.push(it);
    }
  }
  return files;
}

function relPath(root: string, p: string) {
  const r = root.replace(/\/$/, "");
  return p.startsWith(r + "/") ? p.slice(r.length + 1) : p;
}

function mdCell(s: string) {
  return String(s).replace(/\|/g, "\\|");
}

export function registerMediaTools(
  server: McpServer,
  api: NextcloudAPI,
  deps: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch; pollMs?: number } = {}
): void {
  const env = deps.env ?? process.env;

  // -----------------------------------------------------------------------
  // get_image
  // -----------------------------------------------------------------------
  server.registerTool(
    "get_image",
    {
      description:
        "Return a picture from Nextcloud as an image the agent can look at (JPEG, PNG, HEIC, WebP, GIF, TIFF). " +
        "Scaled so the longest edge is max_px; use crop (percent box) to zoom into details such as type plates " +
        "before scaling. EXIF orientation is applied. The text part gives file name, capture date (EXIF) and pixel " +
        "sizes. Find the right photo in a folder first with contact_sheet.",
      inputSchema: z.object({
        path: z.string().optional().describe("Path to the image"),
        file_id: fileIdSchema,
        max_px: z.number().int().min(200).max(2400).optional().default(1600).describe("Longest edge after scaling (200–2400, default 1600)"),
        crop: cropSchema,
        rotate: rotateSchema,
      }),
    },
    async ({ path, file_id, max_px, crop, rotate }) => {
      const src = await resolveSource(api, path, file_id);
      if (src.error) return err(src.error);
      const cropError = checkCrop(crop);
      if (cropError) return err(cropError);
      try {
        const info = await api.statMedia(src.path!);
        if (info.is_directory) return err(`'${src.path}' is a folder – use contact_sheet for an overview.`);
        if (!isImageFile(info.name, info.content_type)) {
          const hint = isPdfFile(info.name, info.content_type) ? " For PDFs use pdf_page_image." : "";
          return err(`'${info.name}' is not an image (${info.content_type}).${hint}`);
        }
        if (info.size > MAX_IMAGE_BYTES)
          return err(`Image too large (${(info.size / 1048576).toFixed(1)} MB, limit 20 MB).`);
        const buffer = await api.getFileBuffer(src.path!);
        const exif = await readExif(buffer);
        const { raw, sourceWidth, sourceHeight } = await decodeImage(buffer, {
          heic: isHeic(info.name, info.content_type),
          rotate: normRotate(rotate),
          crop,
        });
        const out = await encodeJpeg(raw, max_px);
        const lines = [
          `${info.name}`,
          `path: ${info.path}${info.file_id ? ` · file_id: ${info.file_id}` : ""}`,
          `taken: ${exif.taken ?? "unknown"}${exif.taken ? " (EXIF)" : ""}${exif.camera ? ` · camera: ${exif.camera}` : ""}`,
          `original: ${sourceWidth}×${sourceHeight} px` +
            (crop ? ` · crop [${crop.join(", ")}] % = ${raw.info.width}×${raw.info.height} px` : ""),
          `sent: ${out.width}×${out.height} px JPEG q${out.quality}, ${kb(out.data.length)}` +
            (out.shrunk ? " (made smaller to stay within the 1.5 MB reply limit – crop for more detail)" : ""),
        ];
        return { content: [{ type: "text", text: lines.join("\n") }, imageContent(out.data)] };
      } catch (e: any) {
        return notFound(src.path!, e);
      }
    }
  );

  // -----------------------------------------------------------------------
  // contact_sheet
  // -----------------------------------------------------------------------
  server.registerTool(
    "contact_sheet",
    {
      description:
        "Overview of all pictures in a Nextcloud folder as ONE image: a grid of thumbnails, each with a large number, " +
        "plus a table Nr | file | file_id | capture time. Sorted by capture time (EXIF; fallback: date in the file " +
        "name, then name). Max. 36 pictures per sheet – use page for the next ones. Videos are not drawn but listed. " +
        "Then open single photos with get_image (file_id from the table), e.g. to read type plates.",
      inputSchema: z.object({
        path: z.string().describe("Folder path"),
        columns: z.number().int().min(1).max(12).optional().default(6).describe("Tiles per row (default 6)"),
        thumb_px: z.number().int().min(100).max(400).optional().default(240).describe("Tile size in pixels (default 240)"),
        page: z.number().int().min(1).optional().default(1).describe("Sheet number, 36 pictures each (default 1)"),
        recursive: z.boolean().optional().default(false).describe("Include sub-folders (default false)"),
      }),
    },
    async ({ path, columns, thumb_px, page, recursive }) => {
      try {
        const info = await api.getFileInfo(path);
        if (!info.is_directory) return err(`'${path}' is a file, not a folder – use get_image.`);
        const files = await scanFolder(api, info.path || path, recursive);
        const images = files.filter((f) => isImageFile(f.name, f.content_type));
        const videos = files.filter((f) => !isImageFile(f.name, f.content_type) && isVideoFile(f.name, f.content_type));
        if (!images.length) {
          return {
            content: [
              {
                type: "text",
                text: `No pictures in ${path}${recursive ? " (incl. sub-folders)" : ""}.` +
                  (videos.length ? ` ${videos.length} video(s): ${videos.map((v) => v.name).join(", ")}` : ""),
              },
            ],
          };
        }
        const readFiles = images.length <= MAX_EXIF_SCAN;
        const dated = await mapLimit(images, 8, async (it) => ({ ...it, ...(await captureDate(api, it, readFiles)) }));
        dated.sort((a, b) => {
          if (a.taken && b.taken && a.taken !== b.taken) return a.taken < b.taken ? -1 : 1;
          if (a.taken && !b.taken) return -1;
          if (!a.taken && b.taken) return 1;
          return a.path.localeCompare(b.path, "de", { numeric: true });
        });
        const pages = Math.ceil(dated.length / SHEET_PER_PAGE);
        if (page > pages) return err(`page ${page} does not exist – ${dated.length} pictures on ${pages} sheet(s).`);
        const start = (page - 1) * SHEET_PER_PAGE;
        const slice = dated.slice(start, start + SHEET_PER_PAGE);

        const previewPx = thumb_px <= 256 ? 256 : 512;
        const notes: string[] = [];
        const tiles = await mapLimit(slice, 6, async (it, i) => {
          let image: Buffer | null = null;
          if (it.file_id) image = await api.getPreview(it.file_id, previewPx);
          if (!image) {
            if (it.size > MAX_IMAGE_BYTES) {
              notes.push(`#${start + i + 1} ${it.name}: too large for a thumbnail (> 20 MB)`);
            } else {
              try {
                image = await makeThumb(await api.getFileBuffer(it.path), previewPx, isHeic(it.name, it.content_type));
              } catch (e: any) {
                notes.push(`#${start + i + 1} ${it.name}: no thumbnail (${e?.message ?? e})`);
              }
            }
          }
          return { number: start + i + 1, image };
        });
        const sheet = await buildContactSheet(tiles, columns, thumb_px);

        const root = info.path || path;
        const rows = slice.map(
          (it, i) =>
            `| ${start + i + 1} | ${mdCell(recursive ? relPath(root, it.path) : it.name)} | ${it.file_id ?? "–"} | ${it.taken ?? "–"}${it.source === "filename" ? " (name)" : ""} |`
        );
        let text =
          `Contact sheet ${page}/${pages} of ${path}: pictures ${start + 1}–${start + slice.length} of ${dated.length}` +
          `${recursive ? " (incl. sub-folders)" : ""} · sheet ${sheet.width}×${sheet.height} px, ${kb(sheet.data.length)}\n` +
          (page < pages ? `Next: contact_sheet with page=${page + 1}\n` : "") +
          (readFiles ? "" : `Note: more than ${MAX_EXIF_SCAN} pictures – EXIF was not read from every file; order uses Nextcloud photo metadata, dates in file names, then names.\n`) +
          `\n| Nr | File | file_id | Taken |\n|---|---|---|---|\n${rows.join("\n")}`;
        if (videos.length && page === 1) {
          text +=
            `\n\nVideos (not shown):\n| File | file_id | Type |\n|---|---|---|\n` +
            videos.map((v) => `| ${mdCell(recursive ? relPath(root, v.path) : v.name)} | ${v.file_id ?? "–"} | Video |`).join("\n");
        }
        if (notes.length) text += `\n\n${notes.join("\n")}`;
        return { content: [{ type: "text", text }, imageContent(sheet.data)] };
      } catch (e: any) {
        const msg = e?.message ?? String(e);
        if (msg.includes("404") || msg.includes("Not Found")) return err(`Folder not found: ${path}`);
        return err(msg);
      }
    }
  );

  // -----------------------------------------------------------------------
  // pdf_page_image
  // -----------------------------------------------------------------------
  server.registerTool(
    "pdf_page_image",
    {
      description:
        "Render one page of a PDF in Nextcloud (or a cut-out of it) as an image – for scanned invoices and forms " +
        "with photos. With extract_images=true the photos embedded in that page are returned instead, in their " +
        "own resolution (max. 6, largest first; image=n returns only that one at full size) – usually sharper " +
        "than the rendered page for site-visit forms.",
      inputSchema: z.object({
        path: z.string().optional().describe("Path to the PDF"),
        file_id: fileIdSchema,
        page: z.number().int().min(1).optional().default(1).describe("Page number, 1-based (default 1)"),
        dpi: z.number().int().min(50).max(300).optional().default(150).describe("Render resolution (default 150, max 300)"),
        crop: cropSchema,
        rotate: rotateSchema,
        max_px: z.number().int().min(200).max(3000).optional().default(2000).describe("Longest edge of the reply image (default 2000)"),
        extract_images: z.boolean().optional().default(false).describe("Return the embedded images of the page instead of rendering it"),
        image: z.number().int().min(1).optional().describe("With extract_images: only this embedded image (number from the list), at full size"),
      }),
    },
    async ({ path, file_id, page, dpi, crop, rotate, max_px, extract_images, image }) => {
      const src = await resolveSource(api, path, file_id);
      if (src.error) return err(src.error);
      const cropError = checkCrop(crop);
      if (cropError) return err(cropError);
      try {
        const info = await api.getFileInfo(src.path!);
        if (info.is_directory) return err(`'${src.path}' is a folder.`);
        if (!isPdfFile(info.name, info.content_type)) return err(`'${info.name}' is not a PDF. For pictures use get_image.`);
        if (info.size > MAX_PDF_BYTES) return err(`PDF too large (${(info.size / 1048576).toFixed(1)} MB, limit 80 MB).`);
        const buffer = await api.getFileBuffer(src.path!);
        return await withPdf(buffer, async (file, dir) => {
          const count = await pdfPageCount(file);
          if (page > count) return err(`page ${page} does not exist – the PDF has ${count} page(s).`);
          const rot = normRotate(rotate);
          let fellBack = false;

          if (extract_images) {
            const all = await extractPageImages(file, dir, page);
            if (!all.length) {
              // Nothing embedded (vector page or only tiny images): fall back to the rendered page.
              fellBack = true;
            } else {
              const list = all
                .slice()
                .sort((a, b) => a.index - b.index)
                .map((im) => `  ${im.index}: ${im.width}×${im.height} px (${im.encoding})`)
                .join("\n");
              let chosen = all.slice(0, 6);
              if (image !== undefined) {
                const hit = all.find((im) => im.index === image);
                if (!hit) return err(`no embedded image ${image} on page ${page}. Available:\n${list}`);
                chosen = [hit];
              }
              const budget = Math.floor(MAX_REPLY_IMAGE_B64 / chosen.length);
              const perMax = chosen.length === 1 ? Math.min(max_px, 2400) : Math.min(max_px, 1600);
              const content: any[] = [
                {
                  type: "text",
                  text:
                    `${info.name}, page ${page} of ${count}: ${all.length} embedded picture(s), sending ${chosen.length}` +
                    `${all.length > chosen.length ? " (largest first; pick one with image=n)" : ""}\n${list}`,
                },
              ];
              for (const im of chosen) {
                const { raw } = await decodeImage(im.data, { rotate: rot, crop });
                const out = await encodeJpeg(raw, perMax, budget);
                content.push({
                  type: "text",
                  text:
                    `Picture ${im.index}: original ${im.width}×${im.height} px${crop ? `, crop [${crop.join(", ")}] %` : ""}, ` +
                    `sent ${out.width}×${out.height} px, ${kb(out.data.length)}` +
                    (out.width * out.height < raw.info.width * raw.info.height && chosen.length > 1
                      ? ` – full size with image=${im.index}`
                      : ""),
                });
                content.push(imageContent(out.data));
              }
              return { content };
            }
          }

          const png = await renderPage(file, dir, page, dpi);
          const { raw, sourceWidth, sourceHeight } = await decodeImage(png, { rotate: rot, crop });
          const out = await encodeJpeg(raw, max_px);
          const text =
            `${info.name}, page ${page} of ${count} at ${dpi} dpi: ${sourceWidth}×${sourceHeight} px` +
            (crop ? `, crop [${crop.join(", ")}] % = ${raw.info.width}×${raw.info.height} px` : "") +
            `, sent ${out.width}×${out.height} px JPEG, ${kb(out.data.length)}` +
            (out.width < raw.info.width ? " (scaled down – use crop and/or higher dpi for small print)" : "") +
            (fellBack ? "\nNo embedded pictures on this page – rendered the page instead." : "");
          return { content: [{ type: "text", text }, imageContent(out.data)] };
        });
      } catch (e: any) {
        return notFound(src.path!, e);
      }
    }
  );

  // -----------------------------------------------------------------------
  // send_to_paperless
  // -----------------------------------------------------------------------
  server.registerTool(
    "send_to_paperless",
    {
      description:
        "Hand a file from Nextcloud to Paperless-ngx for OCR and filing (scanned invoices, photos of documents). " +
        "The file goes server to server. Returns the Paperless task id; with wait=true it waits up to 120 s and " +
        "returns the Paperless document id (or the duplicate message). Then read the OCR text with the Paperless " +
        "MCP (get_document_content). correspondent, document_type and tags take ids or exact names.",
      inputSchema: z.object({
        path: z.string().optional().describe("Path to the file"),
        file_id: fileIdSchema,
        instance: z.string().optional().describe("Paperless instance, e.g. geb (default) or privat"),
        title: z.string().optional().describe("Document title (default: file name)"),
        correspondent: z.union([z.string(), z.number().int()]).optional().describe("Correspondent id or name"),
        document_type: z.union([z.string(), z.number().int()]).optional().describe("Document type id or name"),
        tags: z.array(z.union([z.string(), z.number().int()])).optional().describe("Tag ids or names"),
        wait: z.boolean().optional().default(false).describe("Wait (max. 120 s) for the result and return the document id"),
      }),
    },
    async ({ path, file_id, instance, title, correspondent, document_type, tags, wait }) => {
      const instances = paperlessInstances(env);
      const name = (instance || defaultInstanceName(env)).toLowerCase();
      const inst = instances[name];
      if (!inst) {
        const known = Object.keys(instances);
        return err(
          known.length
            ? `Paperless instance '${name}' is not configured. Available: ${known.join(", ")}.`
            : "No Paperless instance configured on this server (PAPERLESS_<NAME>_URL and PAPERLESS_<NAME>_TOKEN)."
        );
      }
      const src = await resolveSource(api, path, file_id);
      if (src.error) return err(src.error);
      try {
        const info = await api.getFileInfo(src.path!);
        if (info.is_directory) return err(`'${src.path}' is a folder – send single files.`);
        if (info.size > MAX_PAPERLESS_BYTES) return err(`File too large for Paperless (${(info.size / 1048576).toFixed(1)} MB, limit 100 MB).`);
        const client = new PaperlessClient(inst, deps.fetch ?? fetch);
        const meta: any = { title };
        if (correspondent !== undefined) meta.correspondent = await client.resolveId("correspondents", correspondent);
        if (document_type !== undefined) meta.document_type = await client.resolveId("document_types", document_type);
        if (tags?.length) meta.tags = await Promise.all(tags.map((t) => client.resolveId("tags", t)));
        const buffer = await api.getFileBuffer(src.path!);
        const taskId = await client.postDocument(buffer, info.name, meta);
        const result: any = { instance: inst.name, file: info.path || src.path, task_id: taskId };
        if (!wait) {
          result.status = "queued";
          result.next =
            "Paperless is processing the file (usually 10–60 s). Find it later with the Paperless MCP (search by title), " +
            "or call again with wait=true next time to get the document id directly.";
        } else {
          const outcome = await client.waitForTask(taskId, 120_000, deps.pollMs ?? 2000);
          Object.assign(result, outcome);
          if (outcome.duplicate_of) {
            result.next = `Paperless already has this file (checksum): document ${outcome.duplicate_of}. Read it with get_document_content(${outcome.duplicate_of}).`;
          } else if (outcome.document_id) {
            result.next = `Read the OCR text with the Paperless MCP: get_document_content(${outcome.document_id}).`;
          } else if (outcome.timed_out) {
            result.next = "Still processing after 120 s – look it up later with the Paperless MCP.";
          }
        }
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (e: any) {
        return notFound(src.path!, e);
      }
    }
  );
}
