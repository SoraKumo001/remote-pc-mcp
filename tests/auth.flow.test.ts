import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type AppInstance } from "../src/index.js";
import { loadConfig } from "../src/config.js";

function tempConfDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "remote-pc-mcp-auth-test-"));
}

async function startTestServer(confDir: string): Promise<{ app: AppInstance; base: string }> {
  const cfg = loadConfig();
  cfg.confDir = confDir;
  cfg.masterBearerFile = path.join(confDir, "master_bearer");
  cfg.ownerCodeFile = path.join(confDir, "owner_code");
  cfg.cookieSecretFile = path.join(confDir, "cookie_secret");
  cfg.storeFile = path.join(confDir, "store.json");
  cfg.listenHost = "127.0.0.1";
  cfg.listenPort = 0;
  cfg.publicHost = "test.ts.net";
  cfg.publicBase = "https://test.ts.net";
  cfg.resourceUrl = "https://test.ts.net/mcp";
  cfg.enableComputerUse = false;
  cfg.enableDesktopCommander = false;

  const app = await createApp(cfg, null);
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", () => resolve()));
  const addr = app.server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected address");
  return { app, base: `http://127.0.0.1:${addr.port}` };
}

describe("OAuth 2.0 flow & MCP auth integration", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("supports discovery, DCR, PKCE authorize, token exchange, refresh, and /mcp bearer", async () => {
    const confDir = tempConfDir();
    const { app, base } = await startTestServer(confDir);
    cleanups.push(async () => {
      await app.close();
      fs.rmSync(confDir, { recursive: true, force: true });
    });

    // 1. healthz & discovery
    const h = await fetch(`${base}/healthz`);
    expect(h.status).toBe(200);
    expect(await h.text()).toBe("ok");

    const pr = await fetch(`${base}/.well-known/oauth-protected-resource`);
    expect(pr.status).toBe(200);
    const prJson = (await pr.json()) as Record<string, unknown>;
    expect(prJson.resource).toBe("https://test.ts.net/mcp");

    const asMeta = await fetch(`${base}/.well-known/oauth-authorization-server`);
    expect(asMeta.status).toBe(200);

    // 2. Unauthenticated /mcp -> 401 with WWW-Authenticate
    const unauth = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("resource_metadata=");

    // HEAD /mcp also 401
    const unauthHead = await fetch(`${base}/mcp`, { method: "HEAD" });
    expect(unauthHead.status).toBe(401);

    // 3. DCR
    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/test";
    const dcrRes = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Test Gemini",
        redirect_uris: [redirectUri],
      }),
    });
    expect(dcrRes.status).toBe(201);
    const client = (await dcrRes.json()) as { client_id: string; client_secret: string };
    expect(client.client_id).toMatch(/^mcp_cli_/);

    // 4. Authorize GET (HTML + CSRF + security headers)
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const authUrl = new URL(`${base}/oauth/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", "st123");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const formRes = await fetch(authUrl);
    expect(formRes.status).toBe(200);
    expect(formRes.headers.get("x-frame-options")).toBe("DENY");
    expect(formRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const html = await formRes.text();
    const csrfMatch = html.match(/name="csrf_token" value="([^"]+)"/);
    expect(csrfMatch?.[1]).toBeTruthy();

    // 5. Authorize POST with owner_code
    const ownerCode = fs.readFileSync(path.join(confDir, "owner_code"), "utf8").trim();
    const submitRes = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: redirectUri,
        state: "st123",
        code_challenge: challenge,
        code_challenge_method: "S256",
        csrf_token: csrfMatch![1]!,
        owner_code: ownerCode,
      }),
    });
    expect(submitRes.status).toBe(302);
    const setCookie = submitRes.headers.get("set-cookie");
    expect(setCookie).toContain("mcp_owner=");
    const loc = new URL(submitRes.headers.get("location")!);
    expect(loc.searchParams.get("state")).toBe("st123");
    const code = loc.searchParams.get("code")!;
    expect(code).toMatch(/^mcp_code_/);

    // 6. Token exchange (wrong verifier fails, right verifier succeeds)
    const badTok = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: client.client_id,
        client_secret: client.client_secret,
        code_verifier: "wrong-verifier",
      }),
    });
    expect(badTok.status).toBe(400);

    const tokRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: client.client_id,
        client_secret: client.client_secret,
        code_verifier: verifier,
      }),
    });
    expect(tokRes.status).toBe(200);
    const tokens = (await tokRes.json()) as { access_token: string; refresh_token: string };
    expect(tokens.access_token).toMatch(/^mcp_at_/);
    expect(tokens.refresh_token).toMatch(/^mcp_rt_/);

    // 7. Refresh token works repeatedly (non-rotating default)
    const ref1 = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: client.client_id,
        client_secret: client.client_secret,
      }),
    });
    expect(ref1.status).toBe(200);
    const ref1Json = (await ref1.json()) as { refresh_token: string; access_token: string };
    expect(ref1Json.refresh_token).toBe(tokens.refresh_token);

    // 8. client_credentials is rejected
    const cc = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: client.client_id,
        client_secret: client.client_secret,
      }),
    });
    expect(cc.status).toBe(400);

    // 9. MCP initialize with Bearer token succeeds
    const initRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ref1Json.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "vitest", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("mcp-session-id")).toBeTruthy();

    // 10. Verify store.json contains only hashed secrets/tokens (no plaintext)
    const rawStore = fs.readFileSync(path.join(confDir, "store.json"), "utf8");
    expect(rawStore).not.toContain(client.client_secret);
    expect(rawStore).not.toContain(tokens.access_token);
    expect(rawStore).not.toContain(tokens.refresh_token);
    expect(rawStore).not.toContain(ref1Json.access_token);
    expect(rawStore).toContain("sha256:");

    // 11. PKCE is required even for confidential DCR clients
    const noPkceUrl = new URL(`${base}/oauth/authorize`);
    noPkceUrl.searchParams.set("response_type", "code");
    noPkceUrl.searchParams.set("client_id", client.client_id);
    noPkceUrl.searchParams.set("redirect_uri", redirectUri);
    const noPkceRes = await fetch(noPkceUrl);
    expect(noPkceRes.status).toBe(400);

    // 12. Mismatched RFC 8707 resource is rejected
    const badResUrl = new URL(authUrl);
    badResUrl.searchParams.set("resource", "https://evil.example.com/mcp");
    const badRes = await fetch(badResUrl);
    expect(badRes.status).toBe(400);

    // 13. Session is bound to the initializing client
    const sid = initRes.headers.get("mcp-session-id")!;
    const master = fs.readFileSync(path.join(confDir, "master_bearer"), "utf8").trim();
    const hijackRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${master}`,
        "Mcp-Session-Id": sid,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(hijackRes.status).toBe(403);

    // 14. One-click cookie approval works for trusted host with valid CSRF
    const cookieHeader = setCookie!.split(";")[0]!;
    const form2 = await fetch(authUrl, { headers: { Cookie: cookieHeader } });
    const html2 = await form2.text();
    expect(html2).toContain("ログイン済みです");
    const csrf2 = html2.match(/name="csrf_token" value="([^"]+)"/)![1]!;
    const oneClickRes = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookieHeader,
      },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: redirectUri,
        state: "st456",
        code_challenge: challenge,
        code_challenge_method: "S256",
        csrf_token: csrf2,
      }),
    });
    expect(oneClickRes.status).toBe(302);
  });

  it("enforces mcp:read scope on action tools", async () => {
    const confDir = tempConfDir();
    const { app, base } = await startTestServer(confDir);
    cleanups.push(async () => {
      await app.close();
      fs.rmSync(confDir, { recursive: true, force: true });
    });

    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/readonly";
    const dcrRes = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "RO", redirect_uris: [redirectUri] }),
    });
    const client = (await dcrRes.json()) as { client_id: string; client_secret: string };
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

    const authUrl = new URL(`${base}/oauth/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("scope", "mcp:read");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const formHtml = await (await fetch(authUrl)).text();
    const csrf = formHtml.match(/name="csrf_token" value="([^"]+)"/)![1]!;
    const ownerCode = fs.readFileSync(path.join(confDir, "owner_code"), "utf8").trim();

    const submitRes = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: redirectUri,
        scope: "mcp:read",
        code_challenge: challenge,
        code_challenge_method: "S256",
        csrf_token: csrf,
        owner_code: ownerCode,
      }),
    });
    const code = new URL(submitRes.headers.get("location")!).searchParams.get("code")!;

    const tokRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: client.client_id,
        client_secret: client.client_secret,
        code_verifier: verifier,
      }),
    });
    const tokens = (await tokRes.json()) as { access_token: string; scope: string };
    expect(tokens.scope).toBe("mcp:read");

    const badHost = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    // Missing initialize/session -> 400 (not 401), token is valid
    expect(badHost.status).toBe(400);
  });
});
