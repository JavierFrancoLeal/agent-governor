---
tags:
  - casebook-gate
  - tier0-budget
  - contrast-node18
  - loopback-guard
  - mcp-confinement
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

## Open Symptoms Radar
<!-- Record unresolved 1x anomalies here with status: open -->
