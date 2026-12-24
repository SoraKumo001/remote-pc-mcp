import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig, type JobBackendConfig } from "../src/config.js";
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
    cfg.enableDesktopCommander = false;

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
    cfg.enableDesktopCommander = false;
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

  it("displays active & historical jobs in /_admin, cancels jobs via admin UI/API, and auto-cancels active jobs on KillSwitch engage & STOP file", async () => {
    const confDir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-pc-mcp-admin-jobs-"));
    const outDir = path.join(confDir, "jobs_out");
    fs.mkdirSync(outDir, { recursive: true });

    let seq = 0;
    const deletedExternalIds: string[] = [];
    const workerServer = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        if (req.url === "/health" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === "/jobs" && req.method === "POST") {
          const parsed = JSON.parse(body || "{}") as { params?: { done?: boolean } };
          const id = `adm_ext_${++seq}`;
          res.writeHead(200, { "Content-Type": "application/json" });
          if (parsed.params?.done) {
            res.end(JSON.stringify({ jobId: id, status: "succeeded", done: true }));
          } else {
            res.end(JSON.stringify({ jobId: id, status: "running" }));
          }
          return;
        }
        if (req.url?.startsWith("/jobs/") && req.method === "GET") {
          const id = decodeURIComponent(req.url.slice("/jobs/".length));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jobId: id, status: "running", progress: 40 }));
          return;
        }
        if (req.url?.startsWith("/jobs/") && req.method === "DELETE") {
          const id = decodeURIComponent(req.url.slice("/jobs/".length));
          deletedExternalIds.push(id);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ cancelled: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => workerServer.listen(0, "127.0.0.1", () => resolve()));
    const workerAddr = workerServer.address();
    if (!workerAddr || typeof workerAddr === "string") throw new Error("bad worker address");
    const workerBaseUrl = `http://127.0.0.1:${workerAddr.port}`;

    const httpBackend: JobBackendConfig = {
      id: "http_worker",
      kind: "http",
      enabled: true,
      baseUrl: workerBaseUrl,
      fixedArgsPrefix: [],
      allowedHosts: new Set(["127.0.0.1", "localhost"]),
      allowedSchemes: new Set(["http"]),
      workflowDirs: [],
      outputRoots: [outDir],
      timeoutMs: 30_000,
      readOnly: false,
    };
    const cliBackend: JobBackendConfig = {
      id: "sleep_cli",
      kind: "cli",
      enabled: true,
      command: process.execPath,
      fixedArgsPrefix: ["-e", "setTimeout(() => {}, 30000)"],
      allowedHosts: new Set(["127.0.0.1"]),
      allowedSchemes: new Set(["http"]),
      workflowDirs: [],
      outputRoots: [outDir],
      timeoutMs: 30_000,
      readOnly: false,
    };

    const cfg = loadConfig();
    cfg.confDir = confDir;
    cfg.masterBearerFile = path.join(confDir, "master_bearer");
    cfg.ownerCodeFile = path.join(confDir, "owner_code");
    cfg.cookieSecretFile = path.join(confDir, "cookie_secret");
    cfg.storeFile = path.join(confDir, "store.json");
    cfg.listenHost = "127.0.0.1";
    cfg.listenPort = 0;
    cfg.enableDesktopCommander = false;
    cfg.jobRunner = {
      enableJobs: true,
      jobsReadOnly: false,
      maxConcurrentJobs: 4,
      maxArtifactBytes: 1024 * 1024,
      allowedArtifactExts: new Set([".json", ".png"]),
      auditPayload: false,
      backends: new Map<string, JobBackendConfig>([
        ["http_worker", httpBackend],
        ["sleep_cli", cliBackend],
      ]),
    };

    const app: AppInstance = await createApp(cfg, createMockDriver());
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", () => resolve()));
    const addr = app.server.address();
    if (!addr || typeof addr === "string") throw new Error("bad address");
    const base = `http://127.0.0.1:${addr.port}`;
    const master = fs.readFileSync(cfg.masterBearerFile, "utf8").trim();

    cleanups.push(async () => {
      await app.close();
      await new Promise<void>((resolve) => workerServer.close(() => resolve()));
      fs.rmSync(confDir, { recursive: true, force: true });
    });

    expect(app.jobRunner).not.toBeNull();
    const runner = app.jobRunner!;

    // Seed 1 finished job + 2 running HTTP jobs
    const doneJob = await runner.submit({
      backendId: "http_worker",
      paramsJson: JSON.stringify({ done: true }),
    });
    expect(doneJob.state).toBe("succeeded");

    const active1 = await runner.submit({ backendId: "http_worker" });
    const active2 = await runner.submit({ backendId: "http_worker" });
    expect(active1.state).toBe("running");
    expect(active2.state).toBe("running");

    // 1) /_admin/api/status & /_admin/api/jobs expose activeCount, totalCount, and jobs
    const statusRes = await fetch(`${base}/_admin/api/status`, {
      headers: { Authorization: `Bearer ${master}` },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      jobRunner: { enabled: boolean; activeCount: number; totalCount: number; jobs: Array<{ jobId: string }> };
    };
    expect(statusJson.jobRunner.enabled).toBe(true);
    expect(statusJson.jobRunner.activeCount).toBe(2);
    expect(statusJson.jobRunner.totalCount).toBe(3);

    const runningApiRes = await fetch(`${base}/_admin/api/jobs?state=running`, {
      headers: { Authorization: `Bearer ${master}` },
    });
    expect(runningApiRes.status).toBe(200);
    const runningApiJson = (await runningApiRes.json()) as { jobs: Array<{ jobId: string }> };
    expect(runningApiJson.jobs.map((j) => j.jobId).sort()).toEqual([active1.jobId, active2.jobId].sort());

    // 2) /_admin HTML dashboard displays active jobs with stop buttons and historical jobs
    const htmlRes = await fetch(`${base}/_admin`, {
      headers: { Authorization: `Bearer ${master}` },
    });
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("ジョブ管理（JobRunner）");
    expect(html).toContain(active1.jobId);
    expect(html).toContain(active2.jobId);
    expect(html).toContain(doneJob.jobId);
    expect(html).toContain("/_admin/jobs/cancel");

    // 3) Cancel single active job via /_admin/api/jobs/cancel (preserves record in history as cancelled)
    const cancelOneRes = await fetch(`${base}/_admin/api/jobs/cancel`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${master}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "cancel", jobId: active1.jobId }),
    });
    expect(cancelOneRes.status).toBe(200);
    const cancelOneJson = (await cancelOneRes.json()) as { ok: boolean; cancelled: boolean; state: string };
    expect(cancelOneJson).toMatchObject({ ok: true, cancelled: true, state: "cancelled" });
    expect(deletedExternalIds).toEqual([active1.externalId!]);
    expect(runner.getJob(active1.jobId)?.state).toBe("cancelled");

    // 4) Engage KillSwitch via /_admin/api/killswitch -> auto-cancels remaining active2 exactly once
    const ksEngRes = await fetch(`${base}/_admin/api/killswitch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${master}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "engage", reason: "emergency admin stop" }),
    });
    expect(ksEngRes.status).toBe(200);
    const ksEngJson = (await ksEngRes.json()) as {
      ok: boolean;
      killSwitch: { stopped: boolean };
      cancelledJobs: number;
      cancelledJobIds: string[];
    };
    expect(ksEngJson.killSwitch.stopped).toBe(true);
    expect(ksEngJson.cancelledJobs).toBe(1);
    expect(ksEngJson.cancelledJobIds).toEqual([active2.jobId]);
    expect(deletedExternalIds).toEqual([active1.externalId!, active2.externalId!]);
    expect(runner.getJob(active2.jobId)?.state).toBe("cancelled");
    expect(runner.getJob(active2.jobId)?.error).toContain("KillSwitch");

    // Reset KillSwitch
    await fetch(`${base}/_admin/api/killswitch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${master}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "reset" }),
    });

    // 5) Direct killSwitch.engage() (e.g. failsafe corner) auto-cancels a running CLI process
    const cliJob = await runner.submit({ backendId: "sleep_cli" });
    expect(cliJob.state).toBe("running");
    await app.killSwitch.engageAndWait("failsafe corner triggered");
    expect(runner.getJob(cliJob.jobId)?.state).toBe("cancelled");
    expect(runner.getJob(cliJob.jobId)?.error).toContain("failsafe corner");
    app.killSwitch.reset();

    // 6) Creating STOP file while waitAndFetch() is polling auto-cancels the active job
    const stopFileJob = await runner.submit({ backendId: "http_worker" });
    expect(stopFileJob.state).toBe("running");
    const waitPromise = runner.waitAndFetch(stopFileJob.jobId, 5000, 250);
    await new Promise((r) => setTimeout(r, 150));
    fs.writeFileSync(path.join(confDir, "STOP"), "manual stop", "utf8");
    const stoppedRec = await waitPromise;
    expect(stoppedRec.state).toBe("cancelled");
    expect(stoppedRec.error).toContain("stop file present");
    expect(deletedExternalIds).toContain(stopFileJob.externalId!);
    app.killSwitch.reset();

    // 7) Clear finished job history via /_admin/jobs/cancel HTML form
    const clearFormRes = await fetch(`${base}/_admin/jobs/cancel`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${master}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "action=clear_finished",
    });
    expect(clearFormRes.status).toBe(200);
    const clearHtml = await clearFormRes.text();
    expect(clearHtml).toContain("完了済みジョブ履歴 5 件を整理しました。");
    expect(runner.listJobs().totalCount).toBe(0);
  });

  it("exposes TTL retention status and supports /_admin/api/jobs/sweep and /_admin/jobs/sweep", async () => {
    const confDir = fs.mkdtempSync(path.join(os.tmpdir(), "rpc_admin_sweep_"));
    const outDir = path.join(confDir, "jobs_out");
    fs.mkdirSync(outDir, { recursive: true });

    const nowMs = Date.now();
    const oldIso = new Date(nowMs - 72 * 3_600_000).toISOString();
    const oldTime = new Date(nowMs - 72 * 3_600_000);

    const expiredJobDir = path.join(outDir, "job_admin_expired");
    fs.mkdirSync(expiredJobDir, { recursive: true });
    fs.writeFileSync(path.join(expiredJobDir, "out.json"), "{\"expired\":true}", "utf8");

    const orphanDir = path.join(outDir, "job_admin_orphan");
    fs.mkdirSync(orphanDir, { recursive: true });
    const orphanFile = path.join(orphanDir, "orphan.json");
    fs.writeFileSync(orphanFile, "{\"orphan\":true}", "utf8");
    fs.utimesSync(orphanFile, oldTime, oldTime);
    fs.utimesSync(orphanDir, oldTime, oldTime);

    fs.writeFileSync(
      path.join(confDir, "jobs_history.json"),
      JSON.stringify([
        {
          jobId: "job_admin_expired",
          backendId: "local_http",
          kind: "http",
          state: "succeeded",
          createdAt: oldIso,
          updatedAt: oldIso,
          outputDir: expiredJobDir,
          artifacts: [],
        },
      ]),
      "utf8",
    );

    const backend: JobBackendConfig = {
      id: "local_http",
      kind: "http",
      enabled: true,
      baseUrl: "http://127.0.0.1:19999",
      fixedArgsPrefix: [],
      allowedHosts: new Set(["127.0.0.1", "localhost"]),
      allowedSchemes: new Set(["http"]),
      workflowDirs: [],
      outputRoots: [outDir],
      timeoutMs: 15_000,
      readOnly: false,
    };

    const cfg = loadConfig();
    cfg.confDir = confDir;
    cfg.masterBearerFile = path.join(confDir, "master_bearer");
    cfg.ownerCodeFile = path.join(confDir, "owner_code");
    cfg.cookieSecretFile = path.join(confDir, "cookie_secret");
    cfg.storeFile = path.join(confDir, "store.json");
    cfg.listenHost = "127.0.0.1";
    cfg.listenPort = 0;
    cfg.enableDesktopCommander = false;
    cfg.jobRunner = {
      enableJobs: true,
      jobsReadOnly: false,
      maxConcurrentJobs: 2,
      maxArtifactBytes: 1024 * 1024,
      allowedArtifactExts: new Set([".json", ".png"]),
      auditPayload: false,
      retention: {
        artifactTtlHours: 24,
        cleanupIntervalMinutes: 60,
        cleanupOnStartup: false,
        sweepOrphans: false,
        orphanPrefix: "job_",
        keepLatest: 0,
      },
      backends: new Map<string, JobBackendConfig>([["local_http", backend]]),
    };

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

    // 1) Status & HTML dashboard expose TTL retention configuration and sweep controls
    const statusRes = await fetch(`${base}/_admin/api/status`, {
      headers: { Authorization: `Bearer ${master}` },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      jobRunner: { retention: { artifactTtlHours: number; timerActive: boolean; lastSweep: unknown } };
    };
    expect(statusJson.jobRunner.retention.artifactTtlHours).toBe(24);
    expect(statusJson.jobRunner.retention.timerActive).toBe(true);
    expect(statusJson.jobRunner.retention.lastSweep).toBeNull();

    const htmlRes = await fetch(`${base}/_admin`, {
      headers: { Authorization: `Bearer ${master}` },
    });
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("TTL自動クリーンアップ");
    expect(html).toContain("/_admin/jobs/sweep");

    // 2) Dry-run via /_admin/api/jobs/sweep previews both history and orphan cleanup without deleting
    const dryRes = await fetch(`${base}/_admin/api/jobs/sweep`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${master}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ dryRun: true, ttlHours: 24, sweepOrphans: true }),
    });
    expect(dryRes.status).toBe(200);
    const dryJson = (await dryRes.json()) as {
      ok: boolean;
      dryRun: boolean;
      removedJobs: number;
      deletedArtifactDirs: number;
      deletedOrphanDirs: number;
      freedBytes: number;
    };
    expect(dryJson).toMatchObject({
      ok: true,
      dryRun: true,
      removedJobs: 1,
      deletedArtifactDirs: 1,
      deletedOrphanDirs: 1,
    });
    expect(dryJson.freedBytes).toBeGreaterThan(0);
    expect(fs.existsSync(expiredJobDir)).toBe(true);
    expect(fs.existsSync(orphanDir)).toBe(true);

    // 3) Actual execution via /_admin/api/jobs/sweep removes expired job, artifact dir, and orphan dir
    const execRes = await fetch(`${base}/_admin/api/jobs/sweep`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${master}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ dryRun: false, ttlHours: 24, sweepOrphans: true }),
    });
    expect(execRes.status).toBe(200);
    const execJson = (await execRes.json()) as {
      ok: boolean;
      dryRun: boolean;
      removedJobs: number;
      deletedArtifactDirs: number;
      deletedOrphanDirs: number;
    };
    expect(execJson).toMatchObject({
      ok: true,
      dryRun: false,
      removedJobs: 1,
      deletedArtifactDirs: 1,
      deletedOrphanDirs: 1,
    });
    expect(fs.existsSync(expiredJobDir)).toBe(false);
    expect(fs.existsSync(orphanDir)).toBe(false);
    expect(fs.existsSync(outDir)).toBe(true);

    // 4) HTML form POST /_admin/jobs/sweep returns 200 with summary notice
    const formRes = await fetch(`${base}/_admin/jobs/sweep`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${master}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "dryRun=true",
    });
    expect(formRes.status).toBe(200);
    const formHtml = await formRes.text();
    expect(formHtml).toContain("TTL スイープ確認 (Dry-Run)");
  });
});
