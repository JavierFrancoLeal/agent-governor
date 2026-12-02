# Contributing to Agent Governor

Thank you for helping harden deterministic guardrails for autonomous coding agents! Every edge case you report and every Stratum-0 rule you contribute reduces hallucinated tests, silent security regressions, and wasted LLM tokens across the ecosystem.

---

## 1. Developer Certificate of Origin (DCO 1.1 — Zero CLA)

We **never** ask contributors to sign an asymmetric Copyright License Agreement (CLA). Every contribution remains under the permanent **`Apache-2.0`** license (including its explicit Section 3 Patent Grant).

Instead, every commit must carry a **Developer Certificate of Origin (`DCO 1.1`)** sign-off line (`git commit -s`):

```text
Signed-off-by: Your Name <your.email@example.com>
```

By adding `Signed-off-by:`, you certify under [DCO 1.1](https://developercertificate.org/) that you authored the contribution (or have the legal right to submit it under `Apache-2.0`).

---

## 2. How to Submit Edge Cases & Deterministic Rules

1. **Stage-0 Red-First Proof (Mandatory for Code Changes):**
   Write a failing test in `test/` *before* editing `src/`, and verify non-vacuity at `0` LLM tokens:
   ```bash
   node ./src/cli.mjs red-first \
     --repo . \
     --base HEAD \
     --oracle test/agent-governor.test.mjs \
     --cmd "node --test test/agent-governor.test.mjs"
   ```
2. **Zero External Dependencies:**
   `package.json` must keep zero `dependencies` and zero `devDependencies` (`Node.js >= 18.0.0` standard library only).
3. **Zero Network / Telemetry in Core Gates:**
   Deterministic gates and the `127.0.0.1` Cockpit must never phone home, load external CDNs, or bind to non-loopback interfaces.
4. **Run Self-Dogfooding Before Opening a PR:**
   ```bash
   npm test
   npm run check
   npm run verify-provenance
   ```
