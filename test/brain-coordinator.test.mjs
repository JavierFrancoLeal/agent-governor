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
import { checkBackpackBudget } from "../src/brain/budget.mjs";
import { runCapabilityRadar } from "../src/brain/radar.mjs";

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

  // A3: defaultPolicy includes mistral-vibe adapter and fallbacks for auditor/arbiter
  assert.equal(policy.adapters["mistral-vibe"]?.family, "mistral");
  assert.equal(policy.roles.fallbacks.auditor.includes("mistral-vibe"), true);
  assert.equal(policy.roles.fallbacks.arbiter.includes("mistral-vibe"), true);
  assert.equal(policy.adapters["glm-vibe"]?.family, "zai");
  assert.equal(policy.roles.fallbacks.auditor.includes("glm-vibe"), true);
  assert.equal(policy.roles.fallbacks.arbiter.includes("glm-vibe"), true);
  const fourBrainPolicy = { ...policy, activeAdapters: [...policy.activeAdapters, "mistral-vibe"] };
  const failoverRoles = resolveRoles(fourBrainPolicy, {
    exclude: ["codex", "dsh"],
    isAvailable: (id) => ["antigravity", "mistral-vibe"].includes(id),
  });
  assert.equal(failoverRoles.auditor.id, "mistral-vibe", "When codex and dsh are excluded, auditor must fail over to mistral-vibe");
  const arbiterFailover = resolveRoles(fourBrainPolicy, {
    exclude: ["dsh"],
    isAvailable: (id) => ["antigravity", "codex", "mistral-vibe"].includes(id),
  });
  assert.equal(arbiterFailover.auditor.id, "codex");
  assert.equal(arbiterFailover.arbiter.id, "mistral-vibe", "When dsh is excluded, arbiter must fail over to mistral-vibe");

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

