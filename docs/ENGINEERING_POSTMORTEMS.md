---
tags:
  - casebook-gate
  - tier0-budget
  - contrast-node18
  - loopback-guard
  - mcp-confinement
  - provenance-manifest
  - ci-drift
  - governed-browser
  - symmetric-council
  - brain-relay
  - verifier-quorum
  - governance-hooks
  - fase0-regulators
  - credit-failover
  - cli-test-isolation
---

# Engineering Postmortems (`Agent Governor`)

## Resolved Precedents

- **CASE-001** `[casebook-gate, tier0-budget]` · `2026-12-01` · `status: compiled`
  - **Root Cause:** Legacy `verify-casebook.mjs` treated `AGENTS.md > 900` tokens as a non-blocking warning and exited `0` early whenever `docs/ENGINEERING_POSTMORTEMS.md` was absent, allowing bloated Tier-0 prompt constitutions to pass CI undetected.
  - **Permanent Fix:** Refactored `src/engines/casebook.mjs` (`evaluateCasebook`) into a pure library module that returns `status: "BLOCK"` whenever `AGENTS.md` or `rules/AGENTS.md` exceeds `maxTier0Tokens` (`900` default), independent of whether `docs/ENGINEERING_POSTMORTEMS.md` exists.
  - **Executable Oracle:** `test/agent-governor.test.mjs` (`Casebook Hard Gate`).

- **CASE-002** `[contrast-node18]` · `2026-12-01` · `status: compiled`
  - **Root Cause:** Upstream `contrast-guard/package.json` declared `engines.node >= 22.0.0` solely for its CLI `WebSocket` CDP wrapper and embedded a duplicated stringified browser script (`buildBrowserAuditorScript`) prone to parameter drift.
  - **Permanent Fix:** Extracted the pure WCAG 2.1 + CIELAB Delta-E math engine (`src/engines/contrast-guard.mjs`) compatible with `Node.js >= 18.0.0` and pinned its SHA-256 in `UPSTREAM_MANIFEST.json`.
  - **Executable Oracle:** `test/agent-governor.test.mjs` & `tools/sync-engines.mjs --check`.

- **CASE-003** `[loopback-guard, mcp-confinement]` · `2026-12-01` · `status: compiled`
  - **Root Cause:** Adversarial Dual-Brain review (`DSH Pro`) caught three boundary leaks: (1) `server.listen({ port })` options-object overload lacked default `host: safeHost` injection, permitting wildcard bind; (2) MCP `agent_governor_source_pin` lacked workspace-root realpath confinement; (3) MCP `agent_governor_red_first` accepted arbitrary `oracleCmd` shell strings, and Cockpit CSP used `script-src 'unsafe-inline'` without scan caching.
  - **Permanent Fix:** Forced `safeHost` across all `server.listen` object/numeric overloads in `src/cockpit.mjs`, moved Cockpit JS to `/app.js` under `script-src 'self'` with TTL scan caching, confined all MCP paths via `resolveWorkspaceBoundedPath` (`fs.realpathSync`), and locked MCP `red-first` to `buildSafeMcpOracleCmd` (`node --test <safeRelPath>`).
  - **Executable Oracle:** `test/agent-governor.test.mjs` (`Guardrail #2` & `Stdio MCP Server` security confinement tests).

- **CASE-004** `[provenance-manifest, ci-drift]` · `2026-12-06` · `status: compiled`
  - **Root Cause:** Updating vendored `src/engines/red-first-gate.mjs` directly without re-running `node ./tools/sync-engines.mjs` passed local `npm test` (which did not invoke `--check`), causing GitHub Actions CI (`Verify SHA-256 provenance of all 7 deterministic engines`) to fail with exit `2` on SHA-256 mismatch.
  - **Permanent Fix:** Synced verbatim upstream cores (`red-first-gate.mjs`, `dual-brain-guard.mjs`), regenerated `UPSTREAM_MANIFEST.json` via `tools/sync-engines.mjs`, and compiled `tools/sync-engines.mjs --check` directly into `test/agent-governor.test.mjs` so local `npm test` fails immediately on any manifest drift.
  - **Executable Oracle:** `test/agent-governor.test.mjs` (`Provenance Manifest Gate (CASE-004)`).

