function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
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
  const who = trimmedName
    ? `${esc(trimmedName)}（<code>${esc(p.clientId)}</code>）`
    : `<code>${esc(p.clientId)}</code>`;

  const authBlock =
    p.hasValidCookie && p.trusted
      ? `<p>ログイン済みです。ボタンを押すだけで承認できます。</p>`
      : `<p>承認するにはこのマシンの <code>owner_code</code> を入力してください。</p>
<p><input type="password" name="owner_code" placeholder="owner code" style="width:100%;padding:8px;box-sizing:border-box"></p>`;

  const warn = p.trusted
    ? ""
    : `<p style="border:2px solid #c00;padding:8px;color:#900">
⚠ リダイレクト先 <b>${esc(p.redirectHost)}</b> は信頼リスト（MCP_TRUSTED_REDIRECT_HOSTS）にありません。
心当たりがなければ承認しないでください。承認すると、このマシンの操作権限がそのサイトに渡ります。
</p>`;

  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<title>Remote PC MCP 接続の承認</title></head><body style="font-family:sans-serif;max-width:560px;margin:40px auto">
<h2>Remote PC MCP 接続の承認</h2>
<p>クライアント ${who}（名前は自己申告で未検証）が <code>/mcp</code> へのアクセスを求めています。</p>
<p style="word-break:break-all">リダイレクト先: <b>${esc(p.redirectHost)}</b><br><span style="font-size:0.85em;color:#555"><code>${esc(p.redirectUri)}</code></span></p>
${warn}
<form method="post" action="/oauth/authorize">
${authBlock}
<input type="hidden" name="csrf_token" value="${esc(p.csrfToken)}">
<input type="hidden" name="client_id" value="${esc(p.clientId)}">
<input type="hidden" name="redirect_uri" value="${esc(p.redirectUri)}">
<input type="hidden" name="state" value="${esc(p.state)}">
<input type="hidden" name="scope" value="${esc(p.scope)}">
<input type="hidden" name="code_challenge" value="${esc(p.codeChallenge)}">
<input type="hidden" name="code_challenge_method" value="${esc(p.codeChallengeMethod)}">
<input type="hidden" name="resource" value="${esc(p.resource)}">
<p><button type="submit" style="padding:8px 24px">承認する</button></p>
</form></body></html>`;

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
