---
name: agent-governor
description: Run the unified Stratum-0 deterministic Agent Governor suite (Red-First non-vacuous oracle gate, Dual-Brain cross-audit check, Casebook Tier-0 ceiling, Forensic blast-radius cages, Browser commit-click brake, WCAG contrast math, and 127.0.0.1 local telemetry HUD) at zero LLM tokens.
---

# Agent Governor (`@franco/agent-governor`)

Use `agent-governor` as the single deterministic containment chamber around autonomous coding agents across **Google Antigravity, MiniMax, OpenAI Codex CLI, DeepSeek Harness (DSH), Mistral Vibe, Kimi, Claude Code, Cursor, and Trasunto Metaharness**.

See [`docs/HARNESS_CONTRACT.md`](../../docs/HARNESS_CONTRACT.md) for per-harness runtime gotchas and [`AGENT_INSTALL.md`](../../AGENT_INSTALL.md) for step-by-step agent onboarding.

## Core Commands (Zero Dependencies · Zero LLM Tokens)

1. **Initialize Portable Host Adapters & Git Pre-Commit Hook:**
   ```bash
   npx --yes github:JavierFrancoLeal/agent-governor init --repo .
   ```
2. **Run Live Multi-Harness Preflight & Onboarding Prompt (`< 100ms`, `0` tokens):**
   ```bash
   agent-governor brain doctor --repo .          # JSON for Trasunto / UI
   agent-governor brain doctor --repo . --prompt # Live prompt for any LLM
   ```
3. **Switch Primary Orchestrator Safely (Fail-Closed Quorum Check):**
   ```bash
   agent-governor brain use-executor <minimax|codex|dsh|antigravity>
   ```
4. **Run Unified Stratum-0 Repository Sweep (`< 100ms`, `0` tokens):**
   ```bash
   npx --yes github:JavierFrancoLeal/agent-governor check --repo . --persist
   ```
   Verifies:
   - `casebook`: hard `BLOCK` if `AGENTS.md > 900` tokens or `docs/ENGINEERING_POSTMORTEMS.md` has unindexed/malformed `CASE-NNN` entries.
   - `forensic-contracts`: enforces `@blast-radius` cages (`pure`, `zero-network`, `no-fs`, `no-shell`) and blocks `eval()`, `new Function()`, and `execSync()`.
   - `governed-browser`: verifies SHA-256 `audit.jsonl` integrity when present.
   - `contrast-guard`: verifies WCAG 2.1 + perceptual CIELAB Delta-E palettes.
   - `autonomy-ladder`: blocks Grade `D` supervision regressions.
5. **Stage-0 Red-First Non-Vacuous Test Proof (Before Writing Production Code):**
   ```bash
   npx --yes github:JavierFrancoLeal/agent-governor red-first \
     --repo . \
     --base HEAD \
     --oracle <testRelPath> \
     --cmd "<testRunnerCmd>" \
     --symbol <targetFunction>
   ```
6. **Verify Literal Source Quote (`sourcePin`):**
   ```bash
   npx --yes github:JavierFrancoLeal/agent-governor source-pin --file <docPath> --quote "<exact text>"
   ```
7. **Launch `127.0.0.1` Local-Only Telemetry Cockpit (Zero Phone-Home):**
   ```bash
   npx --yes github:JavierFrancoLeal/agent-governor cockpit --repo . --port 4787
   ```
