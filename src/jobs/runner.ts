import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig, JobBackendConfig } from "../config.js";
import type { AuditLogger } from "../safety/audit.js";
import type { KillSwitch } from "../safety/killSwitch.js";
import { LocalCliJobAdapter } from "./adapters/cli.js";
import { ComfyUiJobAdapter } from "./adapters/comfyui.js";
import { HttpJobAdapter } from "./adapters/http.js";
import type {
  BackendStatus,
  JobAdapter,
  JobListOptions,
  JobRecord,
  JobState,
  JobSubmitInput,
  WorkflowEntry,
  WorkflowFormat,
} from "./types.js";

const ALLOWED_INPUT_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"]);
const MAX_WORKFLOW_INSPECT_BYTES = 5 * 1024 * 1024;
const MAX_WORKFLOW_SCAN_DEPTH = 3;

function inspectWorkflowFormat(
  filePath: string,
  sizeBytes: number,
  kind: JobBackendConfig["kind"],
): WorkflowFormat {
  if (sizeBytes > MAX_WORKFLOW_INSPECT_BYTES) return "json";
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (kind !== "comfyui") return "json";
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "invalid";
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.nodes)) return "comfy_ui";
    const hasApiNode = Object.values(obj).some(
      (v) =>
        Boolean(
          v &&
            typeof v === "object" &&
            !Array.isArray(v) &&
            typeof (v as { class_type?: unknown }).class_type === "string",
        ),
    );
    return hasApiNode ? "comfy_api" : "json";
  } catch {
    return "invalid";
  }
}

function normalizePathForCompare(p: string): string {
  const resolved = fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p);
  return resolved.toLowerCase().replace(/[\\/]+$/, "");
}

function isStrictSubpathOfRoots(
  candidatePath: string,
  roots: string[],
  forbiddenPaths: string[] = [],
): boolean {
  if (roots.length === 0) return false;
  const resolvedLexical = path.resolve(candidatePath);
  const resolvedReal = fs.existsSync(resolvedLexical)
    ? fs.realpathSync(resolvedLexical)
    : resolvedLexical;

  const fsRoot = path.parse(resolvedReal).root.toLowerCase().replace(/[\\/]+$/, "");
  const normReal = resolvedReal.toLowerCase().replace(/[\\/]+$/, "");
  const normLexical = resolvedLexical.toLowerCase().replace(/[\\/]+$/, "");

  if (!normReal || normReal === fsRoot) return false;
  for (const forbidden of forbiddenPaths) {
    if (!forbidden) continue;
    const normForbidden = normalizePathForCompare(forbidden);
    if (normReal === normForbidden || normLexical === normForbidden) return false;
  }

  const checkStrict = (normTarget: string) =>
    roots.some((root) => {
      const normRoot = normalizePathForCompare(root);
      if (!normRoot) return false;
      return normTarget !== normRoot && normTarget.startsWith(`${normRoot}${path.sep}`.toLowerCase());
    });

  return checkStrict(normLexical) && checkStrict(normReal);
}

function pathsOverlap(normA: string, normB: string): boolean {
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  const sep = path.sep.toLowerCase();
  return normA.startsWith(`${normB}${sep}`) || normB.startsWith(`${normA}${sep}`);
}

function isWithinAllowedRoots(candidatePath: string, roots: string[]): boolean {
  if (roots.length === 0) return false;
  const resolvedCandidate = fs.existsSync(candidatePath)
    ? fs.realpathSync(candidatePath)
    : path.resolve(candidatePath);
  const normCandidate = resolvedCandidate.toLowerCase();

  return roots.some((root) => {
    const resolvedRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
    const normRoot = resolvedRoot.toLowerCase().replace(/[\\/]+$/, "");
    return normCandidate === normRoot || normCandidate.startsWith(`${normRoot}${path.sep}`.toLowerCase());
  });
}

