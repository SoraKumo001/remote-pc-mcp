import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../src/config.js";
import { createApp, type AppInstance } from "../src/index.js";
import type { ComputerDriver } from "../src/computer/driver.js";

function createMockDriver(): ComputerDriver {
  return {
    name: "mock",
    getScreenInfo: vi.fn(async () => ({
      virtualBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      monitors: [
        {
          index: 0,
          deviceName: "DISPLAY1",
          primary: true,
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          workArea: { x: 0, y: 0, width: 1920, height: 1040 },
          dpiScale: 1.25,
        },
      ],
      cursor: { x: 500, y: 500 },
    })),
    captureScreen: vi.fn(async (opts) => ({
      mimeType: "image/jpeg" as const,
      dataBase64: Buffer.from("fake-jpeg").toString("base64"),
      originalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      imageWidth: 1280,
      imageHeight: 720,
      monitorIndex: 0,
      dpiScale: 1.25,
      ...(opts.overlayMarks
        ? {
            marks: [
              {
                id: 1,
                type: "Button",
                name: "Save",
                automationId: "btnSave",
                bounds: { x: 100, y: 100, width: 80, height: 30 },
                center: { x: 140, y: 115 },
              },
            ],
          }
        : {}),
    })),
    moveMouse: vi.fn(async () => {}),
    clickMouse: vi.fn(async () => {}),
    dragMouse: vi.fn(async () => {}),
    scrollMouse: vi.fn(async () => {}),
    typeText: vi.fn(async () => {}),
    pressHotkey: vi.fn(async () => {}),
    listWindows: vi.fn(async () => [
      {
        hwnd: "0x1234",
        title: "Notepad",
        className: "Notepad",
        processId: 42,
        bounds: { x: 10, y: 10, width: 800, height: 600 },
        minimized: false,
        active: true,
      },
    ]),
    focusWindow: vi.fn(async () => ({
      hwnd: "0x1234",
      title: "Notepad",
      className: "Notepad",
      processId: 42,
      bounds: { x: 10, y: 10, width: 800, height: 600 },
      minimized: false,
      active: true,
    })),
    manageWindow: vi.fn(async (opts) => ({
      hwnd: opts.hwnd ?? "0x1234",
      title: "Notepad",
      className: "Notepad",
      processId: 42,
      bounds: {
        x: opts.x ?? 10,
        y: opts.y ?? 10,
        width: opts.width ?? 800,
        height: opts.height ?? 600,
      },
      minimized: opts.action === "minimize",
      active: opts.action !== "minimize",
      action: opts.action,
      ...(opts.action === "close" ? { closed: true } : {}),
    })),
    readClipboard: vi.fn(async () => "hello clipboard"),
    readClipboardImage: vi.fn(async () => ({
      hasImage: true,
      mimeType: "image/png" as const,
      dataBase64: Buffer.from("fake-png").toString("base64"),
      width: 320,
      height: 240,
    })),
    readClipboardFiles: vi.fn(async () => ["C:\\work\\sample.png"]),
    writeClipboard: vi.fn(async () => {}),
    writeClipboardImage: vi.fn(async () => ({ width: 320, height: 240 })),
    getUiTree: vi.fn(async () => ({
      windowTitle: "Notepad",
      hwnd: "0x1234",
      count: 1,
      truncated: false,
      elements: [
        {
          id: 1,
          depth: 2,
          type: "Button",
          name: "Save",
          automationId: "btnSave",
          enabled: true,
          offscreen: false,
          bounds: { x: 100, y: 100, width: 80, height: 30 },
          center: { x: 140, y: 115 },
        },
      ],
    })),
    clickUiElement: vi.fn(async () => ({
      id: 1,
      depth: 0,
      type: "Button",
      name: "Save",
      automationId: "btnSave",
      enabled: true,
      offscreen: false,
      center: { x: 140, y: 115 },
      method: "invoke",
    })),
    setUiValue: vi.fn(async () => ({
      id: 1,
      depth: 0,
      type: "Edit",
      name: "Username",
      automationId: "txtUser",
      enabled: true,
      offscreen: false,
      center: { x: 200, y: 120 },
      method: "value_pattern",
    })),
    ocrScreen: vi.fn(async () => ({
      target: "window:0x1234",
      language: "ja",
      originalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      count: 1,
      truncated: false,
      lines: [
        {
          text: "送信",
          bounds: { x: 100, y: 200, width: 60, height: 28 },
          center: { x: 130, y: 214 },
        },
      ],
    })),
    sampleScreenGrid: vi.fn(async () => ({
      width: 4,
      height: 4,
      pixelsBase64: Buffer.alloc(4 * 4 * 3, 10).toString("base64"),
      originalBounds: { x: 0, y: 0, width: 800, height: 600 },
    })),
    processImageFile: vi.fn(async () => ({
      mimeType: "image/png" as const,
      dataBase64: Buffer.from("mock-img").toString("base64"),
      originalWidth: 800,
      originalHeight: 600,
      imageWidth: 400,
      imageHeight: 300,
      cropBounds: { x: 0, y: 0, width: 800, height: 600 },
      sizeBytes: 8,
    })),
  };
}

