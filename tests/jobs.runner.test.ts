import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig, type AppConfig, type JobBackendConfig } from "../src/config.js";
import { JobRunner } from "../src/jobs/runner.js";
import { registerJobTools } from "../src/jobs/tools.js";
import type { JobRecord } from "../src/jobs/types.js";
import { AuditLogger } from "../src/safety/audit.js";
import { KillSwitch } from "../src/safety/killSwitch.js";

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

const LOOPBACK_HOST = "127.0.0.1";
const METADATA_IP = ["169", "254", "169", "254"].join(".");

function buildUrl(scheme: string, host: string, port?: number, urlPath = ""): string {
  const portPart = port ? `:${port}` : "";
  return `${scheme}://${host}${portPart}${urlPath}`;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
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

function makeBackend(overrides: Partial<JobBackendConfig> & { id: string; kind: JobBackendConfig["kind"] }): JobBackendConfig {
  return {
    enabled: true,
    fixedArgsPrefix: [],
    allowedHosts: new Set([LOOPBACK_HOST, "localhost"]),
    allowedSchemes: new Set(["http", "https"]),
    workflowDirs: [],
    outputRoots: [],
    timeoutMs: 15_000,
    readOnly: false,
    ...overrides,
  };
}

function makeConfig(
  confDir: string,
  backends: JobBackendConfig[],
  jobOverrides?: Partial<AppConfig["jobRunner"]>,
): AppConfig {
  const base = loadConfig();
  return {
    ...base,
    confDir,
    jobRunner: {
      enableJobs: true,
      jobsReadOnly: false,
      maxConcurrentJobs: 2,
      maxArtifactBytes: 1024 * 1024,
      allowedArtifactExts: new Set([".png", ".json", ".html"]),
      auditPayload: false,
      backends: new Map(backends.map((b) => [b.id.toLowerCase(), b])),
      ...jobOverrides,
    },
  };
}

async function startMockHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK_HOST, () => resolve()));
  activeServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock HTTP server");
  }
  return { baseUrl: buildUrl("http", LOOPBACK_HOST, addr.port), server };
}

