# nextcloud-mcp

MCP server for Nextcloud — file management via WebDAV with Authelia OIDC authentication.

Implements Streamable HTTP on `/mcp` and `/sse` (the URL used by existing connectors): protocol revision 2026-07-28 per request and the 2025 revisions with sessions, also 2026-07-28 and 2025 on stdio. The old HTTP+SSE transport (`GET /sse` + `POST /messages`) is gone. With RFC 8414 and RFC 9728 OAuth discovery endpoints.

## Tools

| Tool | Description |
|------|-------------|
| `list_files` | List files and folders in a directory |
| `get_file` | Read text file content; Excel files (`.xlsx`/`.xlsm`) are converted to Markdown tables, Word (`.docx`) and PDF to text, ZIP archives (`.zip`, `.evex`) list their entries (returns binary info for other non-text files); long texts in windows (`offset`, `max_chars`) |
| `read_document` | Read the text of PDF, Word (`.docx`/`.docm`/`.dotx`), OpenDocument (`.odt`/`.ods`/`.odp`), PowerPoint (`.pptx`), Excel or text files without loading the whole file: a window (`offset`/`max_chars`, default 15,000), selected pages/slides/sheets (`pages: "1-5,8"`), or only the passages for a search (`query: "Frist Betrag"`, with page numbers). Scanned PDFs get an OCR warning. Extracted text is cached per file version (etag). |
| `read_archive` | List the entries of a ZIP archive (`.zip`, EVEBI `.evex`/`.evea`, OpenDocument) or read one entry as text (e.g. `projekt.xml`) |
| `read_spreadsheet` | Read Excel files (`.xlsx`, `.xlsm`, `.xltx`, `.xltm`) as Markdown, CSV or JSON — optional sheet, A1 range, row limit and formulas |
| `get_file_info` | Get file/folder metadata (size, type, modified, etag) |
| `upload_file` | Create or overwrite a text file |
| `create_folder` | Create a new directory |
| `delete_file` | Delete a file or folder |
| `move_file` | Move or rename a file/folder |
| `copy_file` | Copy a file/folder |
| `search_files` | Search by filename (case-insensitive, recursive) |
| `get_image` | Return a picture (JPEG, PNG, HEIC, WebP, GIF, TIFF) as MCP image content: `path` or `file_id`, `max_px` (200–2400, default 1600), optional `crop` `[x0, y0, x1, y1]` in percent (applied before scaling, e.g. for type plates), `rotate` (`auto` = EXIF, or 90/180/270 extra). Text part: file name, EXIF capture date, pixel sizes. Images over 20 MB are rejected. |
| `contact_sheet` | Numbered thumbnail grid of all pictures in a folder as one image, plus a table `Nr \| file \| file_id \| taken`. Sorted by capture time (Nextcloud photo metadata or EXIF read from the first 256 KB, fallback: date in the file name, then name). 36 pictures per sheet (`page`), `columns` (default 6), `thumb_px` (default 240), `recursive`. Videos are listed, not drawn. Thumbnails come from the Nextcloud preview API, otherwise from the file. |
| `pdf_page_image` | Render a PDF page (`page`, `dpi` 50–300, default 150, optional `crop`/`rotate`) as an image; `extract_images: true` returns the pictures embedded in the page instead (max. 6, largest first, `image: n` for one at full size) |
| `send_to_paperless` | Hand a file to Paperless-ngx (`instance` geb/privat, optional `title`, `correspondent`, `document_type`, `tags` as ids or names). Returns the task id; `wait: true` polls up to 120 s and returns the document id or the duplicate message. Then read the OCR text with the Paperless MCP. |
| `upload_from_url` | Save a binary file from a URL into Nextcloud, server to server (`url`, `path`, `overwrite` default `false`). Only `https://`; links on `RELAY_PUBLIC_HOST` are fetched internally over `RELAY_INTERN_URL`, other hosts must resolve to public addresses (SSRF protection). If `path` is an existing folder or ends with `/`, the file name from `Content-Disposition` (else the URL) is appended. Limit 100 MB. Returns path, size and content type. |
| `file_link` | Short-lived download link for a Nextcloud file via the file relay (`path`, optional `max_downloads` 1–3). Returns `download_url`, `expires_in_seconds`, `max_downloads`, `sha256` …; pass the link on to Paperless `post_document` (`url`), Mail `attach_from` (`url`), HERO `hero_upload_document` (`source_url`) or another Nextcloud's `upload_from_url`. |

Pictures: every reply carries at most ~1.5 MB of image data (base64); larger results are scaled down further and the text says so. Find photos with `contact_sheet`, then open single ones with `get_image` (by `file_id` from the table) and `crop` into details.

Binary files between systems: `upload_file` writes text only. Use `file_link` (Nextcloud → elsewhere) and `upload_from_url` (elsewhere → Nextcloud) so files travel as short-lived relay links instead of base64 in the chat. Relay links usually allow one download.

