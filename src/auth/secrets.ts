import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config.js";

export function ensureConfDir(confDir: string): void {
  fs.mkdirSync(confDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(confDir, 0o700);
    } catch {
      // ignore chmod errors on unsupported filesystems
    }
  }
}

export function writeSecretFileAtomic(filePath: string, content: string): void {
  ensureConfDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const fd = fs.openSync(tmpPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // ignore
    }
  }
}

export function readSecretFile(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

export function ensureSecrets(config: AppConfig): {
  ownerCodeCreated: boolean;
  masterBearerCreated: boolean;
  cookieSecretCreated: boolean;
} {
  ensureConfDir(config.confDir);
  let ownerCodeCreated = false;
  let masterBearerCreated = false;
  let cookieSecretCreated = false;

  if (!fs.existsSync(config.ownerCodeFile)) {
    writeSecretFileAtomic(
      config.ownerCodeFile,
      `${crypto.randomBytes(18).toString("base64url")}\n`,
    );
    ownerCodeCreated = true;
  }
  if (!fs.existsSync(config.masterBearerFile)) {
    writeSecretFileAtomic(
      config.masterBearerFile,
      `mcp_master_${crypto.randomBytes(32).toString("base64url")}\n`,
    );
    masterBearerCreated = true;
  }
  if (!fs.existsSync(config.cookieSecretFile)) {
    writeSecretFileAtomic(
      config.cookieSecretFile,
      `${crypto.randomBytes(32).toString("base64url")}\n`,
    );
    cookieSecretCreated = true;
  }

  return { ownerCodeCreated, masterBearerCreated, cookieSecretCreated };
}
