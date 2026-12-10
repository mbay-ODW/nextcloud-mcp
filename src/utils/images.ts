import sharp, { type OverlayOptions, type Sharp } from "sharp";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const exifr = require("exifr");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const decodeHeic = require("heic-decode");

// ---------------------------------------------------------------------------
// Image handling for agents: decode (incl. HEIC), rotate, crop, scale and
// encode as JPEG within a size budget, read EXIF dates and build contact
// sheets with numbered tiles.
// ---------------------------------------------------------------------------

/** Maximum base64 characters of image content in one tool reply (~1.1 MB binary). */
export const MAX_REPLY_IMAGE_B64 = 1_500_000;
/** Images larger than this are rejected. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const IMAGE_EXT = new Set([".jpg", ".jpeg", ".jpe", ".png", ".heic", ".heif", ".webp", ".gif", ".tif", ".tiff", ".bmp", ".avif"]);
const VIDEO_EXT = new Set([".mp4", ".mov", ".m4v", ".avi", ".mkv", ".3gp", ".webm", ".mts", ".wmv", ".mpg", ".mpeg"]);

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i).toLowerCase() : "";
}

export function isImageFile(name: string, contentType?: string): boolean {
  if (contentType && contentType.startsWith("image/") && contentType !== "image/svg+xml") return true;
  return IMAGE_EXT.has(extOf(name));
}

export function isVideoFile(name: string, contentType?: string): boolean {
  if (contentType && contentType.startsWith("video/")) return true;
  return VIDEO_EXT.has(extOf(name));
}

export function isHeic(name: string, contentType?: string): boolean {
  return /\.(heic|heif)$/i.test(name) || /image\/hei[cf]/i.test(contentType ?? "");
}

export type Crop = [number, number, number, number];

/** Validate a crop box in percent: [x0, y0, x1, y1], 0–100, x0 < x1, y0 < y1. */
export function checkCrop(crop: number[] | undefined): string | null {
  if (!crop) return null;
  if (crop.length !== 4 || crop.some((v) => typeof v !== "number" || !Number.isFinite(v)))
    return "crop must be [x0, y0, x1, y1] in percent";
  const [x0, y0, x1, y1] = crop;
  if ([x0, y0, x1, y1].some((v) => v < 0 || v > 100)) return "crop values must be between 0 and 100";
  if (x1 - x0 < 1 || y1 - y0 < 1) return "crop box is empty: need x0 < x1 and y0 < y1 (at least 1 %)";
  return null;
}

function cropRect(width: number, height: number, crop: Crop) {
  const [x0, y0, x1, y1] = crop;
  const left = Math.min(width - 1, Math.floor((x0 / 100) * width));
  const top = Math.min(height - 1, Math.floor((y0 / 100) * height));
  const right = Math.max(left + 1, Math.min(width, Math.ceil((x1 / 100) * width)));
  const bottom = Math.max(top + 1, Math.min(height, Math.ceil((y1 / 100) * height)));
  return { left, top, width: right - left, height: bottom - top };
}

export interface Raw {
  data: Buffer;
  info: { width: number; height: number; channels: 1 | 2 | 3 | 4 };
}

/**
 * Decode an image to raw pixels with orientation applied.
 * rotate: "auto" (EXIF) or extra clockwise degrees after the EXIF correction.
 */
export async function decodeImage(
  buffer: Buffer,
  opts: { heic?: boolean; rotate?: "auto" | 0 | 90 | 180 | 270; crop?: Crop; page?: number } = {}
): Promise<{ raw: Raw; sourceWidth: number; sourceHeight: number }> {
  let img: Sharp;
  if (opts.heic) {
    // libvips prebuilt binaries cannot decode HEVC; libheif (WASM) can and applies the orientation itself.
    const decoded = await decodeHeic({ buffer });
    img = sharp(Buffer.from(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength), {
      raw: { width: decoded.width, height: decoded.height, channels: 4 },
    });
  } else {
    img = sharp(buffer, { failOn: "none", limitInputPixels: 200_000_000, page: opts.page ?? 0 }).rotate();
  }
  const extra = opts.rotate && opts.rotate !== "auto" ? opts.rotate : 0;
  let { data, info } = await img.flatten({ background: "#ffffff" }).raw().toBuffer({ resolveWithObject: true });
  let raw: Raw = { data, info: { width: info.width, height: info.height, channels: info.channels as any } };
  if (extra) {
    const r = await sharp(raw.data, { raw: raw.info }).rotate(extra).raw().toBuffer({ resolveWithObject: true });
    raw = { data: r.data, info: { width: r.info.width, height: r.info.height, channels: r.info.channels as any } };
  }
  const sourceWidth = raw.info.width;
  const sourceHeight = raw.info.height;
  if (opts.crop) {
    const rect = cropRect(raw.info.width, raw.info.height, opts.crop);
    const r = await sharp(raw.data, { raw: raw.info }).extract(rect).raw().toBuffer({ resolveWithObject: true });
    raw = { data: r.data, info: { width: r.info.width, height: r.info.height, channels: r.info.channels as any } };
  }
  return { raw, sourceWidth, sourceHeight };
}

