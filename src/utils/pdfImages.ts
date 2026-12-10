import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// PDF pages and embedded images via poppler-utils (pdfinfo, pdftoppm,
// pdfimages). The PDF is written to a private temp dir and removed afterwards.
// ---------------------------------------------------------------------------

const TIMEOUT_MS = 90_000;

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const e = err as NodeJS.ErrnoException;
        if (e.code === "ENOENT") reject(new Error(`${cmd} is not installed (poppler-utils missing)`));
        else reject(new Error(`${cmd} failed: ${(stderr || e.message).toString().trim().slice(0, 500)}`));
        return;
      }
      resolve(stdout.toString());
    });
  });
}

export async function withPdf<T>(buffer: Buffer, fn: (file: string, dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "ncmcp-pdf-"));
  try {
    const file = join(dir, "in.pdf");
    await writeFile(file, buffer);
    return await fn(file, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function pdfPageCount(file: string): Promise<number> {
  const out = await run("pdfinfo", [file]);
  const m = out.match(/^Pages:\s+(\d+)/m);
  if (!m) throw new Error("could not read the page count of the PDF");
  return parseInt(m[1], 10);
}

/** Render one page (1-based) as PNG. */
export async function renderPage(file: string, dir: string, page: number, dpi: number): Promise<Buffer> {
  const base = join(dir, `page-${page}`);
  await run("pdftoppm", ["-f", String(page), "-l", String(page), "-r", String(dpi), "-png", "-singlefile", file, base]);
  return readFile(`${base}.png`);
}

export interface EmbeddedImage {
  /** running number on the page, 1-based */
  index: number;
  width: number;
  height: number;
  encoding: string;
  data: Buffer;
}

interface ListRow {
  num: number;
  type: string;
  width: number;
  height: number;
  enc: string;
}

function parseList(out: string): ListRow[] {
  const rows: ListRow[] = [];
  for (const line of out.split("\n")) {
    const c = line.trim().split(/\s+/);
    // page num type width height color comp bpc enc interp object ID x-ppi y-ppi size ratio
    if (c.length < 10 || !/^\d+$/.test(c[0]) || !/^\d+$/.test(c[1])) continue;
    rows.push({ num: +c[1], type: c[2], width: +c[3], height: +c[4], enc: c[8] });
  }
  return rows;
}

/**
 * Embedded raster images of one page, largest first (masks and tiny images
 * such as logos and lines are skipped).
 */
export async function extractPageImages(file: string, dir: string, page: number, minPx = 100): Promise<EmbeddedImage[]> {
  const p = String(page);
  const rows = parseList(await run("pdfimages", ["-f", p, "-l", p, "-list", file]));
  const prefix = join(dir, "img");
  await run("pdfimages", ["-f", p, "-l", p, "-j", "-png", file, prefix]);
  const files = await readdir(dir);
  const out: EmbeddedImage[] = [];
  let index = 0;
  for (const row of rows) {
    if (row.type !== "image") continue;
    index++;
    if (row.width < minPx || row.height < minPx) continue;
    const name = files.find((f) => f.startsWith(`img-${String(row.num).padStart(3, "0")}.`));
    if (!name) continue;
    out.push({ index, width: row.width, height: row.height, encoding: row.enc, data: await readFile(join(dir, name)) });
  }
  return out.sort((a, b) => b.width * b.height - a.width * a.height);
}
