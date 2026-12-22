import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ComputerDriver } from "../src/computer/driver.js";
import { loadConfig } from "../src/config.js";
import { createApp, type AppInstance } from "../src/index.js";

function parseJsonText(res: { content?: unknown[] }): Record<string, unknown> {
  const first = (res.content ?? [])[0] as { type: string; text?: string } | undefined;
  expect(first?.type).toBe("text");
  return JSON.parse(first?.text ?? "{}") as Record<string, unknown>;
}

describe("Dev & File MCP tools", () => {
  const apps: AppInstance[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (apps.length) {
      await apps.pop()!.close();
    }
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function startTestApp(opts?: { readOnly?: boolean; driver?: ComputerDriver | null }) {
    const confDir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-pc-mcp-dev-test-"));
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-pc-mcp-dev-work-"));
    tempDirs.push(confDir, workDir);

    const cfg = loadConfig();
    cfg.listenHost = "127.0.0.1";
    cfg.listenPort = 0;
    cfg.confDir = confDir;
    cfg.masterBearerFile = path.join(confDir, "master_bearer");
    cfg.ownerCodeFile = path.join(confDir, "owner_code");
    cfg.cookieSecretFile = path.join(confDir, "cookie_secret");
    cfg.storeFile = path.join(confDir, "store.json");
    cfg.enableDesktopCommander = false;
    cfg.enableComputerUse = false;
    cfg.enableDevTools = true;
    cfg.computerUseReadOnly = Boolean(opts?.readOnly);

    const app = await createApp(cfg, opts?.driver ?? null);
    apps.push(app);
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const addr = app.server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");
    const mcpEndpoint = new URL("/mcp", "http:" + `//127.0.0.1:${addr.port}`);
    const masterBearer = fs.readFileSync(cfg.masterBearerFile, "utf8").trim();

    const transport = new StreamableHTTPClientTransport(mcpEndpoint, {
      requestInit: {
        headers: { Authorization: `Bearer ${masterBearer}` },
      },
    });
    const client = new Client({ name: "dev-tools-test", version: "1.0.0" });
    await client.connect(transport);

    return { app, client, transport, workDir };
  }

  it("supports exec_command, file_write_text, file_multi_edit, file_apply_patch, file_delete, and binary I/O", async () => {
    const { app, client, transport, workDir } = await startTestApp();

    const list = await client.listTools();
    const names = list.tools.map((t) => t.name);
    for (const expected of [
      "exec_command",
      "file_read_text",
      "file_glob",
      "file_grep",
      "file_write_text",
      "file_multi_edit",
      "file_apply_patch",
      "file_delete",
      "file_read_binary",
      "file_write_binary",
      "server_policy",
    ]) {
      expect(names).toContain(expected);
    }

    // 1. exec_command: cwd + env + structured stdout/stderr/exitCode
    const execOk = await client.callTool({
      name: "exec_command",
      arguments: {
        cwd: workDir,
        env: { DEV_TOOL_MARKER: "hello-env" },
        command:
          process.platform === "win32"
            ? "Write-Output $env:DEV_TOOL_MARKER; [Console]::Error.WriteLine('warn-line'); exit 0"
            : "echo $DEV_TOOL_MARKER; echo warn-line >&2",
      },
    });
    expect(execOk.isError).toBeFalsy();
    const execOkData = parseJsonText(execOk as { content?: unknown[] });
    expect(execOkData.exitCode).toBe(0);
    expect(String(execOkData.stdout)).toContain("hello-env");
    expect(String(execOkData.stderr)).toContain("warn-line");
    expect(execOkData.timedOut).toBe(false);

    const execFail = await client.callTool({
      name: "exec_command",
      arguments: {
        cwd: workDir,
        command: "exit 7",
      },
    });
    expect(execFail.isError).toBeFalsy();
    expect(parseJsonText(execFail as { content?: unknown[] }).exitCode).toBe(7);

    // 2. file_write_text: utf8-bom + crlf
    const samplePath = path.join(workDir, "sub", "sample.txt");
    const writeRes = await client.callTool({
      name: "file_write_text",
      arguments: {
        path: samplePath,
        content: "alpha\nbeta\ngamma\n",
        encoding: "utf8-bom",
        lineEnding: "crlf",
      },
    });
    expect(writeRes.isError).toBeFalsy();
    const writtenBuf = fs.readFileSync(samplePath);
    expect(writtenBuf[0]).toBe(0xef);
    expect(writtenBuf[1]).toBe(0xbb);
    expect(writtenBuf[2]).toBe(0xbf);
    expect(writtenBuf.subarray(3).toString("utf8")).toBe("alpha\r\nbeta\r\ngamma\r\n");

    // 3. file_multi_edit: atomic rollback on error, then clean multi-edit preserving BOM & CRLF
    const failedMulti = await client.callTool({
      name: "file_multi_edit",
      arguments: {
        path: samplePath,
        edits: [
          { oldText: "alpha", newText: "ALPHA" },
          { oldText: "nonexistent", newText: "X" },
        ],
      },
    });
    expect(failedMulti.isError).toBe(true);
    expect(fs.readFileSync(samplePath).subarray(3).toString("utf8")).toBe(
      "alpha\r\nbeta\r\ngamma\r\n",
    );

    const okMulti = await client.callTool({
      name: "file_multi_edit",
      arguments: {
        path: samplePath,
        edits: [
          { oldText: "alpha\nbeta", newText: "ALPHA\nBETA" },
          { oldText: "gamma", newText: "GAMMA" },
        ],
      },
    });
    expect(okMulti.isError).toBeFalsy();
    const afterMultiBuf = fs.readFileSync(samplePath);
    expect(afterMultiBuf[0]).toBe(0xef);
    expect(afterMultiBuf.subarray(3).toString("utf8")).toBe("ALPHA\r\nBETA\r\nGAMMA\r\n");

    // 4. file_apply_patch: checkOnly + apply
    const patchTarget = path.join(workDir, "patched.txt");
    fs.writeFileSync(patchTarget, "line1\nline2\nline3\n", "utf8");
    const unifiedPatch = [
      "--- a/patched.txt",
      "+++ b/patched.txt",
      "@@ -1,3 +1,3 @@",
      " line1",
      "-line2",
      "+line2-updated",
      " line3",
      "",
    ].join("\n");

    const checkRes = await client.callTool({
      name: "file_apply_patch",
      arguments: {
        cwd: workDir,
        patch: unifiedPatch,
        checkOnly: true,
      },
    });
    expect(checkRes.isError).toBeFalsy();
    expect(fs.readFileSync(patchTarget, "utf8")).toBe("line1\nline2\nline3\n");

    const applyRes = await client.callTool({
      name: "file_apply_patch",
      arguments: {
        cwd: workDir,
        patch: unifiedPatch,
      },
    });
    expect(applyRes.isError).toBeFalsy();
    expect(fs.readFileSync(patchTarget, "utf8").replace(/\r\n/g, "\n")).toBe(
      "line1\nline2-updated\nline3\n",
    );

    // 5. file_write_binary & file_read_binary (PNG image + raw binary)
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const pngPath = path.join(workDir, "assets", "tiny.png");
    const dataPrefix = ["data", "image/png;base64,"].join(":");
    const writePng = await client.callTool({
      name: "file_write_binary",
      arguments: {
        path: pngPath,
        dataBase64: `${dataPrefix}${pngBytes.toString("base64")}`,
      },
    });
    expect(writePng.isError).toBeFalsy();
    expect(fs.readFileSync(pngPath).equals(pngBytes)).toBe(true);

    const readPng = await client.callTool({
      name: "file_read_binary",
      arguments: { path: pngPath, asImage: true },
    });
    expect(readPng.isError).toBeFalsy();
    const content = (readPng as { content?: Array<{ type: string; data?: string; mimeType?: string }> }).content ?? [];
    expect(content[0]?.type).toBe("image");
    expect(content[0]?.mimeType).toBe("image/png");
    expect(content[0]?.data).toBe(pngBytes.toString("base64"));

    const binPath = path.join(workDir, "assets", "data.bin");
    const binBytes = Buffer.from([0x00, 0xff, 0x10, 0x20]);
    await client.callTool({
      name: "file_write_binary",
      arguments: { path: binPath, dataBase64: binBytes.toString("base64") },
    });
    const readBin = await client.callTool({
      name: "file_read_binary",
      arguments: { path: binPath },
    });
    expect(readBin.isError).toBeFalsy();
    expect(parseJsonText(readBin as { content?: unknown[] }).dataBase64).toBe(
      binBytes.toString("base64"),
    );

    // 6. file_delete: normal delete + force missing + root guard
    const delRes = await client.callTool({
      name: "file_delete",
      arguments: { path: binPath },
    });
    expect(delRes.isError).toBeFalsy();
    expect(fs.existsSync(binPath)).toBe(false);

    const delMissingForce = await client.callTool({
      name: "file_delete",
      arguments: { path: binPath, force: true },
    });
    expect(delMissingForce.isError).toBeFalsy();
    expect(parseJsonText(delMissingForce as { content?: unknown[] }).deleted).toBe(false);

    const delRoot = await client.callTool({
      name: "file_delete",
      arguments: { path: path.parse(workDir).root, recursive: true },
    });
    expect(delRoot.isError).toBe(true);

    // 7. KillSwitch blocks write tools
    app.killSwitch.engage("test stop");
    const blocked = await client.callTool({
      name: "file_delete",
      arguments: { path: pngPath },
    });
    expect(blocked.isError).toBe(true);

    await transport.close();
  });

  it("enforces read-only mode on write tools while allowing file_read_binary", async () => {
    const { client, transport, workDir } = await startTestApp({ readOnly: true });
    const binPath = path.join(workDir, "ro.bin");
    fs.writeFileSync(binPath, Buffer.from([1, 2, 3, 4]));

    const readOk = await client.callTool({
      name: "file_read_binary",
      arguments: { path: binPath },
    });
    expect(readOk.isError).toBeFalsy();

    const execBlocked = await client.callTool({
      name: "exec_command",
      arguments: { command: "echo hi", cwd: workDir },
    });
    expect(execBlocked.isError).toBe(true);

    await transport.close();
  });

  it("supports exec_command UTF-8 + stdin, file_read_text, file_glob, file_grep, and image resizing/cropping", async () => {
    const processImageFile = vi.fn(async (opts) => ({
      mimeType: (opts.format === "jpeg" ? "image/jpeg" : "image/png") as "image/png" | "image/jpeg",
      dataBase64: Buffer.from("resized-image-bytes").toString("base64"),
      originalWidth: 1600,
      originalHeight: 1200,
      imageWidth: opts.maxWidth || 400,
      imageHeight: 300,
      cropBounds: opts.region ?? { x: 0, y: 0, width: 1600, height: 1200 },
      sizeBytes: 19,
    }));
    const stubDriver = { name: "stub", processImageFile } as unknown as ComputerDriver;
    const { client, transport, workDir } = await startTestApp({ driver: stubDriver });

    // 1. exec_command stdin + UTF-8 Japanese text
    const stdinRes = await client.callTool({
      name: "exec_command",
      arguments: {
        cwd: workDir,
        stdin: "こんにちは世界\n2行目",
        command:
          process.platform === "win32"
            ? "$data = [Console]::In.ReadToEnd(); Write-Output \"GOT:$data\""
            : "cat",
      },
    });
    expect(stdinRes.isError).toBeFalsy();
    const stdinJson = parseJsonText(stdinRes as { content?: unknown[] });
    expect(stdinJson.exitCode).toBe(0);
    expect(String(stdinJson.stdout)).toContain("こんにちは世界");
    expect(String(stdinJson.stdout)).toContain("2行目");

    // 2. Prepare files for file_read_text, file_glob, file_grep
    fs.mkdirSync(path.join(workDir, "src", "sub"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "node_modules", "pkg"), { recursive: true });
    const tsFile = path.join(workDir, "src", "app.ts");
    const subFile = path.join(workDir, "src", "sub", "helper.ts");
    const ignoredFile = path.join(workDir, "node_modules", "pkg", "index.ts");
    const binFile = path.join(workDir, "src", "blob.bin");
    fs.writeFileSync(tsFile, "line1\nexport function greet() {\n  return 'Hello Needle';\n}\nline5\n", "utf8");
    fs.writeFileSync(subFile, "const marker = 'needle_two';\n", "utf8");
    fs.writeFileSync(ignoredFile, "const marker = 'needle_ignored';\n", "utf8");
    fs.writeFileSync(binFile, Buffer.from([0x89, 0x50, 0x00, 0x00, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65]));

    // file_read_text with line range & 1-based line numbers
    const readTxt = await client.callTool({
      name: "file_read_text",
      arguments: { path: tsFile, startLine: 2, lineCount: 2, withLineNumbers: true },
    });
    expect(readTxt.isError).toBeFalsy();
    const readTxtData = parseJsonText(readTxt as { content?: unknown[] });
    expect(readTxtData.startLine).toBe(2);
    expect(readTxtData.endLine).toBe(3);
    expect(readTxtData.returnedLines).toBe(2);
    expect(readTxtData.hasMore).toBe(true);
    expect(String(readTxtData.text)).toContain("2 | export function greet() {");
    expect(String(readTxtData.text)).toContain("3 |   return 'Hello Needle';");

    const readBinAsText = await client.callTool({
      name: "file_read_text",
      arguments: { path: binFile },
    });
    expect(readBinAsText.isError).toBe(true);

    // file_glob skips node_modules and matches **/*.ts
    const globRes = await client.callTool({
      name: "file_glob",
      arguments: { path: workDir, pattern: "**/*.ts" },
    });
    expect(globRes.isError).toBeFalsy();
    const globData = parseJsonText(globRes as { content?: unknown[] });
    const rels = (globData.files as Array<{ relativePath: string }>).map((f) => f.relativePath);
    expect(rels).toEqual(["src/app.ts", "src/sub/helper.ts"]);

    // file_grep literal + contextLines + binary skip
    const grepLit = await client.callTool({
      name: "file_grep",
      arguments: {
        path: workDir,
        pattern: "needle",
        ignoreCase: true,
        contextLines: 1,
        fileGlob: "*.ts",
      },
    });
    expect(grepLit.isError).toBeFalsy();
    const grepLitData = parseJsonText(grepLit as { content?: unknown[] });
    expect(grepLitData.count).toBe(2);
    const matches = grepLitData.matches as Array<{
      relativePath: string;
      line: number;
      column: number;
      before?: string[];
      after?: string[];
    }>;
    expect(matches[0]?.relativePath).toBe("src/app.ts");
    expect(matches[0]?.line).toBe(3);
    expect(matches[0]?.before).toEqual(["export function greet() {"]);
    expect(matches[0]?.after).toEqual(["}"]);

    // file_grep regex mode
    const grepRe = await client.callTool({
      name: "file_grep",
      arguments: {
        path: tsFile,
        pattern: "function\\s+greet\\(",
        isRegex: true,
      },
    });
    expect(grepRe.isError).toBeFalsy();
    const grepReData = parseJsonText(grepRe as { content?: unknown[] });
    expect(grepReData.count).toBe(1);

    // 3. file_read_binary image transform (maxWidth + region + jpeg)
    const imgPath = path.join(workDir, "photo.png");
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const imgRes = await client.callTool({
      name: "file_read_binary",
      arguments: {
        path: imgPath,
        asImage: true,
        maxWidth: 640,
        format: "jpeg",
        jpegQuality: 85,
        region: { x: 100, y: 50, width: 800, height: 600 },
      },
    });
    expect(imgRes.isError).toBeFalsy();
    expect(processImageFile).toHaveBeenCalledWith({
      filePath: imgPath,
      region: { x: 100, y: 50, width: 800, height: 600 },
      maxWidth: 640,
      format: "jpeg",
      jpegQuality: 85,
    });
    const imgBlocks = (imgRes as { content?: Array<{ type: string; mimeType?: string; text?: string }> }).content ?? [];
    expect(imgBlocks[0]?.type).toBe("image");
    expect(imgBlocks[0]?.mimeType).toBe("image/jpeg");
    const imgMeta = JSON.parse(imgBlocks[1]?.text ?? "{}") as Record<string, unknown>;
    expect(imgMeta.imageWidth).toBe(640);
    expect(imgMeta.originalWidth).toBe(1600);

    await transport.close();
  });
});
