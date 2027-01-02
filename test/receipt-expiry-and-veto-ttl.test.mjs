import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stateModule = await import(path.join(ROOT, "src", "hooks", "brain-coordinator-state.mjs"));
const { auditSnapshot } = await import(path.join(ROOT, "src", "hooks", "audit-snapshot.mjs"));

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ag-receipt-lifecycle-home-"));
  const receipts = fs.mkdtempSync(path.join(os.tmpdir(), "ag-receipt-lifecycle-receipts-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ag-receipt-lifecycle-ws-"));
  fs.writeFileSync(path.join(workspace, "app.mjs"), "export const value = 1;\n");
  const snap = auditSnapshot(workspace);
  const policy = {
    primaryBrain: "antigravity",
    verifiers: ["codex", "dsh"],
    families: { antigravity: "google", codex: "openai", dsh: "deepseek" },
    minIndependentVerifiers: 2,
  };
  return { home, receipts, workspace, snap, policy };
}

function cleanup({ home, receipts, workspace }) {
  for (const item of [home, receipts, workspace]) {
    try { fs.rmSync(item, { recursive: true, force: true }); } catch {}
  }
}

function writeRequestAndReceipt(f, { id, adapter, family, verdict }) {
  stateModule.persistAuditRequest(f.state, {
    audit_id: id,
    workspace_id: f.snap.root,
    evidence_digest: f.snap.rev,
    tier: "standard",
    adapter,
    family,
    receiptDir: f.receipts,
  });
  stateModule.writeAtomicAuditReceipt(
    {
      audit_id: id,
      workspace_id: f.snap.root,
      evidence_digest: f.snap.rev,
      tier: "standard",
      adapter,
      family,
      verdict,
      finished_at: new Date().toISOString(),
    },
    { receiptDir: f.receipts, home: f.home }
  );
}

test("receipt expiry is persisted and expired PASS receipts no longer satisfy quorum", () => {
  const f = fixture();
  f.state = stateModule.defaultState();
  f.state.lastMutationStep = 10;
  f.state.lastProMutationStep = 10;
  try {
    writeRequestAndReceipt(f, { id: "exp-pass-1", adapter: "codex", family: "openai", verdict: "PASS" });
    writeRequestAndReceipt(f, { id: "exp-pass-2", adapter: "dsh", family: "deepseek", verdict: "PASS" });
    stateModule.reconcileAuditReceipts(f.state, f.policy, f.snap, {
      receiptDir: f.receipts,
      home: f.home,
    });
    assert.equal(f.state.auditReceipts.length, 2);
    assert.ok(f.state.auditReceipts.every((r) => Number.isFinite(Date.parse(r.expires_at))));
    assert.equal(
      stateModule.getEffectiveAuditView(f.state, f.policy, f.snap, 10).satisfied,
      true
    );

    for (const receipt of f.state.auditReceipts) {
      receipt.expires_at = new Date(Date.now() - 1_000).toISOString();
    }
    assert.equal(
      stateModule.getEffectiveAuditView(f.state, f.policy, f.snap, 10).satisfied,
      false
    );
  } finally {
    cleanup(f);
  }
});

test("re-reading the same REJECT receipt does not extend its veto expiry", () => {
  const f = fixture();
  f.state = stateModule.defaultState();
  f.state.lastMutationStep = 10;
  try {
    writeRequestAndReceipt(f, { id: "veto-stable", adapter: "codex", family: "openai", verdict: "REJECT" });
    stateModule.reconcileAuditReceipts(f.state, f.policy, f.snap, {
      receiptDir: f.receipts,
      home: f.home,
    });
    assert.equal(f.state.auditVetoes.length, 1);
    const pinnedExpiry = "2030-01-01T00:00:00.000Z";
    f.state.auditVetoes[0].expires_at = pinnedExpiry;

    stateModule.reconcileAuditReceipts(f.state, f.policy, f.snap, {
      receiptDir: f.receipts,
      home: f.home,
    });
    assert.equal(f.state.auditVetoes.length, 1);
    assert.equal(
      f.state.auditVetoes[0].expires_at,
      pinnedExpiry,
      "re-reading the same rejection must not recompute its TTL"
    );
  } finally {
    cleanup(f);
  }
});

