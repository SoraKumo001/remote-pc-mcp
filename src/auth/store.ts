import fs from "node:fs";
import { writeSecretFileAtomic } from "./secrets.js";

export interface OAuthClientRecord {
  secret: string;
  redirect_uris: string[];
  name: string;
  created: number;
}

export interface OAuthCodeRecord {
  client_id: string;
  redirect_uri: string;
  challenge: string | null;
  method: string;
  scope: string;
  resource: string;
  exp: number;
  used: boolean;
}

export interface OAuthAccessRecord {
  client_id: string;
  scope: string;
  exp: number;
}

export interface OAuthRefreshRecord {
  client_id: string;
  scope: string;
  /** 0 = never expires */
  exp: number;
}

export interface OAuthStoreData {
  clients: Record<string, OAuthClientRecord>;
  codes: Record<string, OAuthCodeRecord>;
  access: Record<string, OAuthAccessRecord>;
  refresh: Record<string, OAuthRefreshRecord>;
}

export class OAuthStore {
  constructor(private readonly storeFile: string) {}

  load(): OAuthStoreData {
    try {
      const raw = fs.readFileSync(this.storeFile, "utf8");
      const parsed = JSON.parse(raw) as Partial<OAuthStoreData>;
      return {
        clients: parsed.clients && typeof parsed.clients === "object" ? parsed.clients : {},
        codes: parsed.codes && typeof parsed.codes === "object" ? parsed.codes : {},
        access: parsed.access && typeof parsed.access === "object" ? parsed.access : {},
        refresh: parsed.refresh && typeof parsed.refresh === "object" ? parsed.refresh : {},
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || err instanceof SyntaxError) {
        return { clients: {}, codes: {}, access: {}, refresh: {} };
      }
      throw err;
    }
  }

  save(data: OAuthStoreData): void {
    writeSecretFileAtomic(this.storeFile, JSON.stringify(data, null, 2));
  }

  purgeExpired(data: OAuthStoreData, nowSec = Date.now() / 1000): boolean {
    let changed = false;
    for (const [k, v] of Object.entries(data.codes)) {
      if (!v || v.used || (v.exp && v.exp <= nowSec)) {
        delete data.codes[k];
        changed = true;
      }
    }
    for (const [k, v] of Object.entries(data.access)) {
      if (!v || (v.exp && v.exp <= nowSec)) {
        delete data.access[k];
        changed = true;
      }
    }
    for (const [k, v] of Object.entries(data.refresh)) {
      if (!v || (v.exp && v.exp > 0 && v.exp <= nowSec)) {
        delete data.refresh[k];
        changed = true;
      }
    }
    return changed;
  }
}