test("Backpack Budget Gate (Stratum 0) catches heavy newly-enabled plugin (+3507 tok) and session bloat", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ag-budget-"));
  try {
    const cfgDir = path.join(tmpHome, ".gemini", "config");
    const heavyRules = path.join(cfgDir, "plugins", "google-cloud-developer", "rules");
    const leanRules = path.join(cfgDir, "plugins", "agent-governor", "rules");
    fs.mkdirSync(heavyRules, { recursive: true });
    fs.mkdirSync(leanRules, { recursive: true });
    fs.writeFileSync(path.join(heavyRules, "gcp.md"), "x".repeat(14028));
    fs.writeFileSync(path.join(leanRules, "AGENTS.md"), "y".repeat(900));
    fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ plugins: {} }));

    // Red case: newly-enabled heavy plugin MUST fail budget gate
    const failRes = checkBackpackBudget({ homeDir: tmpHome });
    assert.equal(failRes.verdict, "FAIL");
    assert.ok(failRes.offendingPlugins.some((p) => p.name === "google-cloud-developer"));
    assert.ok(failRes.recommendations.some((r) => r.includes("agy plugin disable google-cloud-developer")));

    // Green case: disabling heavy plugin restores PASS
    fs.writeFileSync(
      path.join(cfgDir, "config.json"),
      JSON.stringify({ plugins: { "google-cloud-developer": { enabled: false } } }),
    );
    const passRes = checkBackpackBudget({ homeDir: tmpHome });
    assert.equal(passRes.verdict, "PASS");

    // Session bloat case: oversized transcript triggers WARN with /compact nudge
    const bigTr = path.join(tmpHome, "transcript.jsonl");
    fs.writeFileSync(bigTr, "z".repeat(360_000));
    const warnRes = checkBackpackBudget({ homeDir: tmpHome, transcriptPath: bigTr });
    assert.equal(warnRes.verdict, "WARN");
    assert.ok(warnRes.violations.some((v) => v.code === "SESSION_TRANSCRIPT_BLOAT"));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Capability Radar (Stratum 0) deduplicates baselines, detects model deltas, and enforces maxCandidates cap", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ag-radar-"));
  try {
    fs.mkdirSync(path.join(tmpHome, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, ".codex", "models_cache.json"),
      JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }] }),
    );

    const base = runCapabilityRadar({ homeDir: tmpHome, save: true, probeCli: false });
    assert.equal(base.status, "BASELINE_INITIALIZED");

    const same = runCapabilityRadar({ homeDir: tmpHome, save: false, probeCli: false });
    assert.equal(same.status, "NO_CHANGES");
    assert.equal(same.cappedDeltas.length, 0);

    // Inject 5 new models -> radar detects deltas and enforces hard ceiling of 3
    fs.writeFileSync(
      path.join(tmpHome, ".codex", "models_cache.json"),
      JSON.stringify({
        models: [
          { slug: "gpt-6.2-sol" },
          { slug: "gpt-6.3-a" },
          { slug: "gpt-6.3-b" },
          { slug: "gpt-6.3-c" },
          { slug: "gpt-6.3-d" },
          { slug: "gpt-6.3-e" },
        ],
      }),
    );
    const delta = runCapabilityRadar({ homeDir: tmpHome, save: true, probeCli: false, maxCandidates: 3 });
    assert.equal(delta.status, "DELTAS_DETECTED");
    assert.equal(delta.totalDeltaCount, 5);
    assert.equal(delta.cappedDeltas.length, 3);
    assert.equal(delta.droppedByBudgetCount, 2);

    // Second run in the same 7-day window MUST enforce cumulative weekly cap (0 remaining) without losing queued overflow
    const sameWeek = runCapabilityRadar({ homeDir: tmpHome, save: true, probeCli: false, maxCandidates: 3 });
    assert.equal(sameWeek.cappedDeltas.length, 0);
    assert.equal(sameWeek.totalDeltaCount, 2);
    assert.equal(sameWeek.droppedByBudgetCount, 2);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Legacy pipe-delimited dialogue.md DISK_LOCK and budget.mjs DSH/malformed MCP + missing transcript", async () => {
  const { parseDiskLock } = await import("../src/brain/coordinator.mjs");
  const legacyDialogue = [
    "# Dual Brain Guard audit-result validation",
    "LAST_TURN: #4",
    "#1 | 2026-12-09 | DE: HUMANO | PARA: CODEX | RE: #0 | NEXT: CODEX | DISK_LOCK: CODEX",
    "#4 | 2026-12-09 | DE: CODEX | PARA: HUMANO | RE: #3 | NEXT: HUMANO | DISK_LOCK: NONE",
  ].join("\n");
  assert.equal(parseDiskLock(legacyDialogue), "NONE");

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ag-budget-dsh-"));
  try {
    fs.mkdirSync(path.join(tmpHome, ".dsh"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, ".dsh", "mcp.json"),
      JSON.stringify({ mcpServers: { s1: {}, s2: {}, s3: {}, s4: {} } }),
    );
    const res = checkBackpackBudget({
      homeDir: tmpHome,
      transcriptPath: path.join(tmpHome, "does-not-exist.jsonl"),
      maxActiveMcpServers: 3,
    });
    assert.equal(res.verdict, "WARN");
    assert.equal(res.metrics.activeMcpServerCount, 4);
    assert.ok(res.violations.some((v) => v.code === "BACKPACK_MCP_CEILING_EXCEEDED"));
    assert.ok(res.violations.some((v) => v.code === "SESSION_TRANSCRIPT_MISSING"));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Async runSubprocess executes concurrently without blocking and classifies TIMEOUT", async () => {
  const { runSubprocess } = await import("../src/brain/adapters.mjs");
  const t0 = Date.now();
  const [a, b] = await Promise.all([
    runSubprocess(process.execPath, ["-e", "setTimeout(() => console.log('A'), 160)"]),
    runSubprocess(process.execPath, ["-e", "setTimeout(() => console.log('B'), 160)"]),
  ]);
  const elapsed = Date.now() - t0;
  assert.equal(a, "A");
  assert.equal(b, "B");
  assert.ok(elapsed < 310, `Expected concurrent execution < 310ms, got ${elapsed}ms`);

  let timedOutErr = null;
  try {
    await runSubprocess(process.execPath, ["-e", "setTimeout(() => console.log('late'), 2000)"], { timeoutMs: 80 });
  } catch (err) {
    timedOutErr = err;
  }
  assert.ok(timedOutErr, "Expected timeout error");
  assert.equal(timedOutErr.errorClass, "TIMEOUT");
  assert.equal(timedOutErr.failoverEligible, true);
});

