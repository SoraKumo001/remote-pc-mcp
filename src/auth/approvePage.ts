function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatScopeBadges(scope: string): string {
  const scopes = scope
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (scopes.length === 0) return `<span class="scope-badge">default</span>`;
  return scopes
    .map((s) => {
      const label =
        s === "mcp:write"
          ? `${escapeHtml(s)}（操作）`
          : s === "mcp:read"
            ? `${escapeHtml(s)}（参照）`
            : escapeHtml(s);
      const cls = s === "mcp:write" ? "scope-badge scope-write" : "scope-badge";
      return `<span class="${cls}">${label}</span>`;
    })
    .join(" ");
}

export interface ApprovePageParams {
  clientId: string;
  clientName: string;
  redirectUri: string;
  redirectHost: string;
  trusted: boolean;
  hasValidCookie: boolean;
  csrfToken: string;
  state: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  resource: string;
}

export function renderApprovePage(p: ApprovePageParams): {
  html: string;
  csp: string;
} {
  const esc = escapeHtml;
  const trimmedName = p.clientName.trim();
  const clientDisplay = trimmedName
    ? `<span class="client-name">${esc(trimmedName)}</span><span class="client-sub">自己申告・未検証</span>`
    : `<span class="client-name">名称未設定</span>`;

  const hostBadge = p.trusted
    ? `<span class="status-badge badge-trusted" aria-label="信頼済みホスト">✓ 信頼済み</span>`
    : `<span class="status-badge badge-warn" aria-label="未登録ホスト">⚠ 未登録</span>`;

  const authBlock =
    p.hasValidCookie && p.trusted
      ? `<div class="session-box" role="status">
  <svg class="icon-sm icon-ok" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
    <path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.857-9.809a.75.75 0 00-1.214-.882l-3.483 4.79-1.88-1.88a.75.75 0 10-1.06 1.061l2.5 2.5a.75.75 0 001.137-.089l4-5.5z" clip-rule="evenodd"/>
  </svg>
  <p class="session-text">ログイン済みです。ボタンを押すだけで承認できます。</p>
</div>`
      : `<div class="field">
  <label for="owner_code">オーナーコード <span class="req" aria-hidden="true">*</span></label>
  <input
    type="password"
    id="owner_code"
    name="owner_code"
    autocomplete="current-password"
    autocorrect="off"
    autocapitalize="none"
    spellcheck="false"
    enterkeyhint="done"
    aria-describedby="owner-code-hint"
    required
  >
  <p id="owner-code-hint" class="hint">このマシンの <code>owner_code</code> ファイルの内容を入力してください。</p>
</div>`;

  const warnBlock = p.trusted
    ? ""
    : `<div class="alert-warn" role="alert">
  <svg class="icon-sm icon-warn" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
    <path fill-rule="evenodd" d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 6a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 6zm0 9a1 1 0 100-2 1 1 0 000 2z" clip-rule="evenodd"/>
  </svg>
  <div>
    <strong>未登録のリダイレクト先</strong>
    <p><code>${esc(p.redirectHost)}</code> は信頼リスト（<code>MCP_TRUSTED_REDIRECT_HOSTS</code>）にありません。心当たりがない場合は承認しないでください。承認すると、このマシンの操作権限が渡ります。</p>
  </div>
</div>`;

  const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Remote PC MCP 接続の承認</title>
<style>
  :root {
    --bg-light: #f3f5f8;
    --bg-dark: #0f1115;
    --surface-light: #ffffff;
    --surface-dark: #181b21;
    --surface-subtle-light: #f8fafc;
    --surface-subtle-dark: #111419;
    --border-light: #d7dde6;
    --border-dark: #2c333f;
    --text-light: #171a20;
    --text-dark: #eef1f5;
    --muted-light: #556070;
    --muted-dark: #9aa4b2;
    --brand-light: #0b57d0;
    --brand-dark: #4f93ff;
    --brand-hover-light: #0842a0;
    --brand-hover-dark: #6ba5ff;
    --brand-text-light: #ffffff;
    --brand-text-dark: #081224;
    --ok-bg-light: #edf7f1;
    --ok-bg-dark: #11261b;
    --ok-border-light: #a8dfc0;
    --ok-border-dark: #245c3e;
    --ok-text-light: #116337;
    --ok-text-dark: #7de0a8;
    --warn-bg-light: #fef2f2;
    --warn-bg-dark: #2a1416;
    --warn-border-light: #f5b5b5;
    --warn-border-dark: #7a2d33;
    --warn-text-light: #991b1b;
    --warn-text-dark: #fca5a5;
    --input-border-light: #767f8d;
    --input-border-dark: #5f6b7d;

    --bg: var(--bg-light);
    --surface: var(--surface-light);
    --surface-subtle: var(--surface-subtle-light);
    --border: var(--border-light);
    --text: var(--text-light);
    --muted: var(--muted-light);
    --brand: var(--brand-light);
    --brand-hover: var(--brand-hover-light);
    --brand-text: var(--brand-text-light);
    --ok-bg: var(--ok-bg-light);
    --ok-border: var(--ok-border-light);
    --ok-text: var(--ok-text-light);
    --warn-bg: var(--warn-bg-light);
    --warn-border: var(--warn-border-light);
    --warn-text: var(--warn-text-light);
    --input-border: var(--input-border-light);

    @media (prefers-color-scheme: dark) {
      --bg: var(--bg-dark);
      --surface: var(--surface-dark);
      --surface-subtle: var(--surface-subtle-dark);
      --border: var(--border-dark);
      --text: var(--text-dark);
      --muted: var(--muted-dark);
      --brand: var(--brand-dark);
      --brand-hover: var(--brand-hover-dark);
      --brand-text: var(--brand-text-dark);
      --ok-bg: var(--ok-bg-dark);
      --ok-border: var(--ok-border-dark);
      --ok-text: var(--ok-text-dark);
      --warn-bg: var(--warn-bg-dark);
      --warn-border: var(--warn-border-dark);
      --warn-text: var(--warn-text-dark);
      --input-border: var(--input-border-dark);
    }

    @supports (color: light-dark(white, black)) {
      --bg: light-dark(var(--bg-light), var(--bg-dark));
      --surface: light-dark(var(--surface-light), var(--surface-dark));
      --surface-subtle: light-dark(var(--surface-subtle-light), var(--surface-subtle-dark));
      --border: light-dark(var(--border-light), var(--border-dark));
      --text: light-dark(var(--text-light), var(--text-dark));
      --muted: light-dark(var(--muted-light), var(--muted-dark));
      --brand: light-dark(var(--brand-light), var(--brand-dark));
      --brand-hover: light-dark(var(--brand-hover-light), var(--brand-hover-dark));
      --brand-text: light-dark(var(--brand-text-light), var(--brand-text-dark));
      --ok-bg: light-dark(var(--ok-bg-light), var(--ok-bg-dark));
      --ok-border: light-dark(var(--ok-border-light), var(--ok-border-dark));
      --ok-text: light-dark(var(--ok-text-light), var(--ok-text-dark));
      --warn-bg: light-dark(var(--warn-bg-light), var(--warn-bg-dark));
      --warn-border: light-dark(var(--warn-border-light), var(--warn-border-dark));
      --warn-text: light-dark(var(--warn-text-light), var(--warn-text-dark));
      --input-border: light-dark(var(--input-border-light), var(--input-border-dark));
    }

    color-scheme: light dark;
    accent-color: var(--brand);
  }

  *, *::before, *::after {
    box-sizing: border-box;
  }

  body {
    margin: 0;
    min-height: 100dvh;
    display: grid;
    place-items: center;
    padding: 1.5rem 1rem;
    background: var(--bg);
    color: var(--text);
    font-family: system-ui, -apple-system, "Segoe UI", "Yu Gothic UI", "Hiragino Kaku Gothic ProN", sans-serif;
    line-height: 1.5;
  }

  .card {
    width: 100%;
    max-width: 30rem;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 1rem;
    padding: 1.75rem;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.08);
  }

  .header {
    display: flex;
    align-items: center;
    gap: 0.875rem;
    margin-block-end: 1.25rem;
  }

  .brand-mark {
    flex: 0 0 auto;
    width: 2.75rem;
    height: 2.75rem;
    border-radius: 0.75rem;
    display: grid;
    place-items: center;
    background: color-mix(in srgb, var(--brand) 14%, transparent);
    color: var(--brand);
  }

  .brand-mark svg {
    width: 1.5rem;
    height: 1.5rem;
  }

  h1 {
    margin: 0;
    font-size: 1.2rem;
    font-weight: 700;
    line-height: 1.3;
  }

  .subtitle {
    margin: 0.15rem 0 0;
    font-size: 0.875rem;
    color: var(--muted);
  }

  .meta {
    margin: 0 0 1.25rem;
    padding: 0.875rem 1rem;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
    border-radius: 0.75rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .meta-row {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
  }

  .meta dt {
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--muted);
    letter-spacing: 0.02em;
  }

  .meta dd {
    margin: 0;
    font-size: 0.9rem;
    word-break: break-all;
  }

  .inline-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem 0.5rem;
  }

  .client-name {
    font-weight: 600;
  }

  .client-sub {
    font-size: 0.75rem;
    color: var(--muted);
  }

  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.82em;
    color: var(--muted);
  }

  .uri-text {
    display: block;
    margin-block-start: 0.15rem;
    font-size: 0.78rem;
    color: var(--muted);
  }

  .status-badge {
    display: inline-flex;
    align-items: center;
    padding: 0.12rem 0.5rem;
    border-radius: 999px;
    font-size: 0.72rem;
    font-weight: 600;
    border: 1px solid transparent;
    white-space: nowrap;
  }

  .badge-trusted {
    background: var(--ok-bg);
    border-color: var(--ok-border);
    color: var(--ok-text);
  }

  .badge-warn {
    background: var(--warn-bg);
    border-color: var(--warn-border);
    color: var(--warn-text);
  }

  .scope-list {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }

  .scope-badge {
    display: inline-flex;
    align-items: center;
    padding: 0.15rem 0.5rem;
    border-radius: 0.4rem;
    font-size: 0.75rem;
    font-weight: 500;
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--text);
  }

  .scope-write {
    border-color: var(--brand);
    color: var(--brand);
  }

  .alert-warn, .session-box {
    display: flex;
    align-items: flex-start;
    gap: 0.65rem;
    padding: 0.85rem 1rem;
    border-radius: 0.75rem;
    margin-block-end: 1.25rem;
    font-size: 0.85rem;
    border: 1px solid;
  }

  .alert-warn {
    background: var(--warn-bg);
    border-color: var(--warn-border);
    color: var(--warn-text);
  }

  .alert-warn p {
    margin: 0.25rem 0 0;
  }

  .alert-warn code {
    color: inherit;
    font-weight: 600;
  }

  .session-box {
    background: var(--ok-bg);
    border-color: var(--ok-border);
    color: var(--ok-text);
    align-items: center;
  }

  .session-text {
    margin: 0;
    font-weight: 500;
  }

  .icon-sm {
    flex: 0 0 auto;
    width: 1.2rem;
    height: 1.2rem;
  }

  .icon-ok {
    color: var(--ok-text);
  }

  .icon-warn {
    color: var(--warn-text);
    margin-block-start: 0.1rem;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    margin-block-end: 1.25rem;
  }

  label {
    font-size: 0.9rem;
    font-weight: 600;
  }

  .req {
    color: var(--warn-text);
  }

  input[type="password"] {
    font: inherit;
    font-size: max(1rem, 1em);
    width: 100%;
    min-height: 48px;
    padding: 0.65rem 0.85rem;
    border: 1.5px solid var(--input-border);
    border-radius: 0.6rem;
    background: var(--surface);
    color: var(--text);
  }

  input[type="password"]:focus-visible {
    outline: 3px solid var(--brand);
    outline-offset: 1px;
    border-color: var(--brand);
  }

  input[type="password"]:user-invalid {
    border-color: var(--warn-text);
  }

  .hint {
    margin: 0;
    font-size: 0.8rem;
    color: var(--muted);
  }

  .btn-primary {
    font: inherit;
    font-size: 1rem;
    font-weight: 600;
    width: 100%;
    min-height: 48px;
    padding: 0.7rem 1.25rem;
    border: none;
    border-radius: 0.65rem;
    background: var(--brand);
    color: var(--brand-text);
    cursor: pointer;
    transition: background-color 0.15s ease;
  }

  .btn-primary:hover {
    background: var(--brand-hover);
  }

  .btn-primary:focus-visible {
    outline: 3px solid var(--brand);
    outline-offset: 2px;
  }

  .footer-note {
    margin: 1rem 0 0;
    text-align: center;
    font-size: 0.78rem;
    color: var(--muted);
  }

  @media (pointer: coarse) {
    input[type="password"], .btn-primary {
      min-height: 52px;
    }
  }
