import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type {
  CaptureOptions,
  CaptureResult,
  ClipboardImageResult,
  ComputerDriver,
  MouseClickOptions,
  MouseDragOptions,
  MouseScrollOptions,
  ProcessImageFileOptions,
  ProcessImageFileResult,
  ScreenGridOptions,
  ScreenGridResult,
  ScreenInfo,
  ScreenOcrOptions,
  ScreenOcrResult,
  UiClickOptions,
  UiElementInfo,
  UiSetValueOptions,
  UiTreeOptions,
  UiTreeResult,
  WindowInfo,
  WindowManageOptions,
  WindowManageResult,
} from "../../driver.js";

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function resolveHelperExe(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, "win-helper.exe"),
    path.resolve(here, "../../../../dist/computer/drivers/windows/win-helper.exe"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(
    `Windows helper executable not found. Run 'npm run build:helper' (or 'npm run build'). Searched: ${candidates.join(", ")}`,
  );
}

export class WindowsComputerDriver implements ComputerDriver {
  readonly name = "windows-win32-ps";

  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private startPromise: Promise<void> | null = null;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((err: Error) => void) | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();

  async init(): Promise<void> {
    if (process.platform !== "win32") {
      throw new Error("WindowsComputerDriver is only supported on Windows");
    }
    await this.ensureStarted();
  }

