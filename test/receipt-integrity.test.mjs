import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensureOverrideKeyPair,
  ensureReceiptKeyPair,
  signPolicy,
  signOverride,
  signReceipt,
  verifyOverrideSignature,
  verifyPolicy,
  verifyPolicyBytes,
  verifyReceiptSignature,
} from "../src/brain/receipt-integrity.mjs";
import { readOperatorPolicy, savePolicy } from "../src/brain/policy.mjs";

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ag-receipt-integrity-"));
}

function cleanup(...paths) {
  for (const target of paths) {
    try { fs.rmSync(target, { recursive: true, force: true }); } catch {}
  }
}

test("receipt signatures bind root, revision, family, tier and verdict", () => {
  const home = tempHome();
  try {
    const keys = ensureReceiptKeyPair(home);
    const body = {
      audit_id: "signed-audit-1",
      workspace_id: "/tmp/example-repo",
      evidence_digest: "a".repeat(64),
      tier: "standard",
      adapter: "codex",
      family: "openai",
      verdict: "PASS",
      finished_at: "2026-12-30T12:00:00.000Z",
    };
    const signed = signReceipt(body, { home });
    assert.equal(signed.signature_alg, "ed25519");
    assert.equal(signed.signature_key_fingerprint, keys.publicFingerprint);
    assert.equal(
      verifyReceiptSignature(signed, {
        publicKeyPem: keys.publicKeyPem,
        expectedFingerprint: keys.publicFingerprint,
      }).ok,
      true
    );
    for (const mutation of [
      { ...signed, verdict: "REJECT" },
      { ...signed, family: "minimax" },
      { ...signed, evidence_digest: "b".repeat(64) },
      { ...signed, tier: "frontier" },
    ]) {
      assert.equal(
        verifyReceiptSignature(mutation, {
          publicKeyPem: keys.publicKeyPem,
          expectedFingerprint: keys.publicFingerprint,
        }).ok,
        false
      );
    }
    assert.match(
      verifyReceiptSignature({ ...signed }, {
        publicKeyPem: keys.publicKeyPem,
        expectedFingerprint: "0".repeat(64),
      }).reason,
      /pinned-key/
    );
  } finally {
    cleanup(home);
  }
});

test("policy signatures cover the exact bytes and reject rollback or edits", () => {
  const home = tempHome();
  try {
    ensureReceiptKeyPair(home);
    const policyPath = path.join(home, "policy.json");
    fs.writeFileSync(policyPath, JSON.stringify({ version: 2, quorum: { minIndependentVerifiers: 2 } }, null, 2));
    signPolicy(policyPath, { home });
    assert.equal(verifyPolicy(policyPath, { home }).ok, true);
    const signedBytes = fs.readFileSync(policyPath);
    assert.equal(verifyPolicyBytes(signedBytes, { home }).ok, true);
    const substituted = Buffer.from(signedBytes.toString("utf8") + " ");
    assert.equal(verifyPolicyBytes(substituted, { home }).ok, false);
    fs.writeFileSync(policyPath, JSON.stringify({ version: 2, quorum: { minIndependentVerifiers: 1 } }, null, 2));
    const edited = verifyPolicy(policyPath, { home });
    assert.equal(edited.ok, false);
    assert.equal(edited.reason, "policy-digest-mismatch");
  } finally {
    cleanup(home);
  }
});

test("readOperatorPolicy fails closed when a pinned key exists but the signature sidecar is missing", () => {
  const home = tempHome();
  const previousHome = process.env.AGENT_GOVERNOR_HOME;
  process.env.AGENT_GOVERNOR_HOME = home;
  try {
    ensureReceiptKeyPair(home);
    const policyPath = path.join(home, "policy.json");
    savePolicy({ version: 2, quorum: { minIndependentVerifiers: 2 } }, policyPath);
    assert.doesNotThrow(() => readOperatorPolicy(policyPath));
    fs.rmSync(`${policyPath}.sig`, { force: true });
    assert.throws(() => readOperatorPolicy(policyPath), /AGENT_GOVERNOR_POLICY_INTEGRITY/);
  } finally {
    if (previousHome === undefined) delete process.env.AGENT_GOVERNOR_HOME;
    else process.env.AGENT_GOVERNOR_HOME = previousHome;
    cleanup(home);
  }
});

