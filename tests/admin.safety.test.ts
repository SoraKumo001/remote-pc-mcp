import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../src/config.js";
import { createApp, type AppInstance } from "../src/index.js";
import type { ComputerDriver } from "../src/computer/driver.js";

function createMockDriver(activeTitle = "1Password - Vault", activeProc = "1Password"): ComputerDriver {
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
          dpiScale: 1,
        },
      ],
      cursor: { x: 400, y: 400 },
    })),
    captureScreen: vi.fn(async () => ({
      mimeType: "image/jpeg" as const,
      dataBase64: Buffer.from("fake").toString("base64"),
      originalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      imageWidth: 1280,
      imageHeight: 720,
      monitorIndex: 0,
      dpiScale: 1,
    })),
    moveMouse: vi.fn(async () => {}),
    clickMouse: vi.fn(async () => {}),
    dragMouse: vi.fn(async () => {}),
    scrollMouse: vi.fn(async () => {}),
    typeText: vi.fn(async () => {}),
    pressHotkey: vi.fn(async () => {}),
    listWindows: vi.fn(async () => [
      {
        hwnd: "0xABCD",
        title: activeTitle,
        className: "Chrome_WidgetWin_1",
        processId: 99,
        processName: activeProc,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        minimized: false,
        active: true,
      },
    ]),
    focusWindow: vi.fn(async () => ({
      hwnd: "0xABCD",
      title: activeTitle,
      className: "Chrome_WidgetWin_1",
      processId: 99,
      processName: activeProc,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      minimized: false,
      active: true,
    })),
    manageWindow: vi.fn(async (opts) => ({
      hwnd: "0xABCD",
      title: activeTitle,
      className: "Chrome_WidgetWin_1",
      processId: 99,
      processName: activeProc,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      minimized: false,
      active: true,
      action: opts.action,
    })),
    readClipboard: vi.fn(async () => ""),
    writeClipboard: vi.fn(async () => {}),
    getUiTree: vi.fn(async () => ({
      windowTitle: activeTitle,
      hwnd: "0xABCD",
      count: 0,
      truncated: false,
      elements: [],
    })),
    clickUiElement: vi.fn(async () => ({
      id: 1,
      depth: 0,
      type: "Button",
      name: "OK",
      automationId: "",
      enabled: true,
      offscreen: false,
    })),
    setUiValue: vi.fn(async () => ({
      id: 1,
      depth: 0,
      type: "Edit",
      name: "Input",
      automationId: "",
      enabled: true,
      offscreen: false,
    })),
    ocrScreen: vi.fn(async () => ({
      target: "window:0xABCD",
      language: "ja",
      originalBounds: { x: 0, y: 0, width: 800, height: 600 },
      count: 0,
      truncated: false,
      lines: [],
    })),
    launchApp: vi.fn(async () => ({ pid: 12345 })),
    openUrl: vi.fn(async () => {}),
  };
}

