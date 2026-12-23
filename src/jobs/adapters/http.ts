import fs from "node:fs";
import path from "node:path";
import type { JobBackendConfig } from "../../config.js";
import type { JobAdapter, JobArtifact, JobRecord, JobSubmitInput } from "../types.js";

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
      const artUrl = this.parseAllowedUrl(backend, data.artifactUrl);
      const artRes = await fetch(artUrl, { signal });
      if (artRes.ok) {
        const buf = Buffer.from(await artRes.arrayBuffer());
        const rawName = path.basename(data.artifactName || artUrl.pathname || `${externalId}.bin`);
        const safeName = rawName || `${externalId}.bin`;
        fs.mkdirSync(resolvedOutputDir, { recursive: true });
        const dstPath = path.join(resolvedOutputDir, safeName);
        fs.writeFileSync(dstPath, buf);
        artifacts.push({
          name: safeName,
          path: dstPath,
          sizeBytes: buf.byteLength,
          mimeType: guessMime(path.extname(safeName)),
        });
      }
    }

    const statusLower = data.status?.toLowerCase() ?? "";
    const isDone = Boolean(data.done) || statusLower === "succeeded" || statusLower === "failed" || artifacts.length > 0;
    if (isDone) {
      this.completed.set(externalId, {
        failed: Boolean(data.failed) || statusLower === "failed",
        error: data.error,
        artifacts,
      });
    }

    return { externalId, artifacts: isDone ? artifacts : undefined };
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
      const artUrl = this.parseAllowedUrl(backend, data.artifactUrl);
      const artRes = await fetch(artUrl, { signal });
      if (artRes.ok) {
        const buf = Buffer.from(await artRes.arrayBuffer());
        const safeName = path.basename(data.artifactName || artUrl.pathname || `${record.externalId}.bin`);
        const ext = path.extname(safeName).toLowerCase();
        if (allowedExts.has(ext) && buf.byteLength <= maxArtifactBytes) {
          fs.mkdirSync(record.outputDir, { recursive: true });
          const dstPath = path.join(record.outputDir, safeName);
          fs.writeFileSync(dstPath, buf);
          artifacts.push({ name: safeName, path: dstPath, sizeBytes: buf.byteLength, mimeType: guessMime(ext) });
        }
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
