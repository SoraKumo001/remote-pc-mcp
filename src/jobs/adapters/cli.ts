import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { JobBackendConfig } from "../../config.js";
import type { JobAdapter, JobArtifact, JobRecord, JobSubmitInput } from "../types.js";

function collectArtifacts(dir: string, allowedExts: Set<string>, maxArtifactBytes: number): JobArtifact[] {
  if (!fs.existsSync(dir)) return [];
  const out: JobArtifact[] = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile() || st.size > maxArtifactBytes) continue;
      const ext = path.extname(name).toLowerCase();
      if (!allowedExts.has(ext)) continue;
      out.push({ name, path: full, sizeBytes: st.size });
    } catch {
      // ignore unreadable entry
    }
  }
  return out;
}

export class LocalCliJobAdapter implements JobAdapter {
  readonly kind = "cli" as const;
  private readonly results = new Map<string, { ok: boolean; error?: string; stdoutTail?: string }>();

  async checkStatus(backend: JobBackendConfig) {
    if (!backend.command) {
      return { reachable: false, error: "Missing command" };
    }
    const exists = fs.existsSync(backend.command);
    return { reachable: exists, error: exists ? undefined : `Command not found: ${backend.command}` };
  }

  async submit(
    backend: JobBackendConfig,
    input: JobSubmitInput,
    _resolvedWorkflowPath: string | undefined,
    resolvedOutputDir: string,
    signal: AbortSignal,
  ) {
    if (!backend.command) throw new Error("CLI backend missing command");
    fs.mkdirSync(resolvedOutputDir, { recursive: true });

    const userArgs = input.args ?? [];
    for (const arg of userArgs) {
      if (arg.includes("..") || arg.includes("\0")) {
        throw new Error(`Disallowed CLI argument: ${arg}`);
      }
    }
    const finalArgs = [...backend.fixedArgsPrefix, ...userArgs];
    const externalId = `cli_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    await new Promise<void>((resolve, reject) => {
      execFile(
        backend.command!,
        finalArgs,
        {
          timeout: backend.timeoutMs,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
          signal,
        },
        (err, stdout, stderr) => {
          const tail = `${stdout ?? ""}\n${stderr ?? ""}`.trim().slice(-1500);
          if (err) {
            this.results.set(externalId, { ok: false, error: err.message, stdoutTail: tail });
            reject(err);
          } else {
            this.results.set(externalId, { ok: true, stdoutTail: tail });
            resolve();
          }
        },
      );
    }).catch(() => {
      // Captured in this.results and surfaced in pollAndFetch
    });

    const res = this.results.get(externalId);
    return { externalId, stdoutTail: res?.stdoutTail };
  }

  async pollAndFetch(
    _backend: JobBackendConfig,
    record: JobRecord,
    allowedExts: Set<string>,
    maxArtifactBytes: number,
  ) {
    const artifacts = collectArtifacts(record.outputDir, allowedExts, maxArtifactBytes);
    const res = record.externalId ? this.results.get(record.externalId) : undefined;
    if (!res) {
      return { done: true, failed: record.state === "failed", error: record.error, progress: 100, artifacts };
    }
    return {
      done: true,
      failed: !res.ok,
      error: res.error,
      progress: 100,
      artifacts,
    };
  }
}