test("Perennial quorum defaults to two, preserves active adapters and merges operator overrides", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-quorum-"));
  try {
    const file = path.join(dir, "policy.json");
    const defaults = defaultPolicy();
    assert.deepEqual(defaults.activeAdapters, ["antigravity", "codex", "dsh", "glm-vibe"]);
    assert.deepEqual(defaults.quorum, { mode: "perennial-3brain", minIndependentVerifiers: 2 });
    const activeAdapters = ["antigravity", "dsh"];
    fs.writeFileSync(file, JSON.stringify({ activeAdapters, quorum: { minIndependentVerifiers: 1 } }));
    const policy = loadPolicy("", file);
    assert.deepEqual(policy.activeAdapters, activeAdapters);
    assert.deepEqual(policy.quorum, { mode: "perennial-3brain", minIndependentVerifiers: 1 });
    fs.writeFileSync(file, JSON.stringify({ quorum: { minIndependentVerifiers: 0 } }));
    assert.throws(() => loadPolicy("", file), /quorum/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Policy CLI shows the effective quorum and atomically updates only quorum", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-policy-"));
  try {
    const file = path.join(dir, "policy.json");
    const original = { activeAdapters: ["dsh", "codex"], roles: { auditor: "dsh" }, custom: true };
    fs.writeFileSync(file, JSON.stringify(original));
    const cli = (...args) => spawnSync(process.execPath, [CLI_PATH, "brain", "policy", ...args], {
      encoding: "utf8", env: { ...process.env, AGENT_GOVERNOR_HOME: dir },
    });
    assert.deepEqual(JSON.parse(cli().stdout), JSON.parse(cli("show").stdout));
    for (const value of ["1", "2"]) {
      const before = fs.statSync(file);
      const result = cli("quorum", value);
      assert.equal(result.status, 0, result.stderr);
      const quorum = { mode: "perennial-3brain", minIndependentVerifiers: Number(value) };
      assert.deepEqual(JSON.parse(cli().stdout).quorum, quorum);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ...original, quorum });
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.notEqual(before.ino, fs.statSync(file).ino);
    }
    const saved = fs.readFileSync(file, "utf8");
    for (const args of [[], ["0"], ["3"], ["1.0"], ["1", "2"]]) {
      assert.notEqual(cli("quorum", ...args).status, 0);
      assert.equal(fs.readFileSync(file, "utf8"), saved);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Policy quorum migrates legacy settings to the canonical file without modifying the fallback", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ag-legacy-"));
  try {
    const env = { ...process.env, HOME: home };
    delete env.AGENT_GOVERNOR_HOME;
    delete env.BRAIN_COORDINATOR_HOME;
    const legacy = path.join(home, ".brain-coordinator", "policy.json");
    const canonical = path.join(home, ".agent-governor", "policy.json");
    const data = JSON.stringify({ activeAdapters: ["antigravity", "dsh"] });
    fs.mkdirSync(path.dirname(legacy));
    fs.writeFileSync(legacy, data);
    execFileSync(process.execPath, [CLI_PATH, "brain", "policy", "quorum", "1"], { env });
    assert.equal(fs.readFileSync(legacy, "utf8"), data);
    assert.deepEqual(JSON.parse(fs.readFileSync(canonical, "utf8")), {
      ...JSON.parse(data), quorum: { mode: "perennial-3brain", minIndependentVerifiers: 1 },
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
