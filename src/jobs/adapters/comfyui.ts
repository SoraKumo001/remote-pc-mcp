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
    case ".bmp": return "image/bmp";
    case ".gif": return "image/gif";
    case ".json": return "application/json";
    case ".html": return "text/html";
    default: return "application/octet-stream";
  }
}

function compareNodeIds(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a.localeCompare(b);
}

const MAX_COMFY_REDIRECTS = 3;

function isBlockedMetadataHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (clean === "169.254.169.254" || clean.startsWith("169.254.")) return true;
  if (
    clean.startsWith("fe80:") ||
    clean.startsWith("fe90:") ||
    clean.startsWith("fea0:") ||
    clean.startsWith("feb0:")
  ) {
    return true;
  }
  if (clean.startsWith("::ffff:169.254.")) return true;
  return false;
}

function validateComfyUrl(backend: JobBackendConfig, rawUrl: string, baseForRelative?: string): URL {
  const parsed = baseForRelative ? new URL(rawUrl, baseForRelative) : new URL(rawUrl);
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  if (!backend.allowedSchemes.has(scheme)) {
    throw new Error(`Disallowed URL scheme '${scheme}' for backend '${backend.id}'.`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!backend.allowedHosts.has(host) || isBlockedMetadataHost(host)) {
    throw new Error(`Disallowed URL host '${host}' for backend '${backend.id}'.`);
  }
  return parsed;
}

async function safeComfyFetch(
  backend: JobBackendConfig,
  rawUrl: string,
  init: RequestInit = {},
): Promise<Response> {
  let current = validateComfyUrl(backend, rawUrl);
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;

  for (let hop = 0; hop <= MAX_COMFY_REDIRECTS; hop++) {
    const res = await fetch(current.toString(), {
      ...init,
      method,
      body,
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`ComfyUI redirect missing Location header (HTTP ${res.status})`);
      }
      if (hop >= MAX_COMFY_REDIRECTS) {
        throw new Error(`ComfyUI exceeded maximum redirect count (${MAX_COMFY_REDIRECTS})`);
      }
      current = validateComfyUrl(backend, location, current.toString());
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
      }
      continue;
    }
    return res;
  }
  throw new Error(`ComfyUI exceeded maximum redirect count (${MAX_COMFY_REDIRECTS})`);
}

