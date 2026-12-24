import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { JobBackendConfig } from "../../config.js";
import type { JobAdapter, JobArtifact, JobRecord, JobSubmitInput } from "../types.js";

interface CliJobState {
  child?: ChildProcess;
  pid?: number;
  timer?: NodeJS.Timeout;
  done: boolean;
  ok: boolean;
  cancelled: boolean;
  error?: string;
  outputTail: string;
}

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

async function killProcessTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 3000 }, () => {
        resolve();
      });
    });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore already exited process
    }
  }
}

export class LocalCliJobAdapter implements JobAdapter {
  readonly kind = "cli" as const;
  private readonly jobs = new Map<string, CliJobState>();

  private pruneFinished(): void {
    if (this.jobs.size <= 200) return;
    for (const [id, st] of this.jobs.entries()) {
      if (st.done) {
        this.jobs.delete(id);
        if (this.jobs.size <= 200) break;
      }
    }
  }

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

    const child = spawn(backend.command, finalArgs, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    const state: CliJobState = {
      child,
      pid: child.pid,
      done: false,
      ok: false,
      cancelled: false,
      outputTail: "",
    };
    this.jobs.set(externalId, state);
    this.pruneFinished();

    const appendOutput = (chunk: string) => {
      state.outputTail = (state.outputTail + chunk).slice(-4096);
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", appendOutput);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", appendOutput);

    state.timer = setTimeout(() => {
      if (state.done) return;
      state.done = true;
      state.ok = false;
      state.error = `CLI job timed out after ${backend.timeoutMs}ms`;
      const pid = state.pid ?? state.child?.pid;
      state.pid = undefined;
      state.child = undefined;
      if (pid) {
        void killProcessTree(pid);
      }
    }, backend.timeoutMs);

    child.on("close", (code, sig) => {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
      state.pid = undefined;
      state.child = undefined;
      if (!state.done) {
        state.done = true;
        if (code === 0 && !sig) {
          state.ok = true;
        } else {
          state.ok = false;
          state.error = sig
            ? `CLI process terminated by signal ${sig}`
            : `CLI process exited with code ${code ?? "unknown"}`;
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const cleanupListeners = () => {
        child.off("spawn", onSpawn);
        child.off("error", onStartupError);
        signal.removeEventListener("abort", onAbort);
      };

      const onSpawn = () => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        state.pid = child.pid;
        resolve();
      };

      const onStartupError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = undefined;
        }
        state.done = true;
        state.ok = false;
        state.error = err.message;
        state.pid = undefined;
        state.child = undefined;
        reject(err);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = undefined;
        }
        state.cancelled = true;
        state.done = true;
        state.ok = false;
        state.error = "Cancelled";
        const pid = state.pid ?? child.pid;
        state.pid = undefined;
        state.child = undefined;
        // Keep an error listener attached so late ENOENT/EACCES after abort cannot crash the process.
        child.on("error", () => {});
        if (pid) {
          void killProcessTree(pid);
        } else {
          // If spawn completes after abort, immediately terminate the child process tree.
          child.once("spawn", () => {
            if (child.pid) {
              void killProcessTree(child.pid);
            } else {
              try {
                child.kill();
              } catch {
                // ignore
              }
            }
          });
          try {
            child.kill();
          } catch {
            // ignore
          }
        }
        reject(new Error("CLI job cancelled during startup"));
      };

      if (signal.aborted) {
        onAbort();
        return;
      }

      child.once("spawn", onSpawn);
      child.once("error", onStartupError);
      signal.addEventListener("abort", onAbort, { once: true });
    });

    // Guard against runtime errors emitted after spawn
    child.on("error", (err) => {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
      state.pid = undefined;
      state.child = undefined;
      if (!state.done) {
        state.done = true;
        state.ok = false;
        state.error = err.message;
      }
    });

    return { externalId };
  }

  async pollAndFetch(
    _backend: JobBackendConfig,
    record: JobRecord,
    allowedExts: Set<string>,
    maxArtifactBytes: number,
  ) {
    const state = record.externalId ? this.jobs.get(record.externalId) : undefined;
    if (!state) {
      const artifacts = collectArtifacts(record.outputDir, allowedExts, maxArtifactBytes);
      return { done: true, failed: record.state === "failed", error: record.error, progress: 100, artifacts };
    }

    const trimmedTail = state.outputTail.trim().slice(-1500);
    const stdoutTail = trimmedTail.length > 0 ? trimmedTail : undefined;

    if (!state.done) {
      return {
        done: false,
        progress: 50,
        artifacts: [],
        stdoutTail,
      };
    }

    const artifacts = collectArtifacts(record.outputDir, allowedExts, maxArtifactBytes);
    return {
      done: true,
      failed: !state.ok,
      error: state.error,
      progress: 100,
      artifacts,
      stdoutTail,
    };
  }

  async cancel(_backend: JobBackendConfig, record: JobRecord): Promise<void> {
    if (!record.externalId) return;
    const state = this.jobs.get(record.externalId);
    if (!state) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (!state.done) {
      state.cancelled = true;
      state.done = true;
      state.ok = false;
      state.error = "Cancelled";
    }
    const pid = state.pid ?? state.child?.pid;
    state.pid = undefined;
    state.child = undefined;
    if (!pid) return;
    await killProcessTree(pid);
  }
}
