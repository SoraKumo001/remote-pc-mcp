import fs from "node:fs";
import path from "node:path";
import type { JobBackendConfig } from "../../config.js";
import type { JobAdapter, JobArtifact, JobRecord, JobSubmitInput } from "../types.js";

interface ComfyWorkflowNode {
  class_type?: string;
  inputs?: Record<string, unknown>;
  _meta?: { title?: string };
}

type ComfyHistoryStatusMessage = [string, Record<string, unknown>?];

interface ComfyHistoryEntry {
  status?: {
    status_str?: string;
    completed?: boolean;
    messages?: ComfyHistoryStatusMessage[];
  };
  outputs?: Record<string, { images?: Array<{ filename: string; subfolder?: string; type?: string }> }>;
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

function parseComfyApiWorkflow(rawText: string): Record<string, ComfyWorkflowNode> {
  const raw: unknown = JSON.parse(rawText);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid ComfyUI workflow JSON: expected an object in API prompt format.");
  }
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.nodes)) {
    throw new Error(
      "ComfyUI UI workflow format detected (contains top-level 'nodes' array). Export the workflow in API format (File -> Export (API)) and pass that JSON to workflowPath.",
    );
  }
  const hasApiNode = Object.values(obj).some(
    (v) => Boolean(v && typeof v === "object" && !Array.isArray(v) && typeof (v as ComfyWorkflowNode).class_type === "string"),
  );
  if (!hasApiNode) {
    throw new Error(
      "Invalid ComfyUI API workflow: no nodes with 'class_type' found. Ensure the workflow is exported in ComfyUI API format.",
    );
  }
  return structuredClone(obj) as Record<string, ComfyWorkflowNode>;
}

function getLinkedNodeId(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length < 2) return undefined;
  const target = value[0];
  if (typeof target === "string" && target.length > 0) return target;
  if (typeof target === "number" && Number.isFinite(target)) return String(target);
  return undefined;
}

function isNegativeTitle(title?: string): boolean {
  if (!title) return false;
  const lower = title.toLowerCase();
  if (lower.includes("positive")) return false;
  return lower.includes("negative") || /\bneg\b/.test(lower);
}

function formatComfyExecutionError(entry: ComfyHistoryEntry): string {
  const messages = entry.status?.messages;
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (!Array.isArray(msg) || msg[0] !== "execution_error") continue;
      const detail = msg[1];
      if (detail && typeof detail === "object") {
        const nodeId =
          typeof detail.node_id === "string" || typeof detail.node_id === "number" ? String(detail.node_id) : "";
        const nodeType = typeof detail.node_type === "string" ? detail.node_type : "";
        const excType = typeof detail.exception_type === "string" ? detail.exception_type : "";
        const excMsg = typeof detail.exception_message === "string" ? detail.exception_message.trim() : "";
        const nodePart = [nodeId ? `node ${nodeId}` : "", nodeType].filter(Boolean).join(" ");
        const errPart = [excType, excMsg].filter(Boolean).join(": ");
        if (nodePart || errPart) {
          const prefix = nodePart ? `ComfyUI execution error (${nodePart})` : "ComfyUI execution error";
          return errPart ? `${prefix}: ${errPart}`.slice(0, 500) : prefix;
        }
      }
    }
  }
  return "ComfyUI reported execution error";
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

    const workflow = parseComfyApiWorkflow(fs.readFileSync(resolvedWorkflowPath, "utf8"));

    let extraParams: Record<string, unknown> = {};
    if (input.paramsJson) {
      extraParams = JSON.parse(input.paramsJson) as Record<string, unknown>;
    }

    if (typeof input.prompt === "string") {
      const positiveRefs = new Set<string>();
      const negativeRefs = new Set<string>();
      for (const node of Object.values(workflow)) {
        if (!node || typeof node !== "object" || !node.inputs || typeof node.inputs !== "object") continue;
        for (const [key, val] of Object.entries(node.inputs)) {
          const linkedId = getLinkedNodeId(val);
          if (!linkedId) continue;
          const lowerKey = key.toLowerCase();
          if (lowerKey.includes("negative")) {
            negativeRefs.add(linkedId);
          } else if (lowerKey.includes("positive")) {
            positiveRefs.add(linkedId);
          }
        }
      }

      const clipNodes = Object.entries(workflow).filter(([, node]) => {
        if (!node || typeof node !== "object") return false;
        return node.class_type === "CLIPTextEncode" && node.inputs && typeof node.inputs.text === "string";
      });

      const isNegativeNode = (nodeId: string, node: ComfyWorkflowNode) => {
        const linkedOnlyNegative = negativeRefs.has(nodeId) && !positiveRefs.has(nodeId);
        return linkedOnlyNegative || isNegativeTitle(node._meta?.title);
      };

      const positiveLinkedClipNodes = clipNodes.filter(
        ([nodeId, node]) => positiveRefs.has(nodeId) && !isNegativeNode(nodeId, node),
      );
      const targets =
        positiveLinkedClipNodes.length > 0
          ? positiveLinkedClipNodes
          : clipNodes.filter(([nodeId, node]) => !isNegativeNode(nodeId, node));

      for (const [, node] of targets) {
        if (node.inputs) {
          node.inputs.text = input.prompt;
        }
      }
    }

    if (typeof input.seed === "number" && Number.isFinite(input.seed)) {
      const seedVal = Math.trunc(input.seed);
      for (const node of Object.values(workflow)) {
        if (!node || typeof node !== "object") continue;
        const inputs = node.inputs;
        if (!inputs || typeof inputs !== "object") continue;
        if ("seed" in inputs && !Array.isArray(inputs.seed)) inputs.seed = seedVal;
        else if ("noise_seed" in inputs && !Array.isArray(inputs.noise_seed)) inputs.noise_seed = seedVal;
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
    const hist = (await histRes.json()) as Record<string, ComfyHistoryEntry>;
    const entry = hist[record.externalId];
    if (!entry) {
      return { done: false, progress: 15, artifacts: [] };
    }

    const statusStr = entry.status?.status_str?.toLowerCase() ?? "";
    if (statusStr === "error") {
      return { done: true, failed: true, error: formatComfyExecutionError(entry), artifacts: [] };
    }

    const statusCompleted = Boolean(entry.status?.completed) || statusStr === "success";
    const outputs = entry.outputs;
    if (!outputs || Object.keys(outputs).length === 0) {
      if (statusCompleted) {
        return { done: true, failed: false, progress: 100, artifacts: [] };
      }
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

    const completed = statusCompleted || artifacts.length > 0;
    return { done: completed, progress: completed ? 100 : 75, artifacts };
  }
}
