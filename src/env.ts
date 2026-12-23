import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface LoadDotEnvOptions {
  /** Explicit .env file path. Overrides default search order. */
  envPath?: string;
  /** Target environment object (defaults to process.env). */
  targetEnv?: NodeJS.ProcessEnv;
  /** Base directory for default .env lookup (defaults to process.cwd()). */
  cwd?: string;
}

export interface LoadDotEnvResult {
  loaded: boolean;
  path: string | null;
  appliedKeys: string[];
  skippedKeys: string[];
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";

  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }

  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    return inner.replace(/\\(["\\])/g, "$1");
  }

  // Strip unquoted inline comment preceded by whitespace (e.g. `foo=bar # comment`)
  const commentIdx = trimmed.search(/\s+#/);
  if (commentIdx >= 0) {
    return trimmed.slice(0, commentIdx).trimEnd();
  }
  return trimmed;
}

/**
 * Parse a .env file content into key/value pairs.
 * Supports UTF-8 BOM, CRLF/LF, `#` comments, `export KEY=VAL`, and single/double quotes.
 */
export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const normalized = content.startsWith("\uFEFF") ? content.slice(1) : content;

  for (const rawLine of normalized.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const line = trimmed.startsWith("export ") ? trimmed.slice(7).trimStart() : trimmed;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!KEY_RE.test(key)) continue;

    const rawVal = line.slice(eqIdx + 1);
    result[key] = parseValue(rawVal);
  }

  return result;
}

function resolveDefaultEnvPaths(cwd: string): string[] {
  const candidates: string[] = [];
  const cwdEnv = path.resolve(cwd, ".env");
  candidates.push(cwdEnv);

  const packageRootEnv = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    ".env",
  );
  if (packageRootEnv.toLowerCase() !== cwdEnv.toLowerCase()) {
    candidates.push(packageRootEnv);
  }
  return candidates;
}

/**
 * Load variables from a .env file if it exists, without overwriting
 * any environment variable that is already defined in targetEnv.
 */
export function loadDotEnv(options: LoadDotEnvOptions = {}): LoadDotEnvResult {
  const targetEnv = options.targetEnv ?? process.env;
  const explicitPath = options.envPath?.trim() || targetEnv.MCP_ENV_FILE?.trim();

  let resolvedPath: string | null = null;
  if (explicitPath) {
    const candidate = path.resolve(options.cwd ?? process.cwd(), explicitPath);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      resolvedPath = candidate;
    }
  } else {
    for (const candidate of resolveDefaultEnvPaths(options.cwd ?? process.cwd())) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        resolvedPath = candidate;
        break;
      }
    }
  }

  if (!resolvedPath) {
    return { loaded: false, path: null, appliedKeys: [], skippedKeys: [] };
  }

  const content = fs.readFileSync(resolvedPath, "utf8");
  const parsed = parseDotEnv(content);
  const appliedKeys: string[] = [];
  const skippedKeys: string[] = [];

  for (const [key, value] of Object.entries(parsed)) {
    if (targetEnv[key] !== undefined) {
      skippedKeys.push(key);
      continue;
    }
    targetEnv[key] = value;
    appliedKeys.push(key);
  }

  return {
    loaded: true,
    path: resolvedPath,
    appliedKeys,
    skippedKeys,
  };
}
