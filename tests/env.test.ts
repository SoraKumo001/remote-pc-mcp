import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { loadDotEnv, parseDotEnv } from "../src/env.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseDotEnv & loadDotEnv", () => {
  it("parses BOM, CRLF, comments, quotes, export prefix, and Windows paths", () => {
    const raw = [
      "\uFEFF# Top comment",
      "",
      "MCP_PUBLIC_HOST=my-pc.tailnet.ts.net # inline comment",
      'JOB_BACKEND_CLI_CMD="C:\\Program Files\\Tool\\app.exe"',
      "SINGLE_QUOTED='value with # hash and = sign'",
      "export EXPORTED_KEY=foo=bar=baz",
      "EMPTY_VAL=",
      "INVALID LINE WITHOUT EQUALS",
      "123INVALID=skip",
    ].join("\r\n");

    const parsed = parseDotEnv(raw);
    expect(parsed).toEqual({
      MCP_PUBLIC_HOST: "my-pc.tailnet.ts.net",
      JOB_BACKEND_CLI_CMD: "C:\\Program Files\\Tool\\app.exe",
      SINGLE_QUOTED: "value with # hash and = sign",
      EXPORTED_KEY: "foo=bar=baz",
      EMPTY_VAL: "",
    });
  });

  it("loads missing variables from .env without overwriting existing env vars", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpc_env_test_"));
    tempDirs.push(dir);

    const envFile = path.join(dir, ".env");
    fs.writeFileSync(
      envFile,
      [
        "EXISTING_VAR=from_file",
        "EXISTING_EMPTY=from_file",
        "NEW_VAR=loaded_value",
      ].join("\n"),
      "utf8",
    );

    const targetEnv: NodeJS.ProcessEnv = {
      EXISTING_VAR: "from_process",
      EXISTING_EMPTY: "",
    };

    const res = loadDotEnv({ envPath: envFile, targetEnv });
    expect(res.loaded).toBe(true);
    expect(res.path).toBe(envFile);
    expect(res.appliedKeys).toEqual(["NEW_VAR"]);
    expect(res.skippedKeys).toEqual(["EXISTING_VAR", "EXISTING_EMPTY"]);
    expect(targetEnv.EXISTING_VAR).toBe("from_process");
    expect(targetEnv.EXISTING_EMPTY).toBe("");
    expect(targetEnv.NEW_VAR).toBe("loaded_value");
  });

  it("returns loaded=false when explicit .env path does not exist", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpc_env_missing_"));
    tempDirs.push(dir);

    const targetEnv: NodeJS.ProcessEnv = {};
    const res = loadDotEnv({ envPath: path.join(dir, ".env.missing"), targetEnv });
    expect(res).toEqual({
      loaded: false,
      path: null,
      appliedKeys: [],
      skippedKeys: [],
    });
  });

  it("integrates with loadConfig() and respects existing process.env precedence", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpc_env_cfg_"));
    tempDirs.push(dir);

    const envFile = path.join(dir, ".env");
    fs.writeFileSync(
      envFile,
      [
        "MCP_PUBLIC_HOST=from-dotenv.ts.net",
        "JOB_BACKENDS=cli_demo",
        "JOB_BACKEND_CLI_DEMO_KIND=cli",
        "JOB_BACKEND_CLI_DEMO_CMD=C:\\Tools\\demo.exe",
      ].join("\n"),
      "utf8",
    );

    const keys = [
      "MCP_PUBLIC_HOST",
      "ENABLE_JOB_RUNNER",
      "JOB_BACKENDS",
      "JOB_BACKEND_CLI_DEMO_KIND",
      "JOB_BACKEND_CLI_DEMO_CMD",
    ] as const;

    const saved = new Map<string, string | undefined>();
    for (const k of keys) {
      saved.set(k, process.env[k]);
      delete process.env[k];
    }

    try {
      // Pre-set MCP_PUBLIC_HOST to verify it is NOT overwritten by .env
      process.env.MCP_PUBLIC_HOST = "from-process.ts.net";

      const res = loadDotEnv({ envPath: envFile });
      expect(res.loaded).toBe(true);
      expect(res.skippedKeys).toContain("MCP_PUBLIC_HOST");

      const cfg = loadConfig();
      expect(cfg.publicHost).toBe("from-process.ts.net");
      expect(cfg.jobRunner.enableJobs).toBe(true);
      expect(cfg.jobRunner.backends.get("cli_demo")?.kind).toBe("cli");
      expect(cfg.jobRunner.backends.get("cli_demo")?.command).toBe("C:\\Tools\\demo.exe");
    } finally {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
