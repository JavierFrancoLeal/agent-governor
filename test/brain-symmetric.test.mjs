import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.mjs");

function makeFakeBin(binDir, name, scriptBody) {
  const full = path.join(binDir, name);
  fs.writeFileSync(full, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return full;
}

function setupIsolatedEnv({ dshVerdict = "APPROVE", codexVerdict = "APPROVE", agyVerdict = "APPROVE" } = {}) {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "brain-sym-home-"));
  const binDir = path.join(tmpHome, ".local", "bin");
  const overlaysDir = path.join(tmpHome, ".brain-coordinator", "overlays");
  const traceDir = path.join(tmpHome, "traces");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(overlaysDir, { recursive: true });
  fs.mkdirSync(traceDir, { recursive: true });
  fs.writeFileSync(path.join(overlaysDir, "flash.yml"), "model: deepseek-flash\n", "utf8");
  fs.writeFileSync(path.join(overlaysDir, "pro.yml"), "model: deepseek-v4-pro\n", "utf8");

  const makeWorker = (id, verdict, riskNote) => `
    const fs = require("node:fs");
    const path = require("node:path");
    const startMs = Date.now();
    setTimeout(() => {
      const endMs = Date.now();
      fs.writeFileSync(
        path.join(${JSON.stringify(traceDir)}, ${JSON.stringify(`${id}.json`)}),
        JSON.stringify({ id: ${JSON.stringify(id)}, startMs, endMs, cwd: process.cwd(), argv: process.argv.slice(2) }),
        "utf8"
      );
      const out = {
        verdict: ${JSON.stringify(verdict)},
        horizon_risks: [${JSON.stringify(riskNote)}],
        claims: [{ file: "src/brain/cli.mjs", line: 176, severity: ${JSON.stringify(verdict === "BLOCK" ? "P1" : "P2")}, falsifiable_check: "verify symmetric seal" }],
        assumptions: ["isolated clean-room evaluation"],
      };
      process.stdout.write(JSON.stringify(out) + "\\n");
    }, 120);
  `;

  makeFakeBin(binDir, "agy", makeWorker("antigravity", agyVerdict, "antigravity horizon check"));
  makeFakeBin(binDir, "codex", makeWorker("codex", codexVerdict, "codex horizon check"));
  makeFakeBin(binDir, "dsh", makeWorker("dsh", dshVerdict, "dsh long-horizon coupling risk"));
  makeFakeBin(binDir, "vibe", makeWorker("glm-vibe", "APPROVE", "glm horizon check"));

  const env = {
    ...process.env,
    HOME: tmpHome,
    PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
  };
  return { tmpHome, traceDir, env };
}

