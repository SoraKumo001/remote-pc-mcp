import fs from "node:fs";
import path from "node:path";

export interface AuditEntry {
  ts: string;
  tool: string;
  ok: boolean;
  details: Record<string, unknown>;
  error?: string;
}

export class AuditLogger {
  private readonly logFile: string;

  constructor(
    confDir: string,
    private readonly enabled: boolean,
    private readonly logTypeText: boolean,
  ) {
    this.logFile = path.join(confDir, "audit.jsonl");
  }

  log(entry: Omit<AuditEntry, "ts">): void {
    if (!this.enabled) return;
    const sanitizedDetails: Record<string, unknown> = { ...entry.details };
    if (
      entry.tool === "keyboard_type" &&
      !this.logTypeText &&
      typeof sanitizedDetails.text === "string"
    ) {
      sanitizedDetails.text = `<redacted length=${sanitizedDetails.text.length}>`;
    }
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      ...entry,
      details: sanitizedDetails,
    });
    try {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
      fs.appendFileSync(this.logFile, `${line}\n`, "utf8");
    } catch {
      // Never break tool execution due to audit log write failure
    }
  }
}
