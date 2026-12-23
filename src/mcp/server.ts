import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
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
import { attachDesktopCommanderBridge } from "./desktopBridgeIntegration.js";
import { registerPolicyTool } from "./policy.js";

export interface CreateMcpServerDeps {
  config: AppConfig;
  driver: ComputerDriver | null;
  coords: CoordinateMapper;
  killSwitch: KillSwitch;
  audit: AuditLogger;
  desktopBridge: DesktopCommanderBridge | null;
  jobRunner?: JobRunner | null;
  actor?: string;
  sessionId?: string;
  scopes?: string[];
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

  const activeJobRunner = deps.config.jobRunner.enableJobs
    ? (deps.jobRunner ?? new JobRunner(deps.config, deps.killSwitch, deps.audit))
    : null;
  if (activeJobRunner) {
    registerJobTools(server, {
      config: deps.config,
      jobRunner: activeJobRunner,
      killSwitch: deps.killSwitch,
      audit: deps.audit,
      actor: deps.actor,
      sessionId: deps.sessionId,
      scopes: deps.scopes,
    });
  }

  registerPolicyTool(server, {
    config: deps.config,
    driver: deps.driver,
    killSwitch: deps.killSwitch,
    desktopBridge: deps.desktopBridge,
    jobRunner: activeJobRunner,
    audit: deps.audit,
    actor: deps.actor,
    sessionId: deps.sessionId,
    scopes: scopeSet,
  });

  if (deps.config.enableDesktopCommander && deps.desktopBridge) {
    attachDesktopCommanderBridge(server, {
      config: deps.config,
      bridge: deps.desktopBridge,
      killSwitch: deps.killSwitch,
      audit: deps.audit,
      scopeSet,
      actor: deps.actor,
      sessionId: deps.sessionId,
    });
  }

  return server;
}
