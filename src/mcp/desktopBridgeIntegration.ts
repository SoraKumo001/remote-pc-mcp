import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { AppConfig } from "../config.js";
import type { AuditLogger } from "../safety/audit.js";
import type { KillSwitch } from "../safety/killSwitch.js";
import type { DesktopCommanderBridge } from "./desktopBridge.js";

type RawRequestHandler = (
  request: { method: string; params?: Record<string, unknown> },
  extra: unknown,
) => Promise<unknown>;

interface InternalHandlerHost {
  _requestHandlers?: Map<string, RawRequestHandler>;
}

export interface AttachDesktopCommanderBridgeDeps {
  config: AppConfig;
  bridge: DesktopCommanderBridge;
  killSwitch: KillSwitch;
  audit: AuditLogger;
  scopeSet: ReadonlySet<string>;
  actor?: string;
  sessionId?: string;
}

const DC_TOOL_PREFIX = "dc_";
const MAX_BRIDGE_DESCRIPTION_LEN = 500;

export function sanitizeSchema(node: unknown): unknown {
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

export function trimDescription(desc: string | undefined): string {
  const full = `[Desktop Commander] ${desc ?? ""}`.trim();
  if (full.length <= MAX_BRIDGE_DESCRIPTION_LEN) return full;
  return `${full.slice(0, MAX_BRIDGE_DESCRIPTION_LEN - 3).trimEnd()}...`;
}

function isDeniedDesktopTool(denySet: ReadonlySet<string>, toolName: string): boolean {
  const lower = toolName.toLowerCase();
  return denySet.has(lower) || denySet.has(`${DC_TOOL_PREFIX}${lower}`);
}

function errorCallResult(message: string): CallToolResult {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}

/**
 * Merge optional Desktop Commander tools into an McpServer via ListTools / CallTool interception.
 */
export function attachDesktopCommanderBridge(
  server: McpServer,
  deps: AttachDesktopCommanderBridgeDeps,
): void {
  const { config, bridge, killSwitch, audit, scopeSet, actor, sessionId } = deps;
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
    const bridgeTools: Tool[] = bridge
      .getTools()
      .filter((t) => !isDeniedDesktopTool(config.desktopCommanderDenyTools, t.name))
      .map((t) => ({
        name: `${DC_TOOL_PREFIX}${t.name}`,
        description: trimDescription(t.description),
        inputSchema: sanitizeSchema(t.inputSchema) as Tool["inputSchema"],
      }));
    return {
      tools: [...(base.tools ?? []), ...bridgeTools],
    };
  });

  underlying.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const name = req.params.name;
    if (name.startsWith(DC_TOOL_PREFIX)) {
      const realName = name.slice(DC_TOOL_PREFIX.length);
      if (isDeniedDesktopTool(config.desktopCommanderDenyTools, realName)) {
        const msg = `Tool '${name}' is disabled by DESKTOP_COMMANDER_DENY_TOOLS`;
        audit.log({
          tool: name,
          actor,
          sessionId,
          details: {},
          ok: false,
          error: msg,
        });
        return errorCallResult(msg);
      }

      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      const auditBase = {
        tool: name,
        actor,
        sessionId,
        details: { argKeys: Object.keys(args) },
      };

      if (!scopeSet.has("mcp:write")) {
        const msg = "Insufficient scope: Desktop Commander tools require mcp:write";
        audit.log({ ...auditBase, ok: false, error: msg });
        return errorCallResult(msg);
      }
      if (config.computerUseReadOnly) {
        const msg = "Desktop Commander tools are disabled in read-only mode (COMPUTER_USE_READ_ONLY=true)";
        audit.log({ ...auditBase, ok: false, error: msg });
        return errorCallResult(msg);
      }
      try {
        killSwitch.assertAllowed();
        const result = (await bridge.callTool(realName, args)) as CallToolResult;
        audit.log({ ...auditBase, ok: !result.isError });
        return result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        audit.log({ ...auditBase, ok: false, error: msg });
        return errorCallResult(msg);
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