- **CASE-006** `[symmetric-council]` · `2026-12-15` · `status: compiled`
  - **Root Cause:** Initial `src/brain/symmetric.mjs` + `src/brain/cli.mjs` (`council --symmetric`) appended unsealed metadata (`ledgerEntry`, `health`) to CLI stdout after computing `envelopeSha256`, read `arbiter.family` instead of `arbiter.spec.effectiveFamily` (allowing missing-family COI bypass), coerced array verdicts (`["APPROVE"]`) via `String()`, hardcoded 3-member majority counts, and appended to `deviations-ledger.jsonl` without seal validation or an atomic write lock.
  - **Permanent Fix:** Emitted the pure sealed envelope directly on CLI stdout, enforced strict schema + SHA-256 verification in `verifySymmetricEnvelope`, validated non-empty `effectiveFamily` for arbiter COI, restricted verdict parsing to `typeof obj.verdict === "string"`, generalized majority sorting to N members, and guarded `appendDeviationsLedger` with `verifySymmetricEnvelope`, `O_EXCL` lockfile, and `arbiterPolicy.escalateToHuman` preservation.
  - **Executable Oracle:** `test/brain-symmetric.test.mjs` (`T1` & `T2`).

- **CASE-007** `[brain-relay, loopback-guard]` · `2026-12-15` · `status: compiled`
  - **Root Cause:** Initial `src/brain/relay.mjs` used default `fetch` redirect following (allowing a 3xx redirect off loopback to exfiltrate `x-antigravity-csrf-token`), echoed raw error bodies without token redaction, and `src/brain/cli.mjs` `parseFlags` ignored `--dry-run=true` syntax.
  - **Permanent Fix:** Enforced `redirect: "manual"` and CSRF redaction (`[REDACTED]`) in `executeRelay`, and added `--key=value` parsing for both boolean and value flags in `src/brain/cli.mjs`.
  - **Executable Oracle:** `test/brain-relay.test.mjs` (`T1` & `T2`).

- **CASE-008** `[verifier-quorum, symmetric-council]` · `2026-12-15` · `status: compiled`
  - The Stop guard used the most recent audit step across all providers. A repeated review by one family could therefore clear a code edit even when the operator required two independent families.
  - The guard now counts distinct active families after the latest code edit. A different family's outage permits one fresh review. Council vetoes invalidate earlier approvals even if another participant fails.
  - The regression tests in `test/brain-coordinator.test.mjs` cover policy persistence and migration. Antigravity's `test-brain-coordinator-hooks.mjs` covers duplicate families, partial councils, vetoes and outages.

- **CASE-009** `[verifier-quorum, symmetric-council]` · `2026-12-15` · `status: compiled`
  - A single recent approval, an outage or a claimed identity in model output could satisfy a gate while another review covered a different worktree or used a reflex model.
  - Both guards now check each adapter's policy family, target root, revision and mutation order. A strict pin adds a required participant. Outages leave the configured minimum unchanged, superseding the exception in CASE-008.
  - The hook suite exercises spoofed attribution, mixed roots, reflex councils and Git operations with one and two qualifying families.

- **CASE-010** `[governance-hooks]` · `2026-12-15` · `status: compiled`
  - The tracker credited a function definition containing an auditor command. The command guard allowed direct hook execution, and quorum evaluation assumed a Google writer.
  - Audit parsing now rejects shell shadowing. The guard restricts direct module references to inspection, and votes exclude the configured writer family.
  - The F1–F3 cases in `test-brain-coordinator-hooks.mjs` cover all three failures and legitimate bare commands.

- **CASE-011** `[fase0-regulators, verifier-quorum, credit-failover]` · `2026-12-20` · `status: compiled`
  - **Root Cause:** Legacy dual-brain scalar `prevProAudit` penalized the mandatory 2nd independent family audit as `overprovisionedProAudits`, raw-string `>` / `.dsh` regexes caused read-only false positives, credit classification diverged from `trasunto-dev-harness`, and no chronological per-task ledger existed.
  - **Permanent Fix:** Updated `brain-coordinator-tracker.mjs` to credit newly required quorum families without overprovisioning penalties, made `isReadOnlyShellCommand` and `commit-guard` quote-aware, unified `RATE_LIMIT` vs `QUOTA_EXHAUSTED` + `refreshAt` + `AUTH_ERROR` precedence in `src/brain/health.mjs`, and added hash-chained `src/brain/task-ledger.mjs` + monotonic `writerEpoch` wired into `src/brain/cli.mjs`.
  - **Executable Oracle:** `test/fase0-regulators.test.mjs` (`30/30` repo tests + `41/41` hook tests + `agent-governor check: PASS`).