test("T1: council --symmetric runs 4 blind parallel clean-rooms with DSH Flash default & verifiable SHA-256 seal", async () => {
  const { tmpHome, traceDir, env } = setupIsolatedEnv();
  try {
    const t0 = Date.now();
    const raw = execFileSync(
      process.execPath,
      [CLI_PATH, "brain", "council", "--symmetric", "Evaluate long-horizon drift risk"],
      { env, encoding: "utf8" },
    );
    const elapsedMs = Date.now() - t0;
    const res = JSON.parse(raw);

    assert.equal(res.schemaVersion, "1.0.0");
    assert.equal(res.mode, "symmetric-council");
    assert.equal(res.isolation, "silo");
    assert.equal(res.parallel, true);
    assert.match(res.envelopeSha256 || "", /^[a-f0-9]{64}$/);
    assert.match(res.inputSha256 || "", /^[a-f0-9]{64}$/);

    // Must include all 4 distinct families by default (including GLM via the Vibe driver)
    assert.equal(res.results.length, 4);
    assert.deepEqual(
      res.results.map((r) => r.adapter),
      ["antigravity", "codex", "dsh", "glm-vibe"],
    );
    assert.deepEqual(
      res.results.map((r) => r.family).sort(),
      ["deepseek", "google", "openai", "zai"],
    );

    // Verify true per-member cleanRoom isolation, overlap (parallel), and DSH Flash default
    const traces = ["antigravity", "codex", "dsh", "glm-vibe"].map((id) =>
      JSON.parse(fs.readFileSync(path.join(traceDir, `${id}.json`), "utf8")),
    );
    const uniqueCwds = new Set(traces.map((t) => t.cwd));
    assert.equal(uniqueCwds.size, 4, "Each brain MUST run in its own isolated cleanRoom cwd");
    const maxStart = Math.max(...traces.map((t) => t.startMs));
    const minEnd = Math.min(...traces.map((t) => t.endMs));
    assert.ok(maxStart < minEnd, `Expected parallel overlap (maxStart=${maxStart} < minEnd=${minEnd}, elapsed=${elapsedMs}ms)`);

    const dshTrace = traces.find((t) => t.id === "dsh");
    assert.ok(
      dshTrace.argv.some((a) => /flash\.yml$/i.test(a)),
      `DSH must default to reflex/flash.yml in symmetric council, got: ${dshTrace.argv.join(" ")}`,
    );
    assert.ok(dshTrace.argv.includes("read-only"), "DSH must run read-only");

    // No arbiter conflict-of-interest when all 4 local families participated
    assert.equal(res.arbiterPolicy?.status, "vacant");
    assert.equal(res.arbiterPolicy?.escalateToHuman, true);

    // P1 regression: CLI stdout MUST verify directly under verifySymmetricEnvelope
    const { verifySymmetricEnvelope, classifyDeviations, appendDeviationsLedger } = await import("../src/brain/symmetric.mjs");
    assert.equal(verifySymmetricEnvelope(res).ok, true, "CLI stdout envelope must pass verifySymmetricEnvelope directly");
    assert.equal(verifySymmetricEnvelope({ ...res, question: "tampered" }).ok, false, "Tampered envelope must fail");
    assert.equal(
      classifyDeviations([
        { adapter: "a", family: "google", status: "ok", output: JSON.stringify({ verdict: ["APPROVE"] }) },
        { adapter: "b", family: "openai", status: "ok", output: JSON.stringify({ verdict: "APPROVE" }) },
        { adapter: "c", family: "deepseek", status: "ok", output: JSON.stringify({ verdict: "APPROVE" }) },
      ]).classification,
      "DEGRADED",
      "Non-string array verdict must not count as APPROVE",
    );
    assert.throws(() => appendDeviationsLedger({}, path.join(tmpHome, "bad.jsonl")), /unsealed|invalid/i);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("T2: Stratum-0 deviation classifier preserves Minority Report & hash-chained deviations-ledger rejects tampering", () => {
  const { tmpHome, env } = setupIsolatedEnv({
    agyVerdict: "APPROVE",
    codexVerdict: "APPROVE",
    dshVerdict: "BLOCK",
  });
  const ledgerPath = path.join(tmpHome, "deviations-ledger.jsonl");
  try {
    // Run 1: 2-1 Minority Report (DSH BLOCK) -> MUST NOT majority-vote it away
    const raw1 = execFileSync(
      process.execPath,
      [CLI_PATH, "brain", "council", "--symmetric", "--ledger", ledgerPath, "Audit migration plan"],
      { env, encoding: "utf8" },
    );
    const r1 = JSON.parse(raw1);
    assert.equal(r1.deviationMatrix?.classification, "MAJOR_DEVIATION");
    assert.equal(r1.deviationMatrix?.deviationBp, 2500);
    assert.equal(r1.deviationMatrix?.escalateToHuman, true);
    assert.ok(
      Array.isArray(r1.deviationMatrix?.minorityReport) &&
        r1.deviationMatrix.minorityReport.some((m) => m.adapter === "dsh" && m.verdict === "BLOCK"),
      "DSH dissenting BLOCK must be preserved in minorityReport",
    );

    // Run 2: second entry chains cleanly to first entry
    execFileSync(
      process.execPath,
      [CLI_PATH, "brain", "council", "--symmetric", "--ledger", ledgerPath, "Audit second check"],
      { env, encoding: "utf8" },
    );

    const verifyOk = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_PATH, "brain", "deviations", "--verify", "--ledger", ledgerPath],
        { env, encoding: "utf8" },
      ),
    );
    assert.equal(verifyOk.ok, true);
    assert.equal(verifyOk.count, 2);

    // Tamper 1 byte -> verify MUST fail closed
    const tampered = fs.readFileSync(ledgerPath, "utf8").replace("MAJOR_DEVIATION", "ALIGNED");
    fs.writeFileSync(ledgerPath, tampered, "utf8");
    let failedClosed = false;
    try {
      execFileSync(
        process.execPath,
        [CLI_PATH, "brain", "deviations", "--verify", "--ledger", ledgerPath],
        { env, encoding: "utf8" },
      );
    } catch (err) {
      failedClosed = err.status !== 0;
    }
    assert.equal(failedClosed, true, "Tampered deviations ledger MUST fail closed");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
