import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import type { AuditLogger } from "../safety/audit.js";
import type { KillSwitch } from "../safety/killSwitch.js";

export interface DevToolsDeps {
  config: AppConfig;
  killSwitch: KillSwitch;
  audit: AuditLogger;
  actor?: string;
  sessionId?: string;
  scopes?: string[];
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

const MIME_BY_EXT: Record<string, string> = {
  ...IMAGE_MIME_BY_EXT,
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".txt": "text/plain",
  ".zip": "application/zip",
};

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true,
  };
}

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function assertSafeDeleteTarget(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  if (normalizePathForCompare(resolved) === normalizePathForCompare(parsed.root)) {
    throw new Error(`Refusing to delete filesystem root: ${resolved}`);
  }
  const home = os.homedir();
  if (home && normalizePathForCompare(resolved) === normalizePathForCompare(home)) {
    throw new Error(`Refusing to delete user home directory: ${resolved}`);
  }
  return resolved;
}

function applyLineEnding(text: string, lineEnding: "preserve" | "lf" | "crlf"): string {
  if (lineEnding === "preserve") return text;
  const lf = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return lineEnding === "crlf" ? lf.replace(/\n/g, "\r\n") : lf;
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } catch {
      // ignore
    }
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // ignore
  }
}

interface SpawnCaptureResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

function runProcessCapture(opts: {
  file: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdinText?: string;
  timeoutMs: number;
  maxOutputBytes: number;
}): Promise<SpawnCaptureResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(opts.file, opts.args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, opts.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= opts.maxOutputBytes) {
        truncated = true;
        return;
      }
      const remaining = opts.maxOutputBytes - stdoutBytes;
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        truncated = true;
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= opts.maxOutputBytes) {
        truncated = true;
        return;
      }
      const remaining = opts.maxOutputBytes - stderrBytes;
      if (chunk.length > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
        truncated = true;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code,
        signal,
        timedOut,
        durationMs: Date.now() - started,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        truncated,
      });
    });

    if (opts.stdinText !== undefined) {
      child.stdin.end(opts.stdinText, "utf8");
    } else {
      child.stdin.end();
    }
  });
}

function resolveShellCommand(
  shell: "powershell" | "cmd" | "bash" | "sh",
  command: string,
): { file: string; args: string[] } {
  switch (shell) {
    case "powershell":
      return {
        file: process.platform === "win32" ? "powershell.exe" : "pwsh",
        args: ["-NoProfile", "-NonInteractive", "-Command", command],
      };
    case "cmd":
      return {
        file: process.env.ComSpec || "cmd.exe",
        args: ["/d", "/s", "/c", command],
      };
    case "bash":
      return {
        file: "bash",
        args: ["-lc", command],
      };
    case "sh":
      return {
        file: "sh",
        args: ["-c", command],
      };
  }
}

function decodeBase64Payload(raw: string): Buffer {
  const trimmed = raw.trim();
  const dataUriMatch = /^data:[^;]+;base64,(.+)$/s.exec(trimmed);
  const payload = (dataUriMatch?.[1] ?? trimmed).replace(/\s+/g, "");
  if (payload.length === 0) {
    return Buffer.alloc(0);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload) || payload.length % 4 === 1) {
    throw new Error("Invalid base64 payload");
  }
  return Buffer.from(payload, "base64");
}

