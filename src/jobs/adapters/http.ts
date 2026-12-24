import fs from "node:fs";
import path from "node:path";
import type { JobBackendConfig } from "../../config.js";
import type { JobAdapter, JobArtifact, JobArtifactPolicy, JobRecord, JobSubmitInput } from "../types.js";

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
}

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

export class HttpJobAdapter implements JobAdapter {
  readonly kind = "http" as const;
  private readonly completed = new Map<string, { failed: boolean; error?: string; artifacts: JobArtifact[] }>();

  private parseAllowedUrl(backend: JobBackendConfig, rawUrl: string): URL {
    const parsed = new URL(rawUrl);
    const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
    if (!backend.allowedSchemes.has(scheme)) {
      throw new Error(`Disallowed URL scheme '${scheme}' for backend '${backend.id}'.`);
    }
    const host = parsed.hostname.toLowerCase();
    if (!backend.allowedHosts.has(host) || host === "169.254.169.254") {
      throw new Error(`Disallowed URL host '${host}' for backend '${backend.id}'.`);
    }
    return parsed;
  }

  private async fetchSafeArtifact(
    backend: JobBackendConfig,
    artifactUrl: string,
    artifactName: string | undefined,
    outputDir: string,
    externalId: string,
    policy: JobArtifactPolicy | undefined,
    signal: AbortSignal,
  ): Promise<JobArtifact | undefined> {
    const artUrl = this.parseAllowedUrl(backend, artifactUrl);
    const rawName = path.basename(artifactName || artUrl.pathname || `${externalId}.bin`);
    const safeName = rawName || `${externalId}.bin`;
    const ext = path.extname(safeName).toLowerCase();

    if (policy && !policy.allowedExts.has(ext)) {
      return undefined;
    }

    const artRes = await fetch(artUrl, { signal });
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

  async checkStatus(backend: JobBackendConfig, signal: AbortSignal) {
    if (!backend.baseUrl) {
      return { reachable: false, error: "Missing baseUrl" };
    }
    try {
      const url = this.parseAllowedUrl(backend, backend.baseUrl);
      const healthUrl = new URL("/health", url.toString().replace(/\/+$/, "") + "/");
      const res = await fetch(healthUrl, { signal });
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
    const submitUrl = new URL("/jobs", baseUrl.toString().replace(/\/+$/, "") + "/");

    let extraParams: Record<string, unknown> = {};
    if (input.paramsJson) {
      extraParams = JSON.parse(input.paramsJson) as Record<string, unknown>;
    }

    const res = await fetch(submitUrl, {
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
    const artifacts: JobArtifact[] = [];

    if (data.artifactUrl) {
      const artifact = await this.fetchSafeArtifact(
        backend,
        data.artifactUrl,
        data.artifactName,
        resolvedOutputDir,
        externalId,
        artifactPolicy,
        signal,
      );
      if (artifact) {
        artifacts.push(artifact);
      }
    }

    const statusLower = data.status?.toLowerCase() ?? "";
    const isDone = Boolean(data.done) || statusLower === "succeeded" || statusLower === "failed" || artifacts.length > 0;
    const failed = Boolean(data.failed) || statusLower === "failed";
    if (isDone) {
      this.completed.set(externalId, {
        failed,
        error: data.error,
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
      error: isDone ? data.error : undefined,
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
    const pollUrl = new URL(
      `/jobs/${encodeURIComponent(record.externalId)}`,
      baseUrl.toString().replace(/\/+$/, "") + "/",
    );
    const res = await fetch(pollUrl, { signal });
    if (!res.ok) {
      return { done: false, progress: 20, artifacts: [] };
    }

    const data = (await res.json()) as HttpJobResponse;
    const artifacts: JobArtifact[] = [];
    if (data.artifactUrl) {
      const artifact = await this.fetchSafeArtifact(
        backend,
        data.artifactUrl,
        data.artifactName,
        record.outputDir,
        record.externalId,
        { allowedExts, maxArtifactBytes },
        signal,
      );
      if (artifact) {
        artifacts.push(artifact);
      }
    }

    const statusLower = data.status?.toLowerCase() ?? "";
    const done = Boolean(data.done) || statusLower === "succeeded" || statusLower === "failed";
    const failed = Boolean(data.failed) || statusLower === "failed";
    return {
      done,
      failed,
      error: data.error,
      progress: data.progress ?? (done ? 100 : 50),
      artifacts,
    };
  }
}
