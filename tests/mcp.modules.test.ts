import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig, type AppConfig, type JobBackendConfig } from "../src/config.js";
import type { ComputerDriver } from "../src/computer/driver.js";
import type { DesktopCommanderBridge } from "../src/mcp/desktopBridge.js";
import {
  attachDesktopCommanderBridge,
  sanitizeSchema,
  trimDescription,
} from "../src/mcp/desktopBridgeIntegration.js";
import { buildServerPolicy, registerPolicyTool } from "../src/mcp/policy.js";
import { AuditLogger } from "../src/safety/audit.js";
import { KillSwitch } from "../src/safety/killSwitch.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(confDir: string, overrides?: Partial<AppConfig>): AppConfig {
  const base = loadConfig();
  return {
    ...base,
    confDir,
    computerUseAllowedApps: new Map([["notepad", "C:\\Windows\\System32\\notepad.exe"]]),
    desktopCommanderDenyTools: new Set(["write_file", "dc_secret_tool"]),
    jobRunner: {
      enableJobs: true,
      jobsReadOnly: false,
      maxConcurrentJobs: 3,
      maxArtifactBytes: 1024 * 1024,
      allowedArtifactExts: new Set([".png", ".json"]),
      auditPayload: false,
      backends: new Map<string, JobBackendConfig>([
        [
          "demo_cli",
          {
            id: "demo_cli",
            kind: "cli",
            enabled: true,
            command: "C:\\Tools\\demo.exe",
            fixedArgsPrefix: ["--run"],
            allowedHosts: new Set(["127.0.0.1"]),
            allowedSchemes: new Set(["http"]),
            workflowDirs: [],
            outputRoots: [path.join(confDir, "out")],
            timeoutMs: 30_000,
            readOnly: false,
          },
        ],
      ]),
    },
    ...overrides,
  };
}

async function connectPair(server: McpServer) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

describe("src/mcp/policy.ts", () => {
  it("builds policy using jobRunner.listPolicies when present and reflects driver/killSwitch capabilities", () => {
    const dir = makeTempDir("rpc_policy_");
    const config = makeConfig(dir, {
      enableComputerUse: true,
      enableDesktopCommander: true,
      enableDevTools: true,
      computerUseReadOnly: true,
    });
    const killSwitch = new KillSwitch(dir);
    killSwitch.engage("maintenance");

    const mockDriver = {
      name: "mock",
      processImageFile: vi.fn(),
      sampleScreenGrid: vi.fn(),
    } as unknown as ComputerDriver;

    const mockBridge = {} as DesktopCommanderBridge;
    const listPolicies = vi.fn(() => [
      {
        id: "runner_backend",
        kind: "http" as const,
        enabled: true,
        readOnly: true,
        allowedHosts: ["localhost"],
        workflowDirsCount: 2,
        outputRootsCount: 1,
        inputRootsCount: 0,
        authConfigured: false,
      },
    ]);

    const policy = buildServerPolicy({
      config,
      driver: mockDriver,
      killSwitch,
      desktopBridge: mockBridge,
      jobRunner: { listPolicies },
      scopes: ["mcp:read"],
    });

    expect(listPolicies).toHaveBeenCalledTimes(1);
    expect(policy.readOnly).toBe(true);
    expect(policy.killSwitch).toEqual({ stopped: true, reason: "maintenance" });
    expect(policy.features).toEqual({
      computerUse: true,
      devTools: true,
      desktopCommander: true,
      imageProcessing: true,
      screenChangeWatch: true,
      jobRunner: true,
    });
    expect(policy.allowedApps).toEqual(["notepad"]);
    expect(policy.jobRunner.backends).toEqual([
      {
        id: "runner_backend",
        kind: "http",
        enabled: true,
        readOnly: true,
        allowedHosts: ["localhost"],
        workflowDirsCount: 2,
        outputRootsCount: 1,
        inputRootsCount: 0,
        authConfigured: false,
      },
    ]);
    // Secret file paths and binary paths must not be exposed
    const serialized = JSON.stringify(policy);
    expect(serialized).not.toContain("master_bearer");
    expect(serialized).not.toContain("notepad.exe");
  });

  it("falls back to config.jobRunner.backends when jobRunner is null", () => {
    const dir = makeTempDir("rpc_policy_fallback_");
    const config = makeConfig(dir);
    const killSwitch = new KillSwitch(dir);

    const policy = buildServerPolicy({
      config,
      driver: null,
      killSwitch,
      desktopBridge: null,
      jobRunner: null,
      scopes: ["mcp:read", "mcp:write"],
    });

    expect(policy.features.computerUse).toBe(false);
    expect(policy.features.desktopCommander).toBe(false);
    expect(policy.features.imageProcessing).toBe(false);
    expect(policy.features.screenChangeWatch).toBe(false);
    expect(policy.features.jobRunner).toBe(false);
    expect(policy.jobRunner.backends).toEqual([
      {
        id: "demo_cli",
        kind: "cli",
        enabled: true,
        readOnly: false,
        allowedHosts: ["127.0.0.1"],
        workflowDirsCount: 0,
        outputRootsCount: 1,
        inputRootsCount: 0,
        authConfigured: false,
      },
    ]);
  });

  it("registerPolicyTool returns policy for mcp:read and denies missing scopes with audit logs", async () => {
    const dir = makeTempDir("rpc_policy_tool_");
    const config = makeConfig(dir);
    const killSwitch = new KillSwitch(dir);
    const audit = new AuditLogger(dir, true, false);

    // 1. Authorized (mcp:read)
    const serverOk = new McpServer({ name: "test", version: "1.0.0" }, { capabilities: { tools: {} } });
    registerPolicyTool(serverOk, {
      config,
      driver: null,
      killSwitch,
      desktopBridge: null,
      jobRunner: null,
      audit,
      actor: "tester",
      sessionId: "sess-1",
      scopes: ["mcp:read"],
    });

    const pairOk = await connectPair(serverOk);
    try {
      const res = await pairOk.client.callTool({ name: "server_policy", arguments: {} });
      expect(res.isError).toBeFalsy();
      const text = (res.content as Array<{ type: string; text: string }>)[0].text;
      const parsed = JSON.parse(text);
      expect(parsed.scopes).toEqual(["mcp:read"]);
      expect(parsed.jobRunner.maxConcurrentJobs).toBe(3);
    } finally {
      await pairOk.close();
    }

    // 2. Unauthorized (empty scopes)
    const serverDenied = new McpServer({ name: "test", version: "1.0.0" }, { capabilities: { tools: {} } });
    registerPolicyTool(serverDenied, {
      config,
      driver: null,
      killSwitch,
      desktopBridge: null,
      jobRunner: null,
      audit,
      actor: "guest",
      sessionId: "sess-2",
      scopes: [],
    });

    const pairDenied = await connectPair(serverDenied);
    try {
      const res = await pairDenied.client.callTool({ name: "server_policy", arguments: {} });
      expect(res.isError).toBe(true);
      const text = (res.content as Array<{ type: string; text: string }>)[0].text;
      expect(text).toContain("Insufficient scope");
    } finally {
      await pairDenied.close();
    }

    const entries = audit.readRecent(10);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ tool: "server_policy", ok: false, actor: "guest" });
    expect(entries[1]).toMatchObject({ tool: "server_policy", ok: true, actor: "tester" });
  });
});

