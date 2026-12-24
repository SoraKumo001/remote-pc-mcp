import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { normalizeHotkeyString, type AppConfig } from "../config.js";
import type { AuditLogger } from "../safety/audit.js";
import type { KillSwitch } from "../safety/killSwitch.js";
import { checkWindowAllowed, hasWindowGuardRules } from "../safety/windowGuard.js";
import { CoordinateMapper, type CoordSpace } from "./coords.js";
import type { ComputerDriver } from "./driver.js";

export interface ComputerToolsDeps {
  config: AppConfig;
  driver: ComputerDriver;
  coords: CoordinateMapper;
  killSwitch: KillSwitch;
  audit: AuditLogger;
  actor?: string;
  sessionId?: string;
  scopes?: string[];
}

const coordSpaceSchema = z
  .enum(["image", "physical", "normalized"])
  .default("image")
  .describe(
    "Coordinate space: 'image' (pixels in last screen_capture), 'normalized' (0..1000 relative to capture), or 'physical' (OS virtual screen pixels).",
  );

const buttonSchema = z.enum(["left", "right", "middle"]).default("left");
const modifiersSchema = z
  .array(z.enum(["ctrl", "alt", "shift", "win"]))
  .max(4)
  .optional()
  .describe("Optional modifier keys held during the mouse action (e.g. ['ctrl'], ['shift']). Always released in finally.");

function computeGridDiff(
  aBase64: string,
  bBase64: string,
  pixelDelta: number,
): { changedRatio: number; meanDelta: number } {
  const a = Buffer.from(aBase64, "base64");
  const b = Buffer.from(bBase64, "base64");
  const len = Math.min(a.length, b.length);
  const pixelCount = Math.floor(len / 3);
  if (pixelCount <= 0) {
    return { changedRatio: aBase64 === bBase64 ? 0 : 1, meanDelta: 0 };
  }
  let changed = 0;
  let totalDelta = 0;
  for (let i = 0; i < pixelCount * 3; i += 3) {
    const dr = Math.abs(a[i]! - b[i]!);
    const dg = Math.abs(a[i + 1]! - b[i + 1]!);
    const db = Math.abs(a[i + 2]! - b[i + 2]!);
    const maxCh = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;
    totalDelta += (dr + dg + db) / 3;
    if (maxCh >= pixelDelta) {
      changed++;
    }
  }
  return {
    changedRatio: Number((changed / pixelCount).toFixed(4)),
    meanDelta: Number((totalDelta / pixelCount).toFixed(2)),
  };
}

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

async function checkFailsafe(deps: ComputerToolsDeps): Promise<void> {
  if (!deps.config.computerUseFailsafe) return;
  try {
    const info = await deps.driver.getScreenInfo();
    const vx = info.virtualBounds.x;
    const vy = info.virtualBounds.y;
    const atVirtualCorner =
      Math.abs(info.cursor.x - vx) <= 2 && Math.abs(info.cursor.y - vy) <= 2;
    const atPrimaryCorner =
      info.cursor.x >= 0 && info.cursor.x <= 2 && info.cursor.y >= 0 && info.cursor.y <= 2;
    if (atVirtualCorner || atPrimaryCorner) {
      deps.killSwitch.engage("failsafe corner triggered by user cursor");
    }
  } catch {
    // Ignore cursor probe errors; killSwitch.assertAllowed() still runs below.
  }
}

