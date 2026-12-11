// @ts-nocheck
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NextcloudAPI } from "../api/NextcloudAPI";
import { DEFAULT_MAX_FETCH_BYTES, LookupFn, RelayError, relayAblegen, urlAbholen } from "../utils/relay";

/** The relay takes at most 100 MB (RELAY_MAX_MB); no point downloading more from Nextcloud. */
const MAX_RELAY_BYTES = 100 * 1024 * 1024;

function err(text: string) {
  return { content: [{ type: "text", text: `Error: ${text}` }], isError: true };
}

function isNotFound(e: any) {
  const msg = e?.message ?? String(e);
  return msg.includes("404") || msg.includes("Not Found");
}

function mb(n: number) {
  return `${(n / 1048576).toFixed(1)} MB`;
}

/** Stat a path; null if it does not exist. */
async function statOrNull(api: NextcloudAPI, path: string) {
  try {
    return await api.getFileInfo(path);
  } catch (e: any) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

function joinPath(dir: string, name: string) {
  return `${dir.replace(/\/+$/, "")}/${name}`;
}

export function registerRelayTools(
  server: McpServer,
  api: NextcloudAPI,
  deps: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch; lookup?: LookupFn; maxFetchBytes?: number } = {}
): void {
  const env = deps.env ?? process.env;

  // -----------------------------------------------------------------------
  // upload_from_url
  // -----------------------------------------------------------------------
  server.registerTool(
    "upload_from_url",
    {
      description:
        "Save a binary file (PDF, photo, Office, ZIP …) from a URL into Nextcloud – server to server, nothing passes " +
        "through the chat. Use it for download_url links from the file relay (other MCPs' file_link / attachment " +
        "links) or any public https URL. If path is an existing folder or ends with '/', the file name from the " +
        "download (Content-Disposition, else the URL) is appended. Existing files are only replaced with " +
        "overwrite=true. Limit 100 MB. Relay links are usually valid for one download – call once.",
      inputSchema: z.object({
        url: z.string().describe("https URL of the file, e.g. a download_url from the file relay"),
        path: z.string().describe("Target file path, or a folder (existing, or ending with '/') to keep the original file name"),
        overwrite: z.boolean().optional().default(false).describe("Replace an existing file (default false)"),
      }),
    },
    async ({ url, path, overwrite }) => {
      const p = (path ?? "").trim();
      if (!p) return err("path is required.");
      try {
        let folder: string | null = null;
        if (p.endsWith("/")) {
          folder = p;
        } else {
          const info = await statOrNull(api, p);
          if (info?.is_directory) folder = p;
          else if (info && !overwrite) return err(`File already exists: ${p} (pass overwrite=true to replace it).`);
        }
        if (folder && folder !== "/" && folder.replace(/\/+$/, "") !== "") {
          const dir = await statOrNull(api, folder.replace(/\/+$/, ""));
          if (!dir) return err(`Folder not found: ${folder} (create it first with create_folder).`);
          if (!dir.is_directory) return err(`'${folder}' is a file, not a folder.`);
        }

        const file = await urlAbholen(url, deps.maxFetchBytes ?? DEFAULT_MAX_FETCH_BYTES, { env, lookup: deps.lookup });
        const target = folder ? joinPath(folder, file.filename) : p;
        if (folder && !overwrite && (await statOrNull(api, target))) {
          return err(`File already exists: ${target} (pass overwrite=true to replace it, or give another path).`);
        }
        try {
          await api.uploadBuffer(target, file.data, !!overwrite);
        } catch (e: any) {
          const msg = e?.message ?? String(e);
          if (msg.includes("412")) return err(`File already exists: ${target} (pass overwrite=true to replace it).`);
          if (msg.includes("409") || msg.includes("Conflict"))
            return err(`Parent folder of ${target} does not exist (create it first with create_folder).`);
          return err(`Writing ${target} failed: ${msg}`);
        }
        const result = {
          path: target,
          size_bytes: file.size,
          content_type: file.contentType,
          filename: file.filename,
          source: file.viaRelay ? `file relay (${file.host})` : file.host,
        };
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (e: any) {
        if (e instanceof RelayError) return err(e.message);
        return err(e?.message ?? String(e));
      }
    }
  );

  // -----------------------------------------------------------------------
  // file_link
  // -----------------------------------------------------------------------
  server.registerTool(
    "file_link",
    {
      description:
        "Create a short-lived download link for a Nextcloud file via the file relay, to hand the file to another " +
        "system without base64 in the chat: Paperless post_document (url), Mail send_email/save_draft attachments " +
        "(attach_from url), HERO hero_upload_document (source_url), or another Nextcloud's upload_from_url. " +
        "The link expires (see expires_in_seconds) and works for max_downloads downloads (default 1). " +
        "Do not post it publicly. Limit 100 MB; HTML, SVG and scripts are refused by the relay.",
      inputSchema: z.object({
        path: z.string().describe("Path to the file"),
        max_downloads: z
          .number()
          .int()
          .min(1)
          .max(3)
          .optional()
          .describe("How often the link may be downloaded (1–3, relay default 1)"),
      }),
    },
    async ({ path, max_downloads }) => {
      try {
        const info = await api.getFileInfo(path);
        if (info.is_directory) return err(`'${path}' is a folder – links work for single files only.`);
        if (info.size > MAX_RELAY_BYTES) return err(`File too large for the file relay (${mb(info.size)}, limit 100 MB).`);
        const buffer = await api.getFileBuffer(path);
        const contentType =
          info.content_type && info.content_type !== "application/octet-stream" ? info.content_type : undefined;
        const ablage = await relayAblegen(buffer, info.name, contentType, max_downloads, { env, fetch: deps.fetch });
        const result = {
          path: info.path || path,
          ...ablage,
          next:
            "Pass download_url to the target system, e.g. Paperless post_document(url=…), Mail attach_from {url: …}, " +
            "HERO hero_upload_document(source_url=…), Nextcloud upload_from_url(url=…). The link is valid for " +
            `${ablage.expires_in_seconds ?? "?"} s and ${ablage.max_downloads ?? 1} download(s); do not share it publicly.`,
        };
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (e: any) {
        if (e instanceof RelayError) return err(e.message);
        if (isNotFound(e)) return err(`File not found: ${path}`);
        return err(e?.message ?? String(e));
      }
    }
  );
}
