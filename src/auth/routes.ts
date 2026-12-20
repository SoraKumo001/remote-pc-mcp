import type http from "node:http";
import crypto from "node:crypto";
import type { AppConfig } from "../config.js";
import { renderApprovePage } from "./approvePage.js";
import {
  createCsrfToken,
  ctEq,
  extractBearer,
  isRedirectTrusted,
  newId,
  parseCookies,
  parseScopeList,
  pkceS256,
  redirectHost,
  signOwnerCookie,
  validRedirectUri,
  verifyCsrfToken,
  verifyOwnerCookie,
} from "./crypto.js";
import { SlidingWindowLimiter } from "./rateLimit.js";
import { readSecretFile } from "./secrets.js";
import { hashStoreKey, isHashedValue, OAuthStore } from "./store.js";

export interface AuthServiceOptions {
  config: AppConfig;
  store: OAuthStore;
}

export class BodyReadError extends Error {
  constructor(
    public readonly statusCode: 400 | 413,
    message: string,
  ) {
    super(message);
  }
}

export function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(payload.length),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

export async function readRequestBody(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  // Reject ambiguous Transfer-Encoding + Content-Length
  const hasTe = Boolean(req.headers["transfer-encoding"]);
  const rawCl = req.headers["content-length"];
  if (hasTe && rawCl !== undefined) {
    throw new BodyReadError(400, "ambiguous Content-Length and Transfer-Encoding");
  }
  if (rawCl !== undefined) {
    const clStr = Array.isArray(rawCl) ? rawCl[0] : rawCl;
    if (!clStr || !/^\d+$/.test(clStr.trim())) {
      throw new BodyReadError(400, "invalid Content-Length");
    }
    const cl = Number.parseInt(clStr.trim(), 10);
    if (cl > maxBytes) {
      throw new BodyReadError(413, "request body too large");
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      req.removeAllListeners("data");
      req.removeAllListeners("end");
      req.removeAllListeners("error");
      reject(err);
    };

    req.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        req.resume(); // drain or close
        fail(new BodyReadError(413, "request body too large"));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => fail(err));
  });
}

