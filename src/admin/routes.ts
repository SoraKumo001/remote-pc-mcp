import type http from "node:http";
import type { AppConfig } from "../config.js";
import {
  ctEq,
  extractBearer,
  parseCookies,
  signOwnerCookie,
  verifyOwnerCookie,
} from "../auth/crypto.js";
import { BodyReadError, readRequestBody, sendJson } from "../auth/routes.js";
import { readSecretFile } from "../auth/secrets.js";
import type { OAuthStore } from "../auth/store.js";
import type { AuditLogger } from "../safety/audit.js";
import type { KillSwitch } from "../safety/killSwitch.js";

export interface AdminServiceOptions {
  config: AppConfig;
  store: OAuthStore;
  killSwitch: KillSwitch;
  audit: AuditLogger;
}

const ADMIN_COOKIE_NAME = "mcp_local_admin";
const LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const PROXY_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "tailscale-user-login",
  "cf-connecting-ip",
];

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sendHtml(
  res: http.ServerResponse,
  status: number,
  html: string,
  extraHeaders: Record<string, string | string[]> = {},
): void {
  const buf = Buffer.from(html, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(buf.length),
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    ...extraHeaders,
  });
  res.end(buf);
}

export function isLoopbackRequest(req: http.IncomingMessage): boolean {
  const remote = req.socket?.remoteAddress ?? "";
  if (!LOOPBACK_ADDRS.has(remote)) return false;
  for (const h of PROXY_HEADERS) {
    if (req.headers[h] !== undefined) return false;
  }
  const host = (req.headers.host ?? "").trim();
  if (!host || !LOOPBACK_HOST_RE.test(host)) return false;
  return true;
}

export class LocalAdminService {
  private readonly config: AppConfig;
  private readonly store: OAuthStore;
  private readonly killSwitch: KillSwitch;
  private readonly audit: AuditLogger;

  constructor(opts: AdminServiceOptions) {
    this.config = opts.config;
    this.store = opts.store;
    this.killSwitch = opts.killSwitch;
    this.audit = opts.audit;
  }

  private getSecrets() {
    return {
      masterBearer: readSecretFile(this.config.masterBearerFile),
      ownerCode: readSecretFile(this.config.ownerCodeFile),
      cookieSecret: readSecretFile(this.config.cookieSecretFile),
    };
  }

  private isAuthenticated(req: http.IncomingMessage): boolean {
    const { masterBearer, ownerCode, cookieSecret } = this.getSecrets();
    const bearer = extractBearer(req.headers.authorization);
    if (bearer && masterBearer && ctEq(bearer, masterBearer)) {
      return true;
    }
    const headerCode = req.headers["x-owner-code"];
    const codeStr = Array.isArray(headerCode) ? headerCode[0] : headerCode;
    if (codeStr && ownerCode && ctEq(codeStr.trim(), ownerCode)) {
      return true;
    }
    const cookies = parseCookies(req.headers.cookie);
    const adminCookie = cookies[ADMIN_COOKIE_NAME];
    if (adminCookie && cookieSecret && verifyOwnerCookie(cookieSecret, adminCookie)) {
      return true;
    }
    return false;
  }

  private buildStatusPayload() {
    const data = this.store.load();
    this.store.purgeExpired(data);

    const clients = Object.entries(data.clients).map(([clientId, c]) => ({
      clientId,
      name: c.name,
      redirectUris: c.redirect_uris,
      created: c.created,
    }));

    const accessTokens = Object.entries(data.access).map(([key, t]) => ({
      id: key,
      preview: `${key.slice(0, 18)}...`,
      clientId: t.client_id,
      scope: t.scope,
      exp: t.exp,
    }));

    const refreshTokens = Object.entries(data.refresh).map(([key, t]) => ({
      id: key,
      preview: `${key.slice(0, 18)}...`,
      clientId: t.client_id,
      scope: t.scope,
      exp: t.exp,
    }));

    return {
      killSwitch: this.killSwitch.check(),
      readOnly: this.config.computerUseReadOnly,
      denyWindows: this.config.computerUseDenyWindows,
      allowWindows: this.config.computerUseAllowWindows,
      allowedApps: [...this.config.computerUseAllowedApps.keys()],
      clients,
      accessTokens,
      refreshTokens,
      recentAudit: this.audit.readRecent(50),
    };
  }