function validateUrlPolicy(backend: JobBackendConfig): URL {
  if (!backend.baseUrl) {
    throw new Error(`Backend '${backend.id}' has no baseUrl configured.`);
  }
  const parsed = new URL(backend.baseUrl);
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  if (!backend.allowedSchemes.has(scheme)) {
    throw new Error(`Disallowed URL scheme '${scheme}' for backend '${backend.id}'.`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!backend.allowedHosts.has(host)) {
    throw new Error(`Disallowed URL host '${host}' for backend '${backend.id}'.`);
  }
  if (host === "169.254.169.254") {
    throw new Error("Link-local metadata endpoint is blocked.");
  }
  return parsed;
}

export class JobRunner {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly cancellingJobs = new Map<string, Promise<boolean>>();
  private activeCancelAllPromise?: Promise<{ cancelled: number; jobIds: string[] }>;
  private readonly adapters: Record<string, JobAdapter>;
  private readonly historyFile: string;
  private unsubscribeKillSwitch?: () => void;

  constructor(
    private readonly config: AppConfig,
    private readonly killSwitch: KillSwitch,
    private readonly audit: AuditLogger,
  ) {
    this.adapters = {
      comfyui: new ComfyUiJobAdapter(),
      cli: new LocalCliJobAdapter(),
      http: new HttpJobAdapter(),
    };
    this.historyFile = path.join(config.confDir, "jobs_history.json");
    this.loadPersistedHistory();
    this.unsubscribeKillSwitch = this.killSwitch.onEngage((reason) => {
      return this.cancelActiveJobs(`Cancelled by KillSwitch: ${reason}`, "killswitch", "killswitch").then(() => {});
    });
  }

  dispose(): void {
    this.unsubscribeKillSwitch?.();
    this.unsubscribeKillSwitch = undefined;
  }

  private loadPersistedHistory(): void {
    try {
      if (!fs.existsSync(this.historyFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.historyFile, "utf8")) as JobRecord[];
      if (!Array.isArray(raw)) return;
      for (const rec of raw.slice(-200)) {
        if (!rec || typeof rec.jobId !== "string") continue;
        if (rec.state === "queued" || rec.state === "running") {
          rec.state = "cancelled";
          rec.error = rec.error ?? "Interrupted by server restart";
        }
        this.jobs.set(rec.jobId, rec);
      }
    } catch {
      // ignore corrupted or unreadable history file
    }
  }

  private persistHistory(): void {
    try {
      fs.mkdirSync(path.dirname(this.historyFile), { recursive: true });
      const entries = [...this.jobs.values()].slice(-200);
      const tmp = `${this.historyFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), "utf8");
      fs.renameSync(tmp, this.historyFile);
    } catch {
      // never fail job execution due to persistence errors
    }
  }

  listPolicies() {
    return [...this.config.jobRunner.backends.values()].map((b) => ({
      id: b.id,
      kind: b.kind,
      enabled: b.enabled,
      readOnly: b.readOnly,
      allowedHosts: [...b.allowedHosts],
      workflowDirsCount: b.workflowDirs.length,
      outputRootsCount: b.outputRoots.length,
      inputRootsCount: b.inputRoots?.length ?? 0,
      authConfigured: Boolean(b.authToken),
    }));
  }

  listJobs(options?: JobListOptions): { jobs: JobRecord[]; activeCount: number; totalCount: number } {
    const all = [...this.jobs.values()];
    const activeCount = all.filter((j) => j.state === "queued" || j.state === "running").length;
    const totalCount = all.length;

    const filterBackend = options?.backendId?.trim().toLowerCase();
    const filterState = options?.state;
    const limit = Math.min(200, Math.max(1, Math.trunc(options?.limit ?? 50)));

    const filtered = all
      .reverse()
      .filter((rec) => {
        if (filterBackend && rec.backendId.toLowerCase() !== filterBackend) return false;
        if (filterState && rec.state !== filterState) return false;
        return true;
      })
      .slice(0, limit);

    return { jobs: filtered, activeCount, totalCount };
  }

  listWorkflows(options?: {
    backendId?: string;
    apiOnly?: boolean;
    maxResults?: number;
  }): WorkflowEntry[] {
    const targets = options?.backendId
      ? [this.getBackend(options.backendId)]
      : [...this.config.jobRunner.backends.values()].filter((b) => b.enabled);

    const apiOnly = Boolean(options?.apiOnly);
    const maxResults = Math.min(500, Math.max(1, Math.trunc(options?.maxResults ?? 100)));
    const results: WorkflowEntry[] = [];

    for (const backend of targets) {
      if (backend.workflowDirs.length === 0) continue;
      const seenPaths = new Set<string>();

      const walk = (rootDir: string, currentDir: string, depth: number) => {
        if (depth > MAX_WORKFLOW_SCAN_DEPTH || results.length >= maxResults) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(currentDir, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));

        for (const ent of entries) {
          if (results.length >= maxResults) return;
          if (ent.name.startsWith(".") || ent.name === "node_modules") continue;
          const full = path.join(currentDir, ent.name);
          if (ent.isDirectory()) {
            if (isWithinAllowedRoots(full, backend.workflowDirs)) {
              walk(rootDir, full, depth + 1);
            }
            continue;
          }
          if (!ent.isFile() && !ent.isSymbolicLink()) continue;
          if (path.extname(ent.name).toLowerCase() !== ".json") continue;
          if (!isWithinAllowedRoots(full, backend.workflowDirs)) continue;

          let realPath: string;
          let st: fs.Stats;
          try {
            realPath = fs.realpathSync(full);
            st = fs.statSync(realPath);
          } catch {
            continue;
          }
          if (!st.isFile()) continue;

          const dedupKey = realPath.toLowerCase();
          if (seenPaths.has(dedupKey)) continue;
          seenPaths.add(dedupKey);

          const format = inspectWorkflowFormat(realPath, st.size, backend.kind);
          if (apiOnly && format !== "comfy_api") continue;

          const rel = path.relative(rootDir, full).replace(/\\/g, "/");
          results.push({
            backendId: backend.id,
            name: ent.name,
            relativePath: rel,
            path: full,
            sizeBytes: st.size,
            format,
          });
        }
      };

      for (const wfDir of backend.workflowDirs) {
        if (!fs.existsSync(wfDir)) continue;
        walk(wfDir, wfDir, 0);
      }
    }

    return results;
  }

  private resolveValidatedInputImage(rawPath: string, backend: JobBackendConfig): string {
    const allowedRoots = [...(backend.inputRoots ?? []), ...backend.outputRoots];
    const resolved = path.resolve(rawPath);
    if (!isWithinAllowedRoots(resolved, allowedRoots)) {
      throw new Error(
        `Input image path is outside allowed inputRoots/outputRoots for backend '${backend.id}'.`,
      );
    }
    if (!fs.existsSync(resolved)) {
      throw new Error(`Input image file not found: ${resolved}`);
    }
    const realPath = fs.realpathSync(resolved);
    if (!isWithinAllowedRoots(realPath, allowedRoots)) {
      throw new Error(
        `Input image path is outside allowed inputRoots/outputRoots for backend '${backend.id}'.`,
      );
    }
    const st = fs.statSync(realPath);
    if (!st.isFile()) {
      throw new Error(`Input image path is not a file: ${resolved}`);
    }
    const ext = path.extname(realPath).toLowerCase();
    if (!ALLOWED_INPUT_IMAGE_EXTS.has(ext)) {
      throw new Error(`Disallowed input image extension '${ext || "(none)"}' for backend '${backend.id}'.`);
    }
    if (st.size > this.config.jobRunner.maxArtifactBytes) {
      throw new Error(
        `Input image exceeds max size limit (${this.config.jobRunner.maxArtifactBytes} bytes): ${path.basename(realPath)}`,
      );
    }
    return realPath;
  }

  private getBackend(backendId: string): JobBackendConfig {
    const key = backendId.trim().toLowerCase();
    const backend = this.config.jobRunner.backends.get(key);
    if (!backend || !backend.enabled) {
      throw new Error(`Job backend '${backendId}' is not configured or disabled.`);
    }
    return backend;
  }

  private getAdapter(backend: JobBackendConfig): JobAdapter {
    const adapter = this.adapters[backend.kind];
    if (!adapter) {
      throw new Error(`Unsupported job backend kind '${backend.kind}'.`);
    }
    return adapter;
  }

  private summarizePayload(input: JobSubmitInput): Record<string, unknown> {
    const inputImageCount =
      (input.inputImage ? 1 : 0) + (input.inputImages ? Object.keys(input.inputImages).length : 0);
    if (this.config.jobRunner.auditPayload) {
      return {
        backendId: input.backendId,
        workflowPath: input.workflowPath,
        prompt: input.prompt,
        seed: input.seed,
        args: input.args,
        inputImage: input.inputImage,
        inputImages: input.inputImages,
      };
    }
    const digest = (s?: string) =>
      s ? crypto.createHash("sha256").update(s).digest("hex").slice(0, 12) : undefined;
    return {
      backendId: input.backendId,
      hasWorkflow: Boolean(input.workflowPath),
      promptLen: input.prompt?.length ?? 0,
      promptSha12: digest(input.prompt),
      seed: input.seed,
      argsCount: input.args?.length ?? 0,
      inputImageCount,
    };
  }

  async checkAllStatuses(backendId?: string): Promise<BackendStatus[]> {
    const targets = backendId
      ? [this.getBackend(backendId)]
      : [...this.config.jobRunner.backends.values()];

    const results: BackendStatus[] = [];
    for (const b of targets) {
      if (!b.enabled) {
        results.push({ id: b.id, kind: b.kind, enabled: false, readOnly: b.readOnly, reachable: false });
        continue;
      }
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5000);
      try {
        if (b.kind === "comfyui" || b.kind === "http") validateUrlPolicy(b);
        const adapter = this.getAdapter(b);
        const st = await adapter.checkStatus(b, ac.signal);
        results.push({ id: b.id, kind: b.kind, enabled: true, readOnly: b.readOnly, ...st });
      } catch (err) {
        results.push({
          id: b.id,
          kind: b.kind,
          enabled: true,
          readOnly: b.readOnly,
          reachable: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        clearTimeout(timer);
      }
    }
    return results;
  }

  async submit(input: JobSubmitInput, actor?: string, sessionId?: string): Promise<JobRecord> {
    this.killSwitch.assertAllowed();
    if (this.config.jobRunner.jobsReadOnly) {
      throw new Error("Job runner is in read-only mode (JOB_RUNNER_READ_ONLY=true).");
    }
    const backend = this.getBackend(input.backendId);
    if (backend.readOnly) {
      throw new Error(`Job backend '${backend.id}' is in read-only mode.`);
    }

    const activeCount = [...this.jobs.values()].filter((j) => j.state === "queued" || j.state === "running").length;
    if (activeCount >= this.config.jobRunner.maxConcurrentJobs) {
      throw new Error(`Max concurrent jobs reached (${this.config.jobRunner.maxConcurrentJobs}).`);
    }

    if (backend.kind === "comfyui" || backend.kind === "http") {
      validateUrlPolicy(backend);
    }

    let resolvedWorkflowPath: string | undefined;
    if (input.workflowPath) {
      resolvedWorkflowPath = path.resolve(input.workflowPath);
      if (!isWithinAllowedRoots(resolvedWorkflowPath, backend.workflowDirs)) {
        throw new Error(`Workflow path is outside allowed workflowDirs for backend '${backend.id}'.`);
      }
      if (!fs.existsSync(resolvedWorkflowPath)) {
        throw new Error(`Workflow file not found: ${resolvedWorkflowPath}`);
      }
    }

    const defaultOut = backend.outputRoots[0] ?? path.join(this.config.confDir, "jobs");
    const jobId = `job_${crypto.randomBytes(6).toString("hex")}`;
    const resolvedOutputDir = input.outputDir
      ? path.resolve(input.outputDir)
      : path.join(defaultOut, jobId);

    if (!isWithinAllowedRoots(resolvedOutputDir, backend.outputRoots)) {
      throw new Error(`Output directory is outside allowed outputRoots for backend '${backend.id}'.`);
    }

    const hasInputImages =
      Boolean(input.inputImage) ||
      Boolean(input.inputImages && Object.keys(input.inputImages).length > 0);
    let normalizedInput: JobSubmitInput = input;
    if (hasInputImages) {
      if (backend.kind !== "comfyui") {
        throw new Error(
          `inputImage/inputImages is only supported on 'comfyui' backends (got '${backend.kind}').`,
        );
      }
      const resolvedInputImage = input.inputImage
        ? this.resolveValidatedInputImage(input.inputImage, backend)
        : undefined;
      let resolvedInputImages: Record<string, string> | undefined;
      if (input.inputImages && Object.keys(input.inputImages).length > 0) {
        resolvedInputImages = {};
        for (const [nodeId, rawPath] of Object.entries(input.inputImages)) {
          resolvedInputImages[nodeId] = this.resolveValidatedInputImage(rawPath, backend);
        }
      }
      normalizedInput = {
        ...input,
        inputImage: resolvedInputImage,
        inputImages: resolvedInputImages,
      };
    }

    const now = new Date().toISOString();
    const record: JobRecord = {
      jobId,
      backendId: backend.id,
      kind: backend.kind,
      state: "running",
      createdAt: now,
      updatedAt: now,
      progress: 5,
      outputDir: resolvedOutputDir,
      artifacts: [],
    };
    this.jobs.set(jobId, record);
    this.persistHistory();

    const ac = new AbortController();
    this.controllers.set(jobId, ac);
    const timer = setTimeout(() => ac.abort(), backend.timeoutMs);

    try {
      const adapter = this.getAdapter(backend);
      const res = await adapter.submit(
        backend,
        normalizedInput,
        resolvedWorkflowPath,
        resolvedOutputDir,
        ac.signal,
        {
          allowedExts: this.config.jobRunner.allowedArtifactExts,
          maxArtifactBytes: this.config.jobRunner.maxArtifactBytes,
        },
      );
      record.externalId = res.externalId;
      record.stdoutTail = res.stdoutTail;
      record.updatedAt = new Date().toISOString();

      const ksDuringSubmit = this.killSwitch.check();
      if (ac.signal.aborted || record.state === "cancelled" || ksDuringSubmit.stopped) {
        await adapter.cancel?.(backend, record).catch(() => {});
        record.state = "cancelled";
        record.error =
          record.error ??
          (ksDuringSubmit.stopped
            ? `Cancelled by KillSwitch: ${ksDuringSubmit.reason}`
            : "Cancelled during submit");
      } else if (res.done || (res.artifacts && res.artifacts.length > 0)) {
        record.artifacts = res.artifacts ?? [];
        record.state = res.failed ? "failed" : "succeeded";
        record.error = res.error;
        record.progress = 100;
      }

      this.persistHistory();
      this.audit.log({
        tool: "job_submit",
        ok: record.state !== "failed",
        actor,
        sessionId,
        details: { jobId, ...this.summarizePayload(input) },
        error: record.error,
      });
      return record;
    } catch (err) {
      const wasCancelled = ac.signal.aborted || record.state === "cancelled";
      record.state = wasCancelled ? "cancelled" : "failed";
      record.error = wasCancelled
        ? (record.error ?? (err instanceof Error ? err.message : String(err)))
        : (err instanceof Error ? err.message : String(err));
      record.updatedAt = new Date().toISOString();
      this.persistHistory();
      this.audit.log({
        tool: "job_submit",
        ok: false,
        actor,
        sessionId,
        details: { jobId, ...this.summarizePayload(input) },
        error: record.error,
      });
      return record;
    } finally {
      clearTimeout(timer);
      this.controllers.delete(jobId);
    }
  }

  getJob(jobId: string): JobRecord | undefined {
    return this.jobs.get(jobId);
  }

  async waitAndFetch(
    jobId: string,
    timeoutMs = 45_000,
    pollIntervalMs = 1000,
    actor?: string,
    sessionId?: string,
  ): Promise<JobRecord> {
    const record = this.jobs.get(jobId);
    if (!record) throw new Error(`Unknown jobId: ${jobId}`);
    if (record.state === "succeeded" || record.state === "failed" || record.state === "cancelled") {
      return record;
    }

    const backend = this.getBackend(record.backendId);
    const adapter = this.getAdapter(backend);
    const deadline = Date.now() + Math.max(1000, Math.min(timeoutMs, backend.timeoutMs));

    while (Date.now() < deadline) {
      if (record.state !== "queued" && record.state !== "running") {
        break;
      }
      const ksStatus = this.killSwitch.check();
      if (ksStatus.stopped) {
        await this.cancelActiveJobs(`Cancelled by KillSwitch: ${ksStatus.reason}`, "killswitch", "killswitch");
        break;
      }
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 10_000);
      try {
        const st = await adapter.pollAndFetch(
          backend,
          record,
          this.config.jobRunner.allowedArtifactExts,
          this.config.jobRunner.maxArtifactBytes,
          ac.signal,
        );
        if (record.state !== "queued" && record.state !== "running") {
          break;
        }
        record.progress = st.progress ?? record.progress;
        record.artifacts = st.artifacts;
        if (st.stdoutTail !== undefined) {
          record.stdoutTail = st.stdoutTail;
        }
        record.updatedAt = new Date().toISOString();
        if (st.done) {
          record.state = st.failed ? "failed" : "succeeded";
          record.error = st.error;
          this.persistHistory();
          break;
        }
        this.persistHistory();
      } finally {
        clearTimeout(t);
      }
      await new Promise((r) => setTimeout(r, Math.max(250, pollIntervalMs)));
    }

    this.audit.log({
      tool: "job_wait_fetch",
      ok: record.state !== "failed",
      actor,
      sessionId,
      details: { jobId, state: record.state, artifactCount: record.artifacts.length },
      error: record.error,
    });
    return record;
  }

  private deleteArtifactDirsForRecords(removedRecords: JobRecord[]): {
    deletedArtifactDirs: number;
    skippedArtifactDirs: number;
  } {
    const remainingNormDirs = [...this.jobs.values()]
      .map((r) => (r.outputDir ? normalizePathForCompare(r.outputDir) : ""))
      .filter(Boolean);
    const forbidden = [os.homedir(), this.config.confDir];

    let deletedArtifactDirs = 0;
    let skippedArtifactDirs = 0;
    const seen = new Set<string>();

    for (const rec of removedRecords) {
      if (!rec.outputDir) continue;
      const resolvedDir = path.resolve(rec.outputDir);
      const dedupKey = resolvedDir.toLowerCase().replace(/[\\/]+$/, "");
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      if (!fs.existsSync(resolvedDir)) continue;

      const backend = this.config.jobRunner.backends.get(rec.backendId);
      if (!backend || !isStrictSubpathOfRoots(resolvedDir, backend.outputRoots, forbidden)) {
        skippedArtifactDirs++;
        continue;
      }

      const normTarget = normalizePathForCompare(resolvedDir);
      if (remainingNormDirs.some((other) => pathsOverlap(normTarget, other))) {
        skippedArtifactDirs++;
        continue;
      }

      try {
        fs.rmSync(fs.realpathSync(resolvedDir), { recursive: true, force: true });
        deletedArtifactDirs++;
      } catch {
        skippedArtifactDirs++;
      }
    }

    return { deletedArtifactDirs, skippedArtifactDirs };
  }

  async cleanup(
    jobId?: string,
    cancelRunning = true,
    actor?: string,
    sessionId?: string,
    deleteArtifacts = false,
  ) {
    this.killSwitch.assertAllowed();
    if (this.config.jobRunner.jobsReadOnly) {
      throw new Error("Job runner is in read-only mode.");
    }
    if (jobId) {
      const ac = this.controllers.get(jobId);
      const rec = this.jobs.get(jobId);
      if (cancelRunning && ac) {
        ac.abort();
        this.controllers.delete(jobId);
      }
      if (cancelRunning && rec) {
        const backend = this.config.jobRunner.backends.get(rec.backendId);
        if (backend) {
          await this.adapters[rec.kind]?.cancel?.(backend, rec).catch(() => {});
        }
      }
      if (rec && (rec.state === "queued" || rec.state === "running")) {
        rec.state = "cancelled";
        rec.updatedAt = new Date().toISOString();
      }
      this.jobs.delete(jobId);
      this.persistHistory();

      if (deleteArtifacts) {
        const artRes = rec
          ? this.deleteArtifactDirsForRecords([rec])
          : { deletedArtifactDirs: 0, skippedArtifactDirs: 0 };
        this.audit.log({
          tool: "job_cleanup",
          ok: true,
          actor,
          sessionId,
          details: { jobId, cancelRunning, deleteArtifacts: true, ...artRes },
        });
        return { removed: rec ? 1 : 0, ...artRes };
      }

      this.audit.log({ tool: "job_cleanup", ok: true, actor, sessionId, details: { jobId, cancelRunning } });
      return { removed: rec ? 1 : 0 };
    }

    const finishedIds = [...this.jobs.entries()]
      .filter(([, r]) => r.state !== "queued" && r.state !== "running")
      .map(([id]) => id);

    let cancelled = 0;
    const cancelledIds: string[] = [];
    if (cancelRunning) {
      const activeIds = new Set<string>(this.controllers.keys());
      for (const [id, rec] of this.jobs.entries()) {
        if (rec.state === "queued" || rec.state === "running") {
          activeIds.add(id);
        }
      }
      for (const id of activeIds) {
        const ac = this.controllers.get(id);
        if (ac) {
          ac.abort();
          this.controllers.delete(id);
        }
        const rec = this.jobs.get(id);
        if (rec) {
          const backend = this.config.jobRunner.backends.get(rec.backendId);
          if (backend) {
            await this.adapters[rec.kind]?.cancel?.(backend, rec).catch(() => {});
          }
          if (rec.state === "queued" || rec.state === "running") {
            rec.state = "cancelled";
            rec.updatedAt = new Date().toISOString();
          }
          cancelledIds.push(id);
        }
        cancelled++;
      }
    }

    const removedRecords: JobRecord[] = [];
    for (const id of finishedIds) {
      const r = this.jobs.get(id);
      if (r) removedRecords.push(r);
      this.jobs.delete(id);
    }
    for (const id of cancelledIds) {
      const r = this.jobs.get(id);
      if (r) removedRecords.push(r);
      this.jobs.delete(id);
    }
    this.persistHistory();

    if (deleteArtifacts) {
      const artRes = this.deleteArtifactDirsForRecords(removedRecords);
      this.audit.log({
        tool: "job_cleanup",
        ok: true,
        actor,
        sessionId,
        details: { cancelled, removedFinished: finishedIds.length, deleteArtifacts: true, ...artRes },
      });
      return { cancelled, removedFinished: finishedIds.length, ...artRes };
    }

    this.audit.log({
      tool: "job_cleanup",
      ok: true,
      actor,
      sessionId,
      details: { cancelled, removedFinished: finishedIds.length },
    });
    return { cancelled, removedFinished: finishedIds.length };
  }

  private async cancelSingleInternal(jobId: string, reason: string): Promise<boolean> {
    const existing = this.cancellingJobs.get(jobId);
    if (existing) return existing;

    const work = (async (): Promise<boolean> => {
      const ac = this.controllers.get(jobId);
      const rec = this.jobs.get(jobId);
      const isActive = Boolean(ac) || Boolean(rec && (rec.state === "queued" || rec.state === "running"));
      if (!isActive) return false;

      if (ac) {
        ac.abort();
        this.controllers.delete(jobId);
      }
      if (rec) {
        if (rec.state === "queued" || rec.state === "running") {
          rec.state = "cancelled";
          rec.error = rec.error ?? reason;
          rec.updatedAt = new Date().toISOString();
        }
        const backend = this.config.jobRunner.backends.get(rec.backendId);
        if (backend) {
          await this.adapters[rec.kind]?.cancel?.(backend, rec).catch(() => {});
        }
      }
      return true;
    })();

    this.cancellingJobs.set(jobId, work);
    try {
      return await work;
    } finally {
      this.cancellingJobs.delete(jobId);
    }
  }

  /**
   * Cancel a single active job while preserving it in history as 'cancelled'.
   * Intended for local admin / emergency controls (bypasses KillSwitch & read-only checks).
   */
  async cancelJob(
    jobId: string,
    reason = "Cancelled via local admin",
    actor = "local-admin",
    sessionId = "admin",
  ): Promise<{ found: boolean; cancelled: boolean; state?: JobState }> {
    const rec = this.jobs.get(jobId);
    if (!rec) {
      return { found: false, cancelled: false };
    }
    const cancelled = await this.cancelSingleInternal(jobId, reason);
    if (cancelled) {
      this.persistHistory();
    }
    this.audit.log({
      tool: "job_cancel",
      ok: true,
      actor,
      sessionId,
      details: { jobId, cancelled, state: rec.state, reason },
    });
    return { found: true, cancelled, state: rec.state };
  }

  /**
   * Cancel all currently queued/running jobs while preserving them in history as 'cancelled'.
   * Deduplicated so simultaneous KillSwitch & admin triggers cancel each job only once.
   */
  async cancelActiveJobs(
    reason = "Cancelled by KillSwitch",
    actor = "system",
    sessionId = "killswitch",
  ): Promise<{ cancelled: number; jobIds: string[] }> {
    if (this.activeCancelAllPromise) {
      return this.activeCancelAllPromise;
    }

    const work = (async (): Promise<{ cancelled: number; jobIds: string[] }> => {
      const activeIds = new Set<string>(this.controllers.keys());
      for (const [id, rec] of this.jobs.entries()) {
        if (rec.state === "queued" || rec.state === "running") {
          activeIds.add(id);
        }
      }

      const cancelledIds: string[] = [];
      for (const id of activeIds) {
        const didCancel = await this.cancelSingleInternal(id, reason);
        if (didCancel) cancelledIds.push(id);
      }

      if (cancelledIds.length > 0) {
        this.persistHistory();
        this.audit.log({
          tool: "job_cancel_all",
          ok: true,
          actor,
          sessionId,
          details: { cancelled: cancelledIds.length, jobIds: cancelledIds, reason },
        });
      }
      return { cancelled: cancelledIds.length, jobIds: cancelledIds };
    })();

    this.activeCancelAllPromise = work;
    try {
      return await work;
    } finally {
      this.activeCancelAllPromise = undefined;
    }
  }

  /**
   * Remove finished (succeeded/failed/cancelled) records from history.
   * Intended for local admin maintenance (bypasses KillSwitch & read-only checks).
   */
  clearFinishedJobs(actor = "local-admin", sessionId = "admin"): { removedFinished: number } {
    const finishedIds = [...this.jobs.entries()]
      .filter(([, r]) => r.state !== "queued" && r.state !== "running")
      .map(([id]) => id);
    for (const id of finishedIds) {
      this.jobs.delete(id);
    }
    if (finishedIds.length > 0) {
      this.persistHistory();
    }
    this.audit.log({
      tool: "job_clear_finished",
      ok: true,
      actor,
      sessionId,
      details: { removedFinished: finishedIds.length },
    });
    return { removedFinished: finishedIds.length };
  }

  async forceCleanup(actor = "system", sessionId = "shutdown") {
    const activeIds = new Set<string>(this.controllers.keys());
    for (const [id, rec] of this.jobs.entries()) {
      if (rec.state === "queued" || rec.state === "running") {
        activeIds.add(id);
      }
    }
    let cancelled = 0;
    for (const id of activeIds) {
      const ac = this.controllers.get(id);
      if (ac) {
        ac.abort();
        this.controllers.delete(id);
      }
      const rec = this.jobs.get(id);
      if (rec) {
        const backend = this.config.jobRunner.backends.get(rec.backendId);
        if (backend) {
          await this.adapters[rec.kind]?.cancel?.(backend, rec).catch(() => {});
        }
        if (rec.state === "queued" || rec.state === "running") {
          rec.state = "cancelled";
          rec.updatedAt = new Date().toISOString();
        }
      }
      cancelled++;
    }
    const totalJobs = this.jobs.size;
    if (totalJobs > 0 || fs.existsSync(this.historyFile)) {
      this.persistHistory();
    }
    this.jobs.clear();
    this.audit.log({
      tool: "job_force_cleanup",
      ok: true,
      actor,
      sessionId,
      details: { cancelled, clearedJobs: totalJobs },
    });
    return { cancelled, clearedJobs: totalJobs };
  }
}