function parseForm(raw: string): URLSearchParams {
  return new URLSearchParams(raw);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class OAuthService {
  private readonly config: AppConfig;
  private readonly store: OAuthStore;
  private readonly authFailLimiter: SlidingWindowLimiter;
  private readonly dcrLimiter: SlidingWindowLimiter;

  constructor(opts: AuthServiceOptions) {
    this.config = opts.config;
    this.store = opts.store;
    this.authFailLimiter = new SlidingWindowLimiter(
      opts.config.authFailWindow,
      opts.config.authFailMax,
    );
    this.dcrLimiter = new SlidingWindowLimiter(
      opts.config.dcrWindow,
      opts.config.dcrMaxPerWindow,
    );
  }

  private getValidOwnerCookie(
    req: http.IncomingMessage,
  ): { value: string; exp: number } | null {
    const secret = readSecretFile(this.config.cookieSecretFile);
    if (!secret) return null;
    const cookies = parseCookies(req.headers.cookie);
    const val = cookies[this.config.ownerCookieName];
    if (!val) return null;
    const verified = verifyOwnerCookie(val, secret);
    if (!verified.valid) return null;
    return { value: val, exp: verified.exp };
  }

  private refreshExp(): number {
    if (this.config.refreshTtl <= 0) return 0;
    return Date.now() / 1000 + this.config.refreshTtl;
  }

  private validateScope(rawScope: string | null | undefined): { ok: true; scope: string } | { ok: false } {
    const requested = parseScopeList(rawScope ?? "");
    if (requested.length === 0) {
      return { ok: true, scope: this.config.scopes.join(" ") };
    }
    const allowed = new Set(this.config.scopes);
    for (const s of requested) {
      if (!allowed.has(s)) return { ok: false };
    }
    return { ok: true, scope: Array.from(new Set(requested)).join(" ") };
  }

  private validResource(resource: string): boolean {
    return !resource || resource === this.config.resourceUrl;
  }

  checkBearerAuth(req: http.IncomingMessage): {
    ok: boolean;
    who?: string;
    scopes?: string[];
    reason?: "missing" | "invalid";
  } {
    const token = extractBearer(req.headers.authorization);
    if (!token) return { ok: false, reason: "missing" };

    const master = readSecretFile(this.config.masterBearerFile);
    if (master && ctEq(token, master)) {
      return { ok: true, who: "master", scopes: [...this.config.scopes] };
    }

    const data = this.store.load();
    const rec = data.access[hashStoreKey(token)] ?? data.access[token];
    if (!rec) return { ok: false, reason: "invalid" };
    if (rec.exp && rec.exp <= Date.now() / 1000) {
      return { ok: false, reason: "invalid" };
    }
    const scopes = parseScopeList(rec.scope);
    return {
      ok: true,
      who: rec.client_id,
      scopes: scopes.length > 0 ? scopes : [...this.config.scopes],
    };
  }

  sendUnauthorized(req: http.IncomingMessage, res: http.ServerResponse, reason: "missing" | "invalid"): void {
    const why = reason === "invalid" ? "unknown or expired" : "no";
    console.log(`${req.socket.remoteAddress ?? "?"} 401 ${req.method} /mcp: ${why} bearer token`);
    sendJson(
      res,
      401,
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32001,
          message: `missing or invalid Bearer token. Use OAuth flow at ${this.config.publicBase}/.well-known/oauth-authorization-server`,
        },
      },
      {
        "WWW-Authenticate": `Bearer resource_metadata="${this.config.publicBase}/.well-known/oauth-protected-resource"`,
      },
    );
  }

  /** Handles OAuth / well-known routes. Returns true if handled. */
  async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const p = url.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    if (p === "/.well-known/oauth-protected-resource") {
      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Content-Length": "0",
        });
        res.end();
        return true;
      }
      sendJson(
        res,
        200,
        {
          resource: this.config.resourceUrl,
          authorization_servers: [this.config.publicBase],
          scopes_supported: this.config.scopes,
          bearer_methods_supported: ["header"],
        },
        { "Access-Control-Allow-Origin": "*" },
      );
      return true;
    }

    if (p === "/.well-known/oauth-authorization-server") {
      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Content-Length": "0",
        });
        res.end();
        return true;
      }
      sendJson(
        res,
        200,
        {
          issuer: this.config.publicBase,
          authorization_endpoint: `${this.config.publicBase}/oauth/authorize`,
          token_endpoint: `${this.config.publicBase}/oauth/token`,
          registration_endpoint: `${this.config.publicBase}/oauth/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: [
            "client_secret_basic",
            "client_secret_post",
            "none",
          ],
          scopes_supported: this.config.scopes,
        },
        { "Access-Control-Allow-Origin": "*" },
      );
      return true;
    }

    if (p === "/oauth/register") {
      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Content-Length": "0",
        });
        res.end();
        return true;
      }
      if (method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return true;
      }
      await this.handleDcr(req, res);
      return true;
    }

    if (p === "/oauth/authorize") {
      if (method === "OPTIONS") {
        // Do not emit permissive CORS on /oauth/authorize (matches proxy/server.py)
        res.writeHead(204, { "Content-Length": "0" });
        res.end();
        return true;
      }
      if (method === "GET") {
        this.handleAuthorizeForm(req, res, url);
      } else if (method === "POST") {
        await this.handleAuthorizeSubmit(req, res);
      } else {
        sendJson(res, 405, { error: "method_not_allowed" });
      }
      return true;
    }

    if (p === "/oauth/token") {
      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Content-Length": "0",
        });
        res.end();
        return true;
      }
      if (method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return true;
      }
      await this.handleToken(req, res);
      return true;
    }

    return false;
  }

  private handleBodyError(res: http.ServerResponse, err: unknown): void {
    if (err instanceof BodyReadError) {
      sendJson(res, err.statusCode, {
        error: err.statusCode === 413 ? "payload_too_large" : "invalid_request",
        error_description: err.message,
      });
      return;
    }
    sendJson(res, 400, { error: "invalid_request" });
  }

  private async handleDcr(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const rate = this.dcrLimiter.allowAndRecord();
    if (!rate.ok) {
      sendJson(
        res,
        429,
        { error: "too_many_requests" },
        { "Retry-After": String(rate.retryAfter) },
      );
      return;
    }

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, this.config.maxBodyBytes);
    } catch (err) {
      this.handleBodyError(res, err);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8") || "{}");
    } catch {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }
    const body = parsed as Record<string, unknown>;
    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
      sendJson(res, 400, { error: "invalid_redirect_uri" });
      return;
    }
    if (redirectUris.length > this.config.maxRedirectUris) {
      sendJson(res, 400, {
        error: "invalid_redirect_uri",
        error_description: "too many redirect_uris",
      });
      return;
    }
    for (const u of redirectUris) {
      if (!validRedirectUri(u, this.config.maxRedirectUriLen)) {
        sendJson(res, 400, {
          error: "invalid_redirect_uri",
          error_description: `bad redirect_uri: ${String(u).slice(0, 200)}`,
        });
        return;
      }
    }

    const clientId = newId("mcp_cli", 12);
    const clientSecret = crypto.randomBytes(32).toString("base64url");
    const data = this.store.load();
    this.store.purgeExpired(data);

    const clientIds = Object.keys(data.clients);
    if (clientIds.length >= this.config.dcrMaxClients) {
      const activeCids = new Set<string>();
      for (const v of Object.values(data.access)) activeCids.add(v.client_id);
      for (const v of Object.values(data.refresh)) activeCids.add(v.client_id);
      const evictable = Object.entries(data.clients)
        .filter(([cid]) => !activeCids.has(cid))
        .sort((a, b) => (a[1].created ?? 0) - (b[1].created ?? 0));
      while (Object.keys(data.clients).length >= this.config.dcrMaxClients && evictable.length > 0) {
        const victim = evictable.shift()!;
        delete data.clients[victim[0]];
      }
      if (Object.keys(data.clients).length >= this.config.dcrMaxClients) {
        sendJson(res, 429, {
          error: "too_many_requests",
          error_description: "client registration limit reached",
        });
        return;
      }
    }

    data.clients[clientId] = {
      secret: hashStoreKey(clientSecret),
      redirect_uris: redirectUris as string[],
      name: String(body.client_name ?? "").slice(0, 120),
      created: Math.floor(Date.now() / 1000),
    };
    this.store.save(data);

    sendJson(res, 201, {
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "client_secret_post",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: this.config.scopes.join(" "),
    });
  }

  private handleAuthorizeForm(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): void {
    const q = url.searchParams;
    const clientId = q.get("client_id") ?? "";
    const redirectUri = q.get("redirect_uri") ?? "";
    const state = q.get("state") ?? "";
    const scope = q.get("scope") ?? this.config.scopes.join(" ");
    const challenge = q.get("code_challenge") ?? "";
    const method = q.get("code_challenge_method") ?? "S256";
    const rtype = q.get("response_type") ?? "";
    const resource = q.get("resource") ?? "";

    if (rtype !== "code" || !clientId || !redirectUri) {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }

    const data = this.store.load();
    const cli = data.clients[clientId];
    if (!cli) {
      sendJson(res, 400, {
        error: "invalid_client",
        error_description: "client is not registered",
      });
      return;
    }
    if (!cli.redirect_uris.includes(redirectUri) || !validRedirectUri(redirectUri)) {
      sendJson(res, 400, { error: "invalid_redirect_uri" });
      return;
    }
    if (!challenge || method !== "S256") {
      sendJson(res, 400, {
        error: "invalid_request",
        error_description: "PKCE (S256) is required",
      });
      return;
    }
    if (!this.validResource(resource)) {
      sendJson(res, 400, {
        error: "invalid_target",
        error_description: "resource does not match server resource URL",
      });
      return;
    }
    const scopeCheck = this.validateScope(scope);
    if (!scopeCheck.ok) {
      sendJson(res, 400, { error: "invalid_scope" });
      return;
    }

    const cookie = this.getValidOwnerCookie(req);
    const cookieVal = cookie?.value ?? "";
    const cookieSecret = readSecretFile(this.config.cookieSecretFile);
    const csrfToken = createCsrfToken(
      cookieSecret,
      cookieVal,
      clientId,
      redirectUri,
      this.config.csrfTtl,
    );
    const trusted = isRedirectTrusted(redirectUri, this.config.trustedRedirectHosts);
    const { html, csp } = renderApprovePage({
      clientId,
      clientName: cli.name ?? "",
      redirectUri,
      redirectHost: redirectHost(redirectUri),
      trusted,
      hasValidCookie: Boolean(cookie),
      csrfToken,
      state,
      scope: scopeCheck.scope,
      codeChallenge: challenge,
      codeChallengeMethod: method,
      resource,
    });

    const page = Buffer.from(html, "utf8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(page.length),
      "Cache-Control": "no-store",
      "Content-Security-Policy": csp,
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    res.end(page);
  }

  private async handleAuthorizeSubmit(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    let raw: Buffer;
    try {
      raw = await readRequestBody(req, this.config.maxBodyBytes);
    } catch (err) {
      this.handleBodyError(res, err);
      return;
    }

    const form = parseForm(raw.toString("utf8"));
    const clientId = form.get("client_id") ?? "";
    const redirectUri = form.get("redirect_uri") ?? "";
    const state = form.get("state") ?? "";
    const scope = form.get("scope") || this.config.scopes.join(" ");
    const challenge = form.get("code_challenge") ?? "";
    const method = form.get("code_challenge_method") || "S256";
    const resource = form.get("resource") ?? "";
    const csrfSubmitted = form.get("csrf_token") ?? "";

    const cookie = this.getValidOwnerCookie(req);
    const cookieVal = cookie?.value ?? "";
    const cookieSecret = readSecretFile(this.config.cookieSecretFile);
    const trusted = isRedirectTrusted(redirectUri, this.config.trustedRedirectHosts);

    const oneClickOk =
      Boolean(cookie) &&
      trusted &&
      verifyCsrfToken(csrfSubmitted, cookieSecret, cookieVal, clientId, redirectUri);

    let via: "cookie" | "owner_code";
    if (oneClickOk) {
      via = "cookie";
    } else {
      const staleOneClick = Boolean(cookie) && trusted;
      const supplied = form.get("owner_code") ?? "";
      if (staleOneClick && !supplied) {
        sendJson(res, 403, {
          error: "invalid_csrf",
          error_description:
            "approval page is stale or was not issued for this login; reload it and try again",
        });
        return;
      }

      const limited = this.authFailLimiter.check();
      if (limited.limited) {
        sendJson(
          res,
          429,
          { error: "too_many_requests" },
          { "Retry-After": String(limited.retryAfter) },
        );
        return;
      }

      const owner = readSecretFile(this.config.ownerCodeFile);
      if (owner && ctEq(supplied, owner)) {
        this.authFailLimiter.clear();
        via = "owner_code";
      } else {
        this.authFailLimiter.record();
        if (this.config.authFailDelayMs > 0) {
          await sleep(this.config.authFailDelayMs);
        }
        sendJson(res, 403, { error: "access_denied" });
        return;
      }
    }

    const data = this.store.load();
    const cli = data.clients[clientId];
    if (!cli || !cli.redirect_uris.includes(redirectUri) || !validRedirectUri(redirectUri)) {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }
    if (!challenge || method !== "S256") {
      sendJson(res, 400, {
        error: "invalid_request",
        error_description: "PKCE (S256) is required",
      });
      return;
    }
    if (!this.validResource(resource)) {
      sendJson(res, 400, {
        error: "invalid_target",
        error_description: "resource does not match server resource URL",
      });
      return;
    }
    const scopeCheck = this.validateScope(scope);
    if (!scopeCheck.ok) {
      sendJson(res, 400, { error: "invalid_scope" });
      return;
    }

    const code = newId("mcp_code", 24);
    data.codes[hashStoreKey(code)] = {
      client_id: clientId,
      redirect_uri: redirectUri,
      challenge,
      method,
      scope: scopeCheck.scope,
      resource,
      exp: Date.now() / 1000 + this.config.codeTtl,
      used: false,
    };
    this.store.save(data);

    console.log(
      `${req.socket.remoteAddress ?? "?"} approved client=${clientId} redirect_host=${redirectHost(redirectUri)} via=${via}`,
    );

    const qs = new URLSearchParams(state ? { code, state } : { code }).toString();
    const dest = `${redirectUri}${redirectUri.includes("?") ? "&" : "?"}${qs}`;

    const headers: Record<string, string> = {
      Location: dest,
      "Cache-Control": "no-store",
      "Content-Length": "0",
    };

    const shouldSetCookie =
      via === "owner_code" ||
      !cookie ||
      cookie.exp - Date.now() / 1000 < this.config.ownerCookieTtl / 2;
    if (shouldSetCookie && cookieSecret) {
      const val = signOwnerCookie(cookieSecret, this.config.ownerCookieTtl);
      headers["Set-Cookie"] =
        `${this.config.ownerCookieName}=${val}; Max-Age=${this.config.ownerCookieTtl}; Path=/oauth; HttpOnly; Secure; SameSite=Lax`;
    }

    res.writeHead(302, headers);
    res.end();
  }

  private authenticateClient(
    req: http.IncomingMessage,
    form: URLSearchParams,
    data: ReturnType<OAuthStore["load"]>,
  ): { clientId: string; authed: boolean } {
    const auth = req.headers.authorization ?? "";
    let cid = form.get("client_id") ?? "";
    let csec = form.get("client_secret") ?? "";

    if (auth.toLowerCase().startsWith("basic ")) {
      try {
        const decoded = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8");
        const colon = decoded.indexOf(":");
        if (colon < 0) return { clientId: "", authed: false };
        cid = decoded.slice(0, colon);
        csec = decoded.slice(colon + 1);
      } catch {
        return { clientId: "", authed: false };
      }
    }

    const cli = cid ? data.clients[cid] : undefined;
    if (!cli) return { clientId: cid, authed: false };
    if (cli.secret) {
      const matches = isHashedValue(cli.secret)
        ? ctEq(hashStoreKey(csec), cli.secret)
        : ctEq(csec, cli.secret);
      if (!csec || !matches) {
        return { clientId: cid, authed: false };
      }
      return { clientId: cid, authed: true };
    }
    return { clientId: cid, authed: true };
  }

  private async handleToken(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    let raw: Buffer;
    try {
      raw = await readRequestBody(req, this.config.maxBodyBytes);
    } catch (err) {
      this.handleBodyError(res, err);
      return;
    }

    const ctype = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    let form: URLSearchParams;
    if (ctype === "application/json") {
      try {
        const j = JSON.parse(raw.toString("utf8") || "{}");
        if (!j || typeof j !== "object" || Array.isArray(j)) {
          sendJson(res, 400, { error: "invalid_request" });
          return;
        }
        form = new URLSearchParams();
        for (const [k, v] of Object.entries(j as Record<string, unknown>)) {
          form.set(k, String(v));
        }
      } catch {
        sendJson(res, 400, { error: "invalid_request" });
        return;
      }
    } else {
      form = parseForm(raw.toString("utf8"));
    }

    const grant = form.get("grant_type") ?? "";
    if (grant === "authorization_code") {
      this.grantAuthorizationCode(req, res, form);
      return;
    }
    if (grant === "refresh_token") {
      this.grantRefreshToken(req, res, form);
      return;
    }
    sendJson(res, 400, { error: "unsupported_grant_type" });
  }

  private issueAccess(
    data: ReturnType<OAuthStore["load"]>,
    clientId: string,
    scope: string,
  ): string {
    const at = newId("mcp_at", 32);
    data.access[hashStoreKey(at)] = {
      client_id: clientId,
      scope,
      exp: Date.now() / 1000 + this.config.accessTtl,
    };
    return at;
  }

  private grantAuthorizationCode(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    form: URLSearchParams,
  ): void {
    const code = form.get("code") ?? "";
    const verifier = form.get("code_verifier") ?? "";
    const redirectUri = form.get("redirect_uri") ?? "";
    const resource = form.get("resource") ?? "";
    if (!code || !redirectUri) {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }
    if (!this.validResource(resource)) {
      sendJson(res, 400, {
        error: "invalid_target",
        error_description: "resource does not match server resource URL",
      });
      return;
    }

    const data = this.store.load();
    this.store.purgeExpired(data);
    const { clientId, authed } = this.authenticateClient(req, form, data);
    const codeKey = data.codes[hashStoreKey(code)] ? hashStoreKey(code) : code;
    const rec = data.codes[codeKey];
    if (!rec || rec.used) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }
    if (rec.client_id !== clientId || !authed) {
      sendJson(res, 400, { error: "invalid_client" });
      return;
    }
    if (rec.redirect_uri !== redirectUri) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }
    if (!rec.challenge || (rec.method || "S256") !== "S256") {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }
    if (!verifier || !ctEq(pkceS256(verifier), rec.challenge)) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }

    rec.used = true;
    delete data.codes[codeKey];
    const scope = rec.scope || this.config.scopes.join(" ");
    const at = this.issueAccess(data, clientId, scope);
    const rt = newId("mcp_rt", 32);
    data.refresh[hashStoreKey(rt)] = {
      client_id: clientId,
      scope,
      exp: this.refreshExp(),
    };
    this.store.save(data);

    sendJson(res, 200, {
      access_token: at,
      token_type: "Bearer",
      expires_in: this.config.accessTtl,
      refresh_token: rt,
      scope,
    });
  }

  private grantRefreshToken(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    form: URLSearchParams,
  ): void {
    const rtSubmitted = form.get("refresh_token") ?? "";
    const resource = form.get("resource") ?? "";
    if (!rtSubmitted) {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }
    if (!this.validResource(resource)) {
      sendJson(res, 400, {
        error: "invalid_target",
        error_description: "resource does not match server resource URL",
      });
      return;
    }

    const data = this.store.load();
    this.store.purgeExpired(data);
    const { clientId, authed } = this.authenticateClient(req, form, data);
    const rtKey = data.refresh[hashStoreKey(rtSubmitted)] ? hashStoreKey(rtSubmitted) : rtSubmitted;
    const rec = data.refresh[rtKey];
    if (!rec || rec.client_id !== clientId || !authed) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }

    const scope = rec.scope ?? "";
    const at = this.issueAccess(data, clientId, scope);
    let rt = rtSubmitted;
    if (this.config.refreshRotate) {
      delete data.refresh[rtKey];
      rt = newId("mcp_rt", 32);
      data.refresh[hashStoreKey(rt)] = {
        client_id: clientId,
        scope,
        exp: this.refreshExp(),
      };
    }
    this.store.save(data);

    sendJson(res, 200, {
      access_token: at,
      token_type: "Bearer",
      expires_in: this.config.accessTtl,
      refresh_token: rt,
      scope,
    });
  }
}