test("a later PASS in the same reconciliation batch supersedes an earlier REJECT", () => {
  const f = fixture();
  f.state = stateModule.defaultState();
  f.state.lastMutationStep = 10;
  f.state.lastProMutationStep = 10;
  try {
    const now = Date.now();
    const entries = [
      { id: "batch-reject", adapter: "minimax", family: "minimax", verdict: "REJECT", at: now + 1_000, requestedAt: now - 1_000 },
      { id: "batch-pass-openai", adapter: "codex", family: "openai", verdict: "PASS", at: now + 2_000, requestedAt: now + 1_500 },
      { id: "batch-pass-deepseek", adapter: "dsh", family: "deepseek", verdict: "PASS", at: now + 3_000, requestedAt: now + 2_500 },
    ];
    for (const entry of entries) {
      stateModule.persistAuditRequest(f.state, {
        audit_id: entry.id,
        workspace_id: f.snap.root,
        evidence_digest: f.snap.rev,
        tier: "standard",
        adapter: entry.adapter,
        family: entry.family,
        receiptDir: f.receipts,
      });
      const pendingRequest = f.state.pendingAuditRequests.find((request) => request.audit_id === entry.id);
      assert.ok(pendingRequest, "request must be persisted before the receipt");
      pendingRequest.requested_at = new Date(entry.requestedAt).toISOString();
      stateModule.writeAtomicAuditReceipt(
        {
          audit_id: entry.id,
          workspace_id: f.snap.root,
          evidence_digest: f.snap.rev,
          tier: "standard",
          adapter: entry.adapter,
          family: entry.family,
          verdict: entry.verdict,
          finished_at: new Date(entry.at).toISOString(),
        },
        { receiptDir: f.receipts, home: f.home }
      );
    }
    stateModule.reconcileAuditReceipts(f.state, f.policy, f.snap, {
      receiptDir: f.receipts,
      home: f.home,
    });
    assert.equal(f.state.auditReceipts.length, 2);
    assert.deepEqual(
      f.state.auditReceipts.map((r) => r.audit_id).sort(),
      ["batch-pass-deepseek", "batch-pass-openai"]
    );
    assert.equal(
      stateModule.getEffectiveAuditView(f.state, f.policy, f.snap, 10).satisfied,
      true
    );
  } finally {
    cleanup(f);
  }
});

test("pruning preserves a fresh standard PASS alongside a frontier PASS from the same family", () => {
  const f = fixture();
  f.state = stateModule.defaultState();
  f.state.lastMutationStep = 10;
  f.state.lastProMutationStep = 10;
  try {
    const now = Date.now();
    const entries = [
      { id: "tier-frontier", adapter: "codex", family: "openai", verdict: "PASS", tier: "frontier", at: now + 1_000 },
      { id: "tier-standard", adapter: "codex", family: "openai", verdict: "PASS", tier: "standard", at: now + 2_000 },
      { id: "tier-dsh", adapter: "dsh", family: "deepseek", verdict: "PASS", tier: "standard", at: now + 3_000 },
    ];
    for (const entry of entries) {
      stateModule.persistAuditRequest(f.state, {
        audit_id: entry.id,
        workspace_id: f.snap.root,
        evidence_digest: f.snap.rev,
        tier: entry.tier,
        adapter: entry.adapter,
        family: entry.family,
        receiptDir: f.receipts,
      });
      stateModule.writeAtomicAuditReceipt(
        {
          audit_id: entry.id,
          workspace_id: f.snap.root,
          evidence_digest: f.snap.rev,
          tier: entry.tier,
          adapter: entry.adapter,
          family: entry.family,
          verdict: entry.verdict,
          finished_at: new Date(entry.at).toISOString(),
        },
        { receiptDir: f.receipts, home: f.home }
      );
    }
    stateModule.reconcileAuditReceipts(f.state, f.policy, f.snap, {
      receiptDir: f.receipts,
      home: f.home,
    });
    assert.equal(f.state.auditReceipts.length, 3);
    assert.ok(f.state.auditReceipts.some((r) => r.audit_id === "tier-standard"));
    assert.equal(
      stateModule.getEffectiveAuditView(f.state, f.policy, f.snap, 10).satisfied,
      true
    );
  } finally {
    cleanup(f);
  }
});

test("expired byProvider votes do not satisfy quorum", () => {
  const f = fixture();
  try {
    const state = stateModule.defaultState();
    const past = new Date(Date.now() - 1_000).toISOString();
    state.byProvider.codex = {
      ...state.byProvider.codex,
      lastProAuditRoot: f.snap.root,
      lastProAuditRevision: f.snap.rev,
      family: "openai",
      lastProStep: 11,
      lastProExpiresAt: past,
    };
    state.byProvider.dsh = {
      ...state.byProvider.dsh,
      lastProAuditRoot: f.snap.root,
      lastProAuditRevision: f.snap.rev,
      family: "deepseek",
      lastProStep: 12,
      lastProExpiresAt: past,
    };
    assert.equal(
      stateModule.getEffectiveAuditView(state, f.policy, f.snap, 10).satisfied,
      false
    );
  } finally {
    cleanup(f);
  }
});

