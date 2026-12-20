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
import type { AuditLogger } from "../safety/audit.js";
import type { KillSwitch } from "../safety/killSwitch.js";
import type { DesktopCommanderBridge } from "./desktopBridge.js";

export interface CreateMcpServerDeps {
  config: AppConfig;
  driver: ComputerDriver | null;
  coords: CoordinateMapper;
  killSwitch: KillSwitch;
  audit: AuditLogger;
  desktopBridge: DesktopCommanderBridge | null;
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
      const bridgeTools: Tool[] = bridge.getTools().map((t) => ({
        ...t,
        name: `${prefix}${t.name}`,
        description: `[Desktop Commander] ${t.description ?? ""}`.trim(),
      }));
      return {
        tools: [...(base.tools ?? []), ...bridgeTools],
      };
    });

    underlying.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
      const name = req.params.name;
      if (name.startsWith(prefix)) {
        const realName = name.slice(prefix.length);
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