async function uploadComfyInputImage(
  backend: JobBackendConfig,
  base: string,
  filePath: string,
  signal: AbortSignal,
): Promise<string> {
  const buf = fs.readFileSync(filePath);
  const safeName = path.basename(filePath);
  const ext = path.extname(safeName).toLowerCase();
  const form = new FormData();
  form.append("image", new Blob([buf], { type: guessMime(ext) }), safeName);
  form.append("type", "input");
  form.append("subfolder", "remote_pc_mcp");
  form.append("overwrite", "true");

  const res = await safeComfyFetch(backend, `${base}/upload/image`, {
    method: "POST",
    body: form,
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`ComfyUI /upload/image failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  const data = (await res.json()) as { name?: string; subfolder?: string };
  if (!data.name || typeof data.name !== "string") {
    throw new Error("ComfyUI /upload/image did not return uploaded image name");
  }
  const sub =
    typeof data.subfolder === "string"
      ? data.subfolder.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
      : "";
  return sub ? `${sub}/${data.name}` : data.name;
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

function isProtectedPromptTitle(title?: string): boolean {
  if (!title) return false;
  const lower = title.toLowerCase();
  return isNegativeTitle(title) || lower.includes("system prompt") || lower.includes("system_prompt");
}

interface PromptTarget {
  node: ComfyWorkflowNode;
  inputKey: string;
}

const MAX_PROMPT_LINK_DEPTH = 8;

function resolveUpstreamPromptTarget(
  workflow: Record<string, ComfyWorkflowNode>,
  nodeId: string,
  visited = new Set<string>(),
  depth = 0,
): PromptTarget | undefined {
  if (depth > MAX_PROMPT_LINK_DEPTH || visited.has(nodeId)) return undefined;
  visited.add(nodeId);

  const node = workflow[nodeId];
  if (!node || typeof node !== "object" || !node.inputs || typeof node.inputs !== "object") return undefined;
  if (isProtectedPromptTitle(node._meta?.title)) return undefined;

  const inputs = node.inputs;
  const classType = node.class_type ?? "";

  const followOrSet = (key: string): PromptTarget | undefined => {
    const val = inputs[key];
    if (typeof val === "string") return { node, inputKey: key };
    const linked = getLinkedNodeId(val);
    if (linked) return resolveUpstreamPromptTarget(workflow, linked, visited, depth + 1);
    return undefined;
  };

  if (classType === "ComfySwitchNode") {
    const branchKey = inputs.switch === true ? "on_true" : "on_false";
    return followOrSet(branchKey);
  }

  if (classType === "PreviewAny") {
    const linked = getLinkedNodeId(inputs.source);
    return linked ? resolveUpstreamPromptTarget(workflow, linked, visited, depth + 1) : undefined;
  }

  if (classType === "StringConcatenate") {
    const linkedB = getLinkedNodeId(inputs.string_b);
    if (linkedB) return resolveUpstreamPromptTarget(workflow, linkedB, visited, depth + 1);
    const linkedA = getLinkedNodeId(inputs.string_a);
    if (linkedA) return resolveUpstreamPromptTarget(workflow, linkedA, visited, depth + 1);
    if (typeof inputs.string_b === "string") return { node, inputKey: "string_b" };
    if (typeof inputs.string_a === "string") return { node, inputKey: "string_a" };
    return undefined;
  }

  if (classType === "DeepTranslatorTextNode") {
    return followOrSet("text");
  }

  if (classType === "PrimitiveString" || classType === "PrimitiveStringMultiline") {
    return followOrSet("value");
  }

  return undefined;
}

function applyComfyPromptOverride(workflow: Record<string, ComfyWorkflowNode>, promptText: string): void {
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

  const isNegativeNode = (nodeId: string, node: ComfyWorkflowNode) => {
    const linkedOnlyNegative = negativeRefs.has(nodeId) && !positiveRefs.has(nodeId);
    return linkedOnlyNegative || isNegativeTitle(node._meta?.title);
  };

  const encoderTargets: Array<{ nodeId: string; node: ComfyWorkflowNode; inputKey: string }> = [];

  // 1. Qwen 2.1 text encoders (prompt key only; negative_prompt is preserved)
  for (const [nodeId, node] of Object.entries(workflow)) {
    if (!node || typeof node !== "object" || !node.inputs || typeof node.inputs !== "object") continue;
    if (node.class_type === "TextEncodeQwenImage21" && "prompt" in node.inputs) {
      encoderTargets.push({ nodeId, node, inputKey: "prompt" });
    }
  }

  // 2. Standard CLIPTextEncode nodes (positive side only)
  const clipNodes = Object.entries(workflow).filter(([, node]) => {
    if (!node || typeof node !== "object" || !node.inputs || typeof node.inputs !== "object") return false;
    return node.class_type === "CLIPTextEncode" && "text" in node.inputs;
  });
  const positiveLinkedClipNodes = clipNodes.filter(
    ([nodeId, node]) => positiveRefs.has(nodeId) && !isNegativeNode(nodeId, node),
  );
  const selectedClipNodes =
    positiveLinkedClipNodes.length > 0
      ? positiveLinkedClipNodes
      : clipNodes.filter(([nodeId, node]) => !isNegativeNode(nodeId, node));

  for (const [nodeId, node] of selectedClipNodes) {
    encoderTargets.push({ nodeId, node, inputKey: "text" });
  }

  for (const { node, inputKey } of encoderTargets) {
    if (!node.inputs) continue;
    const current = node.inputs[inputKey];
    if (typeof current === "string") {
      node.inputs[inputKey] = promptText;
      continue;
    }
    const linkedId = getLinkedNodeId(current);
    if (linkedId) {
      const resolved = resolveUpstreamPromptTarget(workflow, linkedId);
      if (resolved && resolved.node.inputs) {
        resolved.node.inputs[resolved.inputKey] = promptText;
      }
    }
  }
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
        safeComfyFetch(backend, `${base}/system_stats`, { signal }),
        safeComfyFetch(backend, `${base}/queue`, { signal }),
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
      const parsedParams: unknown = JSON.parse(input.paramsJson);
      if (!parsedParams || typeof parsedParams !== "object" || Array.isArray(parsedParams)) {
        throw new Error("paramsJson must be a JSON object mapping nodeId -> input overrides.");
      }
      extraParams = parsedParams as Record<string, unknown>;
    }

    if (typeof input.prompt === "string") {
      applyComfyPromptOverride(workflow, input.prompt);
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

    const base = backend.baseUrl.replace(/\/+$/, "");

    // Resolve and validate input image targets before uploading
    const imageAssignments: Array<{ nodeId: string; localPath: string }> = [];
    const explicitNodeIds = new Set<string>();
    if (input.inputImages) {
      for (const [nodeId, localPath] of Object.entries(input.inputImages)) {
        if (
          nodeId === "__proto__" ||
          nodeId === "constructor" ||
          nodeId === "prototype" ||
          !Object.hasOwn(workflow, nodeId)
        ) {
          throw new Error(`inputImages target node '${nodeId}' does not exist in workflow.`);
        }
        const target = workflow[nodeId];
        if (!target || typeof target !== "object") {
          throw new Error(`inputImages target node '${nodeId}' does not exist in workflow.`);
        }
        explicitNodeIds.add(nodeId);
        imageAssignments.push({ nodeId, localPath });
      }
    }
    if (input.inputImage) {
      const loadImageIds = Object.entries(workflow)
        .filter(([nodeId, node]) => {
          if (explicitNodeIds.has(nodeId)) return false;
          if (!node || typeof node !== "object") return false;
          const ct = node.class_type ?? "";
          if (ct !== "LoadImage" && ct !== "LoadImageMask") return false;
          const inputs = node.inputs;
          if (!inputs || typeof inputs !== "object") return true;
          return !Array.isArray(inputs.image);
        })
        .map(([nodeId]) => nodeId)
        .sort(compareNodeIds);
      const primaryLoadId = loadImageIds[0];
      if (!primaryLoadId) {
        throw new Error(
          "inputImage was specified, but the workflow has no available unlinked LoadImage node.",
        );
      }
      imageAssignments.unshift({ nodeId: primaryLoadId, localPath: input.inputImage });
    }

    if (imageAssignments.length > 0) {
      const uploadCache = new Map<string, string>();
      for (const { nodeId, localPath } of imageAssignments) {
        let remoteRef = uploadCache.get(localPath);
        if (!remoteRef) {
          remoteRef = await uploadComfyInputImage(backend, base, localPath, signal);
          uploadCache.set(localPath, remoteRef);
        }
        const target = workflow[nodeId];
        if (target && typeof target === "object") {
          target.inputs = { ...(target.inputs ?? {}), image: remoteRef };
        }
      }
    }

    for (const [nodeId, patch] of Object.entries(extraParams)) {
      if (
        nodeId === "__proto__" ||
        nodeId === "constructor" ||
        nodeId === "prototype" ||
        !Object.hasOwn(workflow, nodeId)
      ) {
        continue;
      }
      const target = workflow[nodeId];
      if (
        target &&
        typeof target === "object" &&
        patch &&
        typeof patch === "object" &&
        !Array.isArray(patch)
      ) {
        target.inputs = { ...(target.inputs ?? {}), ...(patch as Record<string, unknown>) };
      }
    }

    const res = await safeComfyFetch(backend, `${base}/prompt`, {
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
    const histRes = await safeComfyFetch(
      backend,
      `${base}/history/${encodeURIComponent(record.externalId)}`,
      { signal },
    );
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
        const viewRes = await safeComfyFetch(backend, `${base}/view?${qs.toString()}`, { signal });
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

  async cancel(backend: JobBackendConfig, record: JobRecord): Promise<void> {
    if (!backend.baseUrl || !record.externalId) return;
    const base = backend.baseUrl.replace(/\/+$/, "");
    const promptId = record.externalId;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 5000);
    try {
      let inRunning = false;
      let inPending = false;
      let queueKnown = false;

      try {
        const qRes = await safeComfyFetch(backend, `${base}/queue`, { signal: ac.signal });
        if (qRes.ok) {
          const qData = (await qRes.json()) as { queue_running?: unknown[]; queue_pending?: unknown[] };
          const hasPromptId = (items: unknown): boolean =>
            Array.isArray(items) &&
            items.some((entry) => Array.isArray(entry) && typeof entry[1] === "string" && entry[1] === promptId);
          inRunning = hasPromptId(qData.queue_running);
          inPending = hasPromptId(qData.queue_pending);
          queueKnown = true;
        }
      } catch {
        // Fallback below: attempt queue deletion without blindly interrupting another job
      }

      if (inPending || !queueKnown) {
        await safeComfyFetch(backend, `${base}/queue`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ delete: [promptId] }),
          signal: ac.signal,
        }).catch(() => {});
      }

      if (inRunning) {
        await safeComfyFetch(backend, `${base}/interrupt`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt_id: promptId }),
          signal: ac.signal,
        }).catch(() => {});
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
