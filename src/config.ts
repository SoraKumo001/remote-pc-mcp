import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type JobBackendKind = "comfyui" | "cli" | "http";

export interface JobRetentionConfig {
  artifactTtlHours: number;
  cleanupIntervalMinutes: number;
  cleanupOnStartup: boolean;
  sweepOrphans: boolean;
  orphanPrefix: string;
  keepLatest: number;
}

export const DEFAULT_JOB_RETENTION: JobRetentionConfig = {
  artifactTtlHours: 0,
  cleanupIntervalMinutes: 60,
  cleanupOnStartup: false,
  sweepOrphans: false,
  orphanPrefix: "job_",
  keepLatest: 0,
};

export function resolveJobRetentionConfig(retention?: Partial<JobRetentionConfig>): JobRetentionConfig {
  const rawPrefix = retention?.orphanPrefix?.trim();
  return {
    artifactTtlHours:
      typeof retention?.artifactTtlHours === "number" && Number.isFinite(retention.artifactTtlHours)
        ? Math.max(0, retention.artifactTtlHours)
        : DEFAULT_JOB_RETENTION.artifactTtlHours,
    cleanupIntervalMinutes:
      typeof retention?.cleanupIntervalMinutes === "number" &&
      Number.isFinite(retention.cleanupIntervalMinutes)
        ? Math.max(5, Math.trunc(retention.cleanupIntervalMinutes))
        : DEFAULT_JOB_RETENTION.cleanupIntervalMinutes,
    cleanupOnStartup: retention?.cleanupOnStartup ?? DEFAULT_JOB_RETENTION.cleanupOnStartup,
    sweepOrphans: retention?.sweepOrphans ?? DEFAULT_JOB_RETENTION.sweepOrphans,
    orphanPrefix: rawPrefix || DEFAULT_JOB_RETENTION.orphanPrefix,
    keepLatest:
      typeof retention?.keepLatest === "number" && Number.isFinite(retention.keepLatest)
        ? Math.max(0, Math.trunc(retention.keepLatest))
        : DEFAULT_JOB_RETENTION.keepLatest,
  };
}

export interface JobBackendConfig {
  id: string;
  kind: JobBackendKind;
  enabled: boolean;
  baseUrl?: string;
  command?: string;
  fixedArgsPrefix: string[];
  allowedHosts: Set<string>;
  allowedSchemes: Set<string>;
  workflowDirs: string[];
  outputRoots: string[];
  inputRoots?: string[];
  authHeader?: string;
  authToken?: string;
  timeoutMs: number;
  readOnly: boolean;
  artifactTtlHours?: number;
}

export interface JobRunnerConfig {
  enableJobs: boolean;
  jobsReadOnly: boolean;
  maxConcurrentJobs: number;
  maxArtifactBytes: number;
  allowedArtifactExts: Set<string>;
  auditPayload: boolean;
  retention?: JobRetentionConfig;
  backends: Map<string, JobBackendConfig>;
}

export interface AppConfig {
  listenHost: string;
  listenPort: number;
  publicHost: string;
  publicBase: string;
  resourceUrl: string;
  scopes: string[];
  confDir: string;
  masterBearerFile: string;
  ownerCodeFile: string;
  cookieSecretFile: string;
  storeFile: string;

  // OAuth lifetimes & policy
  accessTtl: number;
  refreshTtl: number;
  refreshRotate: boolean;
  codeTtl: number;
  csrfTtl: number;
  ownerCookieName: string;
  ownerCookieTtl: number;
  trustedRedirectHosts: Set<string>;

  // Rate limits & request bounds
  authFailWindow: number;
  authFailMax: number;
  authFailDelayMs: number;
  dcrWindow: number;
  dcrMaxPerWindow: number;
  dcrMaxClients: number;
  maxBodyBytes: number;
  maxRedirectUris: number;
  maxRedirectUriLen: number;

  // Feature flags
  enableComputerUse: boolean;
  computerUseReadOnly: boolean;
  enableDevTools: boolean;
  enableDesktopCommander: boolean;
  desktopCommanderCmd: string;
  desktopCommanderArgs: string[];
  desktopCommanderDenyTools: Set<string>;

  // Computer Use options
  computerUseMaxWidth: number;
  computerUseDefaultFormat: "jpeg" | "png";
  computerUseJpegQuality: number;
  computerUseFailsafe: boolean;
  computerUseBlockedHotkeys: Set<string>;
  computerUseAuditLog: boolean;
  computerUseAuditTypeText: boolean;
  computerUseDenyWindows: string[];
  computerUseAllowWindows: string[];
  computerUseGuardCapture: boolean;
  computerUseAllowedApps: Map<string, string>;
  computerUseAllowOpenUrl: boolean;
  computerUseAllowedUrlSchemes: Set<string>;
  computerUseAllowedUrlHosts: Set<string>;