describe("Computer Use MCP tools", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("exposes tools, maps capture coords, blocks dangerous hotkeys, and masks audit text", async () => {
    const confDir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-pc-mcp-cu-test-"));
    const cfg = loadConfig();
    cfg.confDir = confDir;
    cfg.masterBearerFile = path.join(confDir, "master_bearer");
    cfg.ownerCodeFile = path.join(confDir, "owner_code");
    cfg.cookieSecretFile = path.join(confDir, "cookie_secret");
    cfg.storeFile = path.join(confDir, "store.json");
    cfg.listenHost = "127.0.0.1";
    cfg.listenPort = 0;
    cfg.enableComputerUse = true;
    cfg.enableDesktopCommander = false;
    cfg.computerUseAuditLog = true;
    cfg.computerUseAuditTypeText = false;

    const driver = createMockDriver();
    const app: AppInstance = await createApp(cfg, driver);
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", () => resolve()));
    const addr = app.server.address();
    if (!addr || typeof addr === "string") throw new Error("bad address");
    const master = fs.readFileSync(cfg.masterBearerFile, "utf8").trim();

    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${addr.port}/mcp`),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${master}` },
        },
      },
    );
    const client = new Client({ name: "cu-test-client", version: "1.0.0" });
    await client.connect(transport);

    cleanups.push(async () => {
      await client.close();
      await app.close();
      fs.rmSync(confDir, { recursive: true, force: true });
    });

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name);
    expect(names).toContain("screen_capture");
    expect(names).toContain("mouse_click");
    expect(names).toContain("keyboard_type");
    expect(names).toContain("keyboard_hotkey");

    // Capture -> click at center of resized image (640,360) -> physical (960,540)
    const capRes = await client.callTool({ name: "screen_capture", arguments: {} });
    expect((capRes.content as Array<{ type: string }>)[0]?.type).toBe("image");

    await client.callTool({
      name: "mouse_click",
      arguments: { x: 640, y: 360, coordSpace: "image" },
    });
    expect(driver.clickMouse).toHaveBeenCalledWith({
      x: 960,
      y: 540,
      button: "left",
      clicks: 1,
    });

    // Blocked hotkey rejected
    const blocked = await client.callTool({
      name: "keyboard_hotkey",
      arguments: { keys: ["win", "r"] },
    });
    expect(blocked.isError).toBe(true);
    expect(driver.pressHotkey).not.toHaveBeenCalled();

    // Type text succeeds and is redacted in audit log
    await client.callTool({
      name: "keyboard_type",
      arguments: { text: "秘密パスワード" },
    });
    expect(driver.typeText).toHaveBeenCalledWith("秘密パスワード");
    const auditText = fs.readFileSync(path.join(confDir, "audit.jsonl"), "utf8");
    expect(auditText).not.toContain("秘密パスワード");
    expect(auditText).toContain("<redacted length=7>");
    expect(auditText).toContain('"actor":"master"');
    expect(auditText).toContain('"sessionId":');

    // UI Automation tools work (text-only fallback for image-less clients)
    const uiRes = await client.callTool({ name: "ui_tree", arguments: { interactiveOnly: true } });
    const uiText = (uiRes.content as Array<{ text: string }>)[0]!.text;
    expect(uiText).toContain("btnSave");

    await client.callTool({
      name: "ui_click",
      arguments: { nameContains: "Save", controlType: "Button", index: 1, focusDocument: true },
    });
    expect(driver.clickUiElement).toHaveBeenCalledWith({
      nameContains: "Save",
      controlType: "Button",
      index: 1,
      focusDocument: true,
      method: "auto",
    });

    // Window-targeted screen_capture
    await client.callTool({
      name: "screen_capture",
      arguments: { hwnd: "0x1234" },
    });
    expect(driver.captureScreen).toHaveBeenLastCalledWith(
      expect.objectContaining({ hwnd: "0x1234", activeWindowOnly: false }),
    );

    // ui_set_value redacts value in audit log
    await client.callTool({
      name: "ui_set_value",
      arguments: { automationId: "txtUser", value: "秘密入力値" },
    });
    expect(driver.setUiValue).toHaveBeenCalledWith(
      expect.objectContaining({ automationId: "txtUser", value: "秘密入力値", index: 0 }),
    );
    const auditText2 = fs.readFileSync(path.join(confDir, "audit.jsonl"), "utf8");
    expect(auditText2).not.toContain("秘密入力値");
    expect(auditText2).toContain("<redacted length=5>");

    // window_manage works and validates move/resize parameters
    const badMove = await client.callTool({
      name: "window_manage",
      arguments: { hwnd: "0x1234", action: "move" },
    });
    expect(badMove.isError).toBe(true);

    const resized = await client.callTool({
      name: "window_manage",
      arguments: { hwnd: "0x1234", action: "resize", width: 1000, height: 700 },
    });
    expect(resized.isError).not.toBe(true);
    expect(driver.manageWindow).toHaveBeenCalledWith(
      expect.objectContaining({ hwnd: "0x1234", action: "resize", width: 1000, height: 700 }),
    );

    // wait_for_ui polls until element appears
    vi.mocked(driver.getUiTree)
      .mockResolvedValueOnce({
        windowTitle: "Notepad",
        hwnd: "0x1234",
        count: 0,
        truncated: false,
        elements: [],
      })
      .mockResolvedValueOnce({
        windowTitle: "Notepad",
        hwnd: "0x1234",
        count: 1,
        truncated: false,
        elements: [
          {
            id: 1,
            depth: 1,
            type: "Button",
            name: "OK",
            automationId: "btnOk",
            enabled: true,
            offscreen: false,
          },
        ],
      });
    const waitUiRes = await client.callTool({
      name: "wait_for_ui",
      arguments: { automationId: "btnOk", timeoutMs: 2000, intervalMs: 100 },
    });
    const waitUiJson = JSON.parse((waitUiRes.content as Array<{ text: string }>)[0]!.text);
    expect(waitUiJson.matched).toBe(true);
    expect(waitUiJson.polls).toBe(2);

    // wait_for_ocr polls until text disappears
    vi.mocked(driver.ocrScreen)
      .mockResolvedValueOnce({
        target: "window:0x1234",
        language: "ja",
        originalBounds: { x: 0, y: 0, width: 800, height: 600 },
        count: 1,
        truncated: false,
        lines: [{ text: "読み込み中", bounds: { x: 0, y: 0, width: 100, height: 20 }, center: { x: 50, y: 10 } }],
      })
      .mockResolvedValueOnce({
        target: "window:0x1234",
        language: "ja",
        originalBounds: { x: 0, y: 0, width: 800, height: 600 },
        count: 0,
        truncated: false,
        lines: [],
      });
    const waitOcrRes = await client.callTool({
      name: "wait_for_ocr",
      arguments: { textContains: "読み込み中", condition: "disappear", timeoutMs: 2000, intervalMs: 200 },
    });
    const waitOcrJson = JSON.parse((waitOcrRes.content as Array<{ text: string }>)[0]!.text);
    expect(waitOcrJson.matched).toBe(true);
    expect(waitOcrJson.polls).toBe(2);

    // Set-of-Mark capture returns marks[]
    const somRes = await client.callTool({
      name: "screen_capture",
      arguments: { overlayMarks: true, maxMarks: 20 },
    });
    const somMeta = JSON.parse((somRes.content as Array<{ text?: string }>)[1]!.text!);
    expect(somMeta.marks).toHaveLength(1);
    expect(somMeta.marks[0].id).toBe(1);

    // Clipboard image & files modes + clipboard_write_image
    const clipImgRes = await client.callTool({
      name: "clipboard_read",
      arguments: { mode: "image" },
    });
    expect((clipImgRes.content as Array<{ type: string }>)[0]?.type).toBe("image");

    const clipFilesRes = await client.callTool({
      name: "clipboard_read",
      arguments: { mode: "files" },
    });
    const clipFilesJson = JSON.parse((clipFilesRes.content as Array<{ text: string }>)[0]!.text);
    expect(clipFilesJson.files).toEqual(["C:\\work\\sample.png"]);

    const clipWriteImg = await client.callTool({
      name: "clipboard_write_image",
      arguments: { dataBase64: Buffer.from("fake-png").toString("base64") },
    });
    expect(clipWriteImg.isError).not.toBe(true);
    expect(driver.writeClipboardImage).toHaveBeenCalled();

    // Mouse actions with modifier keys (ctrl / shift)
    await client.callTool({
      name: "mouse_click",
      arguments: { x: 100, y: 200, coordSpace: "physical", modifiers: ["ctrl"] },
    });
    expect(driver.clickMouse).toHaveBeenLastCalledWith({
      x: 100,
      y: 200,
      button: "left",
      clicks: 1,
      modifiers: ["ctrl"],
    });

    await client.callTool({
      name: "mouse_drag",
      arguments: {
        fromX: 10,
        fromY: 20,
        toX: 110,
        toY: 120,
        coordSpace: "physical",
        modifiers: ["shift"],
      },
    });
    expect(driver.dragMouse).toHaveBeenLastCalledWith({
      fromX: 10,
      fromY: 20,
      toX: 110,
      toY: 120,
      button: "left",
      steps: 12,
      modifiers: ["shift"],
    });

    await client.callTool({
      name: "mouse_scroll",
      arguments: { deltaY: 120, x: 300, y: 400, coordSpace: "physical", modifiers: ["ctrl"] },
    });
    expect(driver.scrollMouse).toHaveBeenLastCalledWith({
      x: 300,
      y: 400,
      deltaX: 0,
      deltaY: 120,
      modifiers: ["ctrl"],
    });

    // wait_for_screen_change (mode='change' and mode='stable')
    const darkGrid = {
      width: 4,
      height: 4,
      pixelsBase64: Buffer.alloc(4 * 4 * 3, 10).toString("base64"),
      originalBounds: { x: 0, y: 0, width: 800, height: 600 },
    };
    const brightGrid = {
      width: 4,
      height: 4,
      pixelsBase64: Buffer.alloc(4 * 4 * 3, 220).toString("base64"),
      originalBounds: { x: 0, y: 0, width: 800, height: 600 },
    };
    vi.mocked(driver.sampleScreenGrid!)
      .mockResolvedValueOnce(darkGrid)
      .mockResolvedValueOnce(darkGrid)
      .mockResolvedValueOnce(brightGrid);
    const waitChangeRes = await client.callTool({
      name: "wait_for_screen_change",
      arguments: { mode: "change", threshold: 0.05, intervalMs: 50, timeoutMs: 2000 },
    });
    const waitChangeJson = JSON.parse((waitChangeRes.content as Array<{ text: string }>)[0]!.text);
    expect(waitChangeJson.matched).toBe(true);
    expect(waitChangeJson.polls).toBe(3);
    expect(waitChangeJson.changedRatio).toBe(1);

    vi.mocked(driver.sampleScreenGrid!)
      .mockResolvedValueOnce(darkGrid)
      .mockResolvedValueOnce(brightGrid)
      .mockResolvedValueOnce(brightGrid)
      .mockResolvedValueOnce(brightGrid)
      .mockResolvedValue(brightGrid);
    const waitStableRes = await client.callTool({
      name: "wait_for_screen_change",
      arguments: { mode: "stable", threshold: 0.05, stableMs: 120, intervalMs: 50, timeoutMs: 2000 },
    });
    const waitStableJson = JSON.parse((waitStableRes.content as Array<{ text: string }>)[0]!.text);
    expect(waitStableJson.matched).toBe(true);
    expect(waitStableJson.timedOut).toBe(false);

    // server_policy returns capabilities & safety settings
    const policyRes = await client.callTool({ name: "server_policy", arguments: {} });
    expect(policyRes.isError).not.toBe(true);
    const policyJson = JSON.parse((policyRes.content as Array<{ text: string }>)[0]!.text);
    expect(policyJson.readOnly).toBe(false);
    expect(policyJson.features.computerUse).toBe(true);
    expect(policyJson.features.imageProcessing).toBe(true);
    expect(policyJson.features.screenChangeWatch).toBe(true);
    expect(policyJson.blockedHotkeys).toContain("win+r");
  });
});
