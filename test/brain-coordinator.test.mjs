import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  acquireWriter,
  buildCapsule,
  defaultPolicy,
  isCircuitOpen,
  isRealAuditCliCommand,
  loadHealth,
  recordFailure,
  recordSuccess,
  resolveRoles,
  summarizeHealth,
} from "../src/engines/brain-coordinator.mjs";
import { saveCheckpoint } from "../src/brain/coordinator.mjs";
import { loadPolicy } from "../src/brain/policy.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.mjs");
const MCP_PATH = path.join(REPO_ROOT, "src", "mcp-server.mjs");

test("Brain Coordinator v3 inside Agent Governor: silo redaction, antifragile circuit-breaker, 2x promotion, and tier-aware family", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ag-brain-"));
  const healthPath = path.join(tmp, "health.json");
  const failuresLogPath = path.join(tmp, "failures.jsonl");

  const now = 1_700_000_000_000;
  const f1 = recordFailure("codex", "HTTP 429 quota exhausted", { healthPath, failuresLogPath, nowMs: now });
  assert.equal(f1.promoteTo3R, false);
  assert.equal(isCircuitOpen(loadHealth(healthPath), "codex", now + 1000), true);

  const f2 = recordFailure("codex", "HTTP 429 quota exhausted", { healthPath, failuresLogPath, nowMs: now + 2000 });
  assert.equal(f2.promoteTo3R, true);
  assert.equal(summarizeHealth({ healthPath, failuresLogPath, nowMs: now + 3000 }).promotionCandidates.length, 1);

  const policy = defaultPolicy();
  const roles = resolveRoles(policy, {
    health: loadHealth(healthPath),
    nowMs: now + 3000,
    isAvailable: (id) => ["antigravity", "codex", "dsh"].includes(id),
  });
  assert.equal(roles.auditor.id, "dsh", "Circuit-open codex must fail over to healthy dsh");

  recordSuccess("codex", { healthPath, nowMs: now + 99999999 });
  assert.equal(isCircuitOpen(loadHealth(healthPath), "codex", now + 99999999), false);

  // Tier-aware family independence: Antigravity running Claude reflex model cannot audit Claude executor
  const mixed = defaultPolicy();
  mixed.adapters.antigravity.reflexModel = "claude-3-5-haiku";
  const reflexRoles = resolveRoles(mixed, {
    executorOverride: "claude",
    auditorOverride: "antigravity",
    tier: "reflex",
    isAvailable: (id) => ["claude", "antigravity", "codex"].includes(id),
  });
  assert.equal(reflexRoles.auditor.id, "codex");

  // Silo capsule strips narrative AND redacts raw writer.lock token
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ag-brain-repo-"));
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=T", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
  saveCheckpoint(repo, { objective: "Ship unified brain-coordinator", report: "Secret biased narrative" });
  const release = acquireWriter(repo, "CODEX");
  try {
    const silo = buildCapsule(repo, { isolation: "silo" });
    assert.equal(silo.isolation, "silo");
    assert.equal("continuity" in silo, false);
    assert.equal(silo.lock.owner, "CODEX");
    assert.equal(JSON.stringify(silo).includes(release.token), false, "Raw lock token must be redacted in capsule");
  } finally {
    release();
  }

  // Cross-lock barrier: legacy .git/<dir>/writer.lock must block v3 acquisition until released
  const legacyRepo = fs.mkdtempSync(path.join(os.tmpdir(), "ag-brain-legacy-"));
  execFileSync("git", ["init", "-q", legacyRepo]);
  execFileSync("git", ["-C", legacyRepo, "-c", "user.name=T", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
  const legacyLockDir = path.join(legacyRepo, ".git", "legacy-brain", "writer.lock");
  fs.mkdirSync(legacyLockDir, { recursive: true });
  const prevLegacy = process.env.BRAIN_LEGACY_LOCK_DIRS;
  process.env.BRAIN_LEGACY_LOCK_DIRS = "legacy-brain";
  try {
    assert.throws(() => acquireWriter(legacyRepo, "CODEX"), /legacy lock/);
    fs.rmdirSync(legacyLockDir);
    const rel2 = acquireWriter(legacyRepo, "CODEX");
    rel2();
  } finally {
    if (prevLegacy === undefined) delete process.env.BRAIN_LEGACY_LOCK_DIRS;
    else process.env.BRAIN_LEGACY_LOCK_DIRS = prevLegacy;
  }

  // Absorbed dual-brain-guard audit CLI recognition
  assert.equal(isRealAuditCliCommand("brain-coordinator audit"), true);
  assert.equal(isRealAuditCliCommand("agent-governor brain audit"), true);
  assert.equal(isRealAuditCliCommand("brain-coordinator arbitrate --question x"), false);
  assert.equal(isRealAuditCliCommand("brain-coordinator status"), false);
});

test("Unified CLI (agent-governor brain) and Unified MCP (agent_governor_brain_capsule)", () => {
  const isoHome = fs.mkdtempSync(path.join(os.tmpdir(), "ag-brain-home-"));
  try {
    const cliRes = spawnSync(process.execPath, [CLI_PATH, "brain", "models"], {
      encoding: "utf8",
      env: { ...process.env, HOME: isoHome },
    });
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const models = JSON.parse(cliRes.stdout);
    assert.ok(models.codex && models.antigravity && models.dsh);

    // P1/P2 regressions: non-array activeAdapters fails closed; disabled historical executor family stays forbidden for auditor
    const badPolicyPath = path.join(isoHome, "bad-policy.json");
    fs.writeFileSync(badPolicyPath, JSON.stringify({ activeAdapters: "codex" }));
    assert.throws(() => loadPolicy("", badPolicyPath), /activeAdapters must be an array/);

    const pDisabled = defaultPolicy();
    pDisabled.adapters.antigravity.model = "gpt-6.2-sol";
    pDisabled.adapters.antigravity.enabled = false;
    const rolesDisabled = resolveRoles(pDisabled, { executorOverride: "antigravity", isAvailable: () => true });
    assert.notEqual(rolesDisabled.executor.id, "antigravity");
    assert.notEqual(rolesDisabled.auditor.id, "codex");

    // P2 regression: activeAdapters=["codex"] still lets codex audit google-authored work
    const pCodexOnly = defaultPolicy();
    pCodexOnly.activeAdapters = ["codex"];
    const rolesCodexOnly = resolveRoles(pCodexOnly, { executorOverride: "antigravity", isAvailable: () => true });
    assert.equal(rolesCodexOnly.auditor.id, "codex");

    // P1 regression: arbiter excludes historical auditorFamily even after auditor adapter is disabled
    const pArb = defaultPolicy();
    pArb.adapters.antigravity.enabled = false;
    const rolesArb = resolveRoles(pArb, {
      executorOverride: "dsh",
      forbidArbiterFamilies: ["anthropic"],
      isAvailable: () => true,
    });
    assert.notEqual(rolesArb.arbiter.id, "claude");
  } finally {
    fs.rmSync(isoHome, { recursive: true, force: true });
  }

  const reqs = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "agent_governor_brain_capsule", arguments: { repoRoot: ".", isolation: "silo" } } },
  ];
  const mcpRes = spawnSync(process.execPath, [MCP_PATH], {
    cwd: REPO_ROOT,
    input: reqs.map((r) => JSON.stringify(r)).join("\n") + "\n",
    encoding: "utf8",
  });
  assert.equal(mcpRes.status, 0, mcpRes.stderr);
  const lines = mcpRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(lines[1].result.tools.some((t) => t.name === "agent_governor_brain_capsule"));
  const cap = JSON.parse(lines[2].result.content[0].text);
  assert.equal(cap.isolation, "silo");
  assert.equal("continuity" in cap, false);
});