  private revokeItem(type: string, id: string): { revoked: boolean; removedTokens: number } {
    const data = this.store.load();
    let removedTokens = 0;

    if (type === "client") {
      if (!data.clients[id]) return { revoked: false, removedTokens: 0 };
      delete data.clients[id];
      for (const [k, v] of Object.entries(data.access)) {
        if (v.client_id === id) {
          delete data.access[k];
          removedTokens++;
        }
      }
      for (const [k, v] of Object.entries(data.refresh)) {
        if (v.client_id === id) {
          delete data.refresh[k];
          removedTokens++;
        }
      }
      for (const [k, v] of Object.entries(data.codes)) {
        if (v.client_id === id) {
          delete data.codes[k];
        }
      }
      this.store.save(data);
      return { revoked: true, removedTokens };
    }

    if (type === "access") {
      if (!data.access[id]) return { revoked: false, removedTokens: 0 };
      delete data.access[id];
      this.store.save(data);
      return { revoked: true, removedTokens: 1 };
    }

    if (type === "refresh") {
      if (!data.refresh[id]) return { revoked: false, removedTokens: 0 };
      delete data.refresh[id];
      this.store.save(data);
      return { revoked: true, removedTokens: 1 };
    }

    return { revoked: false, removedTokens: 0 };
  }