Reading long documents: the first line of every `read_document` reply states the type, page count and length. For large files, use `query` first, then read the pages it points to with `pages`.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `NEXTCLOUD_URL` | — | Base URL of your Nextcloud instance (e.g. `https://nextcloud.example.com`) |
| `NEXTCLOUD_USERNAME` | — | Nextcloud username |
| `NEXTCLOUD_APP_PASSWORD` | — | Nextcloud app password (Settings → Security → App passwords) |
| `MCP_API_KEY` | — | Static bearer token. In HTTP mode the server refuses to start without this or a complete OIDC configuration |
| `ALLOW_NO_AUTH` | — | `true` disables that check, local development only |
| `OIDC_INTROSPECTION_URL` | `http://authelia:9091/api/oidc/introspection` | Authelia token introspection endpoint |
| `OIDC_CLIENT_ID` | `nextcloud-mcp` | OIDC client ID registered in Authelia |
| `OIDC_CLIENT_SECRET` | — | OIDC client secret |
| `OIDC_ALLOWED_CLIENT_IDS` | `OIDC_CLIENT_ID` | Comma-separated client IDs whose access tokens are accepted |
| `OAUTH_ISSUER` | — | Public Authelia URL (RFC 8414 issuer) |
| `MCP_SERVER_URL` | `https://nextcloud-mcp.${DOMAIN}` | Public URL of this MCP server (RFC 9728) |
| `LOG_LEVEL` | `info` | Log verbosity: `error` \| `warn` \| `info` \| `debug` \| `trace` |
| `PAPERLESS_<NAME>_URL` / `PAPERLESS_<NAME>_TOKEN` | — | Paperless instance `<name>` for `send_to_paperless`, e.g. `PAPERLESS_GEB_URL` and `PAPERLESS_GEB_TOKEN` (API token of a Paperless user). Any number of instances. |
| `PAPERLESS_DEFAULT_INSTANCE` | `geb` | Instance used when the call names none |
| `RELAY_INTERN_URL` | `http://file-relay:8000` | File relay inside the Docker network (for `file_link` and relay links in `upload_from_url`) |
| `RELAY_INTERN_TOKEN` | — | Token for the relay's `/intern/*` API; better as Docker secret via `RELAY_INTERN_TOKEN_FILE`. Without it `file_link` reports that links are not available. |
| `RELAY_PUBLIC_HOST` | `relay.bay-ram.de` | Public host of the relay; URLs on this host are fetched over `RELAY_INTERN_URL` instead of through Cloudflare |
| `RELAY_NETWORK` | `link-relay-privat` | External Docker network shared with the file relay (docker-compose only): `link-relay-privat` for the private instance, `link-relay-geb` for the GEB instance |
| `DOMAIN` | — | Domain used for Traefik routing (docker-compose only) |
| `NEXTCLOUD_NETWORK` | `nextcloud_nextcloud-internal` | Docker network name for the Nextcloud stack |

### Which tokens are accepted

A bearer token other than `MCP_API_KEY` is accepted only if introspection reports it as an active access token whose `client_id` is allowed. By default that is `OIDC_CLIENT_ID` alone, so tokens issued to other clients of the same issuer are rejected. If your MCP client signs in with a different client ID, list every accepted ID in `OIDC_ALLOWED_CLIENT_IDS` (the list replaces the default, so include `OIDC_CLIENT_ID` if it should stay allowed). With docker compose, also uncomment the line in `docker-compose.yml`.

## Deployment

### Docker Compose (with Traefik + Authelia)

1. Copy `.env.example` to `.env` and fill in your values.
2. Register a new OIDC client in Authelia with the client ID from `OIDC_CLIENT_ID` and grant type `authorization_code`.
3. Deploy:

```bash
docker compose up -d
```

The server will be available at `https://nextcloud-mcp.${DOMAIN}`.

### Connect to Claude.ai

Add a new MCP connector in Claude.ai using the URL:

```
https://nextcloud-mcp.your-domain.com/sse
```

Authentication is handled automatically via Authelia OIDC.

The image needs `poppler-utils` (`pdftoppm`, `pdfimages`, `pdfinfo`) for `pdf_page_image`; the Dockerfile installs it. Image processing uses sharp (libvips), HEIC is decoded with libheif (WASM).

### Local development

```bash
cp .env.example .env
# edit .env with your values
npm install
NEXTCLOUD_URL=... NEXTCLOUD_USERNAME=... NEXTCLOUD_APP_PASSWORD=... npm run dev -- --http --port 3000
```

## Authelia Client Configuration

```yaml
identity_providers:
  oidc:
    clients:
      - client_id: nextcloud-mcp
        client_name: Nextcloud MCP
        client_secret: '<hashed-secret>'
        public: false
        authorization_policy: one_factor
        redirect_uris:
          - https://claude.ai/oauth/callback
        scopes:
          - openid
          - profile
          - email
        grant_types:
          - authorization_code
          - refresh_token
        response_types:
          - code
        token_endpoint_auth_method: client_secret_basic
```
