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
    if (info.cursor.x <= 2 && info.cursor.y <= 2) {
      deps.killSwitch.engage("failsafe corner (0,0) triggered by user cursor");
    }
  } catch {
    // Ignore cursor probe errors; killSwitch.assertAllowed() still runs below.
  }
}

export function registerComputerTools(server: McpServer, deps: ComputerToolsDeps): void {
  const { config, driver, coords, killSwitch, audit } = deps;

  const runRead = async <T>(
    tool: string,
    details: Record<string, unknown>,
    fn: () => Promise<T>,
  ) => {
    try {
      const result = await fn();
      audit.log({ tool, ok: true, details });
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      audit.log({ tool, ok: false, details, error: msg });
      return errorResult(msg);
    }
  };

  const runAction = async (
    tool: string,
    details: Record<string, unknown>,
    fn: () => Promise<unknown>,
  ) => {
    if (config.computerUseReadOnly) {
      const msg = "Computer Use is in read-only mode (COMPUTER_USE_READ_ONLY=true)";
      audit.log({ tool, ok: false, details, error: msg });
      return errorResult(msg);
    }
    try {
      await checkFailsafe(deps);
      killSwitch.assertAllowed();
      const out = await fn();
      audit.log({ tool, ok: true, details });
      return jsonResult(out ?? { ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      audit.log({ tool, ok: false, details, error: msg });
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
          width: z.number().int().positive(),
          height: z.number().int().positive(),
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