- **CASE-012** `[cli-test-isolation, ci-drift]` · `2026-12-24` · `status: compiled`
  - Seven MiniMax tests imported the CLI before choosing a temporary home. Role selection depended on the operator's cached policy and available binaries. A clean environment could produce no verdict, while an installed fallback could start a real assistant.
  - Each of these tests now starts the CLI with the fixture home and a search path limited to Git and local test doubles. It checks which auditor ran. The structured approval test passes the CLI envelope through the tracker and compares the revision to the task ledger.
  - The regression suite lives in `test/minimax-wiring-core.test.mjs`.

- **CASE-013** `[verifier-quorum, credit-failover]` · `2026-12-24` · `status: compiled`
  - An ineligible auditor or an invalid declared tier could inherit the requested provider's authority. Missing evidence could increment the failure counter. A refusal could leave an earlier vote in the decision field.
  - Check scope before assigning failures, separate transport errors from missing evidence and reject invalid declared provenance. Use the same decision record for direct and deferred refusals.
  - Apply the same physical root comparison to scope checks, quorum reads and vetoes. Record malformed fields as telemetry even when an explicit transport failure decides the outcome.
  - The regression cases in `test/minimax-accreditation-envelope.test.mjs` start with a valid vote and check both the decision and the surviving quorum.

- **CASE-014** `[governance-hooks]` · `2026-12-24` · `status: compiled`
  - The MiniMax adapter treated indirect evaluation and access through the global object as ordinary read-only programs when there was no direct tool reference.
  - Refuse executable references to dynamic evaluators, constructor selection and global access before extracting tool operations. Keep ordinary data keys, comments, strings, and regular expression bodies inert.
  - The scanner now distinguishes additive signs before regular expressions from paired update operators followed by division.
  - The paired classifier tests in `test/minimax-dispatch-class.test.mjs` exercise the reported forms and ordinary read-only examples. The classifier covers a restricted subset of JavaScript and cannot provide runtime isolation.

- **CASE-015** `[ci-drift]` · `2026-12-28` · `status: compiled`
  - **Root Cause:** `brain leaderboard` and `brain route` lacked live `probeAllDrivers()` / `buildFallbackOrder()` wiring and `installed: false` filtering, `AUDIT_VERDICT` omitted `meta: { model, tier, effort }`, and Codex model fallback could re-read a drifted catalog after invocation.
  - **Permanent Fix:** Wired `probeAllDrivers()` (including `installed` availability) and `buildFallbackOrder()` into `brain leaderboard` and `brain route`, persisted `meta: { model, tier, effort }` on `AUDIT_VERDICT` with pre-invocation `actualModel`/`actualTier`/`actualEffort` stamping, and added `byModelTier` empirical segmentation in `src/brain/via-negativa.mjs`.
  - **Executable Oracle:** `test/via-negativa-and-lock-backend.test.mjs` (`VN4` CLI schema + `fallbackOrder` + `byModelTier`, and `VN6+LB4+AD1` `installed: false` filtering).

## Open Symptoms Radar
<!-- Record unresolved 1x anomalies here with status: open -->

- **CASE-016** `[ci-drift]` · `2026-12-28` · `status: open`
  - **Symptom:** Mid-task priority detours can overwrite an agent's active in-session step checklist instead of preserving a parent-task stack, causing premature completion signals until a deterministic task-stack gate is implemented.
  - **Planned Action:** Add a lightweight persistent task-stack (`push`/`pop`/`resume`) in `brain commitments` or a PreInvocation reminder gate once recurring.

- **CASE-005** `[governed-browser]` · `2026-12-15` · `status: open`
  - **Symptom:** `governed-browser` click-gate classifier (`src/engines/governed-browser.mjs`) marks non-committing preview controls such as `--selector "#preview" --label "Preview payment"` as `RED` (`BRAKED`), identical to irreversible `--label "Pay" --submit`.
  - **Planned Action (Priority 2 Reminder):** Calibrate the `RED` verb classifier to distinguish read-only/preview labels (`Preview`, `View`, `Inspect`, `Review`) from irreversible committing actions (`Pay`, `Send`, `Submit`, `Delete`, `Authorize`) before wiring a lightweight `PreToolUse` hook for browser/MCP click actions (never on generic `fill` calls).
