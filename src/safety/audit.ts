import fs from "node:fs";
import path from "node:path";

export interface AuditEntry {
  ts: string;
  tool: string;
  ok: boolean;
  actor?: string;
  sessionId?: string;
  details: Record<string, unknown>;
  error?: string;
}

const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;
const SENSITIVE_KEY_RE = /^(password|passwd|secret|token|authorization|api_?key|owner_code|headers|bearer|workflow_secret)$/i;

export class AuditLogger {
  private readonly logFile: string;
  private readonly maxBytes: number;

  constructor(
    confDir: string,
    private readonly enabled: boolean,
    private readonly logTypeText: boolean,
    maxBytes = DEFAULT_MAX_LOG_BYTES,
  ) {
    this.logFile = path.join(confDir, "audit.jsonl");
    this.maxBytes = maxBytes;
  }

  private rotateIfNeeded(): void {
    try {
      const stat = fs.statSync(this.logFile);
      if (stat.size >= this.maxBytes) {
        const backup = `${this.logFile}.1`;
        try {
          if (fs.existsSync(backup)) fs.unlinkSync(backup);
        } catch {
          // ignore
        }
        fs.renameSync(this.logFile, backup);
      }
    } catch {
      // file does not exist or cannot stat
    }
  }

  private sanitize(tool: string, details: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(details)) {
      if (
        ((tool === "keyboard_type" && k === "text") ||
          (tool === "ui_set_value" && k === "value")) &&
        !this.logTypeText &&
        typeof v === "string"
      ) {
        out[k] = `<redacted length=${v.length}>`;
      } else if (SENSITIVE_KEY_RE.test(k) && typeof v === "string") {
        out[k] = `<redacted length=${v.length}>`;
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  log(entry: Omit<AuditEntry, "ts">): void {
    if (!this.enabled) return;
    const sanitizedDetails = this.sanitize(entry.tool, entry.details);
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      ...entry,
      details: sanitizedDetails,
    });
    try {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
      this.rotateIfNeeded();
      fs.appendFileSync(this.logFile, `${line}\n`, "utf8");
    } catch {
      // Never break tool execution due to audit log write failure
    }
  }

  readRecent(limit = 50): AuditEntry[] {
    const cap = Math.max(1, Math.min(500, limit));
    try {
      if (!fs.existsSync(this.logFile)) return [];
      const raw = fs.readFileSync(this.logFile, "utf8");
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
      const slice = lines.slice(-cap);
      const out: AuditEntry[] = [];
      for (const l of slice) {
        try {
          out.push(JSON.parse(l) as AuditEntry);
        } catch {
          // ignore malformed line
        }
      }
      return out.reverse();
    } catch {
      return [];
    }
  }
}
