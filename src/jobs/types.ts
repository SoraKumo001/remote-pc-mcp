import type { JobBackendConfig } from "../config.js";

export type JobState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface JobArtifact {
  name: string;
  path: string;
  sizeBytes: number;
  mimeType?: string;
}

export interface JobSubmitInput {
  backendId: string;
  workflowPath?: string;
  prompt?: string;
  seed?: number;
  paramsJson?: string;
  args?: string[];
  outputDir?: string;
  inputImage?: string;
  inputImages?: Record<string, string>;
}

export type WorkflowFormat = "comfy_api" | "comfy_ui" | "json" | "invalid";

export interface WorkflowEntry {
  backendId: string;
  name: string;
  relativePath: string;
  path: string;
  sizeBytes: number;
  format: WorkflowFormat;
}

export interface JobListOptions {
  backendId?: string;
  state?: JobState;
  limit?: number;
}

export interface JobRecord {
  jobId: string;
  backendId: string;
  kind: JobBackendConfig["kind"];
  state: JobState;
  externalId?: string;
  createdAt: string;
  updatedAt: string;
  progress?: number;
  outputDir: string;
  artifacts: JobArtifact[];
  error?: string;
  stdoutTail?: string;
}

export interface BackendStatus {
  id: string;
  kind: JobBackendConfig["kind"];
  enabled: boolean;
  readOnly: boolean;
  reachable: boolean;
  queueRunning?: number;
  queuePending?: number;
  error?: string;
}

export interface JobArtifactPolicy {
  allowedExts: Set<string>;
  maxArtifactBytes: number;
}

export type JobSweepTrigger = "timer" | "startup" | "admin" | "mcp";

export interface JobSweepOptions {
  dryRun?: boolean;
  ttlHours?: number;
  sweepOrphans?: boolean;
  backendId?: string;
  keepLatest?: number;
  trigger?: JobSweepTrigger;
  nowMs?: number;
  actor?: string;
  sessionId?: string;
  bypassSafetyChecks?: boolean;
}

export interface JobSweepResult {
  ts: string;
  trigger: JobSweepTrigger;
  dryRun: boolean;
  skippedReason?: string;
  removedJobs: number;
  deletedArtifactDirs: number;
  deletedOrphanDirs: number;
  skippedDirs: number;
  freedBytes: number;
  candidateJobIds?: string[];
  candidateDirs?: string[];
}

export interface JobRetentionStatus {
  artifactTtlHours: number;
  cleanupIntervalMinutes: number;
  cleanupOnStartup: boolean;
  sweepOrphans: boolean;
  orphanPrefix: string;
  keepLatest: number;
  timerActive: boolean;
  lastSweep: JobSweepResult | null;
}

export interface JobCleanupOptions {
  olderThanHours?: number;
  dryRun?: boolean;
  nowMs?: number;
}

export interface JobAdapter {
  readonly kind: JobBackendConfig["kind"];
  checkStatus(backend: JobBackendConfig, signal: AbortSignal): Promise<Omit<BackendStatus, "id" | "kind" | "enabled" | "readOnly">>;
  submit(
    backend: JobBackendConfig,
    input: JobSubmitInput,
    resolvedWorkflowPath: string | undefined,
    resolvedOutputDir: string,
    signal: AbortSignal,
    artifactPolicy?: JobArtifactPolicy,
  ): Promise<{
    externalId: string;
    done?: boolean;
    failed?: boolean;
    error?: string;
    artifacts?: JobArtifact[];
    stdoutTail?: string;
  }>;
  pollAndFetch(
    backend: JobBackendConfig,
    record: JobRecord,
    allowedExts: Set<string>,
    maxArtifactBytes: number,
    signal: AbortSignal,
  ): Promise<{
    done: boolean;
    failed?: boolean;
    error?: string;
    progress?: number;
    artifacts: JobArtifact[];
    stdoutTail?: string;
  }>;
  cancel?(backend: JobBackendConfig, record: JobRecord): Promise<void>;
}
