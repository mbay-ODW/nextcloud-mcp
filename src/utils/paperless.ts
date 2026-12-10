// ---------------------------------------------------------------------------
// Minimal Paperless-ngx client: upload a document (post_document), resolve
// correspondent/type/tag names to ids and poll the consumption task.
//
// Instances come from the environment:
//   PAPERLESS_<NAME>_URL and PAPERLESS_<NAME>_TOKEN, e.g. PAPERLESS_GEB_URL.
//   PAPERLESS_DEFAULT_INSTANCE picks the default (otherwise "geb").
// ---------------------------------------------------------------------------

export interface PaperlessInstance {
  name: string;
  url: string;
  token: string;
}

export function paperlessInstances(env: NodeJS.ProcessEnv = process.env): Record<string, PaperlessInstance> {
  const out: Record<string, PaperlessInstance> = {};
  for (const [key, value] of Object.entries(env)) {
    const m = key.match(/^PAPERLESS_([A-Z0-9]+)_URL$/);
    if (!m || !value) continue;
    const token = env[`PAPERLESS_${m[1]}_TOKEN`];
    if (!token) continue;
    const name = m[1].toLowerCase();
    out[name] = { name, url: value.replace(/\/+$/, ""), token };
  }
  return out;
}

export function defaultInstanceName(env: NodeJS.ProcessEnv = process.env): string {
  return (env.PAPERLESS_DEFAULT_INSTANCE || "geb").toLowerCase();
}

export type FetchLike = typeof fetch;

export class PaperlessClient {
  constructor(
    private inst: PaperlessInstance,
    private fetchImpl: FetchLike = fetch
  ) {}

  private headers(extra: Record<string, string> = {}) {
    return { Authorization: `Token ${this.inst.token}`, Accept: "application/json", ...extra };
  }

  private async getJson(path: string): Promise<any> {
    const resp = await this.fetchImpl(`${this.inst.url}${path}`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(30000),
    });
    if (!resp.ok) throw new Error(`Paperless ${path.split("?")[0]}: HTTP ${resp.status} ${(await resp.text()).slice(0, 300)}`);
    return resp.json();
  }

  /** Id for a correspondent, document type or tag given by id or (case-insensitive) name. */
  async resolveId(kind: "correspondents" | "document_types" | "tags", value: string | number): Promise<number> {
    if (typeof value === "number") return value;
    const v = value.trim();
    if (/^\d+$/.test(v)) return parseInt(v, 10);
    const data = await this.getJson(`/api/${kind}/?name__iexact=${encodeURIComponent(v)}&page_size=5`);
    const hit = (data.results ?? []).find((r: any) => String(r.name).toLowerCase() === v.toLowerCase()) ?? data.results?.[0];
    if (!hit) {
      const label = kind === "tags" ? "tag" : kind === "document_types" ? "document type" : "correspondent";
      throw new Error(`Paperless ${label} "${v}" not found in instance ${this.inst.name} (create it there first or pass its id)`);
    }
    return hit.id;
  }

  /** Upload; returns the consumption task id. */
  async postDocument(
    file: Buffer,
    filename: string,
    meta: { title?: string; correspondent?: number; document_type?: number; tags?: number[] }
  ): Promise<string> {
    const form = new FormData();
    form.append("document", new Blob([new Uint8Array(file)]), filename);
    if (meta.title) form.append("title", meta.title);
    if (meta.correspondent != null) form.append("correspondent", String(meta.correspondent));
    if (meta.document_type != null) form.append("document_type", String(meta.document_type));
    for (const t of meta.tags ?? []) form.append("tags", String(t));
    const resp = await this.fetchImpl(`${this.inst.url}/api/documents/post_document/`, {
      method: "POST",
      headers: this.headers(),
      body: form,
      signal: AbortSignal.timeout(120000),
    });
    const text = await resp.text();
    if (!resp.ok) throw new Error(`Paperless upload failed: HTTP ${resp.status} ${text.slice(0, 500)}`);
    try {
      const v = JSON.parse(text);
      return typeof v === "string" ? v : v.task_id ?? String(v);
    } catch {
      return text.trim().replace(/^"|"$/g, "");
    }
  }

  async getTask(taskId: string): Promise<any | null> {
    const data = await this.getJson(`/api/tasks/?task_id=${encodeURIComponent(taskId)}`);
    const list = Array.isArray(data) ? data : data.results ?? [];
    return list[0] ?? null;
  }

  /** Poll the task until it finishes or the timeout runs out. */
  async waitForTask(taskId: string, timeoutMs: number, intervalMs = 2000): Promise<TaskOutcome> {
    const deadline = Date.now() + timeoutMs;
    let last: any = null;
    for (;;) {
      last = await this.getTask(taskId).catch(() => last);
      const status = String(last?.status ?? "PENDING").toUpperCase();
      if (status === "SUCCESS" || status === "FAILURE" || status === "REVOKED") return taskOutcome(last);
      if (Date.now() + intervalMs > deadline) return { ...taskOutcome(last), status: status.toLowerCase(), timed_out: true };
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
}

export interface TaskOutcome {
  status: string;
  document_id: number | null;
  duplicate_of: number | null;
  message: string | null;
  timed_out?: boolean;
}

export function taskOutcome(task: any): TaskOutcome {
  const status = String(task?.status ?? "pending").toLowerCase();
  // Paperless 2.x: result (text), related_document (id).
  // Paperless 3.x: result_data {document_id?, duplicate_of?, error?...}, related_document_ids [ids].
  const data = task?.result_data && typeof task.result_data === "object" ? task.result_data : {};
  const num = (v: any) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
  let message: string | null =
    (typeof task?.result === "string" ? task.result : null) ??
    (typeof data.error === "string" ? data.error : null) ??
    (typeof data.message === "string" ? data.message : null);
  let duplicateOf: number | null = num(data.duplicate_of);
  if (duplicateOf == null && message && /duplicate/i.test(message)) {
    const m = message.match(/#\s*(\d+)/) ?? message.match(/\((\d+)\)/);
    if (m) duplicateOf = parseInt(m[1], 10);
  }
  let documentId: number | null = num(data.document_id) ?? num(task?.related_document);
  if (documentId == null && duplicateOf == null && Array.isArray(task?.related_document_ids) && status === "success")
    documentId = num(task.related_document_ids[0]);
  if (documentId == null && message) {
    const m = message.match(/Success\.\s*New document id (\d+)/i);
    if (m) documentId = parseInt(m[1], 10);
  }
  if (duplicateOf != null && !message)
    message = `Duplicate: Paperless already has this file as document ${duplicateOf}${data.duplicate_in_trash ? " (in the trash)" : ""}.`;
  return { status, document_id: documentId, duplicate_of: duplicateOf, message };
}