</style>
</head>
<body>
  <main class="card">
    <header class="header">
      <div class="brand-mark" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
          <path d="M9 12l2 2 4-4"/>
        </svg>
      </div>
      <div>
        <h1 id="approve-title">Remote PC MCP 接続の承認</h1>
        <p class="subtitle">このマシンへのアクセス要求を確認してください</p>
      </div>
    </header>

    <dl class="meta">
      <div class="meta-row">
        <dt>クライアント</dt>
        <dd>
          <div class="inline-group">${clientDisplay}</div>
          <code>${esc(p.clientId)}</code>
        </dd>
      </div>
      <div class="meta-row">
        <dt>リダイレクト先</dt>
        <dd>
          <div class="inline-group">
            <strong>${esc(p.redirectHost)}</strong>
            ${hostBadge}
          </div>
          <code class="uri-text">${esc(p.redirectUri)}</code>
        </dd>
      </div>
      <div class="meta-row">
        <dt>要求スコープ</dt>
        <dd class="scope-list">${formatScopeBadges(p.scope)}</dd>
      </div>
    </dl>

    ${warnBlock}

    <form method="post" action="/oauth/authorize" aria-labelledby="approve-title">
      ${authBlock}
      <input type="hidden" name="csrf_token" value="${esc(p.csrfToken)}">
      <input type="hidden" name="client_id" value="${esc(p.clientId)}">
      <input type="hidden" name="redirect_uri" value="${esc(p.redirectUri)}">
      <input type="hidden" name="state" value="${esc(p.state)}">
      <input type="hidden" name="scope" value="${esc(p.scope)}">
      <input type="hidden" name="code_challenge" value="${esc(p.codeChallenge)}">
      <input type="hidden" name="code_challenge_method" value="${esc(p.codeChallengeMethod)}">
      <input type="hidden" name="resource" value="${esc(p.resource)}">
      <button type="submit" class="btn-primary">承認する</button>
    </form>

    <p class="footer-note">心当たりがない場合は、このままブラウザのタブを閉じてください。</p>
  </main>
</body>
</html>`;

  // Same CSP form-action design as gemini-desktop-commander-mcp PR #3:
  // Chromium applies form-action to every hop in the redirect chain after POST.
  let formAction = "'self'";
  try {
    const u = new URL(p.redirectUri);
    if (u.protocol === "http:" && u.host) {
      formAction += ` http://${u.host}`;
    }
  } catch {
    // ignore
  }
  formAction += " https:";

  const csp = `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`;
  return { html, csp };
}
