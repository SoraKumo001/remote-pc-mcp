import fs from "node:fs";
import path from "node:path";
import type { JobBackendConfig } from "../../config.js";
import type { JobAdapter, JobArtifact, JobArtifactPolicy, JobRecord, JobSubmitInput } from "../types.js";

interface HttpJobArtifactRef {
  url?: string;
  artifactUrl?: string;
  name?: string;
  artifactName?: string;
}

interface HttpJobResponse {
  jobId?: string;
  id?: string;
  status?: string;
  done?: boolean;
  failed?: boolean;
  progress?: number;
  error?: string;
  artifactUrl?: string;
  artifactName?: string;
  artifacts?: HttpJobArtifactRef[];
}

const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TERMINAL_POLL_STATUSES = new Set([401, 403, 404, 410]);

function guessMime(ext: string): string {
  switch (ext.toLowerCase()) {
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".webp": return "image/webp";
    case ".json": return "application/json";
    case ".html": return "text/html";
    default: return "application/octet-stream";
  }
}

function buildAuthHeaderValue(headerName: string, token: string): string {
  if (headerName.toLowerCase() === "authorization" && !/\s/.test(token)) {
    return `Bearer ${token}`;
  }
  return token;
}

function extractArtifactRefs(data: HttpJobResponse): Array<{ url: string; name?: string }> {
  const refs: Array<{ url: string; name?: string }> = [];
  const seen = new Set<string>();

  const pushRef = (url?: string, name?: string) => {
    if (!url || typeof url !== "string") return;
    const trimmed = url.trim();
    if (!trimmed) return;
    const key = `${trimmed}::${name ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ url: trimmed, name });
  };

  pushRef(data.artifactUrl, data.artifactName);
  if (Array.isArray(data.artifacts)) {
    for (const item of data.artifacts) {
      if (!item || typeof item !== "object") continue;
      pushRef(item.url ?? item.artifactUrl, item.name ?? item.artifactName);
    }
  }
  return refs;
}

export class HttpJobAdapter implements JobAdapter {
  readonly kind = "http" as const;
  private readonly completed = new Map<string, { failed: boolean; error?: string; artifacts: JobArtifact[] }>();

  private parseAllowedUrl(backend: JobBackendConfig, rawUrl: string, baseForRelative?: URL): URL {
    const parsed = baseForRelative ? new URL(rawUrl, baseForRelative) : new URL(rawUrl);
    const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
    if (!backend.allowedSchemes.has(scheme)) {
      throw new Error(`Disallowed URL scheme '${scheme}' for backend '${backend.id}'.`);
    }
    const host = parsed.hostname.toLowerCase();
    const cleanHost = host.replace(/^\[|\]$/g, "");
    const isLinkLocal =
      cleanHost.startsWith("169.254.") ||
      cleanHost.startsWith("fe80:") ||
      cleanHost.startsWith("fe90:") ||
      cleanHost.startsWith("fea0:") ||
      cleanHost.startsWith("feb0:") ||
      cleanHost.startsWith("::ffff:169.254.");
    if (!backend.allowedHosts.has(host) || isLinkLocal) {
      throw new Error(`Disallowed URL host '${host}' for backend '${backend.id}'.`);
    }
    return parsed;
  }

  private buildEndpointUrl(backend: JobBackendConfig, baseUrl: URL, relativePath: string): URL {
    const normalizedBase = new URL(baseUrl.toString().replace(/\/+$/, "") + "/");
    const cleanRel = relativePath.replace(/^\/+/, "");
    return this.parseAllowedUrl(backend, cleanRel, normalizedBase);
  }

  private buildRequestHeaders(
    backend: JobBackendConfig,
    targetUrl: URL,
    baseUrl: URL,
    extraHeaders?: Record<string, string>,
  ): Record<string, string> {
    const headers: Record<string, string> = { ...(extraHeaders ?? {}) };
    if (backend.authToken && targetUrl.origin === baseUrl.origin) {
      const headerName = backend.authHeader?.trim() || "Authorization";
      headers[headerName] = buildAuthHeaderValue(headerName, backend.authToken);
    }
    return headers;
  }

  private async safeFetch(
    backend: JobBackendConfig,
    targetUrl: URL,
    baseUrl: URL,
    init: { method?: string; headers?: Record<string, string>; body?: string; signal: AbortSignal },
  ): Promise<Response> {
    let currentUrl = this.parseAllowedUrl(backend, targetUrl.toString());
    let method = (init.method ?? "GET").toUpperCase();
    let body = init.body;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const headers = this.buildRequestHeaders(backend, currentUrl, baseUrl, init.headers);
      const res = await fetch(currentUrl, {
        method,
        headers,
        body,
        signal: init.signal,
        redirect: "manual",
      });

      if (!REDIRECT_STATUSES.has(res.status)) {
        return res;
      }

      const location = res.headers.get("location");
      if (!location) {
        return res;
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error(`Too many redirects (${MAX_REDIRECTS}) for backend '${backend.id}'.`);
      }

      // Re-validate redirect target against scheme/host allowlist and metadata IP block
      currentUrl = this.parseAllowedUrl(backend, location, currentUrl);
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
      }
    }

    throw new Error(`Redirect handling failed for backend '${backend.id}'.`);
  }

  private async fetchSafeArtifact(
    backend: JobBackendConfig,
    baseUrl: URL,
    artifactUrl: string,
    artifactName: string | undefined,
    outputDir: string,
    externalId: string,
    policy: JobArtifactPolicy | undefined,
    signal: AbortSignal,
  ): Promise<JobArtifact | undefined> {
    const normalizedBase = new URL(baseUrl.toString().replace(/\/+$/, "") + "/");
    const artUrl = this.parseAllowedUrl(backend, artifactUrl, normalizedBase);
    const rawName = path.basename(artifactName || artUrl.pathname || `${externalId}.bin`);
    const safeName = rawName || `${externalId}.bin`;
    const ext = path.extname(safeName).toLowerCase();

    if (policy && !policy.allowedExts.has(ext)) {
      return undefined;
    }

    const artRes = await this.safeFetch(backend, artUrl, baseUrl, { signal });
    if (!artRes.ok) return undefined;

    if (policy) {
      const contentLengthHeader = artRes.headers.get("content-length");
      if (contentLengthHeader) {
        const declaredLen = Number(contentLengthHeader);
        if (Number.isFinite(declaredLen) && declaredLen > policy.maxArtifactBytes) {
          return undefined;
        }
      }
    }

    const buf = Buffer.from(await artRes.arrayBuffer());
    if (policy && buf.byteLength > policy.maxArtifactBytes) {
      return undefined;
    }

    fs.mkdirSync(outputDir, { recursive: true });
    const dstPath = path.join(outputDir, safeName);
    fs.writeFileSync(dstPath, buf);
    return {
      name: safeName,
      path: dstPath,
      sizeBytes: buf.byteLength,
      mimeType: guessMime(ext),
    };
  }

  private async collectArtifactsFromResponse(
    backend: JobBackendConfig,
    baseUrl: URL,
    data: HttpJobResponse,
    outputDir: string,
    externalId: string,
    policy: JobArtifactPolicy | undefined,
    signal: AbortSignal,
  ): Promise<JobArtifact[]> {
    const refs = extractArtifactRefs(data);
    const artifacts: JobArtifact[] = [];
    for (const ref of refs) {
      const artifact = await this.fetchSafeArtifact(
        backend,
        baseUrl,
        ref.url,
        ref.name,
        outputDir,
        externalId,
        policy,
        signal,
      );
      if (artifact) {
        artifacts.push(artifact);
      }
    }
    return artifacts;
  }

  async checkStatus(backend: JobBackendConfig, signal: AbortSignal) {
    if (!backend.baseUrl) {
      return { reachable: false, error: "Missing baseUrl" };
    }
    try {
      const baseUrl = this.parseAllowedUrl(backend, backend.baseUrl);
      const healthUrl = this.buildEndpointUrl(backend, baseUrl, "health");
      const res = await this.safeFetch(backend, healthUrl, baseUrl, { signal });
      return { reachable: res.ok, error: res.ok ? undefined : `HTTP ${res.status}` };
    } catch (err) {
      return { reachable: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async submit(
    backend: JobBackendConfig,
    input: JobSubmitInput,
    resolvedWorkflowPath: string | undefined,
    resolvedOutputDir: string,
    signal: AbortSignal,
    artifactPolicy?: JobArtifactPolicy,
  ) {
    if (!backend.baseUrl) throw new Error("HTTP backend missing baseUrl");
    const baseUrl = this.parseAllowedUrl(backend, backend.baseUrl);
    const submitUrl = this.buildEndpointUrl(backend, baseUrl, "jobs");

    let extraParams: Record<string, unknown> = {};
    if (input.paramsJson) {
      extraParams = JSON.parse(input.paramsJson) as Record<string, unknown>;
    }

    const res = await this.safeFetch(backend, submitUrl, baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workflowPath: resolvedWorkflowPath,
        prompt: input.prompt,
        seed: input.seed,
        params: extraParams,
        args: input.args,
      }),
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`HTTP job submit failed: ${res.status} ${text.slice(0, 200)}`);
    }

    const data = (await res.json()) as HttpJobResponse;
    const externalId = data.jobId ?? data.id ?? `http_${Date.now()}`;
    const artifacts = await this.collectArtifactsFromResponse(
      backend,
      baseUrl,
      data,
      resolvedOutputDir,
      externalId,
      artifactPolicy,
      signal,
    );

    const statusLower = data.status?.toLowerCase() ?? "";
    const isCancelled = statusLower === "cancelled" || statusLower === "canceled";
    const isDone =
      Boolean(data.done) ||
      statusLower === "succeeded" ||
      statusLower === "failed" ||
      isCancelled ||
      artifacts.length > 0;
    const failed = Boolean(data.failed) || statusLower === "failed" || isCancelled;
    const errorMsg = data.error ?? (isCancelled ? "Remote HTTP job was cancelled" : undefined);

    if (isDone) {
      this.completed.set(externalId, {
        failed,
        error: errorMsg,
        artifacts,
      });
      if (this.completed.size > 200) {
        const oldestKey = this.completed.keys().next().value;
        if (oldestKey !== undefined) this.completed.delete(oldestKey);
      }
    }

    return {
      externalId,
      done: isDone,
      failed: isDone ? failed : undefined,
      error: isDone ? errorMsg : undefined,
      artifacts: isDone ? artifacts : undefined,
    };
  }

  async pollAndFetch(
    backend: JobBackendConfig,
    record: JobRecord,
    allowedExts: Set<string>,
    maxArtifactBytes: number,
    signal: AbortSignal,
  ) {
    if (record.externalId && this.completed.has(record.externalId)) {
      const cached = this.completed.get(record.externalId)!;
      const filtered = cached.artifacts.filter(
        (a) => allowedExts.has(path.extname(a.name).toLowerCase()) && a.sizeBytes <= maxArtifactBytes,
      );
      return {
        done: true,
        failed: cached.failed,
        error: cached.error,
        progress: 100,
        artifacts: filtered,
      };
    }

    if (!backend.baseUrl || !record.externalId) {
      return { done: true, failed: true, error: "Missing HTTP baseUrl or externalId", artifacts: [] };
    }

    const baseUrl = this.parseAllowedUrl(backend, backend.baseUrl);
    const pollUrl = this.buildEndpointUrl(
      backend,
      baseUrl,
      `jobs/${encodeURIComponent(record.externalId)}`,
    );
    const res = await this.safeFetch(backend, pollUrl, baseUrl, { signal });
    if (!res.ok) {
      if (TERMINAL_POLL_STATUSES.has(res.status)) {
        const text = await res.text().catch(() => "");
        return {
          done: true,
          failed: true,
          error: `HTTP job poll failed: HTTP ${res.status}${text ? ` ${text.slice(0, 160)}` : ""}`,
          progress: 100,
          artifacts: [],
        };
      }
      return { done: false, progress: 20, artifacts: [] };
    }

    const data = (await res.json()) as HttpJobResponse;
    const artifacts = await this.collectArtifactsFromResponse(
      backend,
      baseUrl,
      data,
      record.outputDir,
      record.externalId,
      { allowedExts, maxArtifactBytes },
      signal,
    );

    const statusLower = data.status?.toLowerCase() ?? "";
    const isCancelled = statusLower === "cancelled" || statusLower === "canceled";
    const done = Boolean(data.done) || statusLower === "succeeded" || statusLower === "failed" || isCancelled;
    const failed = Boolean(data.failed) || statusLower === "failed" || isCancelled;
    const errorMsg = data.error ?? (isCancelled ? "Remote HTTP job was cancelled" : undefined);

    return {
      done,
      failed,
      error: errorMsg,
      progress: data.progress ?? (done ? 100 : 50),
      artifacts,
    };
  }

  async cancel(backend: JobBackendConfig, record: JobRecord): Promise<void> {
    if (record.externalId) {
      this.completed.delete(record.externalId);
    }
    if (!backend.baseUrl || !record.externalId) return;

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 5000);
    try {
      const baseUrl = this.parseAllowedUrl(backend, backend.baseUrl);
      const deleteUrl = this.buildEndpointUrl(
        backend,
        baseUrl,
        `jobs/${encodeURIComponent(record.externalId)}`,
      );
      const delRes = await this.safeFetch(backend, deleteUrl, baseUrl, {
        method: "DELETE",
        signal: ac.signal,
      }).catch(() => undefined);

      if (!delRes || delRes.status === 404 || delRes.status === 405 || delRes.status === 501) {
        const cancelUrl = this.buildEndpointUrl(
          backend,
          baseUrl,
          `jobs/${encodeURIComponent(record.externalId)}/cancel`,
        );
        await this.safeFetch(backend, cancelUrl, baseUrl, {
          method: "POST",
          signal: ac.signal,
        }).catch(() => {});
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
