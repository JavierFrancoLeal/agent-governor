# Agent Governor (`@franco/agent-governor`)

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-success.svg)](./package.json)
[![Local-First](https://img.shields.io/badge/Telemetry-0%20%28127.0.0.1%20Only%29-0f172a.svg)](./GOVERNANCE_AND_GUARDRAILS.md)

**Watt's Deterministic Governor & Multi-Brain Coordinator for AI Coding Agents — field-verified daily on Google Antigravity (Gemini), OpenAI Codex CLI, DeepSeek Harness (DSH), Mistral Vibe (`$0` CLI), and Z.ai GLM 5.3 hosted through Vibe, with experimental adapter scaffolds for other MCP/hook hosts.**
*By [Javier Franco Leal](https://github.com/JavierFrancoLeal) (**Trasunto**) · `v1.1.1` · Zero External Dependencies (`Node.js >= 18`) · Permanent `Apache-2.0`*

---

## Why This Exists: From Open Wildfire to Governed Engine

James Watt did not invent steam; he invented the **centrifugal flyball governor** and closed cylinder that kept stochastic thermal pressure from blowing up the factory. Likewise, **Adversarial Procedural Law** learned centuries ago that *no actor may serve as prosecutor, witness, and judge in its own cause*.

In 2026, developers do not need *another* forked IDE or chat wrapper. They need a **10-second deterministic governor** that snaps directly onto the coding agent they already use and blocks the four daily failure modes of autonomous "vibe coding" at **`0` LLM tokens**:

1. **Vacuous Green Tests:** AI writes tests that pass (`exit 0`) without testing the target symbol -> blocked by **Stage-0 Red-First Oracle Gate**.
2. **Self-Stamped Bugs:** The same model family that wrote a flaw reviews its own diff and says *"LGTM"* -> blocked by **Dual-Brain `Proposer != Verifier` Guard**.
3. **Context Bloat & Amnesia:** `CLAUDE.md` / `AGENTS.md` balloons past 10,000 tokens until instructions rot -> blocked by **Casebook Hard `900`-Token Ceiling & Downward Compilation**.
4. **Silent Cage Breaches:** A pure helper function secretly calls `fetch()`, `eval()`, or clicks **Pay / Delete** in a browser -> blocked by **Forensic `@blast-radius` Cages & Browser Commit-Click Brake**.

---

## 10-Second Quick Start (Zero `npm` Registry Lock-In · Zero Dependencies)

### 1. Wire Your Repository in One Command
```bash
npx --yes github:JavierFrancoLeal/agent-governor init --repo .
```
Idempotently scaffolds (never overwriting existing files unless `--force` is passed):
- `.githooks/pre-commit` (POSIX Stratum-0 pre-commit gate)
- `.agent-governor/adapters/claude-code.hooks.json` & `claude-cowork.mcp.json` (Claude Code + Claude Cowork / Desktop)
- `.agent-governor/adapters/codex.hooks.json` & `codex.config.toml` (OpenAI Codex CLI)
- `.agent-governor/adapters/dsh.mcp.json` (DeepSeek Harness)
- `.agent-governor/adapters/antigravity.mcp.json` (plus native root `plugin.json` for Google Antigravity)
- `.agent-governor/adapters/gemini-cli.hooks.json` (Gemini CLI)
- `.agent-governor/adapters/cursor.mcp.json`, `windsurf.mcp.json`, `vscode-copilot.mcp.json`, and `cline-roo.mcp.json`

### 2. Run the Unified Stratum-0 Deterministic Sweep (`< 100ms`, `0` LLM Tokens)
```bash
npx --yes github:JavierFrancoLeal/agent-governor check --repo . --persist
```

### 3. Prove Stage-0 Non-Vacuity Before Editing Production Code
```bash
npx --yes github:JavierFrancoLeal/agent-governor red-first \
  --repo . \
  --base HEAD \
  --oracle test/my-feature.test.mjs \
  --cmd "node --test test/my-feature.test.mjs" \
  --symbol myTargetFunction
```

### 4. Coordinate Multiple Independent Brains & Enforce Token Budgets (`brain`)
```bash
# Check active cross-family status, worktree lock, and provider health
npx --yes github:JavierFrancoLeal/agent-governor brain status

# Enforce Stratum-0 Backpack Budget Gate (plugin rule bytes, MCP count, transcript hygiene)
npx --yes github:JavierFrancoLeal/agent-governor brain budget

# Run a clean-room cross-family silo audit against the current repo diff
npx --yes github:JavierFrancoLeal/agent-governor brain audit
```

### 5. Open the Optional `127.0.0.1` Local Telemetry Cockpit (Zero Phone-Home)
```bash
npx --yes github:JavierFrancoLeal/agent-governor cockpit --repo . --port 4787
```
Strictly bound to `127.0.0.1` (`NON_LOOPBACK_FORBIDDEN` on `0.0.0.0` or LAN IPs) with a locked-down `Content-Security-Policy` and zero external URLs.

---

## Support Matrix (Field-Verified Only)

We separate platforms we run in daily production from adapter scaffolds that only pass schema/unit tests:

| Environment / Adapter | Verification Tier | Notes |
| :--- | :--- | :--- |
| **Google Antigravity (Gemini)** | **Battle-Tested in Daily Production** | Native `plugin.json`, `hooks.json`, `MCP stdio`, and `brain budget` / session hygiene hooks. |
| **OpenAI Codex CLI** | **Battle-Tested in Daily Production** | Headless read-only `codex exec` cross-family audits, `MCP stdio`, and dynamic capability tiers. |
| **DeepSeek Harness (DSH)** | **Battle-Tested in Daily Production** | `dsh --profile headless --permission-mode read-only`, `MCP stdio`, failover & arbiter workflows. |
| **Mistral Vibe (`vibe` CLI)** | **Battle-Tested in Daily Production** | Zero-cost (`$0`) read-only sovereign verifier (`--approval-policy ask --enabled-tools read_file`) for 2-family quorum alongside Codex/DSH. |
| **Z.ai GLM 5.3 (`glm-vibe`, Vibe CLI)** | **Added / Verified Live** | Same Vibe driver, pinned `zai-glm-5-3` (reflex `zai-glm-5-3-flash`), read-only auditor, family `zai` independent from Mistral for quorum. Shares the Mistral-hosted Vibe quota. |
| **Node.js `>= 18` CLI & POSIX Git Hooks** | **Battle-Tested in Daily Production** | Zero external dependencies; verified on macOS and GitHub Actions CI. |
| **Claude Code / Cowork, Gemini CLI, Cursor, Windsurf, VS Code Copilot, Cline / Roo, Ember (OpenRouter)** | **Experimental / Untested in Live Production** | Adapter scaffolds and schemas are generated and unit-tested, but the maintainer does not run these hosts daily. Community field reports and PRs are welcome. |

---

## Field Evidence (Real Bugs Caught & Measured Savings)

All numbers below come from reproducible local commands, unit tests, and [`docs/ENGINEERING_POSTMORTEMS.md`](./docs/ENGINEERING_POSTMORTEMS.md) — zero synthetic benchmarks:

| Date / Precedent | What Failed in Practice | Deterministic Fix & Measured Outcome | Reproducible Command |
| :--- | :--- | :--- | :--- |
| **2026-12-13** (`brain budget`) | Newly enabled vendor plugins silently bloated always-loaded Antigravity rules to `16,135` bytes (approx. `4,034` tok/turn). | `src/brain/budget.mjs` enforces a `3,000`-byte total / `1,500`-byte per-plugin ceiling at `0` LLM tokens; disabling 2 unused packs cut always-loaded rules to `2,108` bytes (**87% reduction**). | `node src/cli.mjs brain budget` |
| **`CASE-001`** (`2026-12-01`) | Legacy `verify-casebook.mjs` exited `0` when `docs/ENGINEERING_POSTMORTEMS.md` was absent, letting bloated `AGENTS.md > 900` tok files pass CI. | `evaluateCasebook()` now returns hard `BLOCK` whenever Tier-0 exceeds `900` tokens regardless of postmortem presence. | `npm test` (`Casebook Hard Gate`) |
| **`CASE-003`** (`2026-12-01`) | Cross-family adversarial review caught 3 security boundary leaks before release: `server.listen({ port })` wildcard bind bypass, un-confined MCP `source_pin` realpath traversal, and arbitrary shell strings in MCP `red-first`. | Locked `safeHost` across all `listen` overloads, enforced `fs.realpathSync` workspace confinement, and restricted MCP `red-first` to `node --test <safeRelPath>`. | `npm test` (`Guardrail #2` & `Stdio MCP Server`) |
| **`CASE-004`** (`2026-12-06`) | Editing a vendored engine without refreshing `UPSTREAM_MANIFEST.json` passed local tests but broke CI on SHA-256 mismatch. | Compiled `tools/sync-engines.mjs --check` directly into `npm test` (`8/8` engines SHA-256 pinned). | `node tools/sync-engines.mjs --check` |
| **Multi-Brain v3** (`2026-12-13`) | Per-plugin lockfiles allowed split-brain write interpretations across apps when switching from one agent host to another. | Unified single atomic `.git/brain-coordinator/writer.lock` lease, clean-room `silo` capsules, historical cross-family independence tracking, and circuit-breaker failover. | `npm test` |
| **Fase 0 Regulators** (`2026-12-20`) | Rate limits vs. hard quota exhaustion, `writerEpoch` races, recursive auditor loops, and non-pass exit-0 prose created silent governance leaks. | Added unified credit/quota classifier (`refreshAt`), hash-chained chronological task ledger (`src/brain/task-ledger.mjs`), monotonic `writerEpoch`, `BRAIN_AUDITOR_DEPTH` anti-recursion guard, and `mistral-vibe` `$0` verifier (`30/30` tests PASS). | `npm test` |

---

## When to Use This Tool

- **Use `agent-governor`** when you want **all 8 deterministic Stratum-0 gates + the multi-brain coordinator (`agent-governor brain`)** behind one zero-dependency CLI and one stdio MCP server, especially if you work across **Antigravity, Codex, DSH, and Mistral Vibe**.
- **Use [`dual-brain-guard`](https://github.com/JavierFrancoLeal/dual-brain-guard) instead** if you only pair **two models** (`Antigravity + DSH` or `Antigravity + Codex`) and want a smaller, standalone mechanical cross-audit guard without the full multi-engine governor.
- **Use a standalone pillar** (`casebook`, `red-first-gate`, `forensic-contracts`, `governed-browser`) if you only need one isolated gate in a lightweight repository.

---

## Unified Ecosystem Map (13 Repositories -> 1 Coherent Entry Point)

`Agent Governor` unifies the Trasunto open-source verification ecosystem into a single zero-dependency runner, stdio MCP server (`agent-governor mcp`), and Antigravity plugin (`plugin.json`), with SHA-256 provenance pins in [`UPSTREAM_MANIFEST.json`](./UPSTREAM_MANIFEST.json):

| Pillar / Upstream Repository | Deterministic Role Inside `agent-governor` | Stratum & Cost |
| :--- | :--- | :--- |
| **[`red-first-gate`](https://github.com/JavierFrancoLeal/red-first-gate)** | Stage-0 non-vacuous baseline RED proof & differential Red-to-Green gate (`agent-governor red-first`) | Stratum 0 (`0` tok) |
| **[`dual-brain-guard`](https://github.com/JavierFrancoLeal/dual-brain-guard)** | Mechanical `Proposer != Verifier` commit/push/stop guard (`agent_governor_dual_brain_gate`) | Stratum 0 state + Cross-Model Audit |
| **[`casebook`](https://github.com/JavierFrancoLeal/casebook)** | Hard `900`-token Tier-0 ceiling (`AGENTS.md`), `CASE-NNN` deduplication & `2x`->test / `5x`->1 compaction | Stratum 0 (`0` tok) |
| **[`forensic-contracts`](https://github.com/JavierFrancoLeal/forensic-contracts)** | 5-line `@forensic-contract` linter, `@blast-radius` cage enforcer & literal `sourcePin` quote verifier | Stratum 0 (`0` tok) |
| **[`governed-browser`](https://github.com/JavierFrancoLeal/governed-browser)** | Constitutional `RED` commit-click brake (`Send`/`Pay`/`Delete`/`Submit`) & SHA-256 `audit.jsonl` verifier | Stratum 0 (`0` tok) |
| **[`contrast-guard`](https://github.com/JavierFrancoLeal/contrast-guard)** | Pure WCAG 2.1 luminance + perceptual CIELAB Delta-E anti-camouflage math (`Node >= 18`) | Stratum 0 (`0` tok) |
| **[`autonomy-ladder`](https://github.com/JavierFrancoLeal/autonomy-ladder)** | Evidence-based `Green/Flag/Yellow/Red` supervision log parser & `A/B/C/D` regression gate | Stratum 0 (`0` tok) |
| **Companion SDLC Judgment Suites** | [`ecosystem-core`](https://github.com/JavierFrancoLeal/ecosystem-core) · [`best-security-governance-architects`](https://github.com/JavierFrancoLeal/best-security-governance-architects) · [`best-verification-eval-engineers`](https://github.com/JavierFrancoLeal/best-verification-eval-engineers) · [`best-ui-ux-designers`](https://github.com/JavierFrancoLeal/best-ui-ux-designers) · [`agent-governance`](https://github.com/JavierFrancoLeal/agent-governance) | Normative Pre-Merge Judgment |

---

## The 5 Iron Guardrails (Why You Can Trust This in Production)

Read the full specification in [**`GOVERNANCE_AND_GUARDRAILS.md`**](./GOVERNANCE_AND_GUARDRAILS.md) — every technical promise below is enforced by automated tests in [`test/agent-governor.test.mjs`](./test/agent-governor.test.mjs):

1. **Permanent `Apache-2.0` + Written No-Rug-Pull Pledge:** Local gates, CLI, MCP server, and `127.0.0.1` Cockpit are `Apache-2.0` forever (`DCO 1.1`, zero asymmetric CLA, zero `BSL` bait-and-switch). All current and future **Trasunto** brands and product marks remain reserved under `Apache-2.0` Section 6 ([`NOTICE`](./NOTICE)).
2. **`100% Local-First` (`127.0.0.1` Only, Zero Telemetry):** Zero phone-home, zero analytics, zero external CDNs. Attempting to bind the Cockpit to `0.0.0.0`, Unix pipes, or raw file descriptors throws `NON_LOOPBACK_FORBIDDEN`.
3. **Clean Build-Harness vs. Business-Runtime Boundary:** Open-source software-engineering gates live here; all proprietary commercial applications and vertical runtimes of the Trasunto portfolio remain strictly separate.
4. **Unlocked Individual Gates Forever:** Zero login walls, zero nagware, and standard SHA-256 JSONL verdict envelopes ([`schemas/verdict-envelope.v1.json`](./schemas/verdict-envelope.v1.json)).
5. **Stable Host Protocols Only:** Connects strictly through POSIX Git hooks, declarative `hooks.json`, `MCP stdio`, and Antigravity `plugin.json` — zero fragile editor forking.

---

## Contributing & Edge-Case Bounties in Prestige

Found an evasive `git` command, a sneaky vacuous test pattern, or a `@blast-radius` bypass? Open an issue or submit a Stage-0 Red-First PR following [**`CONTRIBUTING.md`**](./CONTRIBUTING.md) (`git commit -s`).

## License

Licensed under the **Apache License, Version 2.0** — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