test("readOperatorPolicy scopes signature verification to the policy's own trust home", () => {
  const keyHome = tempHome();
  const otherHome = tempHome();
  const previousHome = process.env.AGENT_GOVERNOR_HOME;
  try {
    ensureReceiptKeyPair(keyHome);
    const otherPolicyPath = path.join(otherHome, "policy.json");
    fs.writeFileSync(otherPolicyPath, JSON.stringify({ version: 2, quorum: { minIndependentVerifiers: 2 } }, null, 2));
    process.env.AGENT_GOVERNOR_HOME = keyHome;
    assert.doesNotThrow(() => readOperatorPolicy(otherPolicyPath));
  } finally {
    if (previousHome === undefined) delete process.env.AGENT_GOVERNOR_HOME;
    else process.env.AGENT_GOVERNOR_HOME = previousHome;
    cleanup(keyHome, otherHome);
  }
});

test("establishing a new receipt key pair signs an existing policy bytes once", () => {
  const home = tempHome();
  const previousHome = process.env.AGENT_GOVERNOR_HOME;
  try {
    const policyPath = path.join(home, "policy.json");
    fs.writeFileSync(policyPath, JSON.stringify({ version: 2, quorum: { minIndependentVerifiers: 2 } }, null, 2));
    assert.equal(fs.existsSync(`${policyPath}.sig`), false);
    ensureReceiptKeyPair(home);
    assert.equal(fs.existsSync(`${policyPath}.sig`), true);
    process.env.AGENT_GOVERNOR_HOME = home;
    assert.doesNotThrow(() => readOperatorPolicy(policyPath));
  } finally {
    if (previousHome === undefined) delete process.env.AGENT_GOVERNOR_HOME;
    else process.env.AGENT_GOVERNOR_HOME = previousHome;
    cleanup(home);
  }
});

test("human override signatures use a distinct key and bind action, revision and destination", () => {
  const home = tempHome();
  try {
    const keys = ensureOverrideKeyPair(home);
    const record = {
      version: 1,
      override_id: "override-1",
      repo_root: "/tmp/example-repo",
      revision: "a".repeat(64),
      action: "push",
      destination: "origin main",
      reason: "founder emergency",
      approved_by: "test-user",
      created_at: "2026-12-30T15:00:00.000Z",
      expires_at: "2026-12-30T15:15:00.000Z",
    };
    const signed = signOverride(record, { home });
    assert.equal(signed.signature_alg, "ed25519");
    assert.equal(signed.signature_key_fingerprint, keys.publicFingerprint);
    assert.equal(
      verifyOverrideSignature(signed, {
        publicKeyPem: keys.publicKeyPem,
        expectedFingerprint: keys.publicFingerprint,
      }).ok,
      true
    );
    for (const mutation of [
      { ...signed, destination: "origin release" },
      { ...signed, action: "commit" },
      { ...signed, revision: "b".repeat(64) },
    ]) {
      assert.equal(
        verifyOverrideSignature(mutation, {
          publicKeyPem: keys.publicKeyPem,
          expectedFingerprint: keys.publicFingerprint,
        }).ok,
        false
      );
    }
  } finally {
    cleanup(home);
  }
});

test("the cross-family audit prompt mandates a standalone machine-readable verdict", () => {
  const source = fs.readFileSync(new URL("../src/brain/cli.mjs", import.meta.url), "utf8");
  assert.match(source, /Mandatory final answer format/);
  assert.match(source, /VERDICT: PASS/);
  assert.match(source, /VERDICT: REJECT/);
});