export interface Encoded {
  data: Buffer;
  width: number;
  height: number;
  quality: number;
  /** true when the image had to be made smaller than max_px to fit the budget */
  shrunk: boolean;
}

/**
 * Scale raw pixels so the longest edge is at most maxPx and encode as JPEG,
 * lowering quality and then size until the base64 form fits budgetB64.
 */
export async function encodeJpeg(raw: Raw, maxPx: number, budgetB64 = MAX_REPLY_IMAGE_B64): Promise<Encoded> {
  const longest = Math.max(raw.info.width, raw.info.height);
  let target = Math.min(maxPx, longest);
  let shrunk = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    for (const quality of [85, 75, 65]) {
      const { data, info } = await sharp(raw.data, { raw: raw.info })
        .resize({ width: target, height: target, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer({ resolveWithObject: true });
      if (Math.ceil(data.length / 3) * 4 <= budgetB64 || target <= 64) {
        return { data, width: info.width, height: info.height, quality, shrunk };
      }
    }
    target = Math.max(64, Math.floor(target * 0.8));
    shrunk = true;
  }
  throw new Error("image could not be encoded within the size budget");
}

// ---------------------------------------------------------------------------
// EXIF
// ---------------------------------------------------------------------------

export interface ExifInfo {
  taken: string | null;
  camera: string | null;
  width: number | null;
  height: number | null;
}

/** "2026:11:16 12:09:42" → "2026-11-16 12:09:42" (no time zone conversion). */
export function normalizeExifDate(v: unknown): string | null {
  if (v == null) return null;
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return null;
    const p = (n: number) => String(n).padStart(2, "0");
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())} ${p(v.getHours())}:${p(v.getMinutes())}:${p(v.getSeconds())}`;
  }
  const m = String(v).match(/^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m || m[1] === "0000") return null;
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
}

export async function readExif(buffer: Buffer): Promise<ExifInfo> {
  try {
    const t = await exifr.parse(buffer, {
      pick: ["DateTimeOriginal", "CreateDate", "ModifyDate", "Make", "Model", "ExifImageWidth", "ExifImageHeight"],
      reviveValues: false,
      translateValues: false,
    });
    if (!t) return { taken: null, camera: null, width: null, height: null };
    const camera = [t.Make, t.Model].filter(Boolean).join(" ").trim() || null;
    return {
      taken: normalizeExifDate(t.DateTimeOriginal) ?? normalizeExifDate(t.CreateDate),
      camera,
      width: Number(t.ExifImageWidth) || null,
      height: Number(t.ExifImageHeight) || null,
    };
  } catch {
    return { taken: null, camera: null, width: null, height: null };
  }
}

/** Capture time from typical camera/phone file names, e.g. 20261116_120942.jpg, IMG_20261116_120942, PXL_20261116_120942123. */
export function dateFromFilename(name: string): string | null {
  const m = name.match(/(20\d{2}|19\d{2})-?(\d{2})-?(\d{2})[_\- T]?(\d{2})[.\-:]?(\d{2})[.\-:]?(\d{2})/);
  if (m) {
    const [, y, mo, d, h, mi, s] = m;
    if (+mo >= 1 && +mo <= 12 && +d >= 1 && +d <= 31 && +h < 24 && +mi < 60 && +s < 60)
      return `${y}-${mo}-${d} ${h}:${mi}:${s}`;
  }
  return null;
}

/** Unix seconds (Nextcloud photo metadata, local wall time stored as UTC) → "YYYY-MM-DD HH:MM:SS". */
export function dateFromUnix(sec: number): string {
  return new Date(sec * 1000).toISOString().replace("T", " ").slice(0, 19);
}

// ---------------------------------------------------------------------------
// Contact sheet
// ---------------------------------------------------------------------------

// 5×7 bitmap digits: drawn as SVG rectangles, so no fonts are needed in the container.
const DIGITS: Record<string, string[]> = {
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
};

/** SVG fragment: number badge (dark box, white digits) with its top-left corner at x, y. */
export function badgeSvg(label: string, x: number, y: number, cell: number): { svg: string; width: number; height: number } {
  const pad = cell * 2;
  const glyphW = 5 * cell;
  const gap = cell;
  const width = pad * 2 + label.length * glyphW + (label.length - 1) * gap;
  const height = pad * 2 + 7 * cell;
  let rects = "";
  [...label].forEach((ch, i) => {
    const rows = DIGITS[ch];
    if (!rows) return;
    const gx = x + pad + i * (glyphW + gap);
    rows.forEach((row, ry) => {
      for (let rx = 0; rx < 5; rx++) {
        if (row[rx] === "1")
          rects += `<rect x="${gx + rx * cell}" y="${y + pad + ry * cell}" width="${cell}" height="${cell}"/>`;
      }
    });
  });
  const svg =
    `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${cell * 1.5}" fill="#000" fill-opacity="0.78" stroke="#fff" stroke-width="${Math.max(1, cell / 2)}"/>` +
    `<g fill="#fff">${rects}</g>`;
  return { svg, width, height };
}