  private renderLoginPage(errorMsg = ""): string {
    return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>remote-pc-mcp Local Admin</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 2rem; }
  .card { max-width: 420px; margin: 4rem auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 1.5rem; }
  h1 { margin: 0 0 0.5rem; font-size: 1.25rem; }
  p { color: #94a3b8; font-size: 0.9rem; }
  input { width: 100%; box-sizing: border-box; padding: 0.65rem; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; margin: 0.75rem 0; }
  button { width: 100%; padding: 0.7rem; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; cursor: pointer; }
  .err { color: #f87171; font-size: 0.85rem; margin-bottom: 0.5rem; }
</style>
</head>
<body>
  <div class="card">
    <h1>remote-pc-mcp ローカル管理</h1>
    <p>ループバック（127.0.0.1）専用。owner_code を入力してください。</p>
    ${errorMsg ? `<div class="err">${escapeHtml(errorMsg)}</div>` : ""}
    <form method="post" action="/_admin/login">
      <input type="password" name="owner_code" placeholder="owner_code" required autofocus />
      <button type="submit">サインイン</button>
    </form>
  </div>
</body>
</html>`;
  }

  private renderDashboardPage(notice = ""): string {
    const status = this.buildStatusPayload();
    const ks = status.killSwitch;
    const ksBadge = ks.stopped
      ? `<span class="badge err">停止中 (${escapeHtml(ks.reason)})</span>`
      : `<span class="badge ok">稼働中</span>`;

    const clientRows =
      status.clients.length === 0
        ? `<tr><td colspan="4" class="muted">登録済みクライアントはありません</td></tr>`
        : status.clients
            .map(
              (c) => `<tr>
                <td><code>${escapeHtml(c.clientId)}</code></td>
                <td>${escapeHtml(c.name)}</td>
                <td>${escapeHtml(c.redirectUris.join(", "))}</td>
                <td>
                  <form method="post" action="/_admin/revoke" class="inline">
                    <input type="hidden" name="type" value="client" />
                    <input type="hidden" name="id" value="${escapeHtml(c.clientId)}" />
                    <button type="submit" class="btn danger">失効</button>
                  </form>
                </td>
              </tr>`,
            )
            .join("");

    const tokenRows = [
      ...status.accessTokens.map((t) => ({ kind: "access", ...t })),
      ...status.refreshTokens.map((t) => ({ kind: "refresh", ...t })),
    ];
    const tokenHtml =
      tokenRows.length === 0
        ? `<tr><td colspan="4" class="muted">有効なトークンはありません</td></tr>`
        : tokenRows
            .map(
              (t) => `<tr>
                <td>${escapeHtml(t.kind)}</td>
                <td><code>${escapeHtml(t.clientId)}</code></td>
                <td>${escapeHtml(t.scope)}</td>
                <td>
                  <form method="post" action="/_admin/revoke" class="inline">
                    <input type="hidden" name="type" value="${escapeHtml(t.kind)}" />
                    <input type="hidden" name="id" value="${escapeHtml(t.id)}" />
                    <button type="submit" class="btn danger">失効</button>
                  </form>
                </td>
              </tr>`,
            )
            .join("");

    const auditRows =
      status.recentAudit.length === 0
        ? `<tr><td colspan="4" class="muted">監査ログはまだありません</td></tr>`
        : status.recentAudit
            .slice(0, 30)
            .map(
              (a) => `<tr>
                <td><code>${escapeHtml(a.ts)}</code></td>
                <td><code>${escapeHtml(a.tool)}</code></td>
                <td>${a.ok ? '<span class="badge ok">OK</span>' : `<span class="badge err">ERR</span> ${escapeHtml(a.error ?? "")}`}</td>
                <td><code>${escapeHtml(JSON.stringify(a.details ?? {}))}</code></td>
              </tr>`,
            )
            .join("");

    return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>remote-pc-mcp Local Admin</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 1.5rem; }
  .wrap { max-width: 1000px; margin: 0 auto; }
  .top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 1.25rem; margin-bottom: 1rem; }
  h1 { margin: 0; font-size: 1.35rem; }
  h2 { margin: 0 0 0.75rem; font-size: 1.05rem; }
  table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
  th, td { text-align: left; padding: 0.5rem; border-bottom: 1px solid #334155; vertical-align: top; }
  code { background: #0f172a; padding: 0.1rem 0.3rem; border-radius: 4px; word-break: break-all; }
  .badge { display: inline-block; padding: 0.15rem 0.5rem; border-radius: 999px; font-size: 0.78rem; font-weight: 600; }
  .badge.ok { background: #064e3b; color: #6ee7b7; }
  .badge.err { background: #7f1d1d; color: #fca5a5; }
  .btn { padding: 0.45rem 0.85rem; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; cursor: pointer; }
  .btn.danger { background: #dc2626; }
  .btn.secondary { background: #475569; }
  .inline { display: inline; }
  .muted { color: #94a3b8; }
  .notice { background: #1e3a8a; border: 1px solid #3b82f6; padding: 0.6rem 0.9rem; border-radius: 8px; margin-bottom: 1rem; }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <h1>remote-pc-mcp ローカル管理</h1>
    <form method="post" action="/_admin/logout" class="inline"><button class="btn secondary" type="submit">サインアウト</button></form>
  </div>
  ${notice ? `<div class="notice">${escapeHtml(notice)}</div>` : ""}
  <div class="card">
    <h2>KillSwitch 状態</h2>
    <p>${ksBadge}</p>
    <form method="post" action="/_admin/killswitch" class="inline">
      <input type="hidden" name="action" value="engage" />
      <button type="submit" class="btn danger">緊急停止 (Engage)</button>
    </form>
    <form method="post" action="/_admin/killswitch" class="inline">
      <input type="hidden" name="action" value="reset" />
      <button type="submit" class="btn">再開 (Reset)</button>
    </form>
  </div>
  <div class="card">
    <h2>登録済みクライアント</h2>
    <table><thead><tr><th>Client ID</th><th>名前</th><th>Redirect URIs</th><th>操作</th></tr></thead><tbody>${clientRows}</tbody></table>
  </div>
  <div class="card">
    <h2>有効トークン</h2>
    <table><thead><tr><th>種別</th><th>Client ID</th><th>スコープ</th><th>操作</th></tr></thead><tbody>${tokenHtml}</tbody></table>
  </div>
  <div class="card">
    <h2>最新監査ログ（最大30件）</h2>
    <table><thead><tr><th>時刻</th><th>ツール</th><th>結果</th><th>詳細</th></tr></thead><tbody>${auditRows}</tbody></table>
  </div>
</div>
</body>
</html>`;
  }

  async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (!url.pathname.startsWith("/_admin")) return false;

    if (!isLoopbackRequest(req)) {
      sendJson(res, 403, { error: "forbidden", message: "Admin endpoints are restricted to loopback (127.0.0.1)" });
      return true;
    }

    const method = (req.method ?? "GET").toUpperCase();

    if (url.pathname === "/_admin/login" && method === "POST") {
      let raw: Buffer;
      try {
        raw = await readRequestBody(req, 64 * 1024);
      } catch (err) {
        if (err instanceof BodyReadError) sendJson(res, err.statusCode, { error: err.message });
        else sendJson(res, 400, { error: "invalid_request" });
        return true;
      }
      const form = new URLSearchParams(raw.toString("utf8"));
      const submitted = (form.get("owner_code") ?? "").trim();
      const { ownerCode, cookieSecret } = this.getSecrets();
      if (!ownerCode || !submitted || !ctEq(submitted, ownerCode)) {
        sendHtml(res, 401, this.renderLoginPage("owner_code が一致しません。"));
        return true;
      }
      const signed = signOwnerCookie(cookieSecret, 8 * 3600);
      res.writeHead(303, {
        Location: "/_admin",
        "Set-Cookie": `${ADMIN_COOKIE_NAME}=${signed}; Path=/_admin; HttpOnly; SameSite=Strict; Max-Age=${8 * 3600}`,
      });
      res.end();
      return true;
    }

    if (url.pathname === "/_admin/logout" && method === "POST") {
      res.writeHead(303, {
        Location: "/_admin",
        "Set-Cookie": `${ADMIN_COOKIE_NAME}=; Path=/_admin; HttpOnly; SameSite=Strict; Max-Age=0`,
      });
      res.end();
      return true;
    }

    if (!this.isAuthenticated(req)) {
      if (url.pathname.startsWith("/_admin/api/")) {
        sendJson(res, 401, { error: "unauthorized" });
      } else {
        sendHtml(res, 200, this.renderLoginPage());
      }
      return true;
    }

    if (url.pathname === "/_admin" && method === "GET") {
      sendHtml(res, 200, this.renderDashboardPage());
      return true;
    }

    if (url.pathname === "/_admin/api/status" && method === "GET") {
      sendJson(res, 200, this.buildStatusPayload());
      return true;
    }

    if (
      (url.pathname === "/_admin/api/killswitch" || url.pathname === "/_admin/killswitch") &&
      method === "POST"
    ) {
      let raw: Buffer;
      try {
        raw = await readRequestBody(req, 64 * 1024);
      } catch (err) {
        if (err instanceof BodyReadError) sendJson(res, err.statusCode, { error: err.message });
        else sendJson(res, 400, { error: "invalid_request" });
        return true;
      }
      const isApi = url.pathname.startsWith("/_admin/api/");
      let action = "";
      let reason = "";
      if (isApi) {
        try {
          const body = JSON.parse(raw.toString("utf8") || "{}") as Record<string, unknown>;
          action = String(body.action ?? "");
          reason = String(body.reason ?? "");
        } catch {
          sendJson(res, 400, { error: "invalid_json" });
          return true;
        }
      } else {
        const form = new URLSearchParams(raw.toString("utf8"));
        action = form.get("action") ?? "";
        reason = form.get("reason") ?? "";
      }

      if (action === "engage") {
        this.killSwitch.engage(reason || "engaged via local admin");
        this.audit.log({ tool: "_admin.killswitch", ok: true, actor: "local-admin", details: { action: "engage" } });
      } else if (action === "reset") {
        this.killSwitch.reset();
        this.audit.log({ tool: "_admin.killswitch", ok: true, actor: "local-admin", details: { action: "reset" } });
      } else {
        sendJson(res, 400, { error: "invalid_action", message: "Use 'engage' or 'reset'" });
        return true;
      }

      if (isApi) {
        sendJson(res, 200, { ok: true, killSwitch: this.killSwitch.check() });
      } else {
        sendHtml(
          res,
          200,
          this.renderDashboardPage(action === "reset" ? "KillSwitch を解除しました。" : "KillSwitch を有効化しました。"),
        );
      }
      return true;
    }

    if (
      (url.pathname === "/_admin/api/revoke" || url.pathname === "/_admin/revoke") &&
      method === "POST"
    ) {
      let raw: Buffer;
      try {
        raw = await readRequestBody(req, 64 * 1024);
      } catch (err) {
        if (err instanceof BodyReadError) sendJson(res, err.statusCode, { error: err.message });
        else sendJson(res, 400, { error: "invalid_request" });
        return true;
      }
      const isApi = url.pathname.startsWith("/_admin/api/");
      let type = "";
      let id = "";
      if (isApi) {
        try {
          const body = JSON.parse(raw.toString("utf8") || "{}") as Record<string, unknown>;
          type = String(body.type ?? "");
          id = String(body.id ?? "");
        } catch {
          sendJson(res, 400, { error: "invalid_json" });
          return true;
        }
      } else {
        const form = new URLSearchParams(raw.toString("utf8"));
        type = form.get("type") ?? "";
        id = form.get("id") ?? "";
      }

      const resRevoke = this.revokeItem(type, id);
      this.audit.log({
        tool: "_admin.revoke",
        ok: resRevoke.revoked,
        actor: "local-admin",
        details: { type, revoked: resRevoke.revoked, removedTokens: resRevoke.removedTokens },
      });
      if (isApi) {
        sendJson(res, resRevoke.revoked ? 200 : 404, resRevoke);
      } else {
        sendHtml(
          res,
          200,
          this.renderDashboardPage(
            resRevoke.revoked ? `${type} を失効しました。` : "対象のアイテムが見つかりませんでした。",
          ),
        );
      }
      return true;
    }

    sendJson(res, 404, { error: "not_found" });
    return true;
  }
}
