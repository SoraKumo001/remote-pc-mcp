import fs from "node:fs";
import path from "node:path";
import type { JobBackendConfig } from "../../config.js";
import type { JobAdapter, JobArtifact, JobRecord, JobSubmitInput } from "../types.js";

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

export class ComfyUiJobAdapter implements JobAdapter {
  readonly kind = "comfyui" as const;

  async checkStatus(backend: JobBackendConfig, signal: AbortSignal) {
    if (!backend.baseUrl) {
      return { reachable: false, error: "Missing baseUrl" };
    }
    const base = backend.baseUrl.replace(/\/+$/, "");
    try {
      const [statsRes, queueRes] = await Promise.all([
        fetch(`${base}/system_stats`, { signal }),
        fetch(`${base}/queue`, { signal }),
      ]);
      if (!statsRes.ok) {
        return { reachable: false, error: `HTTP ${statsRes.status}` };
      }
      let running: number | undefined;
      let pending: number | undefined;
      if (queueRes.ok) {
        const q = (await queueRes.json()) as { queue_running?: unknown[]; queue_pending?: unknown[] };
        running = Array.isArray(q.queue_running) ? q.queue_running.length : 0;
        pending = Array.isArray(q.queue_pending) ? q.queue_pending.length : 0;
      }
      return { reachable: true, queueRunning: running, queuePending: pending };
    } catch (err) {
      return { reachable: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async submit(
    backend: JobBackendConfig,
    input: JobSubmitInput,
    resolvedWorkflowPath: string | undefined,
    _resolvedOutputDir: string,
    signal: AbortSignal,
  ) {
    if (!backend.baseUrl) throw new Error("ComfyUI backend missing baseUrl");
    if (!resolvedWorkflowPath) throw new Error("ComfyUI job requires workflowPath");

    const raw = JSON.parse(fs.readFileSync(resolvedWorkflowPath, "utf8")) as Record<string, unknown>;
    const workflow = structuredClone(raw) as Record<
      string,
      { class_type?: string; inputs?: Record<string, unknown> }
    >;

    let extraParams: Record<string, unknown> = {};
    if (input.paramsJson) {
      extraParams = JSON.parse(input.paramsJson) as Record<string, unknown>;
    }

    for (const node of Object.values(workflow)) {
      if (!node || typeof node !== "object") continue;
      const inputs = node.inputs;
      if (!inputs || typeof inputs !== "object") continue;
      if (node.class_type === "CLIPTextEncode" && typeof input.prompt === "string" && typeof inputs.text === "string") {
        inputs.text = input.prompt;
      }
      if (typeof input.seed === "number" && Number.isFinite(input.seed)) {
        if ("seed" in inputs) inputs.seed = Math.trunc(input.seed);
        else if ("noise_seed" in inputs) inputs.noise_seed = Math.trunc(input.seed);
      }
    }

    for (const [nodeId, patch] of Object.entries(extraParams)) {
      const target = workflow[nodeId];
      if (target && typeof target === "object" && patch && typeof patch === "object") {
        target.inputs = { ...(target.inputs ?? {}), ...(patch as Record<string, unknown>) };
      }
    }

    const base = backend.baseUrl.replace(/\/+$/, "");
    const res = await fetch(`${base}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: workflow }),
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`ComfyUI /prompt failed: HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    const data = (await res.json()) as { prompt_id?: string };
    if (!data.prompt_id) throw new Error("ComfyUI /prompt did not return prompt_id");
    return { externalId: data.prompt_id };
  }

  async pollAndFetch(
    backend: JobBackendConfig,
    record: JobRecord,
    allowedExts: Set<string>,
    maxArtifactBytes: number,
    signal: AbortSignal,
  ) {
    if (!backend.baseUrl || !record.externalId) {
      return { done: true, failed: true, error: "Missing ComfyUI baseUrl or externalId", artifacts: [] };
    }
    const base = backend.baseUrl.replace(/\/+$/, "");
    const histRes = await fetch(`${base}/history/${encodeURIComponent(record.externalId)}`, { signal });
    if (!histRes.ok) {
      return { done: false, progress: 10, artifacts: [] };
    }
    const hist = (await histRes.json()) as Record<
      string,
      {
        status?: { status_str?: string; completed?: boolean };
        outputs?: Record<string, { images?: Array<{ filename: string; subfolder?: string; type?: string }> }>;
      }
    >;
    const entry = hist[record.externalId];
    if (!entry) {
      return { done: false, progress: 15, artifacts: [] };
    }

    const statusStr = entry.status?.status_str?.toLowerCase() ?? "";
    if (statusStr === "error") {
      return { done: true, failed: true, error: "ComfyUI reported execution error", artifacts: [] };
    }

    const outputs = entry.outputs;
    if (!outputs || Object.keys(outputs).length === 0) {
      return { done: false, progress: 50, artifacts: [] };
    }

    fs.mkdirSync(record.outputDir, { recursive: true });
    const artifacts: JobArtifact[] = [];

    for (const nodeOut of Object.values(outputs)) {
      const images = nodeOut?.images ?? [];
      for (const img of images) {
        const safeName = path.basename(img.filename || "");
        if (!safeName) continue;
        const ext = path.extname(safeName).toLowerCase();
        if (!allowedExts.has(ext)) continue;

        const qs = new URLSearchParams({
          filename: safeName,
          subfolder: img.subfolder ?? "",
          type: img.type ?? "output",
        });
        const viewRes = await fetch(`${base}/view?${qs.toString()}`, { signal });
        if (!viewRes.ok) continue;
        const buf = Buffer.from(await viewRes.arrayBuffer());
        if (buf.byteLength > maxArtifactBytes) continue;

        const dstPath = path.join(record.outputDir, safeName);
        fs.writeFileSync(dstPath, buf);
        artifacts.push({
          name: safeName,
          path: dstPath,
          sizeBytes: buf.byteLength,
          mimeType: guessMime(ext),
        });
      }
    }

    const completed = Boolean(entry.status?.completed) || artifacts.length > 0;
    return { done: completed, progress: completed ? 100 : 75, artifacts };
  }
}
