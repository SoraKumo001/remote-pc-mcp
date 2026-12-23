import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { AppConfig } from "../config.js";
import { CoordinateMapper } from "../computer/coords.js";
import type { ComputerDriver } from "../computer/driver.js";
import { registerComputerTools } from "../computer/tools.js";
import { registerDevTools } from "../dev/tools.js";
import { JobRunner } from "../jobs/runner.js";
import { registerJobTools } from "../jobs/tools.js";
import type { AuditLogger } from "../safety/audit.js";
import type { KillSwitch } from "../safety/killSwitch.js";
import type { DesktopCommanderBridge } from "./desktopBridge.js";

export interface JobRunnerRegistryLike {
  listPolicies(): Array<{
    id: string;
    kind: string;
    enabled: boolean;
    readOnly: boolean;
    allowedHosts: string[];
    workflowDirsCount: number;
    outputRootsCount: number;
  }>;
}

export interface CreateMcpServerDeps {
  config: AppConfig;
  driver: ComputerDriver | null;
  coords: CoordinateMapper;
  killSwitch: KillSwitch;
  audit: AuditLogger;
  desktopBridge: DesktopCommanderBridge | null;
  jobRunner?: JobRunnerRegistryLike | null;
  actor?: string;
  sessionId?: string;
  scopes?: string[];
}

type RawRequestHandler = (
  request: { method: string; params?: Record<string, unknown> },
  extra: unknown,
) => Promise<unknown>;

interface InternalHandlerHost {
  _requestHandlers?: Map<string, RawRequestHandler>;
}

const MAX_BRIDGE_DESCRIPTION_LEN = 500;

function sanitizeSchema(node: unknown): unknown {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return node;
  }
  const src = node as Record<string, unknown>;

  if (Array.isArray(src.anyOf)) {
    const nonNull = src.anyOf.filter(
      (item) => !(item && typeof item === "object" && (item as Record<string, unknown>).type === "null"),
    );
    if (nonNull.length === 1) {
      return sanitizeSchema(nonNull[0]);
    }
    // Simplify multi-type unions (rejected by strict MCP clients like Gemini).
    const desc = typeof src.description === "string" ? src.description : undefined;
    const out: Record<string, unknown> = { type: "string" };
    if (desc) out.description = desc;
    return out;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === "$schema" || k === "additionalProperties") continue;
    if (k === "const") {
      out.enum = [v];
      continue;
    }
    if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        props[pk] = sanitizeSchema(pv);
      }
      out.properties = props;
      continue;
    }
    if (k === "items") {
      out.items = sanitizeSchema(v);
      continue;
    }
    out[k] = v;
  }
  return out;
}

function trimDescription(desc: string | undefined): string {
  const full = `[Desktop Commander] ${desc ?? ""}`.trim();
  if (full.length <= MAX_BRIDGE_DESCRIPTION_LEN) return full;
  return `${full.slice(0, MAX_BRIDGE_DESCRIPTION_LEN - 3).trimEnd()}...`;
}

