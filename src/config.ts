import os from "node:os";
import path from "node:path";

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
    .map((p) => aliases[p] ?? p);
  const modOrder = ["ctrl", "alt", "shift", "win"];
  const mods = modOrder.filter((m) => parts.includes(m));
  const rest = parts.filter((p) => !modOrder.includes(p)).sort();
  return [...mods, ...rest].join("+");
}
