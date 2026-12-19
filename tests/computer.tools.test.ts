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
    captureScreen: vi.fn(async () => ({
      mimeType: "image/jpeg" as const,
      dataBase64: Buffer.from("fake-jpeg").toString("base64"),
      originalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      imageWidth: 1280,
      imageHeight: 720,
      monitorIndex: 0,
      dpiScale: 1.25,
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
    readClipboard: vi.fn(async () => "hello clipboard"),
    writeClipboard: vi.fn(async () => {}),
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
  });
});