describe("JobRunner safety & policy enforcement", () => {
  it("blocks workflowPath outside workflowDirs and outputDir outside outputRoots", async () => {
    const dir = makeTempDir("rpc_jobs_path_");
    const wfDir = path.join(dir, "workflows");
    const outRoot = path.join(dir, "outputs");
    fs.mkdirSync(wfDir, { recursive: true });
    fs.mkdirSync(outRoot, { recursive: true });

    const outsideWf = path.join(dir, "outside.json");
    fs.writeFileSync(outsideWf, "{}", "utf8");
    const insideWf = path.join(wfDir, "ok.json");
    fs.writeFileSync(insideWf, "{}", "utf8");

    const backend = makeBackend({
      id: "http_local",
      kind: "http",
      baseUrl: buildUrl("http", LOOPBACK_HOST, 19999),
      workflowDirs: [wfDir],
      outputRoots: [outRoot],
    });
    const config = makeConfig(dir, [backend]);
    const runner = new JobRunner(config, new KillSwitch(dir), new AuditLogger(dir, true, false));

    // Path traversal out of workflowDirs
    await expect(
      runner.submit({
        backendId: "http_local",
        workflowPath: path.join(wfDir, "..", "outside.json"),
      }),
    ).rejects.toThrow("outside allowed workflowDirs");

    // Non-existent workflow inside workflowDirs
    await expect(
      runner.submit({
        backendId: "http_local",
        workflowPath: path.join(wfDir, "missing.json"),
      }),
    ).rejects.toThrow("Workflow file not found");

    // Path traversal out of outputRoots
    await expect(
      runner.submit({
        backendId: "http_local",
        workflowPath: insideWf,
        outputDir: path.join(outRoot, "..", "escaped"),
      }),
    ).rejects.toThrow("outside allowed outputRoots");
  });

  it("blocks SSRF via disallowed scheme, disallowed host, link-local metadata IP, and untrusted artifactUrl", async () => {
    const dir = makeTempDir("rpc_jobs_ssrf_");
    const outRoot = path.join(dir, "outputs");
    fs.mkdirSync(outRoot, { recursive: true });

    const { baseUrl } = await startMockHttpServer((req, res) => {
      if (req.url === "/jobs" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jobId: "ext_ssrf",
            status: "succeeded",
            artifactUrl: buildUrl("http", METADATA_IP, undefined, "/latest/meta-data/"),
            artifactName: "leak.json",
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const backends: JobBackendConfig[] = [
      makeBackend({
        id: "bad_scheme",
        kind: "http",
        baseUrl: buildUrl("file", "", undefined, "/etc/passwd"),
        outputRoots: [outRoot],
      }),
      makeBackend({
        id: "bad_host",
        kind: "http",
        baseUrl: buildUrl("http", "evil.example.com", 8080),
        allowedHosts: new Set([LOOPBACK_HOST]),
        outputRoots: [outRoot],
      }),
      makeBackend({
        id: "meta_ip",
        kind: "comfyui",
        baseUrl: buildUrl("http", METADATA_IP, undefined, "/latest"),
        // Even if explicitly listed, metadata IP must remain blocked
        allowedHosts: new Set([METADATA_IP]),
        outputRoots: [outRoot],
      }),
      makeBackend({
        id: "ssrf_artifact",
        kind: "http",
        baseUrl,
        allowedHosts: new Set([LOOPBACK_HOST]),
        outputRoots: [outRoot],
      }),
    ];

    const runner = new JobRunner(
      makeConfig(dir, backends),
      new KillSwitch(dir),
      new AuditLogger(dir, true, false),
    );

    await expect(runner.submit({ backendId: "bad_scheme" })).rejects.toThrow("Disallowed URL scheme");
    await expect(runner.submit({ backendId: "bad_host" })).rejects.toThrow("Disallowed URL host");
    await expect(runner.submit({ backendId: "meta_ip" })).rejects.toThrow("Link-local metadata endpoint is blocked");

    // checkAllStatuses reports SSRF policy errors as unreachable without crashing
    const statuses = await runner.checkAllStatuses();
    const byId = new Map(statuses.map((s) => [s.id, s]));
    expect(byId.get("bad_scheme")?.reachable).toBe(false);
    expect(byId.get("bad_scheme")?.error).toContain("Disallowed URL scheme");
    expect(byId.get("bad_host")?.reachable).toBe(false);
    expect(byId.get("bad_host")?.error).toContain("Disallowed URL host");
    expect(byId.get("meta_ip")?.reachable).toBe(false);
    expect(byId.get("meta_ip")?.error).toContain("Link-local metadata");

    // Untrusted artifactUrl returned by allowed HTTP backend must fail during submit
    const ssrfRec = await runner.submit({ backendId: "ssrf_artifact" });
    expect(ssrfRec.state).toBe("failed");
    expect(ssrfRec.error).toContain("Disallowed URL host");
  });

  it("enforces global jobsReadOnly, per-backend readOnly, and KillSwitch on submit and cleanup", async () => {
    const dir = makeTempDir("rpc_jobs_guard_");
    const outRoot = path.join(dir, "outputs");
    fs.mkdirSync(outRoot, { recursive: true });

    const roBackend = makeBackend({
      id: "ro_backend",
      kind: "cli",
      command: process.execPath,
      outputRoots: [outRoot],
      readOnly: true,
    });
    const rwBackend = makeBackend({
      id: "rw_backend",
      kind: "cli",
      command: process.execPath,
      outputRoots: [outRoot],
      readOnly: false,
    });

    // Global jobsReadOnly
    const roRunner = new JobRunner(
      makeConfig(dir, [rwBackend], { jobsReadOnly: true }),
      new KillSwitch(dir),
      new AuditLogger(dir, true, false),
    );
    await expect(roRunner.submit({ backendId: "rw_backend" })).rejects.toThrow("read-only mode");
    await expect(roRunner.cleanup()).rejects.toThrow("read-only mode");

    // Per-backend readOnly
    const ks = new KillSwitch(dir);
    const runner = new JobRunner(
      makeConfig(dir, [roBackend, rwBackend]),
      ks,
      new AuditLogger(dir, true, false),
    );
    await expect(runner.submit({ backendId: "ro_backend" })).rejects.toThrow("read-only mode");

    // KillSwitch blocks submit & cleanup
    ks.engage("operator stop");
    await expect(runner.submit({ backendId: "rw_backend" })).rejects.toThrow("kill switch");
    await expect(runner.cleanup()).rejects.toThrow("kill switch");

    // forceCleanup still succeeds even when KillSwitch is engaged
    const forced = await runner.forceCleanup("admin", "emergency");
    expect(forced).toEqual({ cancelled: 0, clearedJobs: 0 });
  });
});

describe("JobRunner execution, persistence, forceCleanup, and audit redaction", () => {
  it("runs HTTP jobs end-to-end, enforces maxConcurrentJobs, filters artifacts, and masks audit payloads by default", async () => {
    const dir = makeTempDir("rpc_jobs_http_");
    const wfDir = path.join(dir, "wf");
    const outRoot = path.join(dir, "out");
    fs.mkdirSync(wfDir, { recursive: true });
    fs.mkdirSync(outRoot, { recursive: true });

    const wfPath = path.join(wfDir, "sample.json");
    fs.writeFileSync(wfPath, JSON.stringify({ step: 1 }), "utf8");

    let counter = 0;
    const jobModes = new Map<string, "done" | "pending">();
    let srvBaseUrl = "";

    const { baseUrl } = await startMockHttpServer((req, res, body) => {
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/jobs" && req.method === "POST") {
        const parsed = JSON.parse(body || "{}") as { params?: { stayPending?: boolean } };
        const id = `ext_${++counter}`;
        const stayPending = Boolean(parsed.params?.stayPending);
        jobModes.set(id, stayPending ? "pending" : "done");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jobId: id, status: "running" }));
        return;
      }
      if (req.url?.startsWith("/jobs/") && req.method === "GET") {
        const id = decodeURIComponent(req.url.slice("/jobs/".length));
        const mode = jobModes.get(id);
        res.writeHead(200, { "Content-Type": "application/json" });
        if (mode === "pending") {
          res.end(JSON.stringify({ jobId: id, status: "running", progress: 40 }));
        } else {
          res.end(
            JSON.stringify({
              jobId: id,
              status: "succeeded",
              done: true,
              progress: 100,
              artifactUrl: `${srvBaseUrl}/artifacts/${id}.json`,
              artifactName: `${id}.json`,
            }),
          );
        }
        return;
      }
      if (req.url?.startsWith("/artifacts/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ generated: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srvBaseUrl = baseUrl;

    const backend = makeBackend({
      id: "http_worker",
      kind: "http",
      baseUrl,
      workflowDirs: [wfDir],
      outputRoots: [outRoot],
    });
    const audit = new AuditLogger(dir, true, false);
    const runner = new JobRunner(
      makeConfig(dir, [backend], { maxConcurrentJobs: 1, auditPayload: false }),
      new KillSwitch(dir),
      audit,
    );

    // Health check
    const status = await runner.checkAllStatuses("http_worker");
    expect(status).toHaveLength(1);
    expect(status[0].reachable).toBe(true);

    // Submit with secret prompt (auditPayload=false should redact prompt & workflowPath)
    const secretPrompt = "TOP_SECRET_PROMPT_VALUE_98765";
    const rec = await runner.submit(
      {
        backendId: "http_worker",
        workflowPath: wfPath,
        prompt: secretPrompt,
        seed: 42,
        args: ["--flag"],
      },
      "tester",
      "sess-http",
    );
    expect(rec.state).toBe("running");

    // Second concurrent job rejected due to maxConcurrentJobs=1
    await expect(runner.submit({ backendId: "http_worker" })).rejects.toThrow("Max concurrent jobs reached (1)");

    // Poll until done and fetch artifact
    const doneRec = await runner.waitAndFetch(rec.jobId, 5000, 250, "tester", "sess-http");
    expect(doneRec.state).toBe("succeeded");
    expect(doneRec.artifacts).toHaveLength(1);
    expect(doneRec.artifacts[0].name).toBe("ext_1.json");
    expect(fs.existsSync(doneRec.artifacts[0].path)).toBe(true);

    // Verify audit redaction (no raw prompt or workflowPath)
    const entries = audit.readRecent(10);
    const submitAudit = entries.find((e) => e.tool === "job_submit")!;
    expect(submitAudit).toBeDefined();
    expect(submitAudit.ok).toBe(true);
    const expectedSha12 = crypto.createHash("sha256").update(secretPrompt).digest("hex").slice(0, 12);
    expect(submitAudit.details).toMatchObject({
      jobId: rec.jobId,
      backendId: "http_worker",
      hasWorkflow: true,
      promptLen: secretPrompt.length,
      promptSha12: expectedSha12,
      seed: 42,
      argsCount: 1,
    });
    const rawAuditText = fs.readFileSync(path.join(dir, "audit.jsonl"), "utf8");
    expect(rawAuditText).not.toContain(secretPrompt);
    expect(rawAuditText).not.toContain("sample.json");

    // Verify auditPayload=true logs raw fields
    const dirRaw = makeTempDir("rpc_jobs_audit_raw_");
    fs.mkdirSync(path.join(dirRaw, "out"), { recursive: true });
    const auditRaw = new AuditLogger(dirRaw, true, false);
    const runnerRaw = new JobRunner(
      makeConfig(
        dirRaw,
        [makeBackend({ id: "http_worker", kind: "http", baseUrl, workflowDirs: [wfDir], outputRoots: [path.join(dirRaw, "out")] })],
        { auditPayload: true },
      ),
      new KillSwitch(dirRaw),
      auditRaw,
    );
    await runnerRaw.submit({ backendId: "http_worker", workflowPath: wfPath, prompt: "VISIBLE_PROMPT" });
    const rawEntry = auditRaw.readRecent(5).find((e) => e.tool === "job_submit")!;
    expect(rawEntry.details.prompt).toBe("VISIBLE_PROMPT");
    expect(rawEntry.details.workflowPath).toBe(wfPath);
  });

  it("persists job history, converts interrupted running jobs to cancelled on restart, and forceCleanup cancels & clears", async () => {
    const dir = makeTempDir("rpc_jobs_persist_");
    const outRoot = path.join(dir, "out");
    fs.mkdirSync(outRoot, { recursive: true });

    const { baseUrl } = await startMockHttpServer((req, res) => {
      if (req.url === "/jobs" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jobId: "ext_keep", status: "running" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const backend = makeBackend({
      id: "http_worker",
      kind: "http",
      baseUrl,
      outputRoots: [outRoot],
    });
    const config = makeConfig(dir, [backend], { maxConcurrentJobs: 4 });
    const audit = new AuditLogger(dir, true, false);
    const runner1 = new JobRunner(config, new KillSwitch(dir), audit);

    const runningRec = await runner1.submit({ backendId: "http_worker" });
    expect(runningRec.state).toBe("running");

    const historyFile = path.join(dir, "jobs_history.json");
    expect(fs.existsSync(historyFile)).toBe(true);

    // Seed an already-succeeded job alongside the running job to verify restart recovery
    const savedBefore = JSON.parse(fs.readFileSync(historyFile, "utf8")) as JobRecord[];
    savedBefore.push({
      jobId: "job_done_prev",
      backendId: "http_worker",
      kind: "http",
      state: "succeeded",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      progress: 100,
      outputDir: path.join(outRoot, "job_done_prev"),
      artifacts: [],
    });
    fs.writeFileSync(historyFile, JSON.stringify(savedBefore, null, 2), "utf8");

    // Simulate server restart: new JobRunner loads jobs_history.json
    const runner2 = new JobRunner(config, new KillSwitch(dir), audit);
    const recoveredRunning = runner2.getJob(runningRec.jobId);
    expect(recoveredRunning?.state).toBe("cancelled");
    expect(recoveredRunning?.error).toBe("Interrupted by server restart");
    expect(runner2.getJob("job_done_prev")?.state).toBe("succeeded");

    // Submit a fresh running job and execute forceCleanup
    const activeRec = await runner2.submit({ backendId: "http_worker" });
    expect(activeRec.state).toBe("running");

    const cleanupRes = await runner2.forceCleanup("system", "shutdown");
    expect(cleanupRes.cancelled).toBe(1);
    expect(cleanupRes.clearedJobs).toBe(3);
    expect(runner2.getJob(activeRec.jobId)).toBeUndefined();

    // Persisted history should record the active job as cancelled
    const persistedAfter = JSON.parse(fs.readFileSync(historyFile, "utf8")) as JobRecord[];
    const persistedActive = persistedAfter.find((j) => j.jobId === activeRec.jobId);
    expect(persistedActive?.state).toBe("cancelled");

    const auditEntries = audit.readRecent(10);
    expect(auditEntries.some((e) => e.tool === "job_force_cleanup" && e.ok === true)).toBe(true);
  });

  it("executes CLI backend safely, rejects '..' CLI arguments, filters artifact extensions, and supports MCP job_* scopes", async () => {
    const dir = makeTempDir("rpc_jobs_cli_");
    const outRoot = path.join(dir, "cli_out");
    fs.mkdirSync(outRoot, { recursive: true });

    const scriptPath = path.join(dir, "emit.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        "const outDir = process.argv[2];",
        'fs.mkdirSync(outDir, { recursive: true });',
        'fs.writeFileSync(path.join(outDir, "result.json"), JSON.stringify({ ok: true }), "utf8");',
        'fs.writeFileSync(path.join(outDir, "ignored.exe"), "binary", "utf8");',
        'console.log("cli-done");',
      ].join("\n"),
      "utf8",
    );

    const cliBackend = makeBackend({
      id: "node_cli",
      kind: "cli",
      command: process.execPath,
      fixedArgsPrefix: [scriptPath],
      outputRoots: [outRoot],
    });
    const config = makeConfig(dir, [cliBackend]);
    const killSwitch = new KillSwitch(dir);
    const audit = new AuditLogger(dir, true, false);
    const runner = new JobRunner(config, killSwitch, audit);

    // Reject path traversal in CLI args
    const badArgRec = await runner.submit({ backendId: "node_cli", args: ["../secret"] });
    expect(badArgRec.state).toBe("failed");
    expect(badArgRec.error).toContain("Disallowed CLI argument");

    // Valid CLI run starts asynchronously and collects only allowed extensions (.json, not .exe)
    const targetOut = path.join(outRoot, "run1");
    const okRec = await runner.submit({
      backendId: "node_cli",
      args: [targetOut],
      outputDir: targetOut,
    });
    expect(okRec.state).toBe("running");

    const finalRec = await runner.waitAndFetch(okRec.jobId, 5000, 250);
    expect(finalRec.state).toBe("succeeded");
    expect(finalRec.stdoutTail).toContain("cli-done");
    expect(finalRec.artifacts.map((a) => a.name)).toEqual(["result.json"]);

    // Verify registerJobTools scope enforcement (mcp:read allows policy/status, blocks submit/cleanup)
    const server = new McpServer({ name: "jobs-test", version: "1.0.0" }, { capabilities: { tools: {} } });
    registerJobTools(server, {
      config,
      jobRunner: runner,
      killSwitch,
      audit,
      scopes: ["mcp:read"],
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "jobs-client", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const policyRes = await client.callTool({ name: "job_policy", arguments: {} });
      expect(policyRes.isError).toBeFalsy();
      const statusRes = await client.callTool({ name: "job_status", arguments: { backendId: "node_cli" } });
      expect(statusRes.isError).toBeFalsy();
      const submitRes = await client.callTool({ name: "job_submit", arguments: { backendId: "node_cli" } });
      expect(submitRes.isError).toBe(true);
      expect((submitRes.content as Array<{ text: string }>)[0].text).toContain("Insufficient scope");
      const cleanupRes = await client.callTool({ name: "job_cleanup", arguments: {} });
      expect(cleanupRes.isError).toBe(true);
      expect((cleanupRes.content as Array<{ text: string }>)[0].text).toContain("Insufficient scope");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("cancels an in-flight CLI process via forceCleanup and removes finished jobs via cleanup", async () => {
    const dir = makeTempDir("rpc_jobs_cancel_");
    const outRoot = path.join(dir, "out");
    fs.mkdirSync(outRoot, { recursive: true });

    const sleepBackend = makeBackend({
      id: "sleep_cli",
      kind: "cli",
      command: process.execPath,
      fixedArgsPrefix: ["-e", "setTimeout(() => {}, 30000)"],
      outputRoots: [outRoot],
      timeoutMs: 30_000,
    });
    const fastBackend = makeBackend({
      id: "fast_cli",
      kind: "cli",
      command: process.execPath,
      fixedArgsPrefix: ["-e", "console.log('fast')"],
      outputRoots: [outRoot],
      timeoutMs: 10_000,
    });

    const runner = new JobRunner(
      makeConfig(dir, [sleepBackend, fastBackend], { maxConcurrentJobs: 2 }),
      new KillSwitch(dir),
      new AuditLogger(dir, true, false),
    );

    // Finish a fast job and verify cleanup removes it
    const fastRec = await runner.submit({ backendId: "fast_cli" });
    const fastDone = await runner.waitAndFetch(fastRec.jobId, 5000, 250);
    expect(fastDone.state).toBe("succeeded");
    const cleanRes = await runner.cleanup(undefined, false);
    expect(cleanRes).toEqual({ cancelled: 0, removedFinished: 1 });
    expect(runner.getJob(fastRec.jobId)).toBeUndefined();

    // Launch a long-running CLI job: submit returns immediately (non-blocking) and forceCleanup kills it
    const submitStart = Date.now();
    const runningRec = await runner.submit({ backendId: "sleep_cli" });
    const submitElapsed = Date.now() - submitStart;
    expect(runningRec.state).toBe("running");
    expect(submitElapsed).toBeLessThan(5000);

    const forced = await runner.forceCleanup("tester", "cancel-test");
    expect(forced.cancelled).toBe(1);
    expect(forced.clearedJobs).toBe(1);
    expect(runner.getJob(runningRec.jobId)).toBeUndefined();
  });

  it("supports async CLI multi-poll, non-zero exit failure reporting, and timeout cancellation", async () => {
    const dir = makeTempDir("rpc_jobs_cli_async_");
    const outRoot = path.join(dir, "out");
    fs.mkdirSync(outRoot, { recursive: true });

    const slowScript = path.join(dir, "slow.mjs");
    fs.writeFileSync(
      slowScript,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        "const outDir = process.argv[2];",
        'console.log("stage-1");',
        "setTimeout(() => {",
        '  fs.mkdirSync(outDir, { recursive: true });',
        '  fs.writeFileSync(path.join(outDir, "done.json"), JSON.stringify({ ok: true }), "utf8");',
        '  console.log("stage-2-done");',
        "}, 1400);",
      ].join("\n"),
      "utf8",
    );

    const failScript = path.join(dir, "fail.mjs");
    fs.writeFileSync(
      failScript,
      'console.error("fatal boom"); process.exit(2);\n',
      "utf8",
    );

    const slowBackend = makeBackend({
      id: "slow_cli",
      kind: "cli",
      command: process.execPath,
      fixedArgsPrefix: [slowScript],
      outputRoots: [outRoot],
      timeoutMs: 10_000,
    });
    const failBackend = makeBackend({
      id: "fail_cli",
      kind: "cli",
      command: process.execPath,
      fixedArgsPrefix: [failScript],
      outputRoots: [outRoot],
      timeoutMs: 10_000,
    });
    const timeoutBackend = makeBackend({
      id: "timeout_cli",
      kind: "cli",
      command: process.execPath,
      fixedArgsPrefix: ["-e", "setTimeout(() => {}, 10000)"],
      outputRoots: [outRoot],
      timeoutMs: 1000,
    });

    const runner = new JobRunner(
      makeConfig(dir, [slowBackend, failBackend, timeoutBackend], { maxConcurrentJobs: 4 }),
      new KillSwitch(dir),
      new AuditLogger(dir, true, false),
    );

    // 1) Multi-poll async CLI run: submit returns immediately, first short poll stays running, second finishes
    const targetOut = path.join(outRoot, "slow_run");
    const submitted = await runner.submit({ backendId: "slow_cli", args: [targetOut], outputDir: targetOut });
    expect(submitted.state).toBe("running");

    const firstPoll = await runner.waitAndFetch(submitted.jobId, 1000, 250);
    expect(firstPoll.state).toBe("running");

    const secondPoll = await runner.waitAndFetch(submitted.jobId, 5000, 250);
    expect(secondPoll.state).toBe("succeeded");
    expect(secondPoll.stdoutTail).toContain("stage-2-done");
    expect(secondPoll.artifacts.map((a) => a.name)).toEqual(["done.json"]);

    // 2) Non-zero exit code reports failed state with stderr in stdoutTail
    const failRec = await runner.submit({ backendId: "fail_cli" });
    const failDone = await runner.waitAndFetch(failRec.jobId, 5000, 250);
    expect(failDone.state).toBe("failed");
    expect(failDone.error).toContain("exited with code 2");
    expect(failDone.stdoutTail).toContain("fatal boom");

    // 3) Timeout kills CLI process and surfaces timeout error
    const toRec = await runner.submit({ backendId: "timeout_cli" });
    await new Promise((r) => setTimeout(r, 1250));
    const toDone = await runner.waitAndFetch(toRec.jobId, 2000, 250);
    expect(toDone.state).toBe("failed");
    expect(toDone.error).toContain("timed out");
  });

  it("enforces allowedArtifactExts and maxArtifactBytes on synchronous HTTP submit and surfaces sync failures", async () => {
    const dir = makeTempDir("rpc_jobs_http_sync_policy_");
    const outRoot = path.join(dir, "out");
    fs.mkdirSync(outRoot, { recursive: true });

    let srvBaseUrl = "";
    let exeDownloads = 0;
    const { baseUrl } = await startMockHttpServer((req, res, body) => {
      if (req.url === "/jobs" && req.method === "POST") {
        const parsed = JSON.parse(body || "{}") as { params?: { mode?: string } };
        const mode = parsed.params?.mode;
        res.writeHead(200, { "Content-Type": "application/json" });
        if (mode === "bad_ext") {
          res.end(
            JSON.stringify({
              jobId: "sync_bad_ext",
              status: "succeeded",
              artifactUrl: `${srvBaseUrl}/artifacts/evil.exe`,
              artifactName: "evil.exe",
            }),
          );
          return;
        }
        if (mode === "too_big") {
          res.end(
            JSON.stringify({
              jobId: "sync_too_big",
              status: "succeeded",
              artifactUrl: `${srvBaseUrl}/artifacts/big.json`,
              artifactName: "big.json",
            }),
          );
          return;
        }
        if (mode === "sync_fail") {
          res.end(
            JSON.stringify({
              jobId: "sync_fail",
              status: "failed",
              error: "worker rejected payload",
            }),
          );
          return;
        }
        res.end(JSON.stringify({ jobId: "sync_ok", status: "succeeded" }));
        return;
      }
      if (req.url === "/artifacts/evil.exe") {
        exeDownloads++;
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end("MZ-disallowed");
        return;
      }
      if (req.url === "/artifacts/big.json") {
        const payload = JSON.stringify({ data: "x".repeat(4096) });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(payload)),
        });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srvBaseUrl = baseUrl;

    const backend = makeBackend({
      id: "http_sync",
      kind: "http",
      baseUrl,
      outputRoots: [outRoot],
    });
    const runner = new JobRunner(
      makeConfig(dir, [backend], {
        maxConcurrentJobs: 4,
        maxArtifactBytes: 1024,
        allowedArtifactExts: new Set([".json"]),
      }),
      new KillSwitch(dir),
      new AuditLogger(dir, true, false),
    );

    // Disallowed extension must not be fetched or written to disk
    const badExtOut = path.join(outRoot, "bad_ext");
    const badExtRec = await runner.submit({
      backendId: "http_sync",
      paramsJson: JSON.stringify({ mode: "bad_ext" }),
      outputDir: badExtOut,
    });
    expect(badExtRec.state).toBe("succeeded");
    expect(badExtRec.artifacts).toEqual([]);
    expect(exeDownloads).toBe(0);
    expect(fs.existsSync(path.join(badExtOut, "evil.exe"))).toBe(false);

    // Oversized artifact must not be written to disk
    const bigOut = path.join(outRoot, "too_big");
    const bigRec = await runner.submit({
      backendId: "http_sync",
      paramsJson: JSON.stringify({ mode: "too_big" }),
      outputDir: bigOut,
    });
    expect(bigRec.state).toBe("succeeded");
    expect(bigRec.artifacts).toEqual([]);
    expect(fs.existsSync(path.join(bigOut, "big.json"))).toBe(false);

    // Synchronous failure status is immediately reflected on submit
    const failRec = await runner.submit({
      backendId: "http_sync",
      paramsJson: JSON.stringify({ mode: "sync_fail" }),
    });
    expect(failRec.state).toBe("failed");
    expect(failRec.error).toBe("worker rejected payload");
  });
});

describe("ComfyUiJobAdapter edge cases and job_wait_fetch defaults", () => {
  it("rejects ComfyUI UI workflow JSON and non-API JSON before posting to /prompt", async () => {
    const dir = makeTempDir("rpc_jobs_comfy_ui_");
    const wfDir = path.join(dir, "wf");
    const outRoot = path.join(dir, "out");
    fs.mkdirSync(wfDir, { recursive: true });
    fs.mkdirSync(outRoot, { recursive: true });

    const uiWfPath = path.join(wfDir, "ui_workflow.json");
    fs.writeFileSync(
      uiWfPath,
      JSON.stringify({ id: "abc", nodes: [{ id: 1, type: "KSampler" }], links: [], version: 0.4 }),
      "utf8",
    );
    const badWfPath = path.join(wfDir, "not_api.json");
    fs.writeFileSync(badWfPath, JSON.stringify({ hello: "world" }), "utf8");

    let promptCalls = 0;
    const { baseUrl } = await startMockHttpServer((req, res) => {
      if (req.url === "/prompt") promptCalls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ prompt_id: "should_not_be_called" }));
    });

    const backend = makeBackend({
      id: "comfy_local",
      kind: "comfyui",
      baseUrl,
      workflowDirs: [wfDir],
      outputRoots: [outRoot],
    });
    const runner = new JobRunner(makeConfig(dir, [backend]), new KillSwitch(dir), new AuditLogger(dir, true, false));

    const uiRec = await runner.submit({ backendId: "comfy_local", workflowPath: uiWfPath });
    expect(uiRec.state).toBe("failed");
    expect(uiRec.error).toContain("UI workflow format detected");
    expect(uiRec.error).toContain("Export (API)");

    const badRec = await runner.submit({ backendId: "comfy_local", workflowPath: badWfPath });
    expect(badRec.state).toBe("failed");
    expect(badRec.error).toContain("no nodes with 'class_type' found");

    expect(promptCalls).toBe(0);
  });

  it("updates only positive CLIPTextEncode nodes and preserves linked seeds", async () => {
    const dir = makeTempDir("rpc_jobs_comfy_prompt_");
    const wfDir = path.join(dir, "wf");
    const outRoot = path.join(dir, "out");
    fs.mkdirSync(wfDir, { recursive: true });
    fs.mkdirSync(outRoot, { recursive: true });

    // Workflow 1: positive/negative wired into KSampler + linked noise_seed on another node
    const sdxlWfPath = path.join(wfDir, "sdxl_api.json");
    fs.writeFileSync(
      sdxlWfPath,
      JSON.stringify({
        "3": {
          class_type: "KSampler",
          inputs: { positive: ["6", 0], negative: ["7", 0], seed: 100 },
        },
        "6": {
          class_type: "CLIPTextEncode",
          inputs: { clip: ["4", 1], text: "old positive" },
          _meta: { title: "CLIP Text Encode (Prompt)" },
        },
        "7": {
          class_type: "CLIPTextEncode",
          inputs: { clip: ["4", 1], text: "lowres, blurry" },
          _meta: { title: "CLIP Text Encode (Negative Prompt)" },
        },
        "10": {
          class_type: "RandomNoise",
          inputs: { noise_seed: ["11", 0] },
        },
      }),
      "utf8",
    );

    // Workflow 2: no KSampler positive/negative link, rely on _meta.title
    const titleWfPath = path.join(wfDir, "title_only_api.json");
    fs.writeFileSync(
      titleWfPath,
      JSON.stringify({
        "1": {
          class_type: "CLIPTextEncode",
          inputs: { text: "pos default" },
          _meta: { title: "Positive Prompt" },
        },
        "2": {
          class_type: "CLIPTextEncode",
          inputs: { text: "neg default" },
          _meta: { title: "Neg Prompt" },
        },
      }),
      "utf8",
    );

    const submittedPayloads: Array<Record<string, { inputs?: Record<string, unknown> }>> = [];
    const { baseUrl } = await startMockHttpServer((req, res, body) => {
      if (req.url === "/prompt" && req.method === "POST") {
        const parsed = JSON.parse(body) as { prompt: Record<string, { inputs?: Record<string, unknown> }> };
        submittedPayloads.push(parsed.prompt);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ prompt_id: `p_${submittedPayloads.length}` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const backend = makeBackend({
      id: "comfy_local",
      kind: "comfyui",
      baseUrl,
      workflowDirs: [wfDir],
      outputRoots: [outRoot],
    });
    const runner = new JobRunner(makeConfig(dir, [backend]), new KillSwitch(dir), new AuditLogger(dir, true, false));

    const rec1 = await runner.submit({
      backendId: "comfy_local",
      workflowPath: sdxlWfPath,
      prompt: "brand new anime sky",
      seed: 777,
    });
    expect(rec1.state).toBe("running");
    expect(submittedPayloads[0]["6"].inputs?.text).toBe("brand new anime sky");
    expect(submittedPayloads[0]["7"].inputs?.text).toBe("lowres, blurry");
    expect(submittedPayloads[0]["3"].inputs?.seed).toBe(777);
    expect(submittedPayloads[0]["10"].inputs?.noise_seed).toEqual(["11", 0]);

    const rec2 = await runner.submit({
      backendId: "comfy_local",
      workflowPath: titleWfPath,
      prompt: "updated pos only",
    });
    expect(rec2.state).toBe("running");
    expect(submittedPayloads[1]["1"].inputs?.text).toBe("updated pos only");
    expect(submittedPayloads[1]["2"].inputs?.text).toBe("neg default");
  });

  it("supports TextEncodeQwenImage21 direct prompts and upstream linked prompt nodes safely", async () => {
    const dir = makeTempDir("rpc_jobs_comfy_qwen_");
    const wfDir = path.join(dir, "wf");
    const outRoot = path.join(dir, "out");
    fs.mkdirSync(wfDir, { recursive: true });
    fs.mkdirSync(outRoot, { recursive: true });

    // Workflow 1: Direct TextEncodeQwenImage21 + RandomNoise
    const qwenDirectPath = path.join(wfDir, "qwen_direct.json");
    fs.writeFileSync(
      qwenDirectPath,
      JSON.stringify({
        "5": {
          class_type: "TextEncodeQwenImage21",
          inputs: { clip: ["3", 0], prompt: "old qwen prompt", negative_prompt: "keep neg", resolution: 1024 },
        },
        "7": {
          class_type: "RandomNoise",
          inputs: { noise_seed: 123 },
        },
      }),
      "utf8",
    );

    // Workflow 2: TextEncodeQwenImage21 -> PreviewAny -> ComfySwitchNode -> StringConcatenate
    const qwenLinkedPath = path.join(wfDir, "qwen_linked.json");
    fs.writeFileSync(
      qwenLinkedPath,
      JSON.stringify({
        "5": {
          class_type: "TextEncodeQwenImage21",
          inputs: { clip: ["3", 0], prompt: ["472", 0], negative_prompt: "keep neg", resolution: 1024 },
        },
        "472": {
          class_type: "PreviewAny",
          inputs: { source: ["474", 0] },
        },
        "474": {
          class_type: "ComfySwitchNode",
          inputs: { switch: false, on_false: ["501", 0], on_true: ["475", 0] },
        },
        "475": {
          class_type: "PrimitiveStringMultiline",
          inputs: { value: "system prompt untouched" },
          _meta: { title: "Text (System Prompt)" },
        },
        "501": {
          class_type: "StringConcatenate",
          inputs: { string_a: "styletoken", string_b: "old body", delimiter: ", " },
        },
      }),
      "utf8",
    );

    // Workflow 3: CLIPTextEncode -> StringConcatenate -> DeepTranslatorTextNode + cyclic guard
    const clipLinkedPath = path.join(wfDir, "clip_linked.json");
    fs.writeFileSync(
      clipLinkedPath,
      JSON.stringify({
        "12": {
          class_type: "KSampler",
          inputs: { positive: ["10", 0], negative: ["11", 0], seed: 10 },
        },
        "10": {
          class_type: "CLIPTextEncode",
          inputs: { clip: ["17", 1], text: ["19", 0] },
          _meta: { title: "Positive Prompt" },
        },
        "11": {
          class_type: "CLIPTextEncode",
          inputs: { clip: ["17", 1], text: "neg stays" },
          _meta: { title: "Negative Prompt" },
        },
        "19": {
          class_type: "StringConcatenate",
          inputs: { string_a: "styletoken", string_b: ["18", 0], delimiter: ", " },
        },
        "18": {
          class_type: "DeepTranslatorTextNode",
          inputs: { text: "old jp prompt" },
        },
      }),
      "utf8",
    );

    const cyclicPath = path.join(wfDir, "cyclic.json");
    fs.writeFileSync(
      cyclicPath,
      JSON.stringify({
        "1": { class_type: "TextEncodeQwenImage21", inputs: { prompt: ["2", 0], negative_prompt: "" } },
        "2": { class_type: "PreviewAny", inputs: { source: ["3", 0] } },
        "3": { class_type: "PreviewAny", inputs: { source: ["2", 0] } },
      }),
      "utf8",
    );

    const submittedPayloads: Array<Record<string, { inputs?: Record<string, unknown> }>> = [];
    const { baseUrl } = await startMockHttpServer((req, res, body) => {
      if (req.url === "/prompt" && req.method === "POST") {
        const parsed = JSON.parse(body) as { prompt: Record<string, { inputs?: Record<string, unknown> }> };
        submittedPayloads.push(parsed.prompt);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ prompt_id: `pq_${submittedPayloads.length}` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const backend = makeBackend({
      id: "comfy_local",
      kind: "comfyui",
      baseUrl,
      workflowDirs: [wfDir],
      outputRoots: [outRoot],
    });
    const runner = new JobRunner(
      makeConfig(dir, [backend], { maxConcurrentJobs: 8 }),
      new KillSwitch(dir),
      new AuditLogger(dir, true, false),
    );

    await runner.submit({
      backendId: "comfy_local",
      workflowPath: qwenDirectPath,
      prompt: "new qwen prompt",
      seed: 999,
    });
    expect(submittedPayloads[0]["5"].inputs?.prompt).toBe("new qwen prompt");
    expect(submittedPayloads[0]["5"].inputs?.negative_prompt).toBe("keep neg");
    expect(submittedPayloads[0]["7"].inputs?.noise_seed).toBe(999);

    await runner.submit({
      backendId: "comfy_local",
      workflowPath: qwenLinkedPath,
      prompt: "1girl, sunset",
    });
    expect(submittedPayloads[1]["5"].inputs?.prompt).toEqual(["472", 0]);
    expect(submittedPayloads[1]["5"].inputs?.negative_prompt).toBe("keep neg");
    expect(submittedPayloads[1]["501"].inputs?.string_a).toBe("styletoken");
    expect(submittedPayloads[1]["501"].inputs?.string_b).toBe("1girl, sunset");
    expect(submittedPayloads[1]["475"].inputs?.value).toBe("system prompt untouched");

    await runner.submit({
      backendId: "comfy_local",
      workflowPath: clipLinkedPath,
      prompt: "linked translator prompt",
    });
    expect(submittedPayloads[2]["10"].inputs?.text).toEqual(["19", 0]);
    expect(submittedPayloads[2]["11"].inputs?.text).toBe("neg stays");
    expect(submittedPayloads[2]["19"].inputs?.string_a).toBe("styletoken");
    expect(submittedPayloads[2]["18"].inputs?.text).toBe("linked translator prompt");

    const cyclicRec = await runner.submit({
      backendId: "comfy_local",
      workflowPath: cyclicPath,
      prompt: "safe no hang",
    });
    expect(cyclicRec.state).toBe("running");
  });

  it("handles ComfyUI completed-with-no-outputs and surfaces execution_error details from history", async () => {
    const dir = makeTempDir("rpc_jobs_comfy_poll_");
    const wfDir = path.join(dir, "wf");
    const outRoot = path.join(dir, "out");
    fs.mkdirSync(wfDir, { recursive: true });
    fs.mkdirSync(outRoot, { recursive: true });

    const wfPath = path.join(wfDir, "min_api.json");
    fs.writeFileSync(
      wfPath,
      JSON.stringify({ "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "model.safetensors" } } }),
      "utf8",
    );

    let seq = 0;
    const { baseUrl } = await startMockHttpServer((req, res) => {
      if (req.url === "/prompt" && req.method === "POST") {
        const promptId = seq++ === 0 ? "p_empty_done" : "p_exec_err";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ prompt_id: promptId }));
        return;
      }
      if (req.url === "/history/p_empty_done") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            p_empty_done: {
              status: { status_str: "success", completed: true, messages: [] },
              outputs: {},
            },
          }),
        );
        return;
      }
      if (req.url === "/history/p_exec_err") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            p_exec_err: {
              status: {
                status_str: "error",
                completed: false,
                messages: [
                  ["execution_start", { prompt_id: "p_exec_err" }],
                  [
                    "execution_error",
                    {
                      node_id: "4",
                      node_type: "CheckpointLoaderSimple",
                      exception_type: "ValueError",
                      exception_message: "Checkpoint missing",
                    },
                  ],
                ],
              },
              outputs: {},
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const backend = makeBackend({
      id: "comfy_local",
      kind: "comfyui",
      baseUrl,
      workflowDirs: [wfDir],
      outputRoots: [outRoot],
    });
    const config = makeConfig(dir, [backend]);
    const killSwitch = new KillSwitch(dir);
    const audit = new AuditLogger(dir, true, false);
    const runner = new JobRunner(config, killSwitch, audit);

    // Completed job with empty outputs completes immediately without waiting for timeout
    const recEmpty = await runner.submit({ backendId: "comfy_local", workflowPath: wfPath });
    const doneEmpty = await runner.waitAndFetch(recEmpty.jobId, 5000, 250);
    expect(doneEmpty.state).toBe("succeeded");
    expect(doneEmpty.progress).toBe(100);
    expect(doneEmpty.artifacts).toEqual([]);

    // Execution error includes node & exception details
    const recErr = await runner.submit({ backendId: "comfy_local", workflowPath: wfPath });
    const doneErr = await runner.waitAndFetch(recErr.jobId, 5000, 250);
    expect(doneErr.state).toBe("failed");
    expect(doneErr.error).toContain("node 4 CheckpointLoaderSimple");
    expect(doneErr.error).toContain("ValueError: Checkpoint missing");

    // Verify job_wait_fetch MCP tool schema exposes default timeoutMs of 45000ms
    const server = new McpServer({ name: "jobs-schema-test", version: "1.0.0" }, { capabilities: { tools: {} } });
    registerJobTools(server, { config, jobRunner: runner, killSwitch, audit, scopes: ["mcp:read", "mcp:write"] });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "jobs-schema-client", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const listed = await client.listTools();
      const waitTool = listed.tools.find((t) => t.name === "job_wait_fetch");
      expect(waitTool).toBeDefined();
      const props = (waitTool?.inputSchema as { properties?: Record<string, { default?: unknown }> })?.properties;
      expect(props?.timeoutMs?.default).toBe(45000);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("cancels ComfyUI pending jobs via POST /queue delete and running jobs via POST /interrupt in single, bulk, and force cleanup", async () => {
    const dir = makeTempDir("rpc_jobs_comfy_cancel_");
    const wfDir = path.join(dir, "wf");
    const outRoot = path.join(dir, "out");
    fs.mkdirSync(wfDir, { recursive: true });
    fs.mkdirSync(outRoot, { recursive: true });

    const wfPath = path.join(wfDir, "min_api.json");
    fs.writeFileSync(
      wfPath,
      JSON.stringify({ "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "model.safetensors" } } }),
      "utf8",
    );

    const queueDeletes: string[][] = [];
    const interrupts: Array<{ prompt_id?: string }> = [];
    let nextId = 0;
    let queueState: { queue_running: unknown[]; queue_pending: unknown[] } = {
      queue_running: [],
      queue_pending: [],
    };

    const { baseUrl } = await startMockHttpServer((req, res, body) => {
      if (req.url === "/prompt" && req.method === "POST") {
        const promptId = `p_cancel_${++nextId}`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ prompt_id: promptId }));
        return;
      }
      if (req.url === "/queue" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(queueState));
        return;
      }
      if (req.url === "/queue" && req.method === "POST") {
        const parsed = JSON.parse(body || "{}") as { delete?: string[] };
        if (Array.isArray(parsed.delete)) queueDeletes.push(parsed.delete);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/interrupt" && req.method === "POST") {
        const parsed = JSON.parse(body || "{}") as { prompt_id?: string };
        interrupts.push(parsed);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const backend = makeBackend({
      id: "comfy_local",
      kind: "comfyui",
      baseUrl,
      workflowDirs: [wfDir],
      outputRoots: [outRoot],
    });
    const runner = new JobRunner(
      makeConfig(dir, [backend], { maxConcurrentJobs: 2 }),
      new KillSwitch(dir),
      new AuditLogger(dir, true, false),
    );

    // 1) Pending job cancelled by jobId -> POST /queue { delete }, no /interrupt
    const pendingRec = await runner.submit({ backendId: "comfy_local", workflowPath: wfPath });
    queueState = {
      queue_running: [[0, "unrelated_other_prompt"]],
      queue_pending: [[1, pendingRec.externalId]],
    };
    const singleRes = await runner.cleanup(pendingRec.jobId, true);
    expect(singleRes).toEqual({ removed: 1 });
    expect(queueDeletes).toEqual([[pendingRec.externalId!]]);
    expect(interrupts).toEqual([]);

    // 2) Bulk cleanup (no jobId) cancels running job after submit() returned -> POST /interrupt
    const runningRec = await runner.submit({ backendId: "comfy_local", workflowPath: wfPath });
    queueState = {
      queue_running: [[0, runningRec.externalId]],
      queue_pending: [],
    };
    const bulkRes = await runner.cleanup(undefined, true);
    expect(bulkRes).toEqual({ cancelled: 1, removedFinished: 0 });
    expect(interrupts).toEqual([{ prompt_id: runningRec.externalId }]);
    expect(runner.getJob(runningRec.jobId)).toBeUndefined();

    // 3) forceCleanup also invokes ComfyUI cancel for running jobs
    const forceRec = await runner.submit({ backendId: "comfy_local", workflowPath: wfPath });
    queueState = {
      queue_running: [[0, forceRec.externalId]],
      queue_pending: [],
    };
    const forceRes = await runner.forceCleanup("system", "shutdown");
    expect(forceRes).toEqual({ cancelled: 1, clearedJobs: 1 });
    expect(interrupts).toEqual([
      { prompt_id: runningRec.externalId },
      { prompt_id: forceRec.externalId },
    ]);
  });

  it("lists tracked jobs via job_status(includeJobs/state/limit) and discovers workflows via job_workflows(apiOnly)", async () => {
    const dir = makeTempDir("rpc_jobs_list_wf_");
    const wfDir = path.join(dir, "workflows");
    const subDir = path.join(wfDir, "nested");
    const outRoot = path.join(dir, "out");
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(outRoot, { recursive: true });

    // Create sample workflows of various formats
    const apiWf = path.join(wfDir, "api_t2i.json");
    fs.writeFileSync(
      apiWf,
      JSON.stringify({ "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "m.safetensors" } } }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(wfDir, "ui_graph.json"),
      JSON.stringify({ id: "u1", nodes: [{ id: 1, type: "KSampler" }], links: [] }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(subDir, "api_edit.json"),
      JSON.stringify({ "14": { class_type: "LoadImage", inputs: { image: "a.png" } } }),
      "utf8",
    );
    fs.writeFileSync(path.join(wfDir, "generic.json"), JSON.stringify({ hello: "world" }), "utf8");
    fs.writeFileSync(path.join(wfDir, "broken.json"), "{not-valid-json", "utf8");
    fs.writeFileSync(path.join(wfDir, "notes.txt"), "ignored", "utf8");

    let seq = 0;
    const { baseUrl } = await startMockHttpServer((req, res) => {
      if (req.url === "/system_stats") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ system: { os: "nt" } }));
        return;
      }
      if (req.url === "/queue") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
        return;
      }
      if (req.url === "/prompt" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ prompt_id: `plist_${++seq}` }));
        return;
      }
      if (req.url === "/history/plist_1") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            plist_1: { status: { status_str: "success", completed: true, messages: [] }, outputs: {} },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const comfyBackend = makeBackend({
      id: "comfy_local",
      kind: "comfyui",
      baseUrl,
      workflowDirs: [wfDir],
      outputRoots: [outRoot],
    });
    const config = makeConfig(dir, [comfyBackend], { maxConcurrentJobs: 4 });
    const killSwitch = new KillSwitch(dir);
    const audit = new AuditLogger(dir, true, false);
    const runner = new JobRunner(config, killSwitch, audit);

    // Submit 2 jobs: first succeeds, second stays running
    const j1 = await runner.submit({ backendId: "comfy_local", workflowPath: apiWf });
    await runner.waitAndFetch(j1.jobId, 5000, 250);
    const j2 = await runner.submit({ backendId: "comfy_local", workflowPath: apiWf });

    const server = new McpServer({ name: "jobs-list-test", version: "1.0.0" }, { capabilities: { tools: {} } });
    registerJobTools(server, { config, jobRunner: runner, killSwitch, audit, scopes: ["mcp:read"] });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "jobs-list-client", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      // job_status default keeps backwards-compatible { backends } shape
      const baseRes = await client.callTool({ name: "job_status", arguments: {} });
      expect(baseRes.isError).toBeFalsy();
      const baseJson = JSON.parse((baseRes.content as Array<{ text: string }>)[0].text);
      expect(baseJson.jobs).toBeUndefined();
      expect(baseJson.backends).toHaveLength(1);

      // job_status(includeJobs=true) returns newest-first jobs with activeCount/totalCount
      const listRes = await client.callTool({
        name: "job_status",
        arguments: { includeJobs: true, limit: 10 },
      });
      expect(listRes.isError).toBeFalsy();
      const listJson = JSON.parse((listRes.content as Array<{ text: string }>)[0].text);
      expect(listJson.activeCount).toBe(1);
      expect(listJson.totalCount).toBe(2);
      expect(listJson.jobs.map((j: JobRecord) => j.jobId)).toEqual([j2.jobId, j1.jobId]);

      // job_status(state="running") filters automatically even without includeJobs
      const runningRes = await client.callTool({
        name: "job_status",
        arguments: { state: "running" },
      });
      const runningJson = JSON.parse((runningRes.content as Array<{ text: string }>)[0].text);
      expect(runningJson.jobs.map((j: JobRecord) => j.jobId)).toEqual([j2.jobId]);

      // job_workflows lists all JSON files with detected formats
      const allWfRes = await client.callTool({
        name: "job_workflows",
        arguments: { backendId: "comfy_local" },
      });
      expect(allWfRes.isError).toBeFalsy();
      const allWfJson = JSON.parse((allWfRes.content as Array<{ text: string }>)[0].text);
      const formatByRel = new Map(
        allWfJson.workflows.map((w: { relativePath: string; format: string }) => [w.relativePath, w.format]),
      );
      expect(formatByRel.get("api_t2i.json")).toBe("comfy_api");
      expect(formatByRel.get("nested/api_edit.json")).toBe("comfy_api");
      expect(formatByRel.get("ui_graph.json")).toBe("comfy_ui");
      expect(formatByRel.get("generic.json")).toBe("json");
      expect(formatByRel.get("broken.json")).toBe("invalid");
      expect(formatByRel.has("notes.txt")).toBe(false);

      // job_workflows(apiOnly=true) returns only ComfyUI API workflows
      const apiWfRes = await client.callTool({
        name: "job_workflows",
        arguments: { backendId: "comfy_local", apiOnly: true },
      });
      const apiWfJson = JSON.parse((apiWfRes.content as Array<{ text: string }>)[0].text);
      expect(apiWfJson.count).toBe(2);
      expect(apiWfJson.workflows.map((w: { relativePath: string }) => w.relativePath).sort()).toEqual([
        "api_t2i.json",
        "nested/api_edit.json",
      ]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("uploads local images to ComfyUI /upload/image via inputImage/inputImages with dedup and fail-closed checks", async () => {
    const dir = makeTempDir("rpc_jobs_comfy_upload_");
    const wfDir = path.join(dir, "wf");
    const outRoot = path.join(dir, "out");
    const inRoot = path.join(dir, "in");
    fs.mkdirSync(wfDir, { recursive: true });
    fs.mkdirSync(outRoot, { recursive: true });
    fs.mkdirSync(inRoot, { recursive: true });

    const editWfPath = path.join(wfDir, "api_edit.json");
    fs.writeFileSync(
      editWfPath,
      JSON.stringify({
        "5": {
          class_type: "TextEncodeQwenImage21",
          inputs: { prompt: "old", negative_prompt: "" },
        },
        "14": {
          class_type: "LoadImage",
          inputs: { image: "placeholder.png" },
        },
        "15": {
          class_type: "LoadImage",
          inputs: { image: "placeholder2.png" },
        },
      }),
      "utf8",
    );

    const noLoadWfPath = path.join(wfDir, "api_t2i.json");
    fs.writeFileSync(
      noLoadWfPath,
      JSON.stringify({
        "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "m.safetensors" } },
      }),
      "utf8",
    );

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const outImgPath = path.join(outRoot, "generated_secret_name.png");
    const inImgPath = path.join(inRoot, "ref_style.webp");
    const outsideImgPath = path.join(dir, "outside.png");
    const badExtPath = path.join(inRoot, "malware.exe");
    const bigImgPath = path.join(inRoot, "huge.png");

    fs.writeFileSync(outImgPath, pngHeader);
    fs.writeFileSync(inImgPath, Buffer.from("RIFFxxxxWEBP"));
    fs.writeFileSync(outsideImgPath, pngHeader);
    fs.writeFileSync(badExtPath, "MZ");
    fs.writeFileSync(bigImgPath, Buffer.alloc(2048, 0x41));

    const uploads: Array<{ filename: string; rawBody: string }> = [];
    const submittedPrompts: Array<Record<string, { inputs?: Record<string, unknown> }>> = [];

    const { baseUrl } = await startMockHttpServer((req, res, body) => {
      if (req.url === "/upload/image" && req.method === "POST") {
        const fnMatch = body.match(/filename="([^"]+)"/);
        const filename = fnMatch ? fnMatch[1] : "unknown.png";
        uploads.push({ filename, rawBody: body });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: filename, subfolder: "remote_pc_mcp", type: "input" }));
        return;
      }
      if (req.url === "/prompt" && req.method === "POST") {
        const parsed = JSON.parse(body) as { prompt: Record<string, { inputs?: Record<string, unknown> }> };
        submittedPrompts.push(parsed.prompt);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ prompt_id: `pup_${submittedPrompts.length}` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const comfyBackend = makeBackend({
      id: "comfy_local",
      kind: "comfyui",
      baseUrl,
      workflowDirs: [wfDir],
      outputRoots: [outRoot],
      inputRoots: [inRoot],
    });
    const cliBackend = makeBackend({
      id: "demo_cli",
      kind: "cli",
      command: process.execPath,
      outputRoots: [outRoot],
    });
    const audit = new AuditLogger(dir, true, false);
    const runner = new JobRunner(
      makeConfig(dir, [comfyBackend, cliBackend], {
        maxConcurrentJobs: 6,
        maxArtifactBytes: 1024,
        auditPayload: false,
      }),
      new KillSwitch(dir),
      audit,
    );

    // 1) Fail-closed rejections before hitting /upload/image
    await expect(
      runner.submit({ backendId: "comfy_local", workflowPath: editWfPath, inputImage: outsideImgPath }),
    ).rejects.toThrow("outside allowed inputRoots/outputRoots");
    await expect(
      runner.submit({ backendId: "comfy_local", workflowPath: editWfPath, inputImage: badExtPath }),
    ).rejects.toThrow("Disallowed input image extension");
    await expect(
      runner.submit({ backendId: "comfy_local", workflowPath: editWfPath, inputImage: bigImgPath }),
    ).rejects.toThrow("exceeds max size limit");
    await expect(
      runner.submit({ backendId: "demo_cli", inputImage: outImgPath }),
    ).rejects.toThrow("only supported on 'comfyui' backends");

    // Workflow missing LoadImage fails inside adapter without calling /upload/image
    const noLoadRec = await runner.submit({
      backendId: "comfy_local",
      workflowPath: noLoadWfPath,
      inputImage: outImgPath,
    });
    expect(noLoadRec.state).toBe("failed");
    expect(noLoadRec.error).toContain("no available unlinked LoadImage node");

    // Non-existent target nodeId in inputImages fails before uploading
    const badNodeRec = await runner.submit({
      backendId: "comfy_local",
      workflowPath: editWfPath,
      inputImages: { "999": inImgPath },
    });
    expect(badNodeRec.state).toBe("failed");
    expect(badNodeRec.error).toContain("node '999' does not exist");
    expect(uploads).toHaveLength(0);

    // 2) Single inputImage from outputRoots auto-binds to lowest unlinked LoadImage ("14")
    const rec1 = await runner.submit({
      backendId: "comfy_local",
      workflowPath: editWfPath,
      prompt: "relight softly",
      inputImage: outImgPath,
    });
    expect(rec1.state).toBe("running");
    expect(uploads).toHaveLength(1);
    expect(uploads[0].filename).toBe("generated_secret_name.png");
    expect(uploads[0].rawBody).toContain('name="subfolder"');
    expect(uploads[0].rawBody).toContain("remote_pc_mcp");
    expect(submittedPrompts[0]["14"].inputs?.image).toBe("remote_pc_mcp/generated_secret_name.png");
    expect(submittedPrompts[0]["15"].inputs?.image).toBe("placeholder2.png");
    expect(submittedPrompts[0]["5"].inputs?.prompt).toBe("relight softly");

    // Verify audit redaction hides raw inputImage path and logs inputImageCount
    const rawAudit = fs.readFileSync(path.join(dir, "audit.jsonl"), "utf8");
    expect(rawAudit).not.toContain("generated_secret_name.png");
    const submitAudit = audit.readRecent(10).find((e) => e.tool === "job_submit" && e.ok === true);
    expect(submitAudit?.details.inputImageCount).toBe(1);

    // 3) Multiple inputImages with identical path deduplicates upload, and paramsJson still overrides last
    const rec2 = await runner.submit({
      backendId: "comfy_local",
      workflowPath: editWfPath,
      inputImages: { "14": inImgPath, "15": inImgPath },
      paramsJson: JSON.stringify({ "15": { image: "manual_override.png" } }),
    });
    expect(rec2.state).toBe("running");
    expect(uploads).toHaveLength(2); // only 1 new upload for both nodes 14 & 15
    expect(uploads[1].filename).toBe("ref_style.webp");
    expect(submittedPrompts[1]["14"].inputs?.image).toBe("remote_pc_mcp/ref_style.webp");
    expect(submittedPrompts[1]["15"].inputs?.image).toBe("manual_override.png");
  });

  it("supports HTTP auth headers (Bearer & custom), baseUrl path prefixes, multi-artifacts, cancel (DELETE + POST fallback), redirect SSRF guards, and terminal poll errors", async () => {
    const dir = makeTempDir("rpc_jobs_http_adv_");
    const outRoot = path.join(dir, "out");
    fs.mkdirSync(outRoot, { recursive: true });

    const SECRET_BEARER = "super-secret-worker-token-123";
    const SECRET_API_KEY = "custom-api-key-999";

    const receivedDeletes: string[] = [];
    const receivedPostCancels: string[] = [];
    let pollHits = 0;

    // Secondary allowed server (different origin/port) to verify cross-origin redirect strips auth header
    let secondaryAuthSeen: string | undefined;
    const secondary = await startMockHttpServer((req, res) => {
      secondaryAuthSeen = req.headers.authorization;
      if (req.url === "/public/extra.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ fromSecondary: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    let workerBase = "";
    const worker = await startMockHttpServer((req, res, body) => {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${SECRET_BEARER}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      if (req.url === "/api/v1/health" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.url === "/api/v1/jobs" && req.method === "POST") {
        const parsed = JSON.parse(body || "{}") as { params?: { scenario?: string } };
        const scenario = parsed.params?.scenario ?? "multi";
        res.writeHead(200, { "Content-Type": "application/json" });
        if (scenario === "multi") {
          res.end(JSON.stringify({ jobId: "job_multi_1", status: "running" }));
          return;
        }
        if (scenario === "cancel_delete") {
          res.end(JSON.stringify({ jobId: "job_del_1", status: "running" }));
          return;
        }
        if (scenario === "cancel_post") {
          res.end(JSON.stringify({ jobId: "job_post_1", status: "running" }));
          return;
        }
        if (scenario === "redirect_ssrf") {
          res.end(
            JSON.stringify({
              jobId: "job_redir_bad",
              status: "succeeded",
              artifactUrl: `${workerBase}/redirect-bad`,
              artifactName: "leak.json",
            }),
          );
          return;
        }
        if (scenario === "poll_404") {
          res.end(JSON.stringify({ jobId: "job_missing", status: "running" }));
          return;
        }
        res.end(JSON.stringify({ jobId: "job_other", status: "running" }));
        return;
      }

      if (req.url === "/api/v1/jobs/job_multi_1" && req.method === "GET") {
        pollHits++;
        res.writeHead(200, { "Content-Type": "application/json" });
        if (pollHits === 1) {
          res.end(JSON.stringify({ jobId: "job_multi_1", status: "running", progress: 45 }));
          return;
        }
        res.end(
          JSON.stringify({
            jobId: "job_multi_1",
            status: "succeeded",
            progress: 100,
            artifacts: [
              // Relative URL resolved against baseUrl + cross-origin redirect without leaking auth + disallowed ext
              { url: "artifacts/result.json", name: "result.json" },
              { url: `${workerBase}/redirect-secondary`, name: "extra.json" },
              { url: "artifacts/ignored.exe", name: "ignored.exe" },
            ],
          }),
        );
        return;
      }

      if (req.url === "/api/v1/artifacts/result.json" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, prefixed: true }));
        return;
      }

      if (req.url === "/api/v1/redirect-secondary" && req.method === "GET") {
        res.writeHead(302, { Location: `${secondary.baseUrl}/public/extra.json` });
        res.end();
        return;
      }

      if (req.url === "/api/v1/redirect-bad" && req.method === "GET") {
        res.writeHead(302, { Location: buildUrl("http", METADATA_IP, undefined, "/latest/meta-data/") });
        res.end();
        return;
      }

      if (req.url === "/api/v1/jobs/job_missing" && req.method === "GET") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("job expired");
        return;
      }

      if (req.url === "/api/v1/jobs/job_del_1" && req.method === "DELETE") {
        receivedDeletes.push("job_del_1");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ cancelled: true }));
        return;
      }

      if (req.url === "/api/v1/jobs/job_post_1" && req.method === "DELETE") {
        res.writeHead(405, { "Content-Type": "text/plain" });
        res.end("Method Not Allowed");
        return;
      }

      if (req.url === "/api/v1/jobs/job_post_1/cancel" && req.method === "POST") {
        receivedPostCancels.push("job_post_1");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ cancelled: true }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
    workerBase = `${worker.baseUrl}/api/v1`;

    // Custom header backend (X-API-Key)
    const customWorker = await startMockHttpServer((req, res) => {
      if (req.headers["x-api-key"] !== SECRET_API_KEY) {
        res.writeHead(401);
        res.end("missing key");
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const authBackend = makeBackend({
      id: "http_auth",
      kind: "http",
      baseUrl: workerBase,
      authToken: SECRET_BEARER,
      outputRoots: [outRoot],
    });
    const wrongAuthBackend = makeBackend({
      id: "http_wrong_auth",
      kind: "http",
      baseUrl: workerBase,
      authToken: "wrong-token",
      outputRoots: [outRoot],
    });
    const customHeaderBackend = makeBackend({
      id: "http_apikey",
      kind: "http",
      baseUrl: customWorker.baseUrl,
      authHeader: "X-API-Key",
      authToken: SECRET_API_KEY,
      outputRoots: [outRoot],
    });

    const runner = new JobRunner(
      makeConfig(dir, [authBackend, wrongAuthBackend, customHeaderBackend], { maxConcurrentJobs: 6 }),
      new KillSwitch(dir),
      new AuditLogger(dir, true, false),
    );

    // 1) Policies report authConfigured without leaking secrets
    const policies = runner.listPolicies();
    expect(policies.find((p) => p.id === "http_auth")?.authConfigured).toBe(true);
    expect(JSON.stringify(policies)).not.toContain(SECRET_BEARER);
    expect(JSON.stringify(policies)).not.toContain(SECRET_API_KEY);

    // 2) Health checks verify Bearer auth, wrong-token 401, and custom X-API-Key
    const statuses = await runner.checkAllStatuses();
    const statusMap = new Map(statuses.map((s) => [s.id, s]));
    expect(statusMap.get("http_auth")?.reachable).toBe(true);
    expect(statusMap.get("http_wrong_auth")?.reachable).toBe(false);
    expect(statusMap.get("http_wrong_auth")?.error).toBe("HTTP 401");
    expect(statusMap.get("http_apikey")?.reachable).toBe(true);

    // 3) Prefixed baseUrl + multi-poll + multi-artifacts (relative URL + cross-origin redirect without auth leak)
    const multiRec = await runner.submit({
      backendId: "http_auth",
      paramsJson: JSON.stringify({ scenario: "multi" }),
    });
    const multiDone = await runner.waitAndFetch(multiRec.jobId, 5000, 250);
    expect(multiDone.state).toBe("succeeded");
    expect(multiDone.artifacts.map((a) => a.name).sort()).toEqual(["extra.json", "result.json"]);
    expect(secondaryAuthSeen).toBeUndefined();

    // 4) Redirect to metadata IP is blocked
    const redirRec = await runner.submit({
      backendId: "http_auth",
      paramsJson: JSON.stringify({ scenario: "redirect_ssrf" }),
    });
    expect(redirRec.state).toBe("failed");
    expect(redirRec.error).toContain("Disallowed URL host");

    // 5) Terminal 404 during poll fails immediately without hanging
    const missingRec = await runner.submit({
      backendId: "http_auth",
      paramsJson: JSON.stringify({ scenario: "poll_404" }),
    });
    const missingDone = await runner.waitAndFetch(missingRec.jobId, 5000, 250);
    expect(missingDone.state).toBe("failed");
    expect(missingDone.error).toContain("HTTP 404");

    // 6) Cancel via DELETE /jobs/:id and POST /jobs/:id/cancel fallback (405)
    const delRec = await runner.submit({
      backendId: "http_auth",
      paramsJson: JSON.stringify({ scenario: "cancel_delete" }),
    });
    await runner.cleanup(delRec.jobId, true);
    expect(receivedDeletes).toEqual(["job_del_1"]);

    const postCancelRec = await runner.submit({
      backendId: "http_auth",
      paramsJson: JSON.stringify({ scenario: "cancel_post" }),
    });
    const bulkClean = await runner.cleanup(undefined, true);
    expect(bulkClean.cancelled).toBe(1);
    expect(receivedPostCancels).toEqual(["job_post_1"]);
    expect(runner.getJob(postCancelRec.jobId)).toBeUndefined();
  });

  it("supports deleteArtifacts in job_cleanup with strict outputRoots, shared-dir, and outputRoot-self safety guards", async () => {
    const dir = makeTempDir("rpc_jobs_delete_artifacts_");
    const outRoot = path.join(dir, "outputs");
    fs.mkdirSync(outRoot, { recursive: true });

    let srvBaseUrl = "";
    let seq = 0;
    const { baseUrl } = await startMockHttpServer((req, res) => {
      if (req.url === "/jobs" && req.method === "POST") {
        const id = `art_${++seq}`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jobId: id,
            status: "succeeded",
            artifactUrl: `${srvBaseUrl}/artifacts/${id}.json`,
            artifactName: `${id}.json`,
          }),
        );
        return;
      }
      if (req.url?.startsWith("/artifacts/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srvBaseUrl = baseUrl;

    const backend = makeBackend({
      id: "http_art",
      kind: "http",
      baseUrl,
      outputRoots: [outRoot],
    });
    const config = makeConfig(dir, [backend], { maxConcurrentJobs: 6 });
    const killSwitch = new KillSwitch(dir);
    const audit = new AuditLogger(dir, true, false);
    const runner = new JobRunner(config, killSwitch, audit);

    // 1) Default cleanup (deleteArtifacts=false) keeps artifacts on disk
    const keepRec = await runner.submit({ backendId: "http_art" });
    expect(fs.existsSync(keepRec.outputDir)).toBe(true);
    const keepClean = await runner.cleanup(keepRec.jobId, true);
    expect(keepClean).toEqual({ removed: 1 });
    expect(fs.existsSync(keepRec.outputDir)).toBe(true);

    // 2) Single cleanup with deleteArtifacts=true deletes dedicated outputDir inside outputRoots
    const delOneRec = await runner.submit({ backendId: "http_art" });
    expect(fs.existsSync(delOneRec.outputDir)).toBe(true);
    const delOneRes = await runner.cleanup(delOneRec.jobId, true, "tester", "sess", true);
    expect(delOneRes).toEqual({ removed: 1, deletedArtifactDirs: 1, skippedArtifactDirs: 0 });
    expect(fs.existsSync(delOneRec.outputDir)).toBe(false);

    // 3) Shared outputDir is protected when another tracked job still uses it, then deleted once all sharees are removed
    const sharedDir = path.join(outRoot, "shared_run");
    const shared1 = await runner.submit({ backendId: "http_art", outputDir: sharedDir });
    const shared2 = await runner.submit({ backendId: "http_art", outputDir: sharedDir });
    expect(fs.existsSync(sharedDir)).toBe(true);

    const sharedSingleClean = await runner.cleanup(shared1.jobId, true, "tester", "sess", true);
    expect(sharedSingleClean).toEqual({ removed: 1, deletedArtifactDirs: 0, skippedArtifactDirs: 1 });
    expect(fs.existsSync(sharedDir)).toBe(true);

    // 4) Job whose outputDir === outputRoot itself is NEVER deleted (fail-closed)
    const rootRec = await runner.submit({ backendId: "http_art", outputDir: outRoot });
    expect(fs.existsSync(path.join(outRoot, "art_5.json"))).toBe(true);

    // 5) Dedicated job alongside rootRec & shared2 cleaned up via MCP job_cleanup(deleteArtifacts=true)
    const bulkTarget = await runner.submit({ backendId: "http_art" });
    expect(fs.existsSync(bulkTarget.outputDir)).toBe(true);

    const server = new McpServer({ name: "jobs-del-test", version: "1.0.0" }, { capabilities: { tools: {} } });
    registerJobTools(server, {
      config,
      jobRunner: runner,
      killSwitch,
      audit,
      scopes: ["mcp:read", "mcp:write"],
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "jobs-del-client", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const listed = await client.listTools();
      const cleanupTool = listed.tools.find((t) => t.name === "job_cleanup");
      const props = (cleanupTool?.inputSchema as { properties?: Record<string, { default?: unknown }> })?.properties;
      expect(props?.deleteArtifacts?.default).toBe(false);

      const mcpRes = await client.callTool({
        name: "job_cleanup",
        arguments: { cancelRunning: true, deleteArtifacts: true },
      });
      expect(mcpRes.isError).toBeFalsy();
      const mcpJson = JSON.parse((mcpRes.content as Array<{ text: string }>)[0].text);
      // Removes shared2, rootRec, bulkTarget -> deletes sharedDir + bulkTarget.outputDir, skips outRoot itself
      expect(mcpJson).toEqual({
        cancelled: 0,
        removedFinished: 3,
        deletedArtifactDirs: 2,
        skippedArtifactDirs: 1,
      });
      expect(fs.existsSync(sharedDir)).toBe(false);
      expect(fs.existsSync(bulkTarget.outputDir)).toBe(false);
      expect(fs.existsSync(outRoot)).toBe(true);
      expect(fs.existsSync(path.join(outRoot, "art_5.json"))).toBe(true);
    } finally {
      await Promise.all([client.close(), server.close()]);
      runner.dispose();
    }
  });

  it("sweeps expired job artifacts by TTL with keepLatest, per-backend overrides, readOnly/KillSwitch guards, dryRun, and startup scheduler", async () => {
    const dir = makeTempDir("rpc_jobs_ttl_sweep_");
    const outA = path.join(dir, "out_a");
    const outB = path.join(dir, "out_b");
    const outRo = path.join(dir, "out_ro");
    fs.mkdirSync(outA, { recursive: true });
    fs.mkdirSync(outB, { recursive: true });
    fs.mkdirSync(outRo, { recursive: true });

    const { baseUrl } = await startMockHttpServer((req, res) => {
      if (req.url === "/jobs" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jobId: "ext_active", status: "running" }));
        return;
      }
      if (req.method === "DELETE") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ cancelled: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const isoAgo = (hours: number) => new Date(nowMs - hours * 3_600_000).toISOString();

    const makeArtifactDir = (root: string, name: string, payload = "hello-artifact-data") => {
      const d = path.join(root, name);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "result.json"), JSON.stringify({ payload }), "utf8");
      return d;
    };

    const dirAOld1 = makeArtifactDir(outA, "job_a_old_1");
    const dirAOld2 = makeArtifactDir(outA, "job_a_old_2");
    const dirShared = makeArtifactDir(outA, "job_shared_active");
    const dirBOld = makeArtifactDir(outB, "job_b_old");
    const dirRoOld = makeArtifactDir(outRo, "job_ro_old");

    const seededHistory: JobRecord[] = [
      {
        jobId: "job_a_old_1",
        backendId: "http_a",
        kind: "http",
        state: "succeeded",
        createdAt: isoAgo(73),
        updatedAt: isoAgo(72),
        outputDir: dirAOld1,
        artifacts: [],
      },
      {
        jobId: "job_a_old_2",
        backendId: "http_a",
        kind: "http",
        state: "failed",
        createdAt: isoAgo(49),
        updatedAt: isoAgo(48),
        outputDir: dirAOld2,
        artifacts: [],
        error: "boom",
      },
      {
        jobId: "job_shared_old",
        backendId: "http_a",
        kind: "http",
        state: "cancelled",
        createdAt: isoAgo(97),
        updatedAt: isoAgo(96),
        outputDir: dirShared,
        artifacts: [],
      },
      {
        jobId: "job_b_old",
        backendId: "http_b",
        kind: "http",
        state: "succeeded",
        createdAt: isoAgo(100),
        updatedAt: isoAgo(100),
        outputDir: dirBOld,
        artifacts: [],
      },
      {
        jobId: "job_ro_old",
        backendId: "http_ro",
        kind: "http",
        state: "succeeded",
        createdAt: isoAgo(100),
        updatedAt: isoAgo(100),
        outputDir: dirRoOld,
        artifacts: [],
      },
    ];
    fs.writeFileSync(path.join(dir, "jobs_history.json"), JSON.stringify(seededHistory, null, 2), "utf8");

    const backendA = makeBackend({ id: "http_a", kind: "http", baseUrl, outputRoots: [outA] });
    const backendB = makeBackend({
      id: "http_b",
      kind: "http",
      baseUrl,
      outputRoots: [outB],
      artifactTtlHours: 0, // per-backend override disables TTL for http_b
    });
    const backendRo = makeBackend({
      id: "http_ro",
      kind: "http",
      baseUrl,
      outputRoots: [outRo],
      readOnly: true,
    });

    const config = makeConfig(dir, [backendA, backendB, backendRo], {
      retention: {
        artifactTtlHours: 24,
        cleanupIntervalMinutes: 60,
        cleanupOnStartup: false,
        sweepOrphans: false,
        orphanPrefix: "job_",
        keepLatest: 1, // protects newest finished job_a_old_2 for http_a even though >24h
      },
    });
    const killSwitch = new KillSwitch(dir);
    const audit = new AuditLogger(dir, true, false);
    const runner = new JobRunner(config, killSwitch, audit);

    try {
      expect(runner.getRetentionStatus().timerActive).toBe(true);

      // Submit an active job sharing dirShared so dirShared must NOT be deleted
      const activeJob = await runner.submit({ backendId: "http_a", outputDir: dirShared });
      expect(activeJob.state).toBe("running");

      // 1) Dry-run previews deletions without removing records or files
      const dryRes = runner.sweepExpiredArtifacts({ trigger: "admin", dryRun: true, nowMs });
      expect(dryRes.dryRun).toBe(true);
      expect(dryRes.removedJobs).toBe(2); // job_a_old_1 + job_shared_old (job_a_old_2 kept by keepLatest=1)
      expect(dryRes.deletedArtifactDirs).toBe(1); // dirAOld1 only
      expect(dryRes.skippedDirs).toBe(1); // dirShared overlapped with activeJob
      expect(dryRes.freedBytes).toBeGreaterThan(0);
      expect(dryRes.candidateJobIds?.sort()).toEqual(["job_a_old_1", "job_shared_old"]);
      expect(dryRes.candidateDirs).toEqual([dirAOld1]);
      expect(fs.existsSync(dirAOld1)).toBe(true);
      expect(runner.getJob("job_a_old_1")).toBeDefined();

      // 2) Automatic timer sweep skips while KillSwitch is engaged
      killSwitch.engage("maintenance");
      const ksSkip = runner.sweepExpiredArtifacts({ trigger: "timer", nowMs });
      expect(ksSkip.skippedReason).toBe("kill_switch");
      expect(ksSkip.removedJobs).toBe(0);
      expect(fs.existsSync(dirAOld1)).toBe(true);
      killSwitch.reset();

      // 3) Re-submit active job (KillSwitch cancelled the prior one) and execute timer sweep
      const activeJob2 = await runner.submit({ backendId: "http_a", outputDir: dirShared });
      expect(activeJob2.state).toBe("running");

      // Also verify job_a_old_2 (48h) is still newest finished if we didn't cancel activeJob;
      // note activeJob was cancelled at real Date.now() so pass keepLatest: 2 to still keep job_a_old_2 + activeJob(cancelled)
      const sweepRes = runner.sweepExpiredArtifacts({ trigger: "timer", nowMs, keepLatest: 2 });
      expect(sweepRes.dryRun).toBe(false);
      expect(sweepRes.removedJobs).toBe(2);
      expect(sweepRes.deletedArtifactDirs).toBe(1);
      expect(sweepRes.skippedDirs).toBe(1);
      expect(sweepRes.freedBytes).toBeGreaterThan(0);
      expect(fs.existsSync(dirAOld1)).toBe(false);
      expect(fs.existsSync(dirAOld2)).toBe(true); // protected by keepLatest
      expect(fs.existsSync(dirShared)).toBe(true); // protected by activeJob2 overlap
      expect(fs.existsSync(dirBOld)).toBe(true); // protected by per-backend artifactTtlHours=0
      expect(fs.existsSync(dirRoOld)).toBe(true); // protected by backend readOnly=true
      expect(runner.getJob("job_a_old_1")).toBeUndefined();
      expect(runner.getJob("job_shared_old")).toBeUndefined();
      expect(runner.getJob("job_a_old_2")).toBeDefined();
      expect(runner.getJob("job_b_old")).toBeDefined();
      expect(runner.getJob("job_ro_old")).toBeDefined();
      expect(runner.getJob(activeJob2.jobId)?.state).toBe("running");

      // 4) No-op timer sweep does NOT spam audit.jsonl
      const auditCountBefore = audit.readRecent(100).filter((a) => a.tool === "job_ttl_sweep").length;
      const noopRes = runner.sweepExpiredArtifacts({ trigger: "timer", nowMs, keepLatest: 2 });
      expect(noopRes.removedJobs).toBe(0);
      expect(noopRes.deletedArtifactDirs).toBe(0);
      const auditCountAfter = audit.readRecent(100).filter((a) => a.tool === "job_ttl_sweep").length;
      expect(auditCountAfter).toBe(auditCountBefore);

      // Clean up running job before closing
      await runner.cancelJob(activeJob2.jobId);
    } finally {
      runner.dispose();
      expect(runner.getRetentionStatus().timerActive).toBe(false);
    }

    // 5) cleanupOnStartup runs initial sweep automatically on construction
    const startupDir = makeTempDir("rpc_jobs_ttl_startup_");
    const startupOut = path.join(startupDir, "out");
    const staleDir = makeArtifactDir(startupOut, "job_stale_startup");
    const veryOldIso = new Date(Date.now() - 48 * 3_600_000).toISOString();
    fs.writeFileSync(
      path.join(startupDir, "jobs_history.json"),
      JSON.stringify([
        {
          jobId: "job_stale_startup",
          backendId: "http_s",
          kind: "http",
          state: "succeeded",
          createdAt: veryOldIso,
          updatedAt: veryOldIso,
          outputDir: staleDir,
          artifacts: [],
        },
      ]),
      "utf8",
    );
    const startupCfg = makeConfig(
      startupDir,
      [makeBackend({ id: "http_s", kind: "http", baseUrl, outputRoots: [startupOut] })],
      {
        retention: {
          artifactTtlHours: 1,
          cleanupIntervalMinutes: 60,
          cleanupOnStartup: true,
          sweepOrphans: false,
          orphanPrefix: "job_",
          keepLatest: 0,
        },
      },
    );
    const startupRunner = new JobRunner(startupCfg, new KillSwitch(startupDir), new AuditLogger(startupDir, true, false));
    try {
      expect(fs.existsSync(staleDir)).toBe(false);
      expect(startupRunner.listJobs().totalCount).toBe(0);
      expect(startupRunner.getRetentionStatus().lastSweep?.trigger).toBe("startup");
      expect(startupRunner.getRetentionStatus().lastSweep?.removedJobs).toBe(1);
    } finally {
      startupRunner.dispose();
    }
  });

  it("sweeps only eligible prefixed orphan directories and protects non-prefixed, fresh-child, active, and symlinked dirs", async () => {
    const dir = makeTempDir("rpc_jobs_ttl_orphans_");
    const outRoot = path.join(dir, "out");
    const outsideTarget = path.join(dir, "outside_secret");
    fs.mkdirSync(outRoot, { recursive: true });
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.writeFileSync(path.join(outsideTarget, "important.txt"), "do-not-delete", "utf8");

    const nowMs = Date.now();
    const oldTime = new Date(nowMs - 72 * 3_600_000);
    const freshTime = new Date(nowMs - 10 * 60_000);

    // 1) Eligible old orphan directory
    const oldOrphan = path.join(outRoot, "job_orphan_old");
    fs.mkdirSync(oldOrphan, { recursive: true });
    const oldOrphanFile = path.join(oldOrphan, "a.json");
    fs.writeFileSync(oldOrphanFile, "{\"old\":true}", "utf8");
    fs.utimesSync(oldOrphanFile, oldTime, oldTime);
    fs.utimesSync(oldOrphan, oldTime, oldTime);

    // 2) Directory mtime is old, but contains a recently written child -> must be protected
    const recentChildOrphan = path.join(outRoot, "job_orphan_recent_child");
    fs.mkdirSync(recentChildOrphan, { recursive: true });
    const recentFile = path.join(recentChildOrphan, "fresh.json");
    fs.writeFileSync(recentFile, "{\"fresh\":true}", "utf8");
    fs.utimesSync(recentFile, freshTime, freshTime);
    fs.utimesSync(recentChildOrphan, oldTime, oldTime);

    // 3) Old directory without matching prefix -> must be protected
    const nonPrefixed = path.join(outRoot, "manual_archive");
    fs.mkdirSync(nonPrefixed, { recursive: true });
    const manualFile = path.join(nonPrefixed, "keep.json");
    fs.writeFileSync(manualFile, "{\"keep\":true}", "utf8");
    fs.utimesSync(manualFile, oldTime, oldTime);
    fs.utimesSync(nonPrefixed, oldTime, oldTime);

    // 4) Symlink / junction with job_ prefix pointing outside -> must be skipped and target untouched
    const symlinkPath = path.join(outRoot, "job_symlink_escape");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideTarget, symlinkPath, process.platform === "win32" ? "junction" : "dir");
      symlinkCreated = true;
    } catch {
      // ignore if environment forbids symlink/junction creation
    }

    const { baseUrl } = await startMockHttpServer((req, res) => {
      if (req.url === "/jobs" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jobId: "ext_keep", status: "running" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const backend = makeBackend({ id: "http_orph", kind: "http", baseUrl, outputRoots: [outRoot] });
    const config = makeConfig(dir, [backend], {
      retention: {
        artifactTtlHours: 24,
        cleanupIntervalMinutes: 60,
        cleanupOnStartup: false,
        sweepOrphans: true,
        orphanPrefix: "job_",
        keepLatest: 0,
      },
    });
    const runner = new JobRunner(config, new KillSwitch(dir), new AuditLogger(dir, true, false));
    try {
      // 5) Active job whose outputDir is prefixed and aged manually -> protected by overlap check
      const activeDir = path.join(outRoot, "job_active_dir");
      fs.mkdirSync(activeDir, { recursive: true });
      const activeRec = await runner.submit({ backendId: "http_orph", outputDir: activeDir });
      fs.utimesSync(activeDir, oldTime, oldTime);

      const dryRes = runner.sweepExpiredArtifacts({ trigger: "admin", dryRun: true, nowMs });
      expect(dryRes.deletedOrphanDirs).toBe(1);
      expect(dryRes.candidateDirs).toEqual([oldOrphan]);
      expect(fs.existsSync(oldOrphan)).toBe(true);

      const realRes = runner.sweepExpiredArtifacts({ trigger: "admin", dryRun: false, nowMs });
      expect(realRes.deletedOrphanDirs).toBe(1);
      expect(realRes.freedBytes).toBeGreaterThan(0);
      expect(fs.existsSync(oldOrphan)).toBe(false);
      expect(fs.existsSync(recentChildOrphan)).toBe(true);
      expect(fs.existsSync(nonPrefixed)).toBe(true);
      expect(fs.existsSync(activeDir)).toBe(true);
      expect(fs.existsSync(path.join(outsideTarget, "important.txt"))).toBe(true);
      if (symlinkCreated) {
        expect(realRes.skippedDirs).toBeGreaterThanOrEqual(2); // symlink + activeDir
      }

      await runner.cancelJob(activeRec.jobId);
    } finally {
      runner.dispose();
    }
  });

  it("supports olderThanHours and dryRun in MCP job_cleanup, exposes retention in job_policy, and parses retention env vars", async () => {
    const savedEnv: Record<string, string | undefined> = {};
    const envOverrides: Record<string, string> = {
      JOB_BACKENDS: "env_demo",
      JOB_BACKEND_ENV_DEMO_KIND: "http",
      JOB_BACKEND_ENV_DEMO_URL: "http://127.0.0.1:9999",
      JOB_BACKEND_ENV_DEMO_ARTIFACT_TTL_HOURS: "72",
      JOB_RUNNER_ARTIFACT_TTL_HOURS: "168",
      JOB_RUNNER_CLEANUP_INTERVAL_MINUTES: "2", // clamped to 5
      JOB_RUNNER_CLEANUP_ON_STARTUP: "true",
      JOB_RUNNER_CLEANUP_SWEEP_ORPHANS: "true",
      JOB_RUNNER_CLEANUP_ORPHAN_PREFIX: "   ", // empty falls back to "job_"
      JOB_RUNNER_CLEANUP_KEEP_LATEST: "3",
    };
    for (const [k, v] of Object.entries(envOverrides)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      const parsed = loadConfig();
      expect(parsed.jobRunner.retention).toEqual({
        artifactTtlHours: 168,
        cleanupIntervalMinutes: 5,
        cleanupOnStartup: true,
        sweepOrphans: true,
        orphanPrefix: "job_",
        keepLatest: 3,
      });
      expect(parsed.jobRunner.backends.get("env_demo")?.artifactTtlHours).toBe(72);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    const dir = makeTempDir("rpc_jobs_cleanup_age_");
    const outRoot = path.join(dir, "outputs");
    fs.mkdirSync(outRoot, { recursive: true });

    const { baseUrl } = await startMockHttpServer((req, res) => {
      if (req.url === "/jobs" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jobId: "ext_live", status: "running" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const oldDir = path.join(outRoot, "job_old_finished");
    const freshDir = path.join(outRoot, "job_fresh_finished");
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(freshDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, "out.json"), "{\"old\":1}", "utf8");
    fs.writeFileSync(path.join(freshDir, "out.json"), "{\"fresh\":1}", "utf8");

    const nowMs = Date.now();
    fs.writeFileSync(
      path.join(dir, "jobs_history.json"),
      JSON.stringify([
        {
          jobId: "job_old_finished",
          backendId: "http_age",
          kind: "http",
          state: "succeeded",
          createdAt: new Date(nowMs - 49 * 3_600_000).toISOString(),
          updatedAt: new Date(nowMs - 48 * 3_600_000).toISOString(),
          outputDir: oldDir,
          artifacts: [],
        },
        {
          jobId: "job_fresh_finished",
          backendId: "http_age",
          kind: "http",
          state: "succeeded",
          createdAt: new Date(nowMs - 2 * 3_600_000).toISOString(),
          updatedAt: new Date(nowMs - 1 * 3_600_000).toISOString(),
          outputDir: freshDir,
          artifacts: [],
        },
      ]),
      "utf8",
    );

    const backend = makeBackend({ id: "http_age", kind: "http", baseUrl, outputRoots: [outRoot] });
    const config = makeConfig(dir, [backend]);
    const killSwitch = new KillSwitch(dir);
    const audit = new AuditLogger(dir, true, false);
    const runner = new JobRunner(config, killSwitch, audit);

    const server = new McpServer({ name: "jobs-age-test", version: "1.0.0" }, { capabilities: { tools: {} } });
    registerJobTools(server, {
      config,
      jobRunner: runner,
      killSwitch,
      audit,
      scopes: ["mcp:read", "mcp:write"],
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "jobs-age-client", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const runningJob = await runner.submit({ backendId: "http_age" });
      expect(runningJob.state).toBe("running");

      const policyRes = await client.callTool({ name: "job_policy", arguments: {} });
      const policyJson = JSON.parse((policyRes.content as Array<{ text: string }>)[0].text);
      expect(policyJson.retention).toMatchObject({
        artifactTtlHours: 0,
        cleanupIntervalMinutes: 60,
        orphanPrefix: "job_",
        timerActive: false,
      });

      // Dry-run with olderThanHours=24 targets only job_old_finished (leaves fresh & running untouched)
      const dryRes = await client.callTool({
        name: "job_cleanup",
        arguments: { olderThanHours: 24, deleteArtifacts: true, dryRun: true },
      });
      expect(dryRes.isError).toBeFalsy();
      const dryJson = JSON.parse((dryRes.content as Array<{ text: string }>)[0].text);
      expect(dryJson).toMatchObject({
        dryRun: true,
        cancelled: 0,
        removedFinished: 1,
        candidateJobIds: ["job_old_finished"],
        deletedArtifactDirs: 1,
        skippedArtifactDirs: 0,
        candidateDirs: [oldDir],
      });
      expect(dryJson.freedBytes).toBeGreaterThan(0);
      expect(fs.existsSync(oldDir)).toBe(true);

      // Actual cleanup with olderThanHours=24 removes only job_old_finished + oldDir
      const realRes = await client.callTool({
        name: "job_cleanup",
        arguments: { olderThanHours: 24, deleteArtifacts: true },
      });
      expect(realRes.isError).toBeFalsy();
      const realJson = JSON.parse((realRes.content as Array<{ text: string }>)[0].text);
      expect(realJson).toEqual({
        cancelled: 0,
        removedFinished: 1,
        deletedArtifactDirs: 1,
        skippedArtifactDirs: 0,
      });
      expect(fs.existsSync(oldDir)).toBe(false);
      expect(fs.existsSync(freshDir)).toBe(true);
      expect(runner.getJob("job_old_finished")).toBeUndefined();
      expect(runner.getJob("job_fresh_finished")).toBeDefined();
      expect(runner.getJob(runningJob.jobId)?.state).toBe("running");

      await runner.cancelJob(runningJob.jobId);
    } finally {
      await Promise.all([client.close(), server.close()]);
      runner.dispose();
    }
  });
});
