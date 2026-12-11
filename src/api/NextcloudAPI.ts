import { createClient, WebDAVClient, FileStat, ResponseDataDetailed } from "webdav";

export interface FileItem {
  name: string;
  type: "file" | "directory";
  size: number;
  modified: string;
  path: string;
  etag?: string;
  content_type?: string;
}

export interface FileInfo {
  name: string;
  path: string;
  size: number;
  content_type: string;
  modified: string;
  etag: string;
  is_directory: boolean;
}

/** A directory entry with the Nextcloud file id and photo metadata (if the server has it). */
export interface MediaItem {
  name: string;
  path: string;
  size: number;
  content_type: string;
  modified: string;
  etag: string;
  is_directory: boolean;
  file_id: number | null;
  /** nc:metadata-photos-original_date_time (EXIF date as Unix seconds, Nextcloud 28+) */
  taken_at_unix: number | null;
}

const MEDIA_PROPFIND = `<?xml version="1.0" encoding="UTF-8"?>
<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">
  <d:prop>
    <d:getlastmodified/><d:getetag/><d:getcontenttype/><d:resourcetype/><d:getcontentlength/>
    <oc:fileid/><nc:metadata-photos-original_date_time/>
  </d:prop>
</d:propfind>`;

/** Encode a Nextcloud path segment by segment for use in a URL. */
export function encodePath(p: string): string {
  return p
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export class NextcloudAPI {
  private client: WebDAVClient;
  private baseUrl: string;
  private username: string;
  private davUrl: string;
  private authHeader: string;

  constructor(nextcloudUrl: string, username: string, appPassword: string) {
    this.baseUrl = nextcloudUrl.replace(/\/$/, "");
    this.username = username;
    const davUrl = `${this.baseUrl}/remote.php/dav/files/${encodeURIComponent(username)}`;
    this.davUrl = davUrl;
    this.authHeader = "Basic " + Buffer.from(`${username}:${appPassword}`).toString("base64");
    this.client = createClient(davUrl, {
      username,
      password: appPassword,
    });
  }

  private normalizePath(p: string): string {
    // Ensure path starts with /
    if (!p.startsWith("/")) p = "/" + p;
    return p;
  }

  async listFiles(path: string = "/"): Promise<FileItem[]> {
    path = this.normalizePath(path);
    const contents = await this.client.getDirectoryContents(path, {
      deep: false,
    });
    const items = Array.isArray(contents)
      ? (contents as FileStat[])
      : (contents as ResponseDataDetailed<FileStat[]>).data;

    // Filter out the directory itself (first item when listing a dir)
    return items
      .filter((item) => {
        // Normalize paths for comparison
        const itemPath = item.filename.replace(/\/$/, "");
        const queryPath = path.replace(/\/$/, "");
        return itemPath !== queryPath;
      })
      .map((item) => ({
        name: item.basename,
        type: item.type === "directory" ? "directory" : "file",
        size: item.size ?? 0,
        modified: item.lastmod ?? "",
        path: item.filename,
        etag: item.etag ?? undefined,
        content_type: item.mime ?? undefined,
      }));
  }

  async getFileContent(path: string): Promise<string | null> {
    path = this.normalizePath(path);
    const content = await this.client.getFileContents(path, {
      format: "text",
    });
    if (typeof content === "string") return content;
    // ResponseDataDetailed
    const data = (content as ResponseDataDetailed<string>).data;
    return data;
  }

  async getFileBuffer(path: string): Promise<Buffer> {
    path = this.normalizePath(path);
    const content = await this.client.getFileContents(path, {
      format: "binary",
    });
    const data =
      content instanceof ArrayBuffer || Buffer.isBuffer(content)
        ? content
        : (content as ResponseDataDetailed<Buffer | ArrayBuffer>).data;
    return Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
  }

  async getFileInfo(path: string): Promise<FileInfo> {
    path = this.normalizePath(path);
    const stat = await this.client.stat(path) as FileStat | ResponseDataDetailed<FileStat>;
    const item: FileStat = "data" in stat ? (stat as ResponseDataDetailed<FileStat>).data : (stat as FileStat);
    return {
      name: item.basename,
      path: item.filename,
      size: item.size ?? 0,
      content_type: item.mime ?? "application/octet-stream",
      modified: item.lastmod ?? "",
      etag: item.etag ?? "",
      is_directory: item.type === "directory",
    };
  }

  async uploadFile(path: string, content: string): Promise<void> {
    path = this.normalizePath(path);
    await this.client.putFileContents(path, content, {
      overwrite: true,
    });
  }

  /**
   * Write binary content. Without overwrite the PUT carries If-None-Match: *,
   * so an existing file is never replaced (HTTP 412).
   */
  async uploadBuffer(path: string, data: Buffer, overwrite: boolean): Promise<void> {
    path = this.normalizePath(path);
    const ok = await this.client.putFileContents(path, data, {
      overwrite,
      contentLength: data.length,
    });
    if (ok === false) throw new Error(`412 Precondition Failed: ${path} already exists`);
  }

  async createFolder(path: string): Promise<void> {
    path = this.normalizePath(path);
    await this.client.createDirectory(path, { recursive: false });
  }

  async deleteFile(path: string): Promise<void> {
    path = this.normalizePath(path);
    await this.client.deleteFile(path);
  }

  async moveFile(from: string, to: string): Promise<void> {
    from = this.normalizePath(from);
    to = this.normalizePath(to);
    await this.client.moveFile(from, to);
  }

  async copyFile(from: string, to: string): Promise<void> {
    from = this.normalizePath(from);
    to = this.normalizePath(to);
    await this.client.copyFile(from, to);
  }

  async searchFiles(query: string, searchPath: string = "/"): Promise<FileItem[]> {
    searchPath = this.normalizePath(searchPath);
    // Use getDirectoryContents with deep:true then filter by filename
    const contents = await this.client.getDirectoryContents(searchPath, {
      deep: true,
    });
    const items = Array.isArray(contents)
      ? (contents as FileStat[])
      : (contents as ResponseDataDetailed<FileStat[]>).data;

    const lowerQuery = query.toLowerCase();
    return items
      .filter((item) => item.basename.toLowerCase().includes(lowerQuery))
      .map((item) => ({
        name: item.basename,
        type: item.type === "directory" ? "directory" : "file",
        size: item.size ?? 0,
        modified: item.lastmod ?? "",
        path: item.filename,
        etag: item.etag ?? undefined,
        content_type: item.mime ?? undefined,
      }));
  }

  isTextFile(contentType: string | undefined, filename: string): boolean {
    if (contentType) {
      if (
        contentType.startsWith("text/") ||
        contentType === "application/json" ||
        contentType === "application/xml" ||
        contentType === "application/javascript" ||
        contentType === "application/typescript" ||
        contentType === "application/x-yaml" ||
        contentType === "application/yaml"
      ) {
        return true;
      }
    }
    // Fallback: check extension
    const textExtensions = [
      ".txt", ".md", ".csv", ".json", ".xml", ".html", ".htm",
      ".js", ".ts", ".jsx", ".tsx", ".css", ".scss", ".sass",
      ".yaml", ".yml", ".toml", ".ini", ".conf", ".cfg",
      ".sh", ".bash", ".zsh", ".fish", ".py", ".rb", ".php",
      ".java", ".go", ".rs", ".c", ".cpp", ".h", ".hpp",
      ".sql", ".graphql", ".gql", ".env", ".log", ".diff",
      ".patch", ".rst", ".tex", ".svg",
    ];
    const ext = "." + filename.split(".").pop()?.toLowerCase();
    return textExtensions.includes(ext);
  }

  // -------------------------------------------------------------------------
  // Media helpers (images, previews, file ids)
  // -------------------------------------------------------------------------

  private toMediaItem(item: FileStat): MediaItem {
    const props: any = item.props ?? {};
    const fileId = Number(props.fileid);
    const taken = Number(props["metadata-photos-original_date_time"]);
    return {
      name: item.basename,
      path: item.filename,
      size: item.size ?? 0,
      content_type: item.mime ?? "application/octet-stream",
      modified: item.lastmod ?? "",
      etag: item.etag ?? "",
      is_directory: item.type === "directory",
      file_id: Number.isFinite(fileId) && fileId > 0 ? fileId : null,
      taken_at_unix: Number.isFinite(taken) && taken > 0 ? taken : null,
    };
  }

  /** Directory listing (depth 1) with file ids and photo dates. */
  async listMedia(path: string): Promise<MediaItem[]> {
    path = this.normalizePath(path);
    const contents = await this.client.getDirectoryContents(path, {
      deep: false,
      details: true,
      data: MEDIA_PROPFIND,
    });
    const items = Array.isArray(contents)
      ? (contents as FileStat[])
      : (contents as ResponseDataDetailed<FileStat[]>).data;
    const self = path.replace(/\/$/, "");
    return items
      .filter((item) => item.filename.replace(/\/$/, "") !== self)
      .map((item) => this.toMediaItem(item));
  }

  /** Metadata of one file including its file id. */
  async statMedia(path: string): Promise<MediaItem> {
    path = this.normalizePath(path);
    const stat = (await this.client.stat(path, { details: true, data: MEDIA_PROPFIND })) as
      | FileStat
      | ResponseDataDetailed<FileStat>;
    const item: FileStat = "data" in stat ? (stat as ResponseDataDetailed<FileStat>).data : (stat as FileStat);
    return this.toMediaItem(item);
  }

  /** Path (relative to the user's root) of a file id, via WebDAV SEARCH. */
  async pathForFileId(fileId: number): Promise<string> {
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<d:searchrequest xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
  <d:basicsearch>
    <d:select><d:prop><oc:fileid/></d:prop></d:select>
    <d:from><d:scope><d:href>/files/${this.escapeXml(this.username)}</d:href><d:depth>infinity</d:depth></d:scope></d:from>
    <d:where><d:eq><d:prop><oc:fileid/></d:prop><d:literal>${Math.trunc(fileId)}</d:literal></d:eq></d:where>
    <d:limit><d:nresults>1</d:nresults></d:limit>
  </d:basicsearch>
</d:searchrequest>`;
    const resp = await fetch(`${this.baseUrl}/remote.php/dav/`, {
      method: "SEARCH",
      headers: { Authorization: this.authHeader, "Content-Type": "text/xml; charset=utf-8" },
      body,
      signal: AbortSignal.timeout(30000),
    });
    if (!resp.ok) throw new Error(`file id search failed: HTTP ${resp.status}`);
    const xml = await resp.text();
    const prefix = `/remote.php/dav/files/${encodeURIComponent(this.username)}`;
    for (const m of xml.matchAll(/<(?:[a-zA-Z]+:)?href>([^<]+)<\/(?:[a-zA-Z]+:)?href>/g)) {
      let href = m[1].trim();
      try {
        href = new URL(href, this.baseUrl).pathname;
      } catch {
        /* keep as is */
      }
      const i = href.indexOf(prefix);
      if (i < 0) continue;
      const rel = decodeURIComponent(href.slice(i + prefix.length)).replace(/\/$/, "");
      if (rel) return rel;
    }
    throw new Error(`404 Not Found: no file with file_id ${fileId}`);
  }

  private escapeXml(s: string): string {
    return s.replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);
  }

  /** First bytes of a file (HTTP Range), e.g. to read EXIF without downloading the photo. */
  async getFileHead(path: string, bytes: number): Promise<Buffer> {
    path = this.normalizePath(path);
    const resp = await fetch(this.davUrl + encodePath(path), {
      headers: { Authorization: this.authHeader, Range: `bytes=0-${bytes - 1}` },
      signal: AbortSignal.timeout(30000),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    if (resp.status === 206) return Buffer.from(await resp.arrayBuffer());
    // Server ignored the range: read only what we need, then stop.
    const reader = resp.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < bytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(Buffer.from(value));
      total += value.length;
    }
    await reader.cancel().catch(() => undefined);
    return Buffer.concat(chunks).subarray(0, bytes);
  }

  /** Nextcloud preview (already rotated by the server); null if none is available. */
  async getPreview(fileId: number, px: number): Promise<Buffer | null> {
    const url =
      `${this.baseUrl}/index.php/core/preview?fileId=${Math.trunc(fileId)}` +
      `&x=${px}&y=${px}&a=1&forceIcon=0&mimeFallback=false`;
    try {
      const resp = await fetch(url, {
        headers: { Authorization: this.authHeader },
        signal: AbortSignal.timeout(30000),
      });
      const type = resp.headers.get("content-type") ?? "";
      if (!resp.ok || !type.startsWith("image/")) return null;
      return Buffer.from(await resp.arrayBuffer());
    } catch {
      return null;
    }
  }
}
