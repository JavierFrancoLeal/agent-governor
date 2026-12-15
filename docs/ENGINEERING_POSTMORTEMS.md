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

## Open Symptoms Radar
<!-- Record unresolved 1x anomalies here with status: open -->

- **CASE-005** `[governed-browser]` · `2026-12-15` · `status: open`
  - **Symptom:** `governed-browser` click-gate classifier (`src/engines/governed-browser.mjs`) marks non-committing preview controls such as `--selector "#preview" --label "Preview payment"` as `RED` (`BRAKED`), identical to irreversible `--label "Pay" --submit`.
  - **Planned Action (Priority 2 Reminder):** Calibrate the `RED` verb classifier to distinguish read-only/preview labels (`Preview`, `View`, `Inspect`, `Review`) from irreversible committing actions (`Pay`, `Send`, `Submit`, `Delete`, `Authorize`) before wiring a lightweight `PreToolUse` hook for browser/MCP click actions (never on generic `fill` calls).
