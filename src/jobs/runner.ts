import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig, JobBackendConfig } from "../config.js";
import type { AuditLogger } from "../safety/audit.js";
import type { KillSwitch } from "../safety/killSwitch.js";
import { LocalCliJobAdapter } from "./adapters/cli.js";
import { ComfyUiJobAdapter } from "./adapters/comfyui.js";
import { HttpJobAdapter } from "./adapters/http.js";
import type { BackendStatus, JobAdapter, JobRecord, JobSubmitInput } from "./types.js";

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
  private readonly adapters: Record<string, JobAdapter>;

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
    }));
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
    if (this.config.jobRunner.auditPayload) {
      return {
        backendId: input.backendId,
        workflowPath: input.workflowPath,
        prompt: input.prompt,
        seed: input.seed,
        args: input.args,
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

    const ac = new AbortController();
    this.controllers.set(jobId, ac);
    const timer = setTimeout(() => ac.abort(), backend.timeoutMs);

    try {
      const adapter = this.getAdapter(backend);
      const res = await adapter.submit(backend, input, resolvedWorkflowPath, resolvedOutputDir, ac.signal);
      record.externalId = res.externalId;
      record.stdoutTail = res.stdoutTail;
      record.updatedAt = new Date().toISOString();
      if (res.artifacts && res.artifacts.length > 0) {
        record.artifacts = res.artifacts;
        record.state = "succeeded";
        record.progress = 100;
      }
      this.audit.log({
        tool: "job_submit",
        ok: true,
        actor,
        sessionId,
        details: { jobId, ...this.summarizePayload(input) },
      });
      return record;
    } catch (err) {
      record.state = ac.signal.aborted ? "cancelled" : "failed";
      record.error = err instanceof Error ? err.message : String(err);
      record.updatedAt = new Date().toISOString();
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
    timeoutMs = 60_000,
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
        record.progress = st.progress ?? record.progress;
        record.artifacts = st.artifacts;
        record.updatedAt = new Date().toISOString();
        if (st.done) {
          record.state = st.failed ? "failed" : "succeeded";
          record.error = st.error;
          break;
        }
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

  async cleanup(jobId?: string, cancelRunning = true, actor?: string, sessionId?: string) {
    this.killSwitch.assertAllowed();
    if (this.config.jobRunner.jobsReadOnly) {
      throw new Error("Job runner is in read-only mode.");
    }
    if (jobId) {
      const ac = this.controllers.get(jobId);
      if (cancelRunning && ac) ac.abort();
      const rec = this.jobs.get(jobId);
      if (rec && (rec.state === "queued" || rec.state === "running")) {
        rec.state = "cancelled";
        rec.updatedAt = new Date().toISOString();
      }
      this.jobs.delete(jobId);
      this.audit.log({ tool: "job_cleanup", ok: true, actor, sessionId, details: { jobId, cancelRunning } });
      return { removed: rec ? 1 : 0 };
    }

    let cancelled = 0;
    if (cancelRunning) {
      for (const [id, ac] of this.controllers.entries()) {
        ac.abort();
        cancelled++;
        this.controllers.delete(id);
      }
    }
    const finishedIds = [...this.jobs.entries()]
      .filter(([, r]) => r.state !== "queued" && r.state !== "running")
      .map(([id]) => id);
    for (const id of finishedIds) this.jobs.delete(id);
    this.audit.log({
      tool: "job_cleanup",
      ok: true,
      actor,
      sessionId,
      details: { cancelled, removedFinished: finishedIds.length },
    });
    return { cancelled, removedFinished: finishedIds.length };
  }

  async forceCleanup(actor = "system", sessionId = "shutdown") {
    let cancelled = 0;
    for (const [id, ac] of this.controllers.entries()) {
      ac.abort();
      cancelled++;
      this.controllers.delete(id);
    }
    const totalJobs = this.jobs.size;
    for (const rec of this.jobs.values()) {
      if (rec.state === "queued" || rec.state === "running") {
        rec.state = "cancelled";
        rec.updatedAt = new Date().toISOString();
      }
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