export function registerComputerTools(server: McpServer, deps: ComputerToolsDeps): void {
  const { config, driver, coords, killSwitch, audit, actor, sessionId } = deps;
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

  const canonicalHwnd = (raw: string): string => {
    const trimmed = raw.trim().replace(/^0x/i, "");
    if (/^[0-9a-f]+$/i.test(trimmed)) {
      try {
        return `0x${BigInt(`0x${trimmed}`).toString(16)}`;
      } catch {
        // fall through
      }
    }
    return raw.trim().toLowerCase();
  };

  const assertWindowGuard = async (targetHwnd?: string, titleContains?: string) => {
    if (!hasWindowGuardRules(config)) return;
    const windows = await driver.listWindows();
    let target;
    if (targetHwnd) {
      const wanted = canonicalHwnd(targetHwnd);
      target = windows.find((w) => canonicalHwnd(w.hwnd) === wanted);
      if (!target) {
        const check = checkWindowAllowed(config, undefined);
        if (!check.allowed) throw new Error(check.reason);
        throw new Error(`Window '${targetHwnd}' not found for WindowGuard verification`);
      }
    } else if (titleContains) {
      const needle = titleContains.trim().toLowerCase();
      target = windows.find((w) => w.title.toLowerCase().includes(needle));
      if (!target) {
        const check = checkWindowAllowed(config, undefined);
        if (!check.allowed) throw new Error(check.reason);
        throw new Error(`No window matching title '${titleContains}' found for WindowGuard verification`);
      }
    } else {
      target = windows.find((w) => w.active);
    }
    const check = checkWindowAllowed(config, target);
    if (!check.allowed) {
      throw new Error(check.reason);
    }
  };

  const runAction = async (
    tool: string,
    details: Record<string, unknown>,
    fn: () => Promise<unknown>,
    opts?: { skipWindowGuard?: boolean },
  ) => {
    if (!hasScope("mcp:write")) {
      const msg = "Insufficient scope: requires mcp:write";
      audit.log({ tool, ok: false, actor, sessionId, details, error: msg });
      return errorResult(msg);
    }
    if (config.computerUseReadOnly) {
      const msg = "Computer Use is in read-only mode (COMPUTER_USE_READ_ONLY=true)";
      audit.log({ tool, ok: false, actor, sessionId, details, error: msg });
      return errorResult(msg);
    }
    try {
      await checkFailsafe(deps);
      killSwitch.assertAllowed();
      if (!opts?.skipWindowGuard) {
        const hwndHint = typeof details.hwnd === "string" ? details.hwnd : undefined;
        const titleHint = typeof details.titleContains === "string" ? details.titleContains : undefined;
        await assertWindowGuard(hwndHint, titleHint);
      }
      const out = await fn();
      audit.log({ tool, ok: true, actor, sessionId, details });
      return jsonResult(out ?? { ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      audit.log({ tool, ok: false, actor, sessionId, details, error: msg });
      return errorResult(msg);
    }
  };

  server.tool(
    "screen_info",
    "Get monitor layout, resolutions, DPI scales, virtual desktop bounds, and current cursor position.",
    {},
    async () =>
      runRead("screen_info", {}, async () => {
        const info = await driver.getScreenInfo();
        return jsonResult(info);
      }),
  );

  server.tool(
    "screen_capture",
    "Capture the full virtual desktop, a specific window (hwnd / activeWindowOnly), a monitor, or a region. Returns an image and capture metadata (captureId, originalBounds, imageWidth/Height) used by mouse tools.",
    {
      hwnd: z.string().optional().describe("Capture only this window's rectangle (HWND from window_list)."),
      activeWindowOnly: z
        .boolean()
        .default(false)
        .describe("When true (and no region/monitorIndex/hwnd is given), capture only the active foreground window."),
      monitorIndex: z.number().int().min(0).optional().describe("Capture only this monitor index from screen_info."),
      region: z
        .object({
          x: z.number().int(),
          y: z.number().int(),
          width: z.number().int().positive().max(8192),
          height: z.number().int().positive().max(8192),
        })
        .optional()
        .describe("Optional region in physical virtual screen pixels."),
      maxWidth: z
        .number()
        .int()
        .min(0)
        .max(4096)
        .optional()
        .describe("Resize width cap (0 disables resize). Defaults to COMPUTER_USE_MAX_WIDTH."),
      format: z.enum(["jpeg", "png"]).optional().describe("Image format."),
      jpegQuality: z.number().int().min(10).max(100).optional().describe("JPEG quality (10-100)."),
      overlayMarks: z
        .boolean()
        .default(false)
        .describe("When true, overlays numbered Set-of-Mark boxes for interactive UI Automation elements and returns their physical coordinates in marks[]."),
      focusDocument: z
        .boolean()
        .default(false)
        .describe("When overlayMarks=true on a browser, restrict marks to the inner web page Document."),
      maxMarks: z
        .number()
        .int()
        .min(1)
        .max(150)
        .default(60)
        .describe("Maximum number of Set-of-Mark overlays to draw."),
    },
    async (args) =>
      runRead("screen_capture", args as Record<string, unknown>, async () => {
        if (config.computerUseGuardCapture) {
          await assertWindowGuard(args.hwnd);
        }
        const cap = await driver.captureScreen({
          hwnd: args.hwnd,
          activeWindowOnly:
            args.region || args.monitorIndex !== undefined ? false : args.activeWindowOnly,
          monitorIndex: args.monitorIndex,
          region: args.region,
          maxWidth: args.maxWidth ?? config.computerUseMaxWidth,
          format: args.format ?? config.computerUseDefaultFormat,
          jpegQuality: args.jpegQuality ?? config.computerUseJpegQuality,
          overlayMarks: args.overlayMarks,
          focusDocument: args.focusDocument,
          maxMarks: args.maxMarks,
        });
        const ctx = coords.recordCapture(cap.originalBounds, cap.imageWidth, cap.imageHeight);
        return {
          content: [
            {
              type: "image" as const,
              data: cap.dataBase64,
              mimeType: cap.mimeType,
            },
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  captureId: ctx.captureId,
                  originalBounds: cap.originalBounds,
                  imageWidth: cap.imageWidth,
                  imageHeight: cap.imageHeight,
                  monitorIndex: cap.monitorIndex,
                  dpiScale: cap.dpiScale,
                  mimeType: cap.mimeType,
                  ...(cap.marks ? { marks: cap.marks } : {}),
                },
                null,
                2,
              ),
            },
          ],
        };
      }),
  );

  server.tool(
    "window_list",
    "List visible top-level windows with titles, HWND, bounds, processId, minimized, and active state.",
    {},
    async () =>
      runRead("window_list", {}, async () => {
        const windows = await driver.listWindows();
        return jsonResult({ count: windows.length, windows });
      }),
  );

  server.tool(
    "clipboard_read",
    "Read plain text, an image, or a file drop list from the system clipboard.",
    {
      mode: z.enum(["text", "image", "files"]).default("text").describe("Clipboard format to read."),
      maxWidth: z.number().int().min(0).max(4096).default(1280).describe("Resize width cap for mode='image' (0 disables resize)."),
    },
    async (args) =>
      runRead("clipboard_read", { mode: args.mode }, async () => {
        if (args.mode === "image") {
          if (!driver.readClipboardImage) {
            throw new Error("Current driver does not support reading clipboard images");
          }
          const img = await driver.readClipboardImage(args.maxWidth);
          if (!img.hasImage || !img.dataBase64) {
            return jsonResult({ hasImage: false });
          }
          return {
            content: [
              {
                type: "image" as const,
                data: img.dataBase64,
                mimeType: img.mimeType ?? "image/png",
              },
              {
                type: "text" as const,
                text: JSON.stringify(
                  { hasImage: true, width: img.width, height: img.height, mimeType: img.mimeType ?? "image/png" },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        if (args.mode === "files") {
          if (!driver.readClipboardFiles) {
            throw new Error("Current driver does not support reading clipboard file lists");
          }
          const files = await driver.readClipboardFiles();
          return jsonResult({ files, count: files.length });
        }
        const text = await driver.readClipboard();
        return jsonResult({ text, length: text.length });
      }),
  );

  server.tool(
    "mouse_move",
    "Move the mouse cursor to (x, y).",
    {
      x: z.number(),
      y: z.number(),
      coordSpace: coordSpaceSchema,
      captureId: z.string().optional(),
    },
    async (args) =>
      runAction("mouse_move", args as Record<string, unknown>, async () => {
        const pt = coords.toPhysical(args.x, args.y, args.coordSpace as CoordSpace, args.captureId);
        await driver.moveMouse(pt.x, pt.y);
        return { ok: true, physical: pt };
      }),
  );

  server.tool(
    "mouse_click",
    "Click the mouse at (x, y). Supports left/right/middle buttons, single/double/triple clicks, and optional modifier keys (ctrl/alt/shift/win).",
    {
      x: z.number(),
      y: z.number(),
      button: buttonSchema,
      clicks: z.number().int().min(1).max(3).default(1),
      modifiers: modifiersSchema,
      coordSpace: coordSpaceSchema,
      captureId: z.string().optional(),
    },
    async (args) =>
      runAction("mouse_click", args as Record<string, unknown>, async () => {
        const pt = coords.toPhysical(args.x, args.y, args.coordSpace as CoordSpace, args.captureId);
        await driver.clickMouse({
          x: pt.x,
          y: pt.y,
          button: args.button,
          clicks: args.clicks,
          ...(args.modifiers && args.modifiers.length > 0 ? { modifiers: args.modifiers } : {}),
        });
        return {
          ok: true,
          physical: pt,
          button: args.button,
          clicks: args.clicks,
          ...(args.modifiers && args.modifiers.length > 0 ? { modifiers: args.modifiers } : {}),
        };
      }),
  );

  server.tool(
    "mouse_drag",
    "Drag the mouse from (fromX, fromY) to (toX, toY), optionally holding modifier keys (e.g. Shift+drag to pan).",
    {
      fromX: z.number(),
      fromY: z.number(),
      toX: z.number(),
      toY: z.number(),
      button: buttonSchema,
      steps: z.number().int().min(1).max(60).default(12),
      modifiers: modifiersSchema,
      coordSpace: coordSpaceSchema,
      captureId: z.string().optional(),
    },
    async (args) =>
      runAction("mouse_drag", args as Record<string, unknown>, async () => {
        const from = coords.toPhysical(args.fromX, args.fromY, args.coordSpace as CoordSpace, args.captureId);
        const to = coords.toPhysical(args.toX, args.toY, args.coordSpace as CoordSpace, args.captureId);
        await driver.dragMouse({
          fromX: from.x,
          fromY: from.y,
          toX: to.x,
          toY: to.y,
          button: args.button,
          steps: args.steps,
          ...(args.modifiers && args.modifiers.length > 0 ? { modifiers: args.modifiers } : {}),
        });
        return {
          ok: true,
          from,
          to,
          ...(args.modifiers && args.modifiers.length > 0 ? { modifiers: args.modifiers } : {}),
        };
      }),
  );

  server.tool(
    "mouse_scroll",
    "Scroll vertically (deltaY) and/or horizontally (deltaX), optionally holding modifier keys (e.g. Ctrl+scroll to zoom). Positive deltaY scrolls up; negative scrolls down (120 per wheel notch on Windows).",
    {
      deltaX: z.number().int().default(0),
      deltaY: z.number().int().default(0),
      x: z.number().optional(),
      y: z.number().optional(),
      modifiers: modifiersSchema,
      coordSpace: coordSpaceSchema,
      captureId: z.string().optional(),
    },
    async (args) =>
      runAction("mouse_scroll", args as Record<string, unknown>, async () => {
        let pt: { x: number; y: number } | undefined;
        if (args.x !== undefined && args.y !== undefined) {
          pt = coords.toPhysical(args.x, args.y, args.coordSpace as CoordSpace, args.captureId);
        }
        await driver.scrollMouse({
          x: pt?.x,
          y: pt?.y,
          deltaX: args.deltaX,
          deltaY: args.deltaY,
          ...(args.modifiers && args.modifiers.length > 0 ? { modifiers: args.modifiers } : {}),
        });
        return {
          ok: true,
          physical: pt,
          deltaX: args.deltaX,
          deltaY: args.deltaY,
          ...(args.modifiers && args.modifiers.length > 0 ? { modifiers: args.modifiers } : {}),
        };
      }),
  );

  server.tool(
    "keyboard_type",
    "Type Unicode text (including Japanese) into the active window using SendInput KEYEVENTF_UNICODE.",
    {
      text: z.string().min(1).max(10000),
    },
    async (args) =>
      runAction("keyboard_type", { text: args.text }, async () => {
        await driver.typeText(args.text);
        return { ok: true, length: args.text.length };
      }),
  );

  server.tool(
    "keyboard_hotkey",
    "Press a key or hotkey combination (e.g. ['ctrl','c'], ['alt','tab'], ['enter']). Modifiers are always released in finally.",
    {
      keys: z.array(z.string().min(1)).min(1).max(5),
    },
    async (args) =>
      runAction("keyboard_hotkey", { keys: args.keys }, async () => {
        const normalized = normalizeHotkeyString(args.keys.join("+"));
        if (config.computerUseBlockedHotkeys.has(normalized)) {
          throw new Error(`Hotkey '${normalized}' is blocked by COMPUTER_USE_BLOCKED_HOTKEYS`);
        }
        await driver.pressHotkey(args.keys);
        return { ok: true, hotkey: normalized };
      }),
  );

  server.tool(
    "window_focus",
    "Bring a window to the foreground by hwnd or partial title match.",
    {
      hwnd: z.string().optional(),
      titleContains: z.string().optional(),
    },
    async (args) =>
      runAction("window_focus", args as Record<string, unknown>, async () => {
        if (!args.hwnd && !args.titleContains) {
          throw new Error("Provide either hwnd or titleContains");
        }
        const win = await driver.focusWindow({
          hwnd: args.hwnd,
          titleContains: args.titleContains,
        });
        return { ok: true, window: win };
      }),
  );

  server.tool(
    "window_manage",
    "Maximize, minimize, restore, move, resize, or close a window matched by hwnd or partial title.",
    {
      hwnd: z.string().optional().describe("Target window HWND from window_list."),
      titleContains: z.string().optional().describe("Case-insensitive partial window title match."),
      action: z.enum(["maximize", "minimize", "restore", "move", "resize", "close"]),
      x: z.number().int().optional().describe("Target left coordinate in physical pixels (for move)."),
      y: z.number().int().optional().describe("Target top coordinate in physical pixels (for move)."),
      width: z.number().int().positive().max(8192).optional().describe("Target width in physical pixels (for resize)."),
      height: z.number().int().positive().max(8192).optional().describe("Target height in physical pixels (for resize)."),
    },
    async (args) =>
      runAction("window_manage", args as Record<string, unknown>, async () => {
        if (!args.hwnd && !args.titleContains) {
          throw new Error("Provide either hwnd or titleContains");
        }
        if (args.action === "move" && (args.x === undefined || args.y === undefined)) {
          throw new Error("Provide both x and y for action='move'");
        }
        if (args.action === "resize" && (args.width === undefined || args.height === undefined)) {
          throw new Error("Provide both width and height for action='resize'");
        }
        const win = await driver.manageWindow(args);
        return { ok: true, window: win };
      }),
  );

  server.tool(
    "clipboard_write",
    "Write plain text to the system clipboard.",
    {
      text: z.string().max(100000),
    },
    async (args) =>
      runAction("clipboard_write", { length: args.text.length }, async () => {
        await driver.writeClipboard(args.text);
        return { ok: true, length: args.text.length };
      }),
  );

  server.tool(
    "clipboard_write_image",
    "Write an image (from base64 data or a local image file path) to the system clipboard.",
    {
      dataBase64: z.string().min(1).optional().describe("Base64-encoded PNG/JPEG image bytes."),
      filePath: z.string().min(1).optional().describe("Local filesystem path to an image file."),
    },
    async (args) =>
      runAction(
        "clipboard_write_image",
        { hasBase64: Boolean(args.dataBase64), filePath: args.filePath },
        async () => {
          if (!args.dataBase64 && !args.filePath) {
            throw new Error("Provide either dataBase64 or filePath");
          }
          if (!driver.writeClipboardImage) {
            throw new Error("Current driver does not support writing clipboard images");
          }
          const info = await driver.writeClipboardImage({
            dataBase64: args.dataBase64,
            filePath: args.filePath,
          });
          return { ok: true, ...info };
        },
      ),
  );

  server.tool(
    "ui_tree",
    "Read the Windows UI Automation accessibility tree as structured text with element names, types, automationIds, and exact physical click coordinates (center). Use focusDocument=true for browsers (Chrome/Edge) to skip toolbar/tabs and inspect only web page content.",
    {
      hwnd: z.string().optional().describe("Target window HWND from window_list. Omit to inspect the active foreground window."),
      focusDocument: z.boolean().default(false).describe("When true, locates the inner Document element (e.g. Chrome web page body) and walks only inside it."),
      maxElements: z.number().int().min(1).max(800).default(150),
      maxDepth: z.number().int().min(1).max(35).default(12),
      interactiveOnly: z.boolean().default(false).describe("When true, return only interactive controls (Button, Edit, Link, MenuItem, TabItem, etc.)."),
      includeOffscreen: z.boolean().default(false),
      nameContains: z.string().optional().describe("Case-insensitive substring filter on element name."),
      controlType: z.string().optional().describe("Filter by control type (e.g. Button, Edit, Hyperlink, MenuItem, TabItem)."),
    },
    async (args) =>
      runRead("ui_tree", args as Record<string, unknown>, async () => {
        if (config.computerUseGuardCapture) {
          await assertWindowGuard(args.hwnd);
        }
        const tree = await driver.getUiTree(args);
        return jsonResult(tree);
      }),
  );

  server.tool(
    "screen_ocr",
    "Run native Windows OCR (Windows.Media.Ocr) on the active window, a monitor, a region, or the full desktop and return recognized text lines with exact physical coordinates (bounds and center). Ideal for Canvas/images/apps where UI Automation has no elements.",
    {
      hwnd: z.string().optional().describe("OCR only this window's rectangle."),
      activeWindowOnly: z.boolean().default(true).describe("When true (and no region/monitorIndex/hwnd is given), OCR only the foreground window."),
      monitorIndex: z.number().int().min(0).optional(),
      region: z
        .object({
          x: z.number().int(),
          y: z.number().int(),
          width: z.number().int().positive().max(8192),
          height: z.number().int().positive().max(8192),
        })
        .optional(),
      language: z.string().optional().describe("Optional BCP-47 language tag (e.g. 'ja', 'en-US'). Defaults to user profile languages."),
      maxLines: z.number().int().min(1).max(600).default(200),
      maxWidth: z.number().int().min(0).max(4096).default(0).describe("Optional downscale width before OCR (0 = full native resolution for best accuracy)."),
      textContains: z.string().optional().describe("Case-insensitive substring filter on recognized lines."),
    },
    async (args) =>
      runRead("screen_ocr", args as Record<string, unknown>, async () => {
        if (config.computerUseGuardCapture) {
          await assertWindowGuard(args.hwnd);
        }
        const ocr = await driver.ocrScreen({
          hwnd: args.hwnd,
          activeWindowOnly:
            args.region || args.monitorIndex !== undefined ? false : args.activeWindowOnly,
          monitorIndex: args.monitorIndex,
          region: args.region,
          language: args.language,
          maxLines: args.maxLines,
          maxWidth: args.maxWidth,
          textContains: args.textContains,
        });
        return jsonResult(ocr);
      }),
  );

  server.tool(
    "ui_click",
    "Find a UI element by nameContains / automationId / controlType via Windows UI Automation and invoke or click its exact center coordinate. Supports 0-based index when multiple elements match.",
    {
      hwnd: z.string().optional().describe("Target window HWND. Omit for foreground window."),
      focusDocument: z.boolean().default(false).describe("When true, search only inside the inner Document element (e.g. browser web page body)."),
      nameContains: z.string().optional().describe("Case-insensitive substring match on element name."),
      automationId: z.string().optional().describe("Exact AutomationId match."),
      controlType: z.string().optional().describe("Optional control type filter (e.g. Button, MenuItem, Hyperlink)."),
      index: z.number().int().min(0).max(200).default(0).describe("0-based index when multiple elements match the filter."),
      method: z.enum(["auto", "invoke", "mouse"]).default("auto").describe("'auto' tries Invoke/Toggle/Select pattern first, then falls back to clicking center coordinates."),
    },
    async (args) =>
      runAction("ui_click", args as Record<string, unknown>, async () => {
        if (!args.nameContains && !args.automationId) {
          throw new Error("Provide either nameContains or automationId");
        }
        const el = await driver.clickUiElement(args);
        return { ok: true, element: el };
      }),
  );

  server.tool(
    "ui_set_value",
    "Set the text value of a UI Automation input element directly via ValuePattern (falling back to focus + Ctrl+A + Unicode typing if ValuePattern is unavailable).",
    {
      hwnd: z.string().optional().describe("Target window HWND. Omit for foreground window."),
      focusDocument: z.boolean().default(false).describe("When true, search only inside the inner Document element (e.g. browser web page body)."),
      nameContains: z.string().optional().describe("Case-insensitive substring match on element name."),
      automationId: z.string().optional().describe("Exact AutomationId match."),
      controlType: z.string().optional().describe("Optional control type filter (e.g. Edit, ComboBox, Document)."),
      index: z.number().int().min(0).max(200).default(0).describe("0-based index when multiple elements match the filter."),
      value: z.string().max(10000).describe("Text value to set on the input element (audit-redacted by default)."),
    },
    async (args) =>
      runAction("ui_set_value", args as Record<string, unknown>, async () => {
        if (!args.nameContains && !args.automationId) {
          throw new Error("Provide either nameContains or automationId");
        }
        const el = await driver.setUiValue(args);
        return { ok: true, element: el };
      }),
  );

  server.tool(
    "wait",
    "Wait for a specified number of milliseconds (0..30000) to let UI settle.",
    {
      ms: z.number().int().min(0).max(30000).default(500),
    },
    async (args) =>
      runRead("wait", { ms: args.ms }, async () => {
        await new Promise((r) => setTimeout(r, args.ms));
        return jsonResult({ ok: true, waitedMs: args.ms });
      }),
  );

  server.tool(
    "wait_for_ui",
    "Poll Windows UI Automation until a matching element appears or disappears, or until timeoutMs elapses.",
    {
      hwnd: z.string().optional().describe("Target window HWND. Omit for foreground window."),
      focusDocument: z.boolean().default(false).describe("When true, inspect only inside the inner Document element."),
      nameContains: z.string().optional().describe("Case-insensitive substring match on element name."),
      automationId: z.string().optional().describe("Exact AutomationId match (case-insensitive)."),
      controlType: z.string().optional().describe("Optional control type filter (e.g. Button, Edit, Hyperlink)."),
      interactiveOnly: z.boolean().default(false),
      condition: z.enum(["appear", "disappear"]).default("appear"),
      timeoutMs: z.number().int().min(100).max(60000).default(10000),
      intervalMs: z.number().int().min(100).max(5000).default(400),
    },
    async (args) =>
      runRead("wait_for_ui", args as Record<string, unknown>, async () => {
        if (!args.nameContains && !args.automationId && !args.controlType) {
          throw new Error("Provide at least one of nameContains, automationId, or controlType");
        }
        if (config.computerUseGuardCapture) {
          await assertWindowGuard(args.hwnd);
        }
        const start = Date.now();
        const deadline = start + args.timeoutMs;
        let polls = 0;
        const autoIdLower = args.automationId?.trim().toLowerCase();

        while (true) {
          polls++;
          const tree = await driver.getUiTree({
            hwnd: args.hwnd,
            focusDocument: args.focusDocument,
            nameContains: args.nameContains,
            controlType: args.controlType,
            interactiveOnly: args.interactiveOnly,
            maxElements: 100,
          });
          const matched = autoIdLower
            ? tree.elements.find((e) => e.automationId.toLowerCase() === autoIdLower)
            : tree.elements[0];

          const satisfied = args.condition === "appear" ? Boolean(matched) : !matched;
          if (satisfied) {
            return jsonResult({
              matched: true,
              timedOut: false,
              condition: args.condition,
              elapsedMs: Date.now() - start,
              polls,
              element: matched ?? null,
            });
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            return jsonResult({
              matched: false,
              timedOut: true,
              condition: args.condition,
              elapsedMs: Date.now() - start,
              polls,
              element: null,
            });
          }
          await new Promise((r) => setTimeout(r, Math.min(args.intervalMs, remaining)));
        }
      }),
  );

  server.tool(
    "wait_for_ocr",
    "Poll native Windows OCR until textContains appears or disappears on screen, or until timeoutMs elapses.",
    {
      textContains: z.string().min(1).describe("Case-insensitive substring to wait for in recognized OCR lines."),
      hwnd: z.string().optional(),
      activeWindowOnly: z.boolean().default(true),
      monitorIndex: z.number().int().min(0).optional(),
      region: z
        .object({
          x: z.number().int(),
          y: z.number().int(),
          width: z.number().int().positive().max(8192),
          height: z.number().int().positive().max(8192),
        })
        .optional(),
      language: z.string().optional(),
      maxWidth: z.number().int().min(0).max(4096).default(0),
      condition: z.enum(["appear", "disappear"]).default("appear"),
      timeoutMs: z.number().int().min(100).max(60000).default(10000),
      intervalMs: z.number().int().min(200).max(5000).default(500),
    },
    async (args) =>
      runRead("wait_for_ocr", args as Record<string, unknown>, async () => {
        if (config.computerUseGuardCapture) {
          await assertWindowGuard(args.hwnd);
        }
        const start = Date.now();
        const deadline = start + args.timeoutMs;
        let polls = 0;

        while (true) {
          polls++;
          const ocr = await driver.ocrScreen({
            hwnd: args.hwnd,
            activeWindowOnly:
              args.region || args.monitorIndex !== undefined ? false : args.activeWindowOnly,
            monitorIndex: args.monitorIndex,
            region: args.region,
            language: args.language,
            maxWidth: args.maxWidth,
            textContains: args.textContains,
            maxLines: 50,
          });
          const hasText = ocr.lines.length > 0;
          const satisfied = args.condition === "appear" ? hasText : !hasText;
          if (satisfied) {
            return jsonResult({
              matched: true,
              timedOut: false,
              condition: args.condition,
              elapsedMs: Date.now() - start,
              polls,
              lines: ocr.lines,
            });
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            return jsonResult({
              matched: false,
              timedOut: true,
              condition: args.condition,
              elapsedMs: Date.now() - start,
              polls,
              lines: [],
            });
          }
          await new Promise((r) => setTimeout(r, Math.min(args.intervalMs, remaining)));
        }
      }),
  );

  server.tool(
    "wait_for_screen_change",
    "Poll a screen/window/region until visual pixels change beyond threshold (mode='change') or settle continuously for stableMs (mode='stable'). Ideal for Canvas rendering, animations, or progress bars without UIA/OCR changes.",
    {
      mode: z.enum(["change", "stable"]).default("change").describe("'change' waits until frame differs from initial baseline; 'stable' waits until consecutive frames stay below threshold for stableMs."),
      hwnd: z.string().optional(),
      activeWindowOnly: z.boolean().default(true),
      monitorIndex: z.number().int().min(0).optional(),
      region: z
        .object({
          x: z.number().int(),
          y: z.number().int(),
          width: z.number().int().positive().max(8192),
          height: z.number().int().positive().max(8192),
        })
        .optional(),
      threshold: z.number().min(0.001).max(1.0).default(0.01).describe("Fraction of sampled pixels that must differ to count as a change (default 0.01 = 1%)."),
      pixelDelta: z.number().int().min(1).max(255).default(12).describe("Minimum RGB channel delta (1..255) for a pixel to count as changed."),
      stableMs: z.number().int().min(100).max(30000).default(1000).describe("Duration of continuous stability required when mode='stable'."),
      timeoutMs: z.number().int().min(100).max(60000).default(10000),
      intervalMs: z.number().int().min(50).max(5000).default(300),
    },
    async (args) =>
      runRead("wait_for_screen_change", args as Record<string, unknown>, async () => {
        if (!driver.sampleScreenGrid) {
          throw new Error("Current driver does not support wait_for_screen_change");
        }
        if (config.computerUseGuardCapture) {
          await assertWindowGuard(args.hwnd);
        }
        const sampleOpts = {
          hwnd: args.hwnd,
          activeWindowOnly:
            args.region || args.monitorIndex !== undefined ? false : args.activeWindowOnly,
          monitorIndex: args.monitorIndex,
          region: args.region,
          gridWidth: 96,
          gridHeight: 54,
        };

        const start = Date.now();
        const deadline = start + args.timeoutMs;
        const baseline = await driver.sampleScreenGrid(sampleOpts);
        let prev = baseline;
        let stableSince = Date.now();
        let polls = 1;
        let lastDiff = { changedRatio: 0, meanDelta: 0 };

        while (true) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            return jsonResult({
              matched: false,
              timedOut: true,
              mode: args.mode,
              elapsedMs: Date.now() - start,
              polls,
              changedRatio: lastDiff.changedRatio,
              meanDelta: lastDiff.meanDelta,
              originalBounds: prev.originalBounds,
            });
          }
          await new Promise((r) => setTimeout(r, Math.min(args.intervalMs, remaining)));

          const cur = await driver.sampleScreenGrid(sampleOpts);
          polls++;
          const now = Date.now();

          if (args.mode === "change") {
            lastDiff = computeGridDiff(baseline.pixelsBase64, cur.pixelsBase64, args.pixelDelta);
            prev = cur;
            if (lastDiff.changedRatio >= args.threshold) {
              return jsonResult({
                matched: true,
                timedOut: false,
                mode: args.mode,
                elapsedMs: now - start,
                polls,
                changedRatio: lastDiff.changedRatio,
                meanDelta: lastDiff.meanDelta,
                originalBounds: cur.originalBounds,
              });
            }
          } else {
            lastDiff = computeGridDiff(prev.pixelsBase64, cur.pixelsBase64, args.pixelDelta);
            prev = cur;
            if (lastDiff.changedRatio >= args.threshold) {
              stableSince = now;
            } else if (now - stableSince >= args.stableMs) {
              return jsonResult({
                matched: true,
                timedOut: false,
                mode: args.mode,
                elapsedMs: now - start,
                polls,
                changedRatio: lastDiff.changedRatio,
                meanDelta: lastDiff.meanDelta,
                originalBounds: cur.originalBounds,
              });
            }
          }
        }
      }),
  );

  server.tool(
    "app_launch",
    "Launch an application explicitly allowlisted in COMPUTER_USE_ALLOWED_APPS.",
    {
      app: z.string().min(1).describe("Application alias or name configured in COMPUTER_USE_ALLOWED_APPS."),
      args: z.array(z.string().max(1024)).max(20).default([]).describe("Optional command-line arguments."),
    },
    async (args) =>
      runAction(
        "app_launch",
        { app: args.app, argCount: args.args.length },
        async () => {
          if (config.computerUseAllowedApps.size === 0) {
            throw new Error("app_launch is disabled: configure COMPUTER_USE_ALLOWED_APPS first");
          }
          const key = args.app.trim().toLowerCase();
          const command = config.computerUseAllowedApps.get(key);
          if (!command) {
            throw new Error(`Application '${args.app}' is not in COMPUTER_USE_ALLOWED_APPS`);
          }
          if (!driver.launchApp) {
            throw new Error("Current driver does not support app_launch");
          }
          const res = await driver.launchApp(command, args.args);
          return { ok: true, app: key, command, pid: res.pid ?? null };
        },
        { skipWindowGuard: true },
      ),
  );

  server.tool(
    "open_url",
    "Open a URL in the default browser when permitted by COMPUTER_USE_ALLOW_OPEN_URL or COMPUTER_USE_ALLOWED_URL_HOSTS.",
    {
      url: z.string().min(1).max(2048).describe("URL to open (scheme and host are validated against allowlist)."),
    },
    async (args) =>
      runAction(
        "open_url",
        { url: args.url },
        async () => {
          if (!config.computerUseAllowOpenUrl && config.computerUseAllowedUrlHosts.size === 0) {
            throw new Error(
              "open_url is disabled: set COMPUTER_USE_ALLOW_OPEN_URL=true or configure COMPUTER_USE_ALLOWED_URL_HOSTS",
            );
          }
          let parsed: URL;
          try {
            parsed = new URL(args.url);
          } catch {
            throw new Error("Invalid URL");
          }
          const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
          if (!config.computerUseAllowedUrlSchemes.has(scheme)) {
            throw new Error(`URL scheme '${scheme}' is not allowed by COMPUTER_USE_ALLOWED_URL_SCHEMES`);
          }
          const host = parsed.hostname.toLowerCase();
          if (config.computerUseAllowedUrlHosts.size > 0) {
            const allowedHost = [...config.computerUseAllowedUrlHosts].some(
              (h) => host === h || host.endsWith(`.${h}`),
            );
            if (!allowedHost) {
              throw new Error(`URL host '${host}' is not allowed by COMPUTER_USE_ALLOWED_URL_HOSTS`);
            }
          }
          if (!driver.openUrl) {
            throw new Error("Current driver does not support open_url");
          }
          await driver.openUrl(parsed.toString());
          return { ok: true, url: parsed.toString() };
        },
        { skipWindowGuard: true },
      ),
  );
}
