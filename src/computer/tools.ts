import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { normalizeHotkeyString, type AppConfig } from "../config.js";
import type { AuditLogger } from "../safety/audit.js";
import type { KillSwitch } from "../safety/killSwitch.js";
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

  const runAction = async (
    tool: string,
    details: Record<string, unknown>,
    fn: () => Promise<unknown>,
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
    "Capture the full virtual desktop, a specific monitor, or a region. Returns an image and capture metadata (captureId, originalBounds, imageWidth/Height) used by mouse tools.",
    {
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
    },
    async (args) =>
      runRead("screen_capture", args as Record<string, unknown>, async () => {
        const cap = await driver.captureScreen({
          monitorIndex: args.monitorIndex,
          region: args.region,
          maxWidth: args.maxWidth ?? config.computerUseMaxWidth,
          format: args.format ?? config.computerUseDefaultFormat,
          jpegQuality: args.jpegQuality ?? config.computerUseJpegQuality,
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
    "Read plain text from the system clipboard.",
    {},
    async () =>
      runRead("clipboard_read", {}, async () => {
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
    "Click the mouse at (x, y). Supports left/right/middle buttons and single/double/triple clicks.",
    {
      x: z.number(),
      y: z.number(),
      button: buttonSchema,
      clicks: z.number().int().min(1).max(3).default(1),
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
        });
        return { ok: true, physical: pt, button: args.button, clicks: args.clicks };
      }),
  );

  server.tool(
    "mouse_drag",
    "Drag the mouse from (fromX, fromY) to (toX, toY).",
    {
      fromX: z.number(),
      fromY: z.number(),
      toX: z.number(),
      toY: z.number(),
      button: buttonSchema,
      steps: z.number().int().min(1).max(60).default(12),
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
        });
        return { ok: true, from, to };
      }),
  );

  server.tool(
    "mouse_scroll",
    "Scroll vertically (deltaY) and/or horizontally (deltaX). Positive deltaY scrolls up; negative scrolls down (120 per wheel notch on Windows).",
    {
      deltaX: z.number().int().default(0),
      deltaY: z.number().int().default(0),
      x: z.number().optional(),
      y: z.number().optional(),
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
        });
        return { ok: true, physical: pt, deltaX: args.deltaX, deltaY: args.deltaY };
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
    "Find a UI element by nameContains / automationId / controlType via Windows UI Automation and invoke or click its exact center coordinate.",
    {
      hwnd: z.string().optional().describe("Target window HWND. Omit for foreground window."),
      nameContains: z.string().optional().describe("Case-insensitive substring match on element name."),
      automationId: z.string().optional().describe("Exact AutomationId match."),
      controlType: z.string().optional().describe("Optional control type filter (e.g. Button, MenuItem, Hyperlink)."),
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
}