describe("Local Admin, Window Guard, and Allowlisted Launchers", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("protects /_admin from proxied requests and manages KillSwitch + client revocation", async () => {
    const confDir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-pc-mcp-admin-test-"));
    const cfg = loadConfig();
    cfg.confDir = confDir;
    cfg.masterBearerFile = path.join(confDir, "master_bearer");
    cfg.ownerCodeFile = path.join(confDir, "owner_code");
    cfg.cookieSecretFile = path.join(confDir, "cookie_secret");
    cfg.storeFile = path.join(confDir, "store.json");
    cfg.listenHost = "127.0.0.1";
    cfg.listenPort = 0;

    const app: AppInstance = await createApp(cfg, createMockDriver());
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", () => resolve()));
    const addr = app.server.address();
    if (!addr || typeof addr === "string") throw new Error("bad address");
    const base = `http://127.0.0.1:${addr.port}`;
    const master = fs.readFileSync(cfg.masterBearerFile, "utf8").trim();

    cleanups.push(async () => {
      await app.close();
      fs.rmSync(confDir, { recursive: true, force: true });
    });

    // Public icon/favicon endpoints return valid image responses
    const icoRes = await fetch(`${base}/favicon.ico`);
    expect(icoRes.status).toBe(200);
    expect(icoRes.headers.get("content-type")).toBe("image/x-icon");
    const pngRes = await fetch(`${base}/icon.png`);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-type")).toBe("image/png");
    const pngBytes = new Uint8Array(await pngRes.arrayBuffer());
    expect(pngBytes[0]).toBe(137);
    expect(pngBytes[1]).toBe(80);
    const svgRes = await fetch(`${base}/icon.svg`);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toBe("image/svg+xml");

    // Reject proxied (Tailscale/Funnel-like) headers
    const proxied = await fetch(`${base}/_admin/api/status`, {
      headers: {
        Authorization: `Bearer ${master}`,
        "X-Forwarded-For": "203.0.113.10",
      },
    });
    expect(proxied.status).toBe(403);

    // Reject unauthenticated API access
    const unauth = await fetch(`${base}/_admin/api/status`);
    expect(unauth.status).toBe(401);

    // Engage and reset KillSwitch via local admin API
    const eng = await fetch(`${base}/_admin/api/killswitch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${master}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "engage", reason: "test stop" }),
    });
    expect(eng.status).toBe(200);
    expect(app.killSwitch.check().stopped).toBe(true);

    const rst = await fetch(`${base}/_admin/api/killswitch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${master}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "reset" }),
    });
    expect(rst.status).toBe(200);
    expect(app.killSwitch.check().stopped).toBe(false);

    // Register a DCR client and revoke it via admin API
    const reg = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Test Client",
        redirect_uris: ["https://gemini.google.com/callback"],
      }),
    });
    expect(reg.status).toBe(201);
    const regBody = (await reg.json()) as { client_id: string };

    const st1 = await fetch(`${base}/_admin/api/status`, {
      headers: { Authorization: `Bearer ${master}` },
    });
    const st1Json = (await st1.json()) as { clients: Array<{ clientId: string }> };
    expect(st1Json.clients.some((c) => c.clientId === regBody.client_id)).toBe(true);

    const rev = await fetch(`${base}/_admin/api/revoke`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${master}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ type: "client", id: regBody.client_id }),
    });
    expect(rev.status).toBe(200);

    const st2 = await fetch(`${base}/_admin/api/status`, {
      headers: { Authorization: `Bearer ${master}` },
    });
    const st2Json = (await st2.json()) as { clients: Array<{ clientId: string }> };
    expect(st2Json.clients.some((c) => c.clientId === regBody.client_id)).toBe(false);
  });

  it("enforces window deny rules and allowlisted app_launch / open_url", async () => {
    const confDir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-pc-mcp-guard-test-"));
    const cfg = loadConfig();
    cfg.confDir = confDir;
    cfg.masterBearerFile = path.join(confDir, "master_bearer");
    cfg.ownerCodeFile = path.join(confDir, "owner_code");
    cfg.cookieSecretFile = path.join(confDir, "cookie_secret");
    cfg.storeFile = path.join(confDir, "store.json");
    cfg.listenHost = "127.0.0.1";
    cfg.listenPort = 0;
    cfg.computerUseDenyWindows = ["1password", "bitwarden"];
    cfg.computerUseGuardCapture = true;
    cfg.computerUseAllowedApps = new Map([["notepad", "notepad.exe"]]);
    cfg.computerUseAllowedUrlHosts = new Set(["example.com"]);

    const driver = createMockDriver("1Password - Vault", "1Password");
    const app: AppInstance = await createApp(cfg, driver);
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", () => resolve()));
    const addr = app.server.address();
    if (!addr || typeof addr === "string") throw new Error("bad address");
    const master = fs.readFileSync(cfg.masterBearerFile, "utf8").trim();

    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${addr.port}/mcp`),
      { requestInit: { headers: { Authorization: `Bearer ${master}` } } },
    );
    const client = new Client({ name: "guard-test", version: "1.0.0" });
    await client.connect(transport);

    cleanups.push(async () => {
      await client.close();
      await app.close();
      fs.rmSync(confDir, { recursive: true, force: true });
    });

    // Denied window blocks both click and guarded capture
    const deniedClick = await client.callTool({
      name: "mouse_click",
      arguments: { x: 100, y: 100, coordSpace: "physical" },
    });
    expect(deniedClick.isError).toBe(true);
    expect(driver.clickMouse).not.toHaveBeenCalled();

    const deniedCap = await client.callTool({ name: "screen_capture", arguments: {} });
    expect(deniedCap.isError).toBe(true);
    expect(driver.captureScreen).not.toHaveBeenCalled();

    // app_launch rejects non-allowlisted app and runs allowlisted app
    const badApp = await client.callTool({ name: "app_launch", arguments: { app: "cmd" } });
    expect(badApp.isError).toBe(true);
    expect(driver.launchApp).not.toHaveBeenCalled();

    const okApp = await client.callTool({
      name: "app_launch",
      arguments: { app: "notepad", args: ["README.md"] },
    });
    expect(okApp.isError).not.toBe(true);
    expect(driver.launchApp).toHaveBeenCalledWith("notepad.exe", ["README.md"]);

    // open_url validates scheme and host allowlist
    const badScheme = await client.callTool({
      name: "open_url",
      arguments: { url: "file:///C:/Windows/win.ini" },
    });
    expect(badScheme.isError).toBe(true);

    const badHost = await client.callTool({
      name: "open_url",
      arguments: { url: "https://evil.invalid/" },
    });
    expect(badHost.isError).toBe(true);

    const okUrl = await client.callTool({
      name: "open_url",
      arguments: { url: "https://docs.example.com/guide" },
    });
    expect(okUrl.isError).not.toBe(true);
    expect(driver.openUrl).toHaveBeenCalledWith("https://docs.example.com/guide");
  });
});
