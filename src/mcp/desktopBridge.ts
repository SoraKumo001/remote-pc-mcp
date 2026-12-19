import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { AppConfig } from "../config.js";

/**
 * Optional stdio MCP client bridge to @wonderwhy-er/desktop-commander.
 * Disabled by default (ENABLE_DESKTOP_COMMANDER=false) to reduce prompt-injection blast radius.
 */
export class DesktopCommanderBridge {
  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  private tools: Tool[] = [];

  constructor(private readonly config: AppConfig) {}

  async start(): Promise<void> {
    if (!this.config.enableDesktopCommander || this.client) return;
    const transport = new StdioClientTransport({
      command: this.config.desktopCommanderCmd,
      args: this.config.desktopCommanderArgs,
    });
    const client = new Client(
      { name: "remote-pc-mcp-desktop-bridge", version: "0.1.0" },
      { capabilities: {} },
    );
    await client.connect(transport);
    const listed = await client.listTools();
    this.transport = transport;
    this.client = client;
    this.tools = listed.tools ?? [];
    console.log(`[desktop-bridge] connected (${this.tools.length} tools)`);
  }

  getTools(): Tool[] {
    return this.tools;
  }

  async callTool(name: string, args: Record<string, unknown>) {
    if (!this.client) {
      throw new Error("Desktop Commander bridge is not connected");
    }
    return this.client.callTool({ name, arguments: args });
  }

  async stop(): Promise<void> {
    try {
      await this.client?.close();
    } catch {
      // ignore
    }
    try {
      await this.transport?.close();
    } catch {
      // ignore
    }
    this.client = null;
    this.transport = null;
    this.tools = [];
  }
}