  // Generic job runner (ComfyUI / CLI / HTTP adapters)
  jobRunner: JobRunnerConfig;
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function envFloat(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return fallback;
}

export function loadConfig(): AppConfig {
  const listenHost = process.env.MCP_PROXY_HOST?.trim() || "127.0.0.1";
  const listenPort = envInt("MCP_PROXY_PORT", 8020);
  const publicHost = process.env.MCP_PUBLIC_HOST?.trim() || "mcp.example.com";
  const publicBase = `https://${publicHost}`;
  const resourceUrl = `${publicBase}/mcp`;
  const confDir = expandHome(
    process.env.MCP_PROXY_CONF?.trim() || "~/.config/remote-pc-mcp",
  );

  const trustedRaw =
    process.env.MCP_TRUSTED_REDIRECT_HOSTS ??
    "oauth-redirect.googleusercontent.com,gemini.google.com";
  const trustedRedirectHosts = new Set(
    trustedRaw
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );

  const blockedRaw =
    process.env.COMPUTER_USE_BLOCKED_HOTKEYS ?? "ctrl+alt+delete,win+r";
  const computerUseBlockedHotkeys = new Set(
    blockedRaw
      .split(",")
      .map((k) => normalizeHotkeyString(k))
      .filter(Boolean),
  );

  const formatRaw = (
    process.env.COMPUTER_USE_DEFAULT_FORMAT ?? "jpeg"
  ).toLowerCase();
  const computerUseDefaultFormat: "jpeg" | "png" =
    formatRaw === "png" ? "png" : "jpeg";

  const dcArgsRaw =
    process.env.DESKTOP_COMMANDER_ARGS ?? "-y,@wonderwhy-er/desktop-commander";

  const parseLowerList = (raw?: string): string[] =>
    (raw ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

  const computerUseAllowedApps = new Map<string, string>();
  for (const entry of (process.env.COMPUTER_USE_ALLOWED_APPS ?? "").split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      const alias = trimmed.slice(0, eq).trim().toLowerCase();
      const target = trimmed.slice(eq + 1).trim();
      if (alias && target) computerUseAllowedApps.set(alias, target);
    } else {
      computerUseAllowedApps.set(trimmed.toLowerCase(), trimmed);
    }
  }

  const computerUseAllowedUrlSchemes = new Set(
    parseLowerList(process.env.COMPUTER_USE_ALLOWED_URL_SCHEMES ?? "https,http"),
  );
  const computerUseAllowedUrlHosts = new Set(
    parseLowerList(process.env.COMPUTER_USE_ALLOWED_URL_HOSTS),
  );
  const desktopCommanderDenyTools = new Set(
    parseLowerList(process.env.DESKTOP_COMMANDER_DENY_TOOLS),
  );

  const parsePathList = (raw?: string): string[] =>
    (raw ?? "")
      .split(",")
      .map((p) => expandHome(p.trim()))
      .filter(Boolean)
      .map((p) => path.resolve(p));

  const parseJobBackendKind = (raw?: string): JobBackendKind | null => {
    const v = raw?.trim().toLowerCase();
    if (v === "comfyui" || v === "cli" || v === "http") return v;
    return null;
  };

  const normalizeEnvId = (id: string): string =>
    id.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");

  const jobBackendIds = (process.env.JOB_BACKENDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const jobBackends = new Map<string, JobBackendConfig>();
  const defaultJobOutputRoot = path.join(confDir, "jobs");

  for (const rawId of jobBackendIds) {
    const id = rawId.toLowerCase();
    const envKey = normalizeEnvId(rawId);
    const kind = parseJobBackendKind(process.env[`JOB_BACKEND_${envKey}_KIND`]);
    if (!kind) continue;

    const enabled = envBool(`JOB_BACKEND_${envKey}_ENABLED`, true);
    const readOnly = envBool(`JOB_BACKEND_${envKey}_READ_ONLY`, false);
    const baseUrl = process.env[`JOB_BACKEND_${envKey}_URL`]?.trim() || undefined;
    const commandRaw = process.env[`JOB_BACKEND_${envKey}_CMD`]?.trim();
    const command = commandRaw ? expandHome(commandRaw) : undefined;
    const fixedArgsPrefix = (process.env[`JOB_BACKEND_${envKey}_ARGS_PREFIX`] ?? "")
      .split(",")
      .map((a) => a.trim())
      .filter(Boolean);

    const hostsRaw = process.env[`JOB_BACKEND_${envKey}_ALLOWED_HOSTS`];
    const allowedHosts = new Set(
      hostsRaw && hostsRaw.trim().length > 0
        ? parseLowerList(hostsRaw)
        : ["127.0.0.1", "localhost"],
    );
    const allowedSchemes = new Set(
      parseLowerList(process.env[`JOB_BACKEND_${envKey}_ALLOWED_SCHEMES`] ?? "http,https"),
    );

    const workflowDirs = parsePathList(process.env[`JOB_BACKEND_${envKey}_WORKFLOW_DIRS`]);
    const outputRootsRaw = parsePathList(process.env[`JOB_BACKEND_${envKey}_OUTPUT_ROOTS`]);
    const outputRoots = outputRootsRaw.length > 0 ? outputRootsRaw : [defaultJobOutputRoot];
    const inputRoots = parsePathList(process.env[`JOB_BACKEND_${envKey}_INPUT_ROOTS`]);
    const authHeaderRaw = process.env[`JOB_BACKEND_${envKey}_AUTH_HEADER`]?.trim();
    const authHeader =
      authHeaderRaw && /^[A-Za-z0-9-]+$/.test(authHeaderRaw) ? authHeaderRaw : undefined;
    let authToken = process.env[`JOB_BACKEND_${envKey}_AUTH_TOKEN`]?.trim() || undefined;
    if (!authToken) {
      const authTokenFileRaw = process.env[`JOB_BACKEND_${envKey}_AUTH_TOKEN_FILE`]?.trim();
      if (authTokenFileRaw) {
        try {
          const resolvedFile = path.resolve(expandHome(authTokenFileRaw));
          if (fs.existsSync(resolvedFile)) {
            const loaded = fs.readFileSync(resolvedFile, "utf8").trim();
            if (loaded) authToken = loaded;
          }
        } catch {
          // ignore unreadable token file
        }
      }
    }
    const timeoutMs = Math.max(1000, envInt(`JOB_BACKEND_${envKey}_TIMEOUT_MS`, 180_000));
    const backendTtlRaw = process.env[`JOB_BACKEND_${envKey}_ARTIFACT_TTL_HOURS`];
    let artifactTtlHours: number | undefined;
    if (backendTtlRaw !== undefined && backendTtlRaw.trim() !== "") {
      const parsedTtl = Number.parseFloat(backendTtlRaw);
      if (Number.isFinite(parsedTtl)) {
        artifactTtlHours = Math.max(0, parsedTtl);
      }
    }

    jobBackends.set(id, {
      id,
      kind,
      enabled,
      baseUrl,
      command,
      fixedArgsPrefix,
      allowedHosts,
      allowedSchemes,
      workflowDirs,
      outputRoots,
      inputRoots,
      authHeader,
      authToken,
      timeoutMs,
      readOnly,
      ...(artifactTtlHours !== undefined ? { artifactTtlHours } : {}),
    });
  }

  const allowedArtifactExts = new Set(
    (
      process.env.JOB_RUNNER_ARTIFACT_EXTS ??
      ".png,.jpg,.jpeg,.webp,.json,.html"
    )
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean)
      .map((e) => (e.startsWith(".") ? e : `.${e}`)),
  );

  const retention = resolveJobRetentionConfig({
    artifactTtlHours: envFloat("JOB_RUNNER_ARTIFACT_TTL_HOURS", 0),
    cleanupIntervalMinutes: envInt("JOB_RUNNER_CLEANUP_INTERVAL_MINUTES", 60),
    cleanupOnStartup: envBool("JOB_RUNNER_CLEANUP_ON_STARTUP", false),
    sweepOrphans: envBool("JOB_RUNNER_CLEANUP_SWEEP_ORPHANS", false),
    orphanPrefix: process.env.JOB_RUNNER_CLEANUP_ORPHAN_PREFIX,
    keepLatest: envInt("JOB_RUNNER_CLEANUP_KEEP_LATEST", 0),
  });

  const jobRunner: JobRunnerConfig = {
    enableJobs: envBool("ENABLE_JOB_RUNNER", jobBackends.size > 0),
    jobsReadOnly: envBool("JOB_RUNNER_READ_ONLY", false),
    maxConcurrentJobs: Math.min(16, Math.max(1, envInt("JOB_RUNNER_MAX_CONCURRENT", 2))),
    maxArtifactBytes: Math.max(1024, envInt("JOB_RUNNER_MAX_ARTIFACT_BYTES", 64 * 1024 * 1024)),
    allowedArtifactExts,
    auditPayload: envBool("JOB_RUNNER_AUDIT_PAYLOAD", false),
    retention,
    backends: jobBackends,
  };

  return {
    listenHost,
    listenPort,
    publicHost,
    publicBase,
    resourceUrl,
    scopes: ["mcp:read", "mcp:write"],
    confDir,
    masterBearerFile: path.join(confDir, "master_bearer"),
    ownerCodeFile: path.join(confDir, "owner_code"),
    cookieSecretFile: path.join(confDir, "cookie_secret"),
    storeFile: path.join(confDir, "store.json"),

    accessTtl: envInt("MCP_ACCESS_TTL", 30 * 86400),
    refreshTtl: envInt("MCP_REFRESH_TTL", 0),
    refreshRotate: envBool("MCP_REFRESH_ROTATE", false),
    codeTtl: 600,
    csrfTtl: 900,
    ownerCookieName: "mcp_owner",
    ownerCookieTtl: envInt("MCP_OWNER_COOKIE_TTL", 30 * 86400),
    trustedRedirectHosts,

    authFailWindow: envInt("MCP_AUTH_FAIL_WINDOW", 300),
    authFailMax: envInt("MCP_AUTH_FAIL_MAX", 5),
    authFailDelayMs: Math.max(0, Math.round(envFloat("MCP_AUTH_FAIL_DELAY", 0) * 1000)),
    dcrWindow: envInt("MCP_DCR_WINDOW", 3600),
    dcrMaxPerWindow: envInt("MCP_DCR_MAX_PER_WINDOW", 30),
    dcrMaxClients: envInt("MCP_DCR_MAX_CLIENTS", 200),
    maxBodyBytes: envInt("MCP_MAX_BODY_BYTES", 16 * 1024 * 1024),
    maxRedirectUris: 10,
    maxRedirectUriLen: 2048,

    enableComputerUse: envBool("ENABLE_COMPUTER_USE", true),
    computerUseReadOnly: envBool("COMPUTER_USE_READ_ONLY", false),
    enableDevTools: envBool("ENABLE_DEV_TOOLS", true),
    enableDesktopCommander: envBool("ENABLE_DESKTOP_COMMANDER", true),
    desktopCommanderCmd: process.env.DESKTOP_COMMANDER_CMD?.trim() || "npx",
    desktopCommanderArgs: dcArgsRaw
      .split(",")
      .map((a) => a.trim())
      .filter(Boolean),
    desktopCommanderDenyTools,

    computerUseMaxWidth: envInt("COMPUTER_USE_MAX_WIDTH", 1280),
    computerUseDefaultFormat,
    computerUseJpegQuality: Math.min(
      100,
      Math.max(10, envInt("COMPUTER_USE_JPEG_QUALITY", 75)),
    ),
    computerUseFailsafe: envBool("COMPUTER_USE_FAILSAFE", true),
    computerUseBlockedHotkeys,
    computerUseAuditLog: envBool("COMPUTER_USE_AUDIT_LOG", true),
    computerUseAuditTypeText: envBool("COMPUTER_USE_AUDIT_TYPE_TEXT", false),
    computerUseDenyWindows: parseLowerList(process.env.COMPUTER_USE_DENY_WINDOWS),
    computerUseAllowWindows: parseLowerList(process.env.COMPUTER_USE_ALLOW_WINDOWS),
    computerUseGuardCapture: envBool("COMPUTER_USE_GUARD_CAPTURE", false),
    computerUseAllowedApps,
    computerUseAllowOpenUrl: envBool("COMPUTER_USE_ALLOW_OPEN_URL", false),
    computerUseAllowedUrlSchemes,
    computerUseAllowedUrlHosts,
    jobRunner,
  };
}

export function normalizeHotkeyString(input: string): string {
  const aliases: Record<string, string> = {
    control: "ctrl",
    ctrl: "ctrl",
    alt: "alt",
    option: "alt",
    shift: "shift",
    win: "win",
    meta: "win",
    super: "win",
    cmd: "win",
    del: "delete",
    delete: "delete",
    esc: "escape",
    escape: "escape",
    return: "enter",
    enter: "enter",
  };
  const parts = input
    .toLowerCase()
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => aliases[p] ?? p)
    .map((p) => p.replace(/^f0+([1-9]\d*)$/, "f$1"));
  const modOrder = ["ctrl", "alt", "shift", "win"];
  const mods = modOrder.filter((m) => parts.includes(m));
  const rest = [...new Set(parts.filter((p) => !modOrder.includes(p)))].sort();
  return [...mods, ...rest].join("+");
}
