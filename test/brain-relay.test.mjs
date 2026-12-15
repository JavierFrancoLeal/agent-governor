import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.mjs");

function runCliAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("T1: brain relay --dry-run builds compact deterministic handoff capsule with zero network calls", () => {
  const raw = execFileSync(
    process.execPath,
    [CLI_PATH, "brain", "relay", "--dry-run=true", "--title=Relay Smoke", "--note", "Continue milestone"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  const res = JSON.parse(raw);
  assert.equal(res.dryRun, true);
  assert.equal(res.title, "Relay Smoke");
  assert.equal(res.model, "flash");
  assert.match(res.prompt || "", /HANDOFF CAPSULE/i);
  assert.match(res.prompt || "", /Continue milestone/);
  assert.ok(res.prompt.length < 4096, "Relay prompt must stay compact (<4KB)");
});

test("T2: brain relay posts to loopback ConversationService and hard-blocks non-loopback hosts", async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk.toString("utf8"); });
    req.on("end", () => {
      received.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: JSON.parse(body || "{}"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ conversation: { id: "conv-relay-123" } }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const okRun = await runCliAsync(["brain", "relay", "--title", "Auto Relay"], {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: "csrf-test-token",
      ANTIGRAVITY_PROJECT_ID: "proj-abc",
      ANTIGRAVITY_CONVERSATION_ID: "parent-999",
    });
    assert.equal(okRun.code, 0, `Expected exit 0, got stderr: ${okRun.stderr}`);
    const parsed = JSON.parse(okRun.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.conversationId, "conv-relay-123");
    assert.equal(parsed.link, "conversation://conv-relay-123");

    assert.equal(received.length, 1);
    assert.equal(received[0].url, "/product.v1.ConversationService/CreateConversation");
    assert.equal(received[0].headers["connect-protocol-version"], "1");
    assert.equal(received[0].headers["x-antigravity-csrf-token"], "csrf-test-token");
    assert.equal(received[0].body.projectId, "proj-abc");
    assert.equal(received[0].body.title, "Auto Relay");
    assert.ok(Array.isArray(received[0].body.prompt) && received[0].body.prompt[0].text.includes("parent-999"));

    // Non-loopback host MUST fail closed without leaking CSRF token
    const badRun = await runCliAsync(["brain", "relay", "--title", "Exfil Test"], {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: "evil.example.com:8080",
      ANTIGRAVITY_CSRF_TOKEN: "secret-csrf",
    });
    assert.notEqual(badRun.code, 0, "Non-loopback ANTIGRAVITY_LS_ADDRESS MUST fail closed");
    assert.match(badRun.stderr, /loopback/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