export function registerDevTools(server: McpServer, deps: DevToolsDeps): void {
  const { config, killSwitch, audit, actor, sessionId } = deps;
  const scopeSet = new Set(deps.scopes ?? config.scopes);
  const hasScope = (required: string): boolean => scopeSet.has(required);

  const runRead = async <T>(
    tool: string,
    details: Record<string, unknown>,
    fn: () => Promise<T>,
  ) => {
    if (!hasScope("mcp:read") && !hasScope("mcp:write")) {
      const msg = "Insufficient scope: requires mcp:read";
      audit.log({ tool, ok: false, actor, sessionId, details, error: msg });
      return errorResult(msg);
    }
    try {
      const result = await fn();
      audit.log({ tool, ok: true, actor, sessionId, details });
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      audit.log({ tool, ok: false, actor, sessionId, details, error: msg });
      return errorResult(msg);
    }
  };

  const runWrite = async <T>(
    tool: string,
    details: Record<string, unknown>,
    fn: () => Promise<T>,
  ) => {
    if (!hasScope("mcp:write")) {
      const msg = "Insufficient scope: requires mcp:write";
      audit.log({ tool, ok: false, actor, sessionId, details, error: msg });
      return errorResult(msg);
    }
    if (config.computerUseReadOnly) {
      const msg = "Dev tools are disabled in read-only mode (COMPUTER_USE_READ_ONLY=true)";
      audit.log({ tool, ok: false, actor, sessionId, details, error: msg });
      return errorResult(msg);
    }
    try {
      killSwitch.assertAllowed();
      const result = await fn();
      audit.log({ tool, ok: true, actor, sessionId, details });
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      audit.log({ tool, ok: false, actor, sessionId, details, error: msg });
      return errorResult(msg);
    }
  };

  server.tool(
    "exec_command",
    "Run a one-shot shell command with explicit working directory (cwd), optional env overrides, timeout, and structured stdout/stderr/exitCode output.",
    {
      command: z.string().min(1).describe("Command line to execute."),
      cwd: z.string().optional().describe("Working directory for the command."),
      shell: z
        .enum(["powershell", "cmd", "bash", "sh"])
        .default(process.platform === "win32" ? "powershell" : "sh")
        .describe("Shell to run the command in."),
      env: z
        .record(z.string(), z.string())
        .optional()
        .describe("Additional environment variables merged into the process environment."),
      timeoutMs: z
        .number()
        .int()
        .min(100)
        .max(300000)
        .default(60000)
        .describe("Command timeout in milliseconds (100..300000)."),
      maxOutputBytes: z
        .number()
        .int()
        .min(1024)
        .max(2 * 1024 * 1024)
        .default(256 * 1024)
        .describe("Maximum captured bytes per stream (stdout/stderr)."),
    },
    async ({ command, cwd, shell, env, timeoutMs, maxOutputBytes }) =>
      runWrite(
        "exec_command",
        {
          shell,
          cwd: cwd ?? null,
          commandLength: command.length,
          timeoutMs,
        },
        async () => {
          const resolvedCwd = cwd ? path.resolve(cwd) : process.cwd();
          if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
            throw new Error(`Working directory does not exist: ${resolvedCwd}`);
          }
          const { file, args } = resolveShellCommand(shell, command);
          const res = await runProcessCapture({
            file,
            args,
            cwd: resolvedCwd,
            env,
            timeoutMs,
            maxOutputBytes,
          });
          return jsonResult({
            ...res,
            cwd: resolvedCwd,
            shell,
          });
        },
      ),
  );

  server.tool(
    "file_write_text",
    "Write or overwrite a text file with explicit encoding (utf8, utf8-bom, utf16le) and line ending normalization (preserve, lf, crlf).",
    {
      path: z.string().min(1).describe("Destination file path."),
      content: z.string().describe("Full text content to write."),
      encoding: z
        .enum(["utf8", "utf8-bom", "utf16le"])
        .default("utf8")
        .describe("Output text encoding."),
      lineEnding: z
        .enum(["preserve", "lf", "crlf"])
        .default("preserve")
        .describe("Line ending style to apply before writing."),
      createDirs: z
        .boolean()
        .default(true)
        .describe("Create parent directories automatically if they do not exist."),
    },
    async ({ path: targetPath, content, encoding, lineEnding, createDirs }) =>
      runWrite(
        "file_write_text",
        { path: targetPath, encoding, lineEnding, contentLength: content.length },
        async () => {
          const resolved = path.resolve(targetPath);
          if (createDirs) {
            await fsp.mkdir(path.dirname(resolved), { recursive: true });
          }
          const normalized = applyLineEnding(content, lineEnding);
          let buf: Buffer;
          if (encoding === "utf8-bom") {
            buf = Buffer.concat([
              Buffer.from([0xef, 0xbb, 0xbf]),
              Buffer.from(normalized, "utf8"),
            ]);
          } else if (encoding === "utf16le") {
            buf = Buffer.concat([
              Buffer.from([0xff, 0xfe]),
              Buffer.from(normalized, "utf16le"),
            ]);
          } else {
            buf = Buffer.from(normalized, "utf8");
          }
          await fsp.writeFile(resolved, buf);
          return jsonResult({
            ok: true,
            path: resolved,
            bytes: buf.length,
            encoding,
            lineEnding,
          });
        },
      ),
  );

  server.tool(
    "file_multi_edit",
    "Atomically apply multiple search-and-replace edits to a single text file. Validates all edits before writing and preserves UTF-8 BOM and CRLF/LF.",
    {
      path: z.string().min(1).describe("Target text file path."),
      edits: z
        .array(
          z.object({
            oldText: z.string().min(1).describe("Exact text to find."),
            newText: z.string().describe("Replacement text."),
            replaceAll: z
              .boolean()
              .default(false)
              .describe("Replace all occurrences instead of requiring a single match."),
          }),
        )
        .min(1)
        .max(50)
        .describe("Ordered list of edits to apply."),
      dryRun: z
        .boolean()
        .default(false)
        .describe("Validate edits without modifying the file on disk."),
    },
    async ({ path: targetPath, edits, dryRun }) =>
      runWrite(
        "file_multi_edit",
        { path: targetPath, editCount: edits.length, dryRun },
        async () => {
          const resolved = path.resolve(targetPath);
          const rawBuf = await fsp.readFile(resolved);
          const hasBom =
            rawBuf.length >= 3 &&
            rawBuf[0] === 0xef &&
            rawBuf[1] === 0xbb &&
            rawBuf[2] === 0xbf;
          let text = (hasBom ? rawBuf.subarray(3) : rawBuf).toString("utf8");
          const fileUsesCrlf = text.includes("\r\n");

          let totalReplacements = 0;
          for (let i = 0; i < edits.length; i++) {
            const edit = edits[i];
            if (!edit) continue;
            let targetOld = edit.oldText;
            let targetNew = edit.newText;

            if (!text.includes(targetOld) && fileUsesCrlf && !targetOld.includes("\r\n")) {
              const crlfOld = targetOld.replace(/\n/g, "\r\n");
              if (text.includes(crlfOld)) {
                targetOld = crlfOld;
                targetNew = targetNew.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
              }
            }

            if (!text.includes(targetOld)) {
              throw new Error(`Edit #${i + 1}: oldText not found in ${resolved}`);
            }

            if (edit.replaceAll) {
              const parts = text.split(targetOld);
              totalReplacements += parts.length - 1;
              text = parts.join(targetNew);
            } else {
              const first = text.indexOf(targetOld);
              const second = text.indexOf(targetOld, first + targetOld.length);
              if (second !== -1) {
                throw new Error(
                  `Edit #${i + 1}: oldText matched multiple times in ${resolved}; set replaceAll=true or provide more surrounding context`,
                );
              }
              text =
                text.slice(0, first) +
                targetNew +
                text.slice(first + targetOld.length);
              totalReplacements += 1;
            }
          }

          if (!dryRun) {
            const outBuf = hasBom
              ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")])
              : Buffer.from(text, "utf8");
            await fsp.writeFile(resolved, outBuf);
          }

          return jsonResult({
            ok: true,
            path: resolved,
            appliedCount: edits.length,
            totalReplacements,
            dryRun,
          });
        },
      ),
  );

  server.tool(
    "file_apply_patch",
    "Validate and apply a unified diff patch (git apply) atomically across one or more files in a target directory.",
    {
      patch: z.string().min(1).describe("Unified diff patch content."),
      cwd: z.string().min(1).describe("Base directory for relative paths in the patch."),
      checkOnly: z
        .boolean()
        .default(false)
        .describe("Run 'git apply --check' only without modifying files."),
      strip: z
        .number()
        .int()
        .min(0)
        .max(5)
        .default(1)
        .describe("Number of leading path components to strip (-p<N>, default 1)."),
    },
    async ({ patch, cwd, checkOnly, strip }) =>
      runWrite(
        "file_apply_patch",
        { cwd, checkOnly, strip, patchLength: patch.length },
        async () => {
          const resolvedCwd = path.resolve(cwd);
          if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
            throw new Error(`Directory does not exist: ${resolvedCwd}`);
          }
          const normalizedPatch = patch.endsWith("\n") ? patch : `${patch}\n`;

          const gitEnv: Record<string, string> = {
            GIT_CEILING_DIRECTORIES: path.dirname(resolvedCwd),
          };
          const checkRes = await runProcessCapture({
            file: "git",
            args: ["apply", "--check", `-p${strip}`, "--whitespace=nowarn", "-"],
            cwd: resolvedCwd,
            env: gitEnv,
            stdinText: normalizedPatch,
            timeoutMs: 30000,
            maxOutputBytes: 64 * 1024,
          });
          if (checkRes.exitCode !== 0) {
            throw new Error(
              `Patch check failed (exit ${checkRes.exitCode}): ${(checkRes.stderr || checkRes.stdout).trim()}`,
            );
          }
          if (checkOnly) {
            return jsonResult({
              ok: true,
              cwd: resolvedCwd,
              checkOnly: true,
              stdout: checkRes.stdout,
              stderr: checkRes.stderr,
            });
          }

          const applyRes = await runProcessCapture({
            file: "git",
            args: ["apply", `-p${strip}`, "--whitespace=nowarn", "-"],
            cwd: resolvedCwd,
            env: gitEnv,
            stdinText: normalizedPatch,
            timeoutMs: 30000,
            maxOutputBytes: 64 * 1024,
          });
          if (applyRes.exitCode !== 0) {
            throw new Error(
              `Patch apply failed (exit ${applyRes.exitCode}): ${(applyRes.stderr || applyRes.stdout).trim()}`,
            );
          }
          return jsonResult({
            ok: true,
            cwd: resolvedCwd,
            checkOnly: false,
            stdout: applyRes.stdout,
            stderr: applyRes.stderr,
          });
        },
      ),
  );

  server.tool(
    "file_delete",
    "Delete a file or directory safely (blocks filesystem roots and user home directory).",
    {
      path: z.string().min(1).describe("File or directory path to delete."),
      recursive: z
        .boolean()
        .default(false)
        .describe("Required to delete non-empty directories."),
      force: z
        .boolean()
        .default(false)
        .describe("When true, succeed if the path does not exist."),
    },
    async ({ path: targetPath, recursive, force }) =>
      runWrite("file_delete", { path: targetPath, recursive, force }, async () => {
        const resolved = assertSafeDeleteTarget(targetPath);
        const existed = fs.existsSync(resolved);
        if (!existed) {
          if (force) {
            return jsonResult({ ok: true, path: resolved, deleted: false, existed: false });
          }
          throw new Error(`Path does not exist: ${resolved}`);
        }
        await fsp.rm(resolved, { recursive, force });
        return jsonResult({ ok: true, path: resolved, deleted: true, existed: true });
      }),
  );

  server.tool(
    "file_read_binary",
    "Read a binary or image file from disk. For image files (PNG/JPEG/WebP/GIF/BMP) with asImage=true, returns an MCP image block plus metadata; otherwise returns base64 JSON.",
    {
      path: z.string().min(1).describe("Path to the file to read."),
      asImage: z
        .boolean()
        .default(true)
        .describe("When true and the file is a supported image, return an MCP image content block."),
      maxBytes: z
        .number()
        .int()
        .min(1)
        .max(20 * 1024 * 1024)
        .default(10 * 1024 * 1024)
        .describe("Maximum file size in bytes (default 10MB, max 20MB)."),
    },
    async ({ path: targetPath, asImage, maxBytes }) =>
      runRead("file_read_binary", { path: targetPath, asImage, maxBytes }, async () => {
        const resolved = path.resolve(targetPath);
        const stat = await fsp.stat(resolved);
        if (!stat.isFile()) {
          throw new Error(`Path is not a file: ${resolved}`);
        }
        if (stat.size > maxBytes) {
          throw new Error(`File size (${stat.size} bytes) exceeds maxBytes (${maxBytes})`);
        }
        const buf = await fsp.readFile(resolved);
        const ext = path.extname(resolved).toLowerCase();
        const imageMime = IMAGE_MIME_BY_EXT[ext];
        const mimeType = MIME_BY_EXT[ext] ?? "application/octet-stream";
        const base64 = buf.toString("base64");

        if (asImage && imageMime) {
          return {
            content: [
              { type: "image" as const, data: base64, mimeType: imageMime },
              {
                type: "text" as const,
                text: JSON.stringify(
                  { path: resolved, sizeBytes: buf.length, mimeType: imageMime },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        return jsonResult({
          path: resolved,
          sizeBytes: buf.length,
          mimeType,
          dataBase64: base64,
        });
      }),
  );

  server.tool(
    "file_write_binary",
    "Write binary or image data (base64 or data URI) directly to a local file path.",
    {
      path: z.string().min(1).describe("Destination file path."),
      dataBase64: z
        .string()
        .describe("Base64-encoded binary data or data:<mime>;base64,... URI."),
      createDirs: z
        .boolean()
        .default(true)
        .describe("Create parent directories automatically if they do not exist."),
      overwrite: z
        .boolean()
        .default(true)
        .describe("When false, fail if the destination file already exists."),
    },
    async ({ path: targetPath, dataBase64, createDirs, overwrite }) =>
      runWrite(
        "file_write_binary",
        { path: targetPath, createDirs, overwrite, base64Length: dataBase64.length },
        async () => {
          const resolved = path.resolve(targetPath);
          if (!overwrite && fs.existsSync(resolved)) {
            throw new Error(`Destination file already exists: ${resolved}`);
          }
          const buf = decodeBase64Payload(dataBase64);
          if (createDirs) {
            await fsp.mkdir(path.dirname(resolved), { recursive: true });
          }
          await fsp.writeFile(resolved, buf);
          return jsonResult({
            ok: true,
            path: resolved,
            sizeBytes: buf.length,
          });
        },
      ),
  );
}
