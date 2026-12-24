import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, normalizeHotkeyString } from "../src/config.js";
import { createApp, type AppInstance } from "../src/index.js";
import { ComfyUiJobAdapter } from "../src/jobs/adapters/comfyui.js";

describe("Security regression tests", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function startServer() {
    const confDir = fs.mkdtempSync(path.join(os.tmpdir(), "rpc-sec-reg-"));
    const cfg = loadConfig();
    cfg.confDir = confDir;
    cfg.masterBearerFile = path.join(confDir, "master_bearer");
    cfg.ownerCodeFile = path.join(confDir, "owner_code");
    cfg.cookieSecretFile = path.join(confDir, "cookie_secret");
    cfg.storeFile = path.join(confDir, "store.json");
    cfg.listenHost = "127.0.0.1";
    cfg.listenPort = 0;
    cfg.enableDesktopCommander = false;
    cfg.enableComputerUse = false;

    const app: AppInstance = await createApp(cfg, null);
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", () => resolve()));
    const addr = app.server.address();
    if (!addr || typeof addr === "string") throw new Error("bad address");
    const base = `http://127.0.0.1:${addr.port}`;
    cleanups.push(async () => {
      await app.close();
      fs.rmSync(confDir, { recursive: true, force: true });
    });
    return { app, base, confDir, cfg };
  }

  it("rejects Object.prototype bearer tokens and sha256: pass-the-hash on /mcp", async () => {
    const { base, confDir } = await startServer();

    for (const badToken of ["toString", "constructor", "valueOf", "hasOwnProperty"]) {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${badToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(res.status, `expected 401 for Bearer ${badToken}`).toBe(401);
    }

    // Seed a hashed access token and verify presenting its sha256: hash is rejected
    const rawToken = "mcp_at_secret_test_value_12345";
    const hashKey = `sha256:${crypto.createHash("sha256").update(rawToken).digest("hex")}`;
    fs.writeFileSync(
      path.join(confDir, "store.json"),
      JSON.stringify({
        clients: {},
        codes: {},
        refresh: {},
        access: {
          [hashKey]: {
            client_id: "test-client",
            scope: "mcp:read mcp:write",
            exp: Date.now() / 1000 + 3600,
          },
        },
      }),
      "utf8",
    );

    const pthRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hashKey}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(pthRes.status).toBe(401);
  });

  it("rejects forged mcp_local_admin cookies on /_admin/api/*", async () => {
    const { base } = await startServer();

    const forged = await fetch(`${base}/_admin/api/status`, {
      headers: { Cookie: "mcp_local_admin=x" },
    });
    expect(forged.status).toBe(401);
  });

  it("normalizes duplicate non-modifier keys and zero-padded function keys in hotkeys", () => {
    expect(normalizeHotkeyString("win+r+r")).toBe("win+r");
    expect(normalizeHotkeyString("ctrl+alt+delete+delete")).toBe("ctrl+alt+delete");
    expect(normalizeHotkeyString("alt+f04")).toBe("alt+f4");
    expect(normalizeHotkeyString("ALT + F004")).toBe("alt+f4");
  });

  it("rejects prototype-polluting inputImages and non-object paramsJson in ComfyUiJobAdapter", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rpc-comfy-sec-"));
    cleanups.push(async () => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const wfPath = path.join(tmpDir, "wf.json");
    fs.writeFileSync(
      wfPath,
      JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { text: "hi" } } }),
      "utf8",
    );
    const adapter = new ComfyUiJobAdapter();
    const backend = {
      id: "comfy_sec",
      kind: "comfyui" as const,
      enabled: true,
      baseUrl: "http://127.0.0.1:18188",
      fixedArgsPrefix: [],
      allowedHosts: new Set(["127.0.0.1"]),
      allowedSchemes: new Set(["http"]),
      workflowDirs: [tmpDir],
      outputRoots: [tmpDir],
      timeoutMs: 5000,
      readOnly: false,
    };

    const ac = new AbortController();
    await expect(
      adapter.submit(
        backend,
        { backendId: "comfy_sec", paramsJson: "null" },
        wfPath,
        tmpDir,
        ac.signal,
      ),
    ).rejects.toThrow(/JSON object/i);

    const protoInputImages = JSON.parse(
      JSON.stringify({ __proto__: null }),
    ) as Record<string, string>;
    Object.defineProperty(protoInputImages, "__proto__", {
      value: path.join(tmpDir, "x.png"),
      enumerable: true,
    });
    await expect(
      adapter.submit(
        backend,
        { backendId: "comfy_sec", inputImages: protoInputImages },
        wfPath,
        tmpDir,
        ac.signal,
      ),
    ).rejects.toThrow(/does not exist/i);

    expect(({} as Record<string, unknown>).inputs).toBeUndefined();
  });
});