test("a request for another revision stays pending and its veto is preserved", () => {
  const f = fixture();
  f.policy = {
    ...f.policy,
    verifiers: ["codex", "dsh", "mistral-vibe"],
    families: { ...f.policy.families, "mistral-vibe": "mistral" },
  };
  f.state = stateModule.defaultState();
  f.state.lastMutationStep = 10;
  f.state.lastProMutationStep = 10;
  const snapA = f.snap;
  fs.writeFileSync(path.join(f.workspace, "app.mjs"), "export const value = 2;\n");
  const snapB = auditSnapshot(f.workspace);
  try {
    const now = Date.now();
    const entries = [
      { id: "other-pass-openai", adapter: "codex", family: "openai", verdict: "PASS", at: now + 1_000 },
      { id: "other-pass-deepseek", adapter: "dsh", family: "deepseek", verdict: "PASS", at: now + 2_000 },
      { id: "other-reject", adapter: "mistral-vibe", family: "mistral", verdict: "REJECT", at: now + 3_000 },
    ];
    for (const entry of entries) {
      stateModule.persistAuditRequest(f.state, {
        audit_id: entry.id,
        workspace_id: snapA.root,
        evidence_digest: snapA.rev,
        tier: "standard",
        adapter: entry.adapter,
        family: entry.family,
        receiptDir: f.receipts,
      });
      stateModule.writeAtomicAuditReceipt(
        {
          audit_id: entry.id,
          workspace_id: snapA.root,
          evidence_digest: snapA.rev,
          tier: "standard",
          adapter: entry.adapter,
          family: entry.family,
          verdict: entry.verdict,
          finished_at: new Date(entry.at).toISOString(),
        },
        { receiptDir: f.receipts, home: f.home }
      );
    }
    stateModule.reconcileAuditReceipts(f.state, f.policy, snapB, {
      receiptDir: f.receipts,
      home: f.home,
    });
    assert.equal(f.state.pendingAuditRequests.length, 2);
    assert.equal(f.state.auditVetoes.length, 1);
    assert.equal(f.state.auditVetoes[0].audit_id, "other-reject");

    stateModule.reconcileAuditReceipts(f.state, f.policy, snapA, {
      receiptDir: f.receipts,
      home: f.home,
    });
    assert.equal(f.state.auditVetoes.length, 1);
    assert.equal(f.state.auditVetoes[0].audit_id, "other-reject");
  } finally {
    cleanup(f);
  }
});

test("reconciling a superseded receipt veto preserves the newer synchronous PASS receipt", () => {
  const f = fixture();
  f.state = stateModule.defaultState();
  f.state.lastMutationStep = 5;
  f.state.lastProMutationStep = 5;
  const snap = f.snap;
  const vetoAt = new Date(Date.now() - 30_000);
  const passAt = new Date(Date.now() - 10_000);
  try {
    stateModule.persistAuditRequest(f.state, {
      audit_id: "veto-v1",
      workspace_id: snap.root,
      evidence_digest: snap.rev,
      tier: "standard",
      adapter: "codex",
      family: "openai",
      receiptDir: f.receipts,
    });
    f.state.pendingAuditRequests[0].requested_at = new Date(Date.now() - 60_000).toISOString();
    stateModule.writeAtomicAuditReceipt(
      {
        audit_id: "veto-v1",
        workspace_id: snap.root,
        evidence_digest: snap.rev,
        tier: "standard",
        adapter: "codex",
        family: "openai",
        verdict: "REJECT",
        finished_at: vetoAt.toISOString(),
      },
      { receiptDir: f.receipts, home: f.home }
    );
    stateModule.reconcileAuditReceipts(f.state, f.policy, snap, {
      receiptDir: f.receipts,
      home: f.home,
    });
    assert.equal(f.state.auditVetoes.length, 1);
    assert.equal(f.state.auditVetoes[0].step_idx, undefined);

    // Synchronous brain audit PASS: no requested_at/started_at in the envelope, finished after veto.
    stateModule.applyAuditOutcome(
      f.state,
      f.policy,
      { provider: "codex", tier: "pro", isBrainAudit: true },
      {
        provided: true,
        text: JSON.stringify({
          auditor: "codex",
          family: "openai",
          tier: "frontier",
          status: "ok",
          verdict: "PASS",
          root: snap.root,
          revision: snap.rev,
          audit: "ok",
        }),
      },
      { hasError: false, stepIdx: 6, snap, finishedAt: passAt.toISOString() }
    );
    assert.equal(f.state.auditVetoes[0].superseded, true);
    const synthetic = f.state.auditReceipts.find((r) => r.audit_id.startsWith("vote-codex-"));
    assert.ok(synthetic, "synthetic PASS receipt must exist");
    assert.ok(synthetic.requested_at, "synthetic receipt must carry an effective request timestamp");

    // commit-guard/stop-guard reconciliation re-reads the veto receipt from disk.
    stateModule.reconcileAuditReceipts(f.state, f.policy, snap, {
      receiptDir: f.receipts,
      home: f.home,
    });
    assert.equal(f.state.auditVetoes.length, 1);
    assert.equal(f.state.auditVetoes[0].superseded, true, "veto must stay superseded");
    assert.ok(
      f.state.auditReceipts.some((r) => r.audit_id === synthetic.audit_id),
      "newer PASS receipt must survive reconciliation"
    );
    assert.equal(f.state.byProvider.codex.lastProStep, 6, "newer transcript vote step must survive");
  } finally {
    cleanup(f);
  }
});
