import fs from "node:fs";
import { sha256Hex } from "./crypto.js";
import { writeSecretFileAtomic } from "./secrets.js";

export interface OAuthClientRecord {
  /** Stored as `sha256:<hex>` (or legacy plaintext, migrated on save). */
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

const HASH_PREFIX = "sha256:";

export function hashStoreKey(raw: string): string {
  return raw.startsWith(HASH_PREFIX) ? raw : `${HASH_PREFIX}${sha256Hex(raw)}`;
}

/** Always hashes the supplied raw secret/token; never passes through pre-hashed `sha256:` strings. */
export function hashRawSecret(raw: string): string {
  return `${HASH_PREFIX}${sha256Hex(raw)}`;
}

export function isHashedValue(value: string): boolean {
  return value.startsWith(HASH_PREFIX);
}

export function lookupOwn<T>(map: Record<string, T> | undefined, key: string): T | undefined {
  if (!map || !key) return undefined;
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

function toNullProtoMap<T>(src: unknown): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  if (src && typeof src === "object" && !Array.isArray(src)) {
    for (const [k, v] of Object.entries(src as Record<string, T>)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      out[k] = v;
    }
  }
  return out;
}

export class OAuthStore {
  private cache: OAuthStoreData | null = null;

  constructor(private readonly storeFile: string) {}

  private readFromDisk(): OAuthStoreData {
    try {
      const raw = fs.readFileSync(this.storeFile, "utf8");
      const parsed = JSON.parse(raw) as Partial<OAuthStoreData>;
      return {
        clients: toNullProtoMap<OAuthClientRecord>(parsed.clients),
        codes: toNullProtoMap<OAuthCodeRecord>(parsed.codes),
        access: toNullProtoMap<OAuthAccessRecord>(parsed.access),
        refresh: toNullProtoMap<OAuthRefreshRecord>(parsed.refresh),
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || err instanceof SyntaxError) {
        return {
          clients: Object.create(null) as Record<string, OAuthClientRecord>,
          codes: Object.create(null) as Record<string, OAuthCodeRecord>,
          access: Object.create(null) as Record<string, OAuthAccessRecord>,
          refresh: Object.create(null) as Record<string, OAuthRefreshRecord>,
        };
      }
      throw err;
    }
  }

  /** Returns the cached store data (loads from disk once). */
  load(): OAuthStoreData {
    if (!this.cache) {
      this.cache = this.readFromDisk();
    }
    return this.cache;
  }

  /** Forces a fresh read from disk. */
  reload(): OAuthStoreData {
    this.cache = this.readFromDisk();
    return this.cache;
  }

  save(data: OAuthStoreData): void {
    this.cache = data;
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