export function createMcpServer(deps: CreateMcpServerDeps): McpServer {
  const scopeSet = new Set(deps.scopes ?? deps.config.scopes);
  const server = new McpServer(
    {
      name: "remote-pc-mcp",
      title: "Remote PC MCP",
      version: "0.1.0",
      description: "Control and inspect a Windows PC screen, UI Automation, OCR, clipboard, and windows.",
      icons: [
        {
          src: `${deps.config.publicBase}/icon.png`,
          mimeType: "image/png",
          sizes: ["64x64"],
        },
        {
          src: `${deps.config.publicBase}/icon.svg`,
          mimeType: "image/svg+xml",
          sizes: ["any"],
        },
      ],
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  if (deps.config.enableComputerUse && deps.driver) {
    registerComputerTools(server, {
      config: deps.config,
      driver: deps.driver,
      coords: deps.coords,
      killSwitch: deps.killSwitch,
      audit: deps.audit,
      actor: deps.actor,
      sessionId: deps.sessionId,
      scopes: deps.scopes,
    });
  }

  if (deps.config.enableDevTools) {
    registerDevTools(server, {
      config: deps.config,
      driver: deps.driver,
      killSwitch: deps.killSwitch,
      audit: deps.audit,
      actor: deps.actor,
      sessionId: deps.sessionId,
      scopes: deps.scopes,
    });
  }

  if (deps.config.jobRunner.enableJobs) {
    const runner =
      deps.jobRunner && "submit" in deps.jobRunner
        ? (deps.jobRunner as unknown as JobRunner)
        : new JobRunner(deps.config, deps.killSwitch, deps.audit);
    registerJobTools(server, {
      config: deps.config,
      jobRunner: runner,
      killSwitch: deps.killSwitch,
      audit: deps.audit,
      actor: deps.actor,
      sessionId: deps.sessionId,
      scopes: deps.scopes,
    });
  }

  server.tool(
    "server_policy",
    "Inspect active Remote PC MCP capabilities, safety policy, allowlists (apps, URL hosts/schemes, window guards), and defaults without revealing secrets.",
    {},
    async () => {
      if (!scopeSet.has("mcp:read") && !scopeSet.has("mcp:write")) {
        const msg = "Insufficient scope: requires mcp:read";
        deps.audit.log({
          tool: "server_policy",
          ok: false,
          actor: deps.actor,
          sessionId: deps.sessionId,
          details: {},
          error: msg,
        });
        return {
          content: [{ type: "text" as const, text: `Error: ${msg}` }],
          isError: true,
        };
      }
      const policy = {
        platform: process.platform,
        readOnly: deps.config.computerUseReadOnly,
        killSwitch: deps.killSwitch.check(),
        features: {
          computerUse: Boolean(deps.config.enableComputerUse && deps.driver),
          devTools: deps.config.enableDevTools,
          desktopCommander: Boolean(deps.config.enableDesktopCommander && deps.desktopBridge),
          imageProcessing: Boolean(deps.driver?.processImageFile),
          screenChangeWatch: Boolean(deps.driver?.sampleScreenGrid),
          jobRunner: Boolean(deps.config.jobRunner.enableJobs && deps.jobRunner),
        },
        scopes: [...scopeSet],
        allowedApps: [...deps.config.computerUseAllowedApps.keys()],
        allowOpenUrl: deps.config.computerUseAllowOpenUrl,
        allowedUrlSchemes: [...deps.config.computerUseAllowedUrlSchemes],
        allowedUrlHosts: [...deps.config.computerUseAllowedUrlHosts],
        blockedHotkeys: [...deps.config.computerUseBlockedHotkeys],
        allowWindows: [...deps.config.computerUseAllowWindows],
        denyWindows: [...deps.config.computerUseDenyWindows],
        guardCapture: deps.config.computerUseGuardCapture,
        desktopCommanderDenyTools: [...deps.config.desktopCommanderDenyTools],
        jobRunner: {
          enabled: deps.config.jobRunner.enableJobs,
          readOnly: deps.config.jobRunner.jobsReadOnly,
          maxConcurrentJobs: deps.config.jobRunner.maxConcurrentJobs,
          maxArtifactBytes: deps.config.jobRunner.maxArtifactBytes,
          allowedArtifactExts: [...deps.config.jobRunner.allowedArtifactExts],
          auditPayload: deps.config.jobRunner.auditPayload,
          backends: deps.jobRunner
            ? deps.jobRunner.listPolicies()
            : [...deps.config.jobRunner.backends.values()].map((b) => ({
                id: b.id,
                kind: b.kind,
                enabled: b.enabled,
                readOnly: b.readOnly,
                allowedHosts: [...b.allowedHosts],
                workflowDirsCount: b.workflowDirs.length,
                outputRootsCount: b.outputRoots.length,
              })),
        },
        captureDefaults: {
          maxWidth: deps.config.computerUseMaxWidth,
          format: deps.config.computerUseDefaultFormat,
          jpegQuality: deps.config.computerUseJpegQuality,
        },
      };
      deps.audit.log({
        tool: "server_policy",
        ok: true,
        actor: deps.actor,
        sessionId: deps.sessionId,
        details: {},
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(policy, null, 2) }],
      };
    },
  );

  // Merge optional Desktop Commander tools via ListTools / CallTool interception.
  const bridge = deps.desktopBridge;
  if (deps.config.enableDesktopCommander && bridge) {
    const prefix = "dc_";
    const underlying = server.server;
    const handlers = (underlying as unknown as InternalHandlerHost)._requestHandlers;
    const prevList = handlers?.get("tools/list");
    const prevCall = handlers?.get("tools/call");

    underlying.setRequestHandler(ListToolsRequestSchema, async (req, extra) => {
      const base = prevList
        ? ((await prevList(
            req as unknown as { method: string; params?: Record<string, unknown> },
            extra,
          )) as { tools?: Tool[] })
        : { tools: [] };
      const denyDc = deps.config.desktopCommanderDenyTools;
      const bridgeTools: Tool[] = bridge
        .getTools()
        .filter((t) => {
          const lower = t.name.toLowerCase();
          return !denyDc.has(lower) && !denyDc.has(`${prefix}${lower}`);
        })
        .map((t) => ({
          name: `${prefix}${t.name}`,
          description: trimDescription(t.description),
          inputSchema: sanitizeSchema(t.inputSchema) as Tool["inputSchema"],
        }));
      return {
        tools: [...(base.tools ?? []), ...bridgeTools],
      };
    });

    underlying.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
      const name = req.params.name;
      if (name.startsWith(prefix)) {
        const realName = name.slice(prefix.length);
        const realLower = realName.toLowerCase();
        if (
          deps.config.desktopCommanderDenyTools.has(realLower) ||
          deps.config.desktopCommanderDenyTools.has(`${prefix}${realLower}`)
        ) {
          const msg = `Tool '${name}' is disabled by DESKTOP_COMMANDER_DENY_TOOLS`;
          deps.audit.log({
            tool: name,
            actor: deps.actor,
            sessionId: deps.sessionId,
            details: {},
            ok: false,
            error: msg,
          });
          return {
            content: [{ type: "text", text: `Error: ${msg}` }],
            isError: true,
          } as CallToolResult;
        }
        const args = (req.params.arguments ?? {}) as Record<string, unknown>;
        const auditBase = {
          tool: name,
          actor: deps.actor,
          sessionId: deps.sessionId,
          details: { argKeys: Object.keys(args) },
        };

        if (!scopeSet.has("mcp:write")) {
          const msg = "Insufficient scope: Desktop Commander tools require mcp:write";
          deps.audit.log({ ...auditBase, ok: false, error: msg });
          return {
            content: [{ type: "text", text: `Error: ${msg}` }],
            isError: true,
          } as CallToolResult;
        }
        if (deps.config.computerUseReadOnly) {
          const msg = "Desktop Commander tools are disabled in read-only mode (COMPUTER_USE_READ_ONLY=true)";
          deps.audit.log({ ...auditBase, ok: false, error: msg });
          return {
            content: [{ type: "text", text: `Error: ${msg}` }],
            isError: true,
          } as CallToolResult;
        }
        try {
          deps.killSwitch.assertAllowed();
          const result = (await bridge.callTool(realName, args)) as CallToolResult;
          deps.audit.log({ ...auditBase, ok: !result.isError });
          return result;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          deps.audit.log({ ...auditBase, ok: false, error: msg });
          return {
            content: [{ type: "text", text: `Error: ${msg}` }],
            isError: true,
          } as CallToolResult;
        }
      }
      if (!prevCall) {
        throw new Error(`Unknown tool: ${name}`);
      }
      return (await prevCall(
        req as unknown as { method: string; params?: Record<string, unknown> },
        extra,
      )) as CallToolResult;
    });
  }

  return server;
}
