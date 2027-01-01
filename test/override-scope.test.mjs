import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GUARD = path.join(ROOT, "src", "hooks", "brain-coordinator-commit-guard.mjs");
const { revision } = await import(path.join(ROOT, "src", "brain", "coordinator.mjs"));
const { ensureOverrideKeyPair, signOverride } = await import(
  path.join(ROOT, "src", "brain", "receipt-integrity.mjs")
);

function makeRepo(bloated) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-override-repo-"));
  execFileSync("git", ["init", "-b", "main", dir], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "config", "user.email", "t@t"], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "config", "user.name", "t"], { stdio: "ignore" });
  fs.writeFileSync(
    path.join(dir, "AGENTS.md"),
    bloated
      ? "# Constitution\n\n" + "rule line with extra words ".repeat(300)
      : "# Tier-0\n- Keep deterministic gates green.\n"
  );
  execFileSync("git", ["-C", dir, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "commit", "-qm", "init"], { stdio: "ignore" });
  return fs.realpathSync(dir);
}

function makeHome(repo) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ag-override-home-"));
  const key = ensureOverrideKeyPair(home);
  fs.mkdirSync(path.join(home, "dsh-governance"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "dsh-governance", "gate-config.json"),
    JSON.stringify({
      governorRoot: ROOT,
      receiptsDir: path.join(home, "receipts"),
      overridePublicKeySha256: key.publicFingerprint,
    })
  );
  fs.mkdirSync(path.join(home, "overrides"), { recursive: true });
  fs.mkdirSync(path.join(home, "receipts"), { recursive: true });
  const record = signOverride(
    {
      version: 1,
      override_id: "o-1",
      repo_root: repo,
      revision: revision(repo),
      action: "commit",
      destination: "",
      reason: "test",
      approved_by: "test",
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    },
    { home }
  );
  fs.writeFileSync(path.join(home, "overrides", "o-1.json"), JSON.stringify(record));
  return home;
}

function runGuard(repo, home) {
  const env = {
    ...process.env,
    HOME: home,
    AGENT_GOVERNOR_HOME: home,
    AGENT_GOVERNOR_STATE_DIR: path.join(home, "state"),
    AGENT_GOVERNOR_RECEIPTS_DIR: path.join(home, "receipts"),
  };
  for (const key of [
    "DUAL_BRAIN_ORIGIN",
    "BRAIN_AUDITOR_DEPTH",
    "BRAIN_AUDITOR_READONLY",
    "BRAIN_WRITER_TOKEN",
    "TRASUNTO_WRITER_TOKEN",
  ]) {
    delete env[key];
  }
  const res = spawnSync(process.execPath, [GUARD], {
    input: JSON.stringify({
      conversationId: "conv-b1",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: "git commit -m test", Cwd: repo } },
    }),
    encoding: "utf8",
    env,
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

test("B1: a quorum override still runs the deterministic Stratum-0 gate and cannot bypass BLOCK", () => {
  const repo = makeRepo(true);
  const home = makeHome(repo);
  try {
    const out = runGuard(repo, home);
    assert.equal(out.decision, "force_ask");
    assert.match(out.reason, /STRATUM-0 GATE.*BLOCK/i);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("B1: a quorum override allows commit when the deterministic gate returns PASS or WARN", () => {
  const repo = makeRepo(false);
  const home = makeHome(repo);
  try {
    const out = runGuard(repo, home);
    assert.equal(out.decision, "allow");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
