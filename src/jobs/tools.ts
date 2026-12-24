import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import type { AuditLogger } from "../safety/audit.js";
import type { KillSwitch } from "../safety/killSwitch.js";
import type { JobRunner } from "./runner.js";

export interface JobToolsDeps {
  config: AppConfig;
  jobRunner: JobRunner;
  killSwitch: KillSwitch;
  audit: AuditLogger;
  actor?: string;
  sessionId?: string;
  scopes?: string[];
}

function okText(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function errText(message: string) {
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true,
  };
}

export function registerJobTools(server: McpServer, deps: JobToolsDeps): void {
  const scopeSet = new Set(deps.scopes ?? deps.config.scopes);

  server.tool(
    "job_policy",
    "Inspect configured generic job backends and safety limits without exposing secrets.",
    {},
    async () => {
      if (!scopeSet.has("mcp:read") && !scopeSet.has("mcp:write")) {
        return errText("Insufficient scope: requires mcp:read");
      }
      return okText({
        enabled: deps.config.jobRunner.enableJobs,
        readOnly: deps.config.jobRunner.jobsReadOnly,
        maxConcurrentJobs: deps.config.jobRunner.maxConcurrentJobs,
        maxArtifactBytes: deps.config.jobRunner.maxArtifactBytes,
        allowedArtifactExts: [...deps.config.jobRunner.allowedArtifactExts],
        auditPayload: deps.config.jobRunner.auditPayload,
        retention: deps.jobRunner.getRetentionStatus(),
        backends: deps.jobRunner.listPolicies(),
      });
    },
  );

  server.tool(
    "job_status",
    "Check status of configured job backends, inspect a tracked jobId, or list tracked jobs (set includeJobs=true or state).",
    {
      backendId: z.string().optional().describe("Optional backend ID filter."),
      jobId: z.string().optional().describe("Optional tracked job ID."),
      includeJobs: z
        .boolean()
        .default(false)
        .describe("When true (or when state is specified), include tracked job records in the response."),
      state: z
        .enum(["queued", "running", "succeeded", "failed", "cancelled"])
        .optional()
        .describe("Optional job state filter (automatically includes tracked jobs)."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .default(50)
        .describe("Maximum number of tracked jobs to return (newest first)."),
    },
    async ({ backendId, jobId, includeJobs, state, limit }) => {
      if (!scopeSet.has("mcp:read") && !scopeSet.has("mcp:write")) {
        return errText("Insufficient scope: requires mcp:read");
      }
      try {
        if (jobId) {
          const rec = deps.jobRunner.getJob(jobId);
          if (!rec) return errText(`Unknown jobId: ${jobId}`);
          return okText(rec);
        }
        const statuses = await deps.jobRunner.checkAllStatuses(backendId);
        if (includeJobs || state !== undefined) {
          const listed = deps.jobRunner.listJobs({ backendId, state, limit });
          return okText({
            backends: statuses,
            activeCount: listed.activeCount,
            totalCount: listed.totalCount,
            jobs: listed.jobs,
          });
        }
        return okText({ backends: statuses });
      } catch (err) {
        return errText(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.tool(
    "job_workflows",
    "List available workflow JSON files inside allowed workflowDirs, including ComfyUI API vs UI format detection.",
    {
      backendId: z.string().optional().describe("Optional backend ID filter (e.g. 'comfy_local')."),
      apiOnly: z
        .boolean()
        .default(false)
        .describe("When true, return only ComfyUI API-format workflows ready for job_submit."),
      maxResults: z
        .number()
        .int()
        .min(1)
        .max(500)
        .default(100)
        .describe("Maximum number of workflow files to return."),
    },
    async ({ backendId, apiOnly, maxResults }) => {
      if (!scopeSet.has("mcp:read") && !scopeSet.has("mcp:write")) {
        return errText("Insufficient scope: requires mcp:read");
      }
      try {
        const workflows = deps.jobRunner.listWorkflows({ backendId, apiOnly, maxResults });
        return okText({ count: workflows.length, workflows });
      } catch (err) {
        return errText(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.tool(
    "job_submit",
    "Submit a job to an allowed generic backend (comfyui, cli, or http).",
    {
      backendId: z.string().describe("Configured backend ID."),
      workflowPath: z.string().optional().describe("Workflow JSON path inside allowed workflowDirs."),
      prompt: z.string().optional().describe("Optional prompt override for workflow adapters."),
      seed: z.number().int().optional().describe("Optional seed override."),
      paramsJson: z.string().optional().describe("Optional JSON object string for per-node input patches."),
      args: z.array(z.string()).max(32).optional().describe("CLI arguments appended after fixedArgsPrefix."),
      outputDir: z.string().optional().describe("Output directory inside allowed outputRoots."),
      inputImage: z
        .string()
        .optional()
        .describe("Optional local image path (inside inputRoots/outputRoots) to upload to ComfyUI /upload/image and bind to the workflow's LoadImage node."),
      inputImages: z
        .record(z.string(), z.string())
        .optional()
        .describe("Optional map of ComfyUI nodeId -> local image path (inside inputRoots/outputRoots) to upload via /upload/image and bind to each node's image input."),
    },
    async ({ backendId, workflowPath, prompt, seed, paramsJson, args, outputDir, inputImage, inputImages }) => {
      if (!scopeSet.has("mcp:write")) {
        return errText("Insufficient scope: job_submit requires mcp:write");
      }
      try {
        const record = await deps.jobRunner.submit(
          { backendId, workflowPath, prompt, seed, paramsJson, args, outputDir, inputImage, inputImages },
          deps.actor,
          deps.sessionId,
        );
        return okText(record);
      } catch (err) {
        return errText(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.tool(
    "job_wait_fetch",
    "Poll a submitted job until completion and fetch allowed artifacts. If still running when timeoutMs elapses, returns the current running status so callers can poll again without hitting client request timeouts.",
    {
      jobId: z.string().describe("Tracked job ID returned by job_submit."),
      timeoutMs: z
        .number()
        .int()
        .min(1000)
        .max(600000)
        .default(45000)
        .describe("Max wait duration per call in ms (default 45000 to stay below common 60s MCP client timeouts; call again if still running)."),
      pollIntervalMs: z.number().int().min(250).max(15000).default(1000).describe("Polling interval in ms."),
    },
    async ({ jobId, timeoutMs, pollIntervalMs }) => {
      if (!scopeSet.has("mcp:write")) {
        return errText("Insufficient scope: job_wait_fetch requires mcp:write");
      }
      try {
        const record = await deps.jobRunner.waitAndFetch(
          jobId,
          timeoutMs,
          pollIntervalMs,
          deps.actor,
          deps.sessionId,
        );
        return okText(record);
      } catch (err) {
        return errText(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.tool(
    "job_cleanup",
    "Cancel running jobs and/or remove finished job records, optionally deleting removed jobs' artifact directories inside allowed outputRoots (supports olderThanHours filtering and dryRun preview).",
    {
      jobId: z.string().optional().describe("Optional specific job ID to clean up."),
      cancelRunning: z.boolean().default(true).describe("Abort active jobs before removal (ignored when olderThanHours is set without jobId)."),
      deleteArtifacts: z
        .boolean()
        .default(false)
        .describe(
          "When true, recursively delete each removed job's outputDir if it is strictly inside the backend's allowed outputRoots and not shared with remaining tracked jobs (never deletes an outputRoot itself).",
        ),
      olderThanHours: z
        .number()
        .min(0)
        .optional()
        .describe(
          "Optional age filter in hours (when jobId is omitted): target only finished jobs updated at or before this many hours ago; running/queued jobs are untouched.",
        ),
      dryRun: z
        .boolean()
        .default(false)
        .describe(
          "When true, preview matching jobs and artifact directories without cancelling jobs or deleting any records/files.",
        ),
    },
    async ({ jobId, cancelRunning, deleteArtifacts, olderThanHours, dryRun }) => {
      if (!scopeSet.has("mcp:write")) {
        return errText("Insufficient scope: job_cleanup requires mcp:write");
      }
      try {
        const res = await deps.jobRunner.cleanup(
          jobId,
          cancelRunning,
          deps.actor,
          deps.sessionId,
          deleteArtifacts,
          olderThanHours !== undefined || dryRun ? { olderThanHours, dryRun } : undefined,
        );
        return okText(res);
      } catch (err) {
        return errText(err instanceof Error ? err.message : String(err));
      }
    },
  );
}