  private ensureStarted(): Promise<void> {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.startPromise ?? Promise.resolve();
    }
    this.startPromise = new Promise<void>((resolve, reject) => {
      const exePath = resolveHelperExe();
      const child = spawn(exePath, [], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      this.child = child;
      this.readyResolve = resolve;
      this.readyReject = reject;

      const stderrChunks: string[] = [];
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (stderrChunks.length < 20) stderrChunks.push(chunk);
      });

      const rl = readline.createInterface({ input: child.stdout });
      this.rl = rl;

      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.ready === true && this.readyResolve) {
          const r = this.readyResolve;
          this.readyResolve = null;
          this.readyReject = null;
          r();
          return;
        }
        const id = typeof msg.id === "number" ? msg.id : null;
        if (id === null) return;
        const call = this.pending.get(id);
        if (!call) return;
        this.pending.delete(id);
        clearTimeout(call.timer);
        if (msg.ok === true) {
          call.resolve(msg.result);
        } else {
          call.reject(new Error(String(msg.error ?? "helper error")));
        }
      });

      const onFail = (err: Error) => {
        if (this.child !== child) return;
        if (this.readyReject) {
          const rej = this.readyReject;
          this.readyResolve = null;
          this.readyReject = null;
          rej(err);
        }
        for (const [id, call] of this.pending.entries()) {
          clearTimeout(call.timer);
          call.reject(err);
          this.pending.delete(id);
        }
        this.child = null;
        this.rl?.close();
        this.rl = null;
        this.startPromise = null;
      };

      child.stdin.on("error", () => {
        // Ignore EPIPE when helper exits mid-write.
      });
      child.on("error", (err) => onFail(err));
      child.on("exit", (code) => {
        const detail = stderrChunks.join("").trim();
        onFail(
          new Error(
            `Windows helper exited (code=${code})${detail ? `: ${detail.slice(0, 400)}` : ""}`,
          ),
        );
      });
    });

    return this.startPromise;
  }

  private async call<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<T> {
    await this.ensureStarted();
    if (!this.child || this.child.exitCode !== null) {
      throw new Error("Windows helper process is not running");
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // Kill hung helper so subsequent calls cleanly restart it.
        try {
          this.child?.kill();
        } catch {
          // ignore
        }
        reject(new Error(`Windows helper timeout after ${timeoutMs}ms (${method})`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      this.child!.stdin.write(`${payload}\n`, "utf8");
    });
  }

  async dispose(): Promise<void> {
    const child = this.child;
    if (!child) return;
    try {
      child.stdin.write(`${JSON.stringify({ id: this.nextId++, method: "exit", params: {} })}\n`);
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        resolve();
      }, 1000);
      child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    this.child = null;
    this.rl?.close();
    this.rl = null;
    this.startPromise = null;
  }

  async getScreenInfo(): Promise<ScreenInfo> {
    return this.call<ScreenInfo>("screen_info");
  }

  async captureScreen(opts: CaptureOptions): Promise<CaptureResult> {
    return this.call<CaptureResult>(
      "capture",
      {
        hwnd: opts.hwnd,
        activeWindowOnly: opts.activeWindowOnly,
        monitorIndex: opts.monitorIndex,
        region: opts.region,
        maxWidth: opts.maxWidth,
        format: opts.format,
        jpegQuality: opts.jpegQuality,
        overlayMarks: opts.overlayMarks,
        focusDocument: opts.focusDocument,
        maxMarks: opts.maxMarks,
      },
      25000,
    );
  }

  async moveMouse(x: number, y: number): Promise<void> {
    await this.call("move", { x, y });
  }

  async clickMouse(opts: MouseClickOptions): Promise<void> {
    await this.call("click", {
      x: opts.x,
      y: opts.y,
      button: opts.button,
      clicks: opts.clicks,
      ...(opts.modifiers && opts.modifiers.length > 0 ? { modifiers: opts.modifiers } : {}),
    });
  }

  async dragMouse(opts: MouseDragOptions): Promise<void> {
    await this.call("drag", {
      fromX: opts.fromX,
      fromY: opts.fromY,
      toX: opts.toX,
      toY: opts.toY,
      button: opts.button,
      steps: opts.steps ?? 12,
      ...(opts.modifiers && opts.modifiers.length > 0 ? { modifiers: opts.modifiers } : {}),
    });
  }

  async scrollMouse(opts: MouseScrollOptions): Promise<void> {
    await this.call("scroll", {
      x: opts.x,
      y: opts.y,
      deltaX: opts.deltaX,
      deltaY: opts.deltaY,
      ...(opts.modifiers && opts.modifiers.length > 0 ? { modifiers: opts.modifiers } : {}),
    });
  }

  async typeText(text: string): Promise<void> {
    await this.call("type", { text }, 30000);
  }

  async pressHotkey(keys: string[]): Promise<void> {
    await this.call("hotkey", { keys });
  }

  async listWindows(): Promise<WindowInfo[]> {
    const res = await this.call<{ windows: WindowInfo[] }>("list_windows");
    return res.windows ?? [];
  }

  async focusWindow(target: { hwnd?: string; titleContains?: string }): Promise<WindowInfo> {
    return this.call<WindowInfo>("focus_window", target);
  }

  async manageWindow(opts: WindowManageOptions): Promise<WindowManageResult> {
    return this.call<WindowManageResult>("manage_window", opts as unknown as Record<string, unknown>);
  }

  async readClipboard(): Promise<string> {
    const res = await this.call<{ text: string }>("clipboard_read");
    return res.text ?? "";
  }

  async readClipboardImage(maxWidth = 1280): Promise<ClipboardImageResult> {
    return this.call<ClipboardImageResult>("clipboard_read_image", { maxWidth }, 15000);
  }

  async readClipboardFiles(): Promise<string[]> {
    const res = await this.call<{ files: string[] }>("clipboard_read_files");
    return res.files ?? [];
  }

  async writeClipboard(text: string): Promise<void> {
    await this.call("clipboard_write", { text });
  }

  async writeClipboardImage(opts: { dataBase64?: string; filePath?: string }): Promise<{ width: number; height: number }> {
    return this.call<{ width: number; height: number }>("clipboard_write_image", opts, 15000);
  }

  async getUiTree(opts: UiTreeOptions): Promise<UiTreeResult> {
    return this.call<UiTreeResult>("ui_tree", opts as Record<string, unknown>, 20000);
  }

  async clickUiElement(opts: UiClickOptions): Promise<UiElementInfo> {
    return this.call<UiElementInfo>("ui_click", opts as Record<string, unknown>, 15000);
  }

  async setUiValue(opts: UiSetValueOptions): Promise<UiElementInfo> {
    return this.call<UiElementInfo>("ui_set_value", opts as unknown as Record<string, unknown>, 20000);
  }

  async ocrScreen(opts: ScreenOcrOptions): Promise<ScreenOcrResult> {
    return this.call<ScreenOcrResult>("screen_ocr", opts as Record<string, unknown>, 30000);
  }

  async sampleScreenGrid(opts: ScreenGridOptions): Promise<ScreenGridResult> {
    return this.call<ScreenGridResult>("sample_screen_grid", opts as Record<string, unknown>, 15000);
  }

  async processImageFile(opts: ProcessImageFileOptions): Promise<ProcessImageFileResult> {
    return this.call<ProcessImageFileResult>("process_image_file", opts as unknown as Record<string, unknown>, 20000);
  }

  async launchApp(command: string, args: string[]): Promise<{ pid?: number }> {
    const child = spawn(command, args, {
      detached: true,
      shell: false,
      stdio: "ignore",
      windowsHide: false,
    });
    child.on("error", (err) => {
      console.error(`[windows-driver] launchApp failed (${command}): ${err.message}`);
    });
    child.unref();
    return { pid: child.pid };
  }

  async openUrl(url: string): Promise<void> {
    const child = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
      detached: true,
      shell: false,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", (err) => {
      console.error(`[windows-driver] openUrl failed: ${err.message}`);
    });
    child.unref();
  }
}