describe("src/mcp/desktopBridgeIntegration.ts", () => {
  it("sanitizes schemas by stripping $schema/additionalProperties, converting const, and simplifying anyOf", () => {
    const raw = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
      properties: {
        mode: { const: "fast" },
        nullableCount: {
          anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }],
        },
        unionField: {
          description: "string or number",
          anyOf: [{ type: "string" }, { type: "number" }],
        },
        list: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: true,
            properties: {
              tag: { const: "v1" },
            },
          },
        },
      },
    };

    expect(sanitizeSchema(raw)).toEqual({
      type: "object",
      properties: {
        mode: { enum: ["fast"] },
        nullableCount: { type: "integer", minimum: 1 },
        unionField: { type: "string", description: "string or number" },
        list: {
          type: "array",
          items: {
            type: "object",
            properties: {
              tag: { enum: ["v1"] },
            },
          },
        },
      },
    });
    expect(sanitizeSchema("primitive")).toBe("primitive");
    expect(sanitizeSchema([1, 2])).toEqual([1, 2]);
  });

  it("trims descriptions to <= 500 characters with [Desktop Commander] prefix", () => {
    expect(trimDescription(undefined)).toBe("[Desktop Commander]");
    expect(trimDescription("Read a file")).toBe("[Desktop Commander] Read a file");

    const longDesc = "a".repeat(600);
    const trimmed = trimDescription(longDesc);
    expect(trimmed.startsWith("[Desktop Commander] ")).toBe(true);
    expect(trimmed.endsWith("...")).toBe(true);
    expect(trimmed.length).toBeLessThanOrEqual(500);
  });

  it("lists filtered/prefixed bridge tools and enforces deny list, scopes, readOnly, killSwitch, and delegation", async () => {
    const dir = makeTempDir("rpc_bridge_");
    const config = makeConfig(dir, {
      computerUseReadOnly: false,
      desktopCommanderDenyTools: new Set(["write_file", "dc_blocked_prefixed"]),
    });
    const killSwitch = new KillSwitch(dir);
    const audit = new AuditLogger(dir, true, false);

    const bridgeTools: Tool[] = [
      {
        name: "read_file",
        description: "Reads a file",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            path: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
        } as unknown as Tool["inputSchema"],
      },
      {
        name: "WRITE_FILE",
        description: "Denied by raw name",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "blocked_prefixed",
        description: "Denied by dc_ prefixed name",
        inputSchema: { type: "object", properties: {} },
      },
    ];

    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (args.fail === true) {
        throw new Error("bridge exploded");
      }
      return {
        content: [{ type: "text" as const, text: `called:${name}:${String(args.path ?? "")}` }],
      };
    });

    const mockBridge = {
      getTools: () => bridgeTools,
      callTool,
    } as unknown as DesktopCommanderBridge;

    const server = new McpServer({ name: "test", version: "1.0.0" }, { capabilities: { tools: {} } });
    registerPolicyTool(server, {
      config,
      driver: null,
      killSwitch,
      desktopBridge: mockBridge,
      jobRunner: null,
      audit,
      scopes: ["mcp:read", "mcp:write"],
    });
    attachDesktopCommanderBridge(server, {
      config,
      bridge: mockBridge,
      killSwitch,
      audit,
      scopeSet: new Set(["mcp:read", "mcp:write"]),
      actor: "owner",
      sessionId: "s-bridge",
    });

    const pair = await connectPair(server);
    try {
      // List tools: includes native server_policy + allowed dc_read_file, excludes denied tools
      const listed = await pair.client.listTools();
      const names = listed.tools.map((t) => t.name);
      expect(names).toContain("server_policy");
      expect(names).toContain("dc_read_file");
      expect(names).not.toContain("dc_WRITE_FILE");
      expect(names).not.toContain("dc_blocked_prefixed");

      const dcRead = listed.tools.find((t) => t.name === "dc_read_file")!;
      expect(dcRead.description).toBe("[Desktop Commander] Reads a file");
      expect(dcRead.inputSchema).toEqual({
        type: "object",
        properties: { path: { type: "string" } },
      });

      // Native tool still delegates cleanly
      const nativeRes = await pair.client.callTool({ name: "server_policy", arguments: {} });
      expect(nativeRes.isError).toBeFalsy();

      // Allowed bridge tool executes and records argKeys
      const okRes = await pair.client.callTool({
        name: "dc_read_file",
        arguments: { path: "C:\\demo.txt" },
      });
      expect(okRes.isError).toBeFalsy();
      expect((okRes.content as Array<{ text: string }>)[0].text).toBe("called:read_file:C:\\demo.txt");
      expect(callTool).toHaveBeenCalledWith("read_file", { path: "C:\\demo.txt" });

      // Denied tool is blocked even when called directly
      const deniedRes = await pair.client.callTool({ name: "dc_write_file", arguments: {} });
      expect(deniedRes.isError).toBe(true);
      expect((deniedRes.content as Array<{ text: string }>)[0].text).toContain("DESKTOP_COMMANDER_DENY_TOOLS");

      // KillSwitch blocks bridge tool
      killSwitch.engage("emergency");
      const ksRes = await pair.client.callTool({ name: "dc_read_file", arguments: { path: "x" } });
      expect(ksRes.isError).toBe(true);
      expect((ksRes.content as Array<{ text: string }>)[0].text).toContain("kill switch");
      killSwitch.reset();

      // Bridge error is caught and returned as isError
      const errRes = await pair.client.callTool({ name: "dc_read_file", arguments: { fail: true } });
      expect(errRes.isError).toBe(true);
      expect((errRes.content as Array<{ text: string }>)[0].text).toContain("bridge exploded");
    } finally {
      await pair.close();
    }

    // Separate server checks: missing mcp:write scope & computerUseReadOnly=true
    const serverReadOnly = new McpServer({ name: "ro", version: "1.0.0" }, { capabilities: { tools: {} } });
    attachDesktopCommanderBridge(serverReadOnly, {
      config: makeConfig(dir, { computerUseReadOnly: true }),
      bridge: mockBridge,
      killSwitch,
      audit,
      scopeSet: new Set(["mcp:read", "mcp:write"]),
    });
    const pairRo = await connectPair(serverReadOnly);
    try {
      const roRes = await pairRo.client.callTool({ name: "dc_read_file", arguments: {} });
      expect(roRes.isError).toBe(true);
      expect((roRes.content as Array<{ text: string }>)[0].text).toContain("read-only mode");
    } finally {
      await pairRo.close();
    }

    const serverNoWrite = new McpServer({ name: "nw", version: "1.0.0" }, { capabilities: { tools: {} } });
    attachDesktopCommanderBridge(serverNoWrite, {
      config,
      bridge: mockBridge,
      killSwitch,
      audit,
      scopeSet: new Set(["mcp:read"]),
    });
    const pairNw = await connectPair(serverNoWrite);
    try {
      const nwRes = await pairNw.client.callTool({ name: "dc_read_file", arguments: {} });
      expect(nwRes.isError).toBe(true);
      expect((nwRes.content as Array<{ text: string }>)[0].text).toContain("require mcp:write");
    } finally {
      await pairNw.close();
    }
  });
});
