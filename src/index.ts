import crypto from "node:crypto";
import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { OAuthService, readRequestBody, sendJson, BodyReadError } from "./auth/routes.js";
import { ensureSecrets } from "./auth/secrets.js";
import { OAuthStore } from "./auth/store.js";
import { loadConfig, type AppConfig } from "./config.js";
import { CoordinateMapper } from "./computer/coords.js";
import type { ComputerDriver } from "./computer/driver.js";
import { WindowsComputerDriver } from "./computer/drivers/windows/index.js";
import { DesktopCommanderBridge } from "./mcp/desktopBridge.js";
import { createMcpServer } from "./mcp/server.js";
import { AuditLogger } from "./safety/audit.js";
import { KillSwitch } from "./safety/killSwitch.js";

export interface AppInstance {
  server: http.Server;
  config: AppConfig;
  killSwitch: KillSwitch;
  close(): Promise<void>;
}

interface McpSession {
  transport: StreamableHTTPServerTransport;
  dispose: () => Promise<void>;
}

export async function createApp(
  config: AppConfig = loadConfig(),
  customDriver?: ComputerDriver | null,
): Promise<AppInstance> {
  const created = ensureSecrets(config);
  const store = new OAuthStore(config.storeFile);
  const auth = new OAuthService({ config, store });
  const coords = new CoordinateMapper();
  const killSwitch = new KillSwitch(config.confDir);
  const audit = new AuditLogger(
    config.confDir,
    config.computerUseAuditLog,
    config.computerUseAuditTypeText,
  );

  let driver: ComputerDriver | null = null;
  if (customDriver !== undefined) {
    driver = customDriver;
  } else if (config.enableComputerUse && process.platform === "win32") {
    driver = new WindowsComputerDriver();
  }

  let desktopBridge: DesktopCommanderBridge | null = null;
  if (config.enableDesktopCommander) {
    desktopBridge = new DesktopCommanderBridge(config);
    await desktopBridge.start();
  }

  const sessions = new Map<string, McpSession>();

  const handleMcp = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const authRes = auth.checkBearerAuth(req);
    if (!authRes.ok) {
      auth.sendUnauthorized(req, res, authRes.reason ?? "missing");
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (method === "HEAD") {
      res.writeHead(200, { "Content-Length": "0" });
      res.end();
      return;
    }

    const sessionIdHeader = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;

    let parsedBody: unknown = undefined;
    if (method === "POST") {
      let raw: Buffer;
      try {
        raw = await readRequestBody(req, config.maxBodyBytes);
      } catch (err) {
        if (err instanceof BodyReadError) {
          sendJson(res, err.statusCode, { error: err.message });
        } else {
          sendJson(res, 400, { error: "invalid_request" });
        }
        return;
      }
      try {
        parsedBody = JSON.parse(raw.toString("utf8") || "{}");
      } catch {
        sendJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }
    }

    let session = sessionId ? sessions.get(sessionId) : undefined;
    if (!session) {
      if (method === "POST" && isInitializeRequest(parsedBody)) {
        const mcpServer = createMcpServer({
          config,
          driver,
          coords,
          killSwitch,
          audit,
          desktopBridge,
        });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (sid) => {
            sessions.set(sid, {
              transport,
              dispose: async () => {
                sessions.delete(sid);
                try {
                  await transport.close();
                } catch {
                  // ignore
                }
                try {
                  await mcpServer.close();
                } catch {
                  // ignore
                }
              },
            });
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) {
            sessions.delete(transport.sessionId);
          }
        };
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32000,
          message: "Bad Request: No valid session ID provided",
        },
      });
      return;
    }

    await session.transport.handleRequest(req, res, parsedBody);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host || `${config.listenHost}:${config.listenPort}`;
      const url = new URL(req.url ?? "/", `http://${host}`);

      if (url.pathname === "/healthz") {
        const body = Buffer.from("ok", "utf8");
        res.writeHead(200, {
          "Content-Type": "text/plain",
          "Content-Length": String(body.length),
        });
        if ((req.method ?? "GET").toUpperCase() !== "HEAD") {
          res.end(body);
        } else {
          res.end();
        }
        return;
      }

      if (await auth.handleRequest(req, res, url)) {
        return;
      }

      if (url.pathname === "/mcp") {
        await handleMcp(req, res);
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      console.error("[http] unhandled error:", err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_server_error" });
      } else {
        res.end();
      }
    }
  });

  // Enable TCP keepalive to detect half-open clients (matches proxy/server.py).
  server.on("connection", (socket) => {
    socket.setKeepAlive(true, 60_000);
  });

  if (created.ownerCodeCreated) {
    console.log(`[init] generated owner_code at ${config.ownerCodeFile}`);
  }
  if (created.masterBearerCreated) {
    console.log(`[init] generated master_bearer at ${config.masterBearerFile}`);
  }

  return {
    server,
    config,
    killSwitch,
    async close() {
      for (const s of [...sessions.values()]) {
        await s.dispose();
      }
      await desktopBridge?.stop();
      await driver?.dispose?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// Direct execution entrypoint
const isMain =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop() ?? "");

if (isMain && process.env.VITEST !== "true") {
  const config = loadConfig();
  const app = await createApp(config);

  const shutdown = async (signal: string) => {
    console.log(`[shutdown] received ${signal}`);
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  app.server.listen(config.listenPort, config.listenHost, () => {
    console.log(
      `remote-pc-mcp listening on http://${config.listenHost}:${config.listenPort} (public=${config.publicBase}, computerUse=${config.enableComputerUse}, readOnly=${config.computerUseReadOnly}, desktopCommander=${config.enableDesktopCommander})`,
    );
  });
}
