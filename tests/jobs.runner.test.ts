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

    // Valid CLI run collects only allowed extensions (.json, not .exe)
    const targetOut = path.join(outRoot, "run1");
    const okRec = await runner.submit({
      backendId: "node_cli",
      args: [targetOut],
      outputDir: targetOut,
    });
    expect(okRec.stdoutTail).toContain("cli-done");

    const finalRec = await runner.waitAndFetch(okRec.jobId, 5000, 250);
    expect(finalRec.state).toBe("succeeded");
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

    // Launch a long-running CLI job and abort it via forceCleanup
    const runningPromise = runner.submit({ backendId: "sleep_cli" });
    await new Promise((r) => setTimeout(r, 200));

    const forced = await runner.forceCleanup("tester", "cancel-test");
    expect(forced.cancelled).toBe(1);
    expect(forced.clearedJobs).toBe(1);

    const abortedRec = await runningPromise;
    expect(abortedRec.state).toBe("cancelled");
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
});