export interface SheetTile {
  number: number;
  /** thumbnail image (any format sharp reads) or null for a placeholder */
  image: Buffer | null;
}

/** Thumbnail that fits a square of px (EXIF orientation applied). */
export async function makeThumb(buffer: Buffer, px: number, heic = false): Promise<Buffer> {
  if (heic) {
    const { raw } = await decodeImage(buffer, { heic: true });
    return sharp(raw.data, { raw: raw.info }).resize(px, px, { fit: "inside" }).png().toBuffer();
  }
  return sharp(buffer, { failOn: "none", limitInputPixels: 200_000_000 })
    .rotate()
    .resize(px, px, { fit: "inside" })
    .png()
    .toBuffer();
}

/** Grid of thumbnails with a readable number in each tile, as JPEG within the budget. */
export async function buildContactSheet(
  tiles: SheetTile[],
  columns: number,
  thumbPx: number,
  budgetB64 = MAX_REPLY_IMAGE_B64
): Promise<Encoded> {
  const gap = Math.max(4, Math.round(thumbPx / 40));
  const cols = Math.max(1, Math.min(columns, tiles.length || 1));
  const rows = Math.max(1, Math.ceil(tiles.length / cols));
  const width = cols * thumbPx + (cols + 1) * gap;
  const height = rows * thumbPx + (rows + 1) * gap;
  const cell = Math.max(3, Math.round(thumbPx / 60));

  const composites: OverlayOptions[] = [];
  let svg = "";
  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i];
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = gap + col * (thumbPx + gap);
    const y = gap + row * (thumbPx + gap);
    svg += `<rect x="${x}" y="${y}" width="${thumbPx}" height="${thumbPx}" fill="#d9d9d9"/>`;
    if (t.image) {
      try {
        const thumb = await sharp(t.image, { failOn: "none" })
          .resize(thumbPx, thumbPx, { fit: "inside", withoutEnlargement: false })
          .png()
          .toBuffer({ resolveWithObject: true });
        composites.push({
          input: thumb.data,
          left: x + Math.floor((thumbPx - thumb.info.width) / 2),
          top: y + Math.floor((thumbPx - thumb.info.height) / 2),
        });
      } catch {
        /* placeholder stays grey */
      }
    }
  }
  // Badges go on top of the thumbnails, so they are drawn in a second layer.
  let badges = "";
  for (let i = 0; i < tiles.length; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = gap + col * (thumbPx + gap);
    const y = gap + row * (thumbPx + gap);
    badges += badgeSvg(String(tiles[i].number), x + cell, y + cell, cell).svg;
  }
  const bg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#ffffff"/>${svg}</svg>`;
  const fg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${badges}</svg>`;
  const { data, info } = await sharp(Buffer.from(bg))
    .composite([...composites, { input: Buffer.from(fg), left: 0, top: 0 }])
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return encodeJpeg(
    { data, info: { width: info.width, height: info.height, channels: info.channels as any } },
    Math.max(width, height),
    budgetB64
  );
}

/** Run fn over items with at most `limit` in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
