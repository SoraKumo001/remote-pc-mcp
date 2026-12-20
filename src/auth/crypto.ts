import crypto from "node:crypto";

/** Constant-time string comparison (SHA-256 digest to handle arbitrary lengths). */
export function ctEq(a: string, b: string): boolean {
  const da = crypto.createHash("sha256").update(a, "utf8").digest();
  const db = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(da, db);
}

export function newId(prefix: string, nbytes = 24): string {
  return `${prefix}_${crypto.randomBytes(nbytes).toString("base64url")}`;
}

export function pkceS256(verifier: string): string {
  return crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function parseScopeList(scope: string | undefined): string[] {
  if (!scope) return [];
  return scope
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function validRedirectUri(uri: unknown, maxLen = 2048): uri is string {
  if (typeof uri !== "string" || uri.length === 0 || uri.length > maxLen) {
    return false;
  }
  if (uri.includes("#")) return false;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (!host) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  }
  return false;
}

export function redirectHost(uri: string): string {
  try {
    return new URL(uri).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function isRedirectTrusted(uri: string, trustedHosts: Set<string>): boolean {
  const host = redirectHost(uri);
  return host.length > 0 && trustedHosts.has(host);
}

export function signOwnerCookie(secret: string, ttlSeconds: number, nowSec = Date.now() / 1000): string {
  const exp = String(Math.floor(nowSec) + ttlSeconds);
  const sig = crypto
    .createHmac("sha256", secret)
    .update(exp, "ascii")
    .digest("hex");
  return `${exp}.${sig}`;
}

export function verifyOwnerCookie(
  cookieVal: string | undefined,
  secret: string,
  nowSec = Date.now() / 1000,
): { valid: true; exp: number } | { valid: false } {
  if (!cookieVal || !secret) return { valid: false };
  const dot = cookieVal.indexOf(".");
  if (dot <= 0) return { valid: false };
  const expStr = cookieVal.slice(0, dot);
  const sig = cookieVal.slice(dot + 1);
  if (!/^\d+$/.test(expStr) || !sig) return { valid: false };
  const exp = Number.parseInt(expStr, 10);
  if (!Number.isFinite(exp) || exp <= nowSec) return { valid: false };
  const expected = crypto
    .createHmac("sha256", secret)
    .update(expStr, "ascii")
    .digest("hex");
  if (!ctEq(sig, expected)) return { valid: false };
  return { valid: true, exp };
}

function csrfBinding(cookieVal: string): string {
  if (!cookieVal) return "";
  return crypto.createHash("sha256").update(cookieVal, "utf8").digest("hex");
}

export function createCsrfToken(
  secret: string,
  cookieVal: string,
  clientId: string,
  redirectUri: string,
  ttlSeconds: number,
  nowSec = Date.now() / 1000,
): string {
  const exp = String(Math.floor(nowSec) + ttlSeconds);
  const binding = csrfBinding(cookieVal);
  const msg = `${exp}\n${binding}\n${clientId}\n${redirectUri}`;
  const sig = crypto
    .createHmac("sha256", secret)
    .update(msg, "utf8")
    .digest("hex");
  return `${exp}.${sig}`;
}

export function verifyCsrfToken(
  token: string,
  secret: string,
  cookieVal: string,
  clientId: string,
  redirectUri: string,
  nowSec = Date.now() / 1000,
): boolean {
  if (!token || !secret) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const expStr = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!/^\d+$/.test(expStr) || !sig) return false;
  const exp = Number.parseInt(expStr, 10);
  if (!Number.isFinite(exp) || exp <= nowSec) return false;
  const binding = csrfBinding(cookieVal);
  const msg = `${expStr}\n${binding}\n${clientId}\n${redirectUri}`;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(msg, "utf8")
    .digest("hex");
  return ctEq(sig, expected);
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

export function extractBearer(authHeader: string | undefined): string {
  if (!authHeader) return "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }
  return "";
}
