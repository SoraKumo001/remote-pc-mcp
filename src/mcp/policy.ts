import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { resolveJobRetentionConfig, type AppConfig } from "../config.js";
import type { ComputerDriver } from "../computer/driver.js";
import type { JobRunner } from "../jobs/runner.js";
import type { AuditLogger } from "../safety/audit.js";
import type { KillSwitch } from "../safety/killSwitch.js";
import type { DesktopCommanderBridge } from "./desktopBridge.js";

export type JobRunnerPolicySource = Pick<JobRunner, "listPolicies"> &
  Partial<Pick<JobRunner, "getRetentionStatus">>;

export interface BuildServerPolicyDeps {
  config: AppConfig;
  driver: ComputerDriver | null;
  killSwitch: KillSwitch;
  desktopBridge: DesktopCommanderBridge | null;
  jobRunner?: JobRunnerPolicySource | null;
  scopes: Iterable<string>;
}

export interface RegisterPolicyToolDeps extends BuildServerPolicyDeps {
  audit: AuditLogger;
  actor?: string;
  sessionId?: string;
}

export function buildServerPolicy(deps: BuildServerPolicyDeps) {
  const scopeList = [...deps.scopes];
  const jobBackends = deps.jobRunner
    ? deps.jobRunner.listPolicies()
    : [...deps.config.jobRunner.backends.values()].map((b) => ({
        id: b.id,
        kind: b.kind,
        enabled: b.enabled,
        readOnly: b.readOnly,
        allowedHosts: [...b.allowedHosts],
        workflowDirsCount: b.workflowDirs.length,
        outputRootsCount: b.outputRoots.length,
        inputRootsCount: b.inputRoots?.length ?? 0,
        authConfigured: Boolean(b.authToken),
        ...(b.artifactTtlHours !== undefined ? { artifactTtlHours: b.artifactTtlHours } : {}),
      }));
  const jobRetention = deps.jobRunner?.getRetentionStatus
    ? deps.jobRunner.getRetentionStatus()
    : {
        ...resolveJobRetentionConfig(deps.config.jobRunner.retention),
        timerActive: false,
        lastSweep: null,
      };

  return {
    platform: process.platform,
    readOnly: deps.config.computerUseReadOnly,
    killSwitch: deps.killSwitch.check(),
    features: {
      computerUse: Boolean(deps.config.enableComputerUse && deps.driver),
      devTools: deps.config.enableDevTools,
      desktopCommander: Boolean(deps.config.enableDesktopCommander && deps.desktopBridge),
      imageProcessing: Boolean(deps.driver?.processImageFile),
      screenChangeWatch: Boolean(deps.driver?.sampleScreenGrid),
      jobRunner: Boolean(deps.config.jobRunner.enableJobs && deps.jobRunner),
    },
    scopes: scopeList,
    allowedApps: [...deps.config.computerUseAllowedApps.keys()],
    allowOpenUrl: deps.config.computerUseAllowOpenUrl,
    allowedUrlSchemes: [...deps.config.computerUseAllowedUrlSchemes],
    allowedUrlHosts: [...deps.config.computerUseAllowedUrlHosts],
    blockedHotkeys: [...deps.config.computerUseBlockedHotkeys],
    allowWindows: [...deps.config.computerUseAllowWindows],
    denyWindows: [...deps.config.computerUseDenyWindows],
    guardCapture: deps.config.computerUseGuardCapture,
    desktopCommanderDenyTools: [...deps.config.desktopCommanderDenyTools],
    jobRunner: {
      enabled: deps.config.jobRunner.enableJobs,
      readOnly: deps.config.jobRunner.jobsReadOnly,
      maxConcurrentJobs: deps.config.jobRunner.maxConcurrentJobs,
      maxArtifactBytes: deps.config.jobRunner.maxArtifactBytes,
      allowedArtifactExts: [...deps.config.jobRunner.allowedArtifactExts],
      auditPayload: deps.config.jobRunner.auditPayload,
      retention: jobRetention,
      backends: jobBackends,
    },
    captureDefaults: {
      maxWidth: deps.config.computerUseMaxWidth,
      format: deps.config.computerUseDefaultFormat,
      jpegQuality: deps.config.computerUseJpegQuality,
    },
  };
}

export function registerPolicyTool(server: McpServer, deps: RegisterPolicyToolDeps): void {
  const scopeSet = new Set(deps.scopes);

  server.tool(
    "server_policy",
    "Inspect active Remote PC MCP capabilities, safety policy, allowlists (apps, URL hosts/schemes, window guards), and defaults without revealing secrets.",
    {},
    async () => {
      if (!scopeSet.has("mcp:read") && !scopeSet.has("mcp:write")) {
        const msg = "Insufficient scope: requires mcp:read";
        deps.audit.log({
          tool: "server_policy",
          ok: false,
          actor: deps.actor,
          sessionId: deps.sessionId,
          details: {},
          error: msg,
        });
        return {
          content: [{ type: "text" as const, text: `Error: ${msg}` }],
          isError: true,
        };
      }
      const policy = buildServerPolicy({
        config: deps.config,
        driver: deps.driver,
        killSwitch: deps.killSwitch,
        desktopBridge: deps.desktopBridge,
        jobRunner: deps.jobRunner,
        scopes: scopeSet,
      });
      deps.audit.log({
        tool: "server_policy",
        ok: true,
        actor: deps.actor,
        sessionId: deps.sessionId,
        details: {},
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(policy, null, 2) }],
      };
    },
  );
}
