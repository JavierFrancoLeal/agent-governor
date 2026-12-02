# Governance & Strategic Guardrails

`Agent Governor` is built and stewarded by **Javier Franco Leal** (**Trasunto inc.**, Quebec, Canada). Its architecture applies **Adversarial Procedural Law** (*no party may judge its own cause*) and **James Watt's Centrifugal Governor** (*stochastic combustion requires a deterministic containment chamber*) to autonomous AI coding agents.

To ensure sustainable open-source stewardship, community trust, and crisp commercial boundaries, this repository is governed by **five permanent, mechanically tested guardrails**:

---

## Guardrail 1 — Permanent `Apache-2.0` Core, No-Rug-Pull Pledge & Trademark Clarity

* **Written No-Rug-Pull Pledge:** Every version of the local `Agent Governor` CLI, MCP server, portable hook adapters, deterministic engines, and `127.0.0.1` Cockpit released in this repository is licensed under **`Apache-2.0`** permanently. Trasunto inc. pledges **never** to relicense the local developer core to a source-available trap (`BSL` / `SSPL`).
* **Equal Contributor Footing (`DCO`, No CLA):** External contributors certify commits via `Signed-off-by:` (`DCO 1.1`) under `Apache-2.0` rather than signing away asymmetric relicensing rights.
* **Trademark Boundary (`Apache-2.0` Section 6):** `Trasunto`, `Fanal`, `Fanal Studio`, `Hub Fiduciaire`, and `Pont LSQ` are trademarks of **Trasunto inc.** Forks are free under `Apache-2.0` to modify and redistribute the code, provided they remove Trasunto trademarks when distributing modified binaries or services.

---

## Guardrail 2 — `100% Local-First` (`127.0.0.1`) & Zero Telemetry

* **Zero Phone-Home:** `Agent Governor` sends **zero bytes** of telemetry, analytics, source code, prompts, or repository metadata to Trasunto or any external server.
* **Mechanically Enforced Loopback Socket:** `createCockpitServer()` physically rejects `0.0.0.0` and non-loopback network addresses (`NON_LOOPBACK_FORBIDDEN`), binds strictly to `127.0.0.1` / `::1`, blocks DNS rebinding via `Host` validation, and serves a strict Content Security Policy (`default-src 'self'; connect-src 'self'`).

---

## Guardrail 3 — Crisp Separation Between Open *Build Harness* and Commercial *Business Runtime*

* **Open-Source Build Harness (This Repository):** Deterministic software-engineering gates for developers writing and verifying code inside **Claude Code, OpenAI Codex CLI, Google Antigravity, Gemini CLI, Cursor, and Git**.
* **Proprietary Business Runtimes (Not Included Here):** Turnkey fiduciary applications, regulated Quebec accounting/tax engines (`TPS/TVQ`), *Law 25* privacy workflows, **Fanal**, **Fanal Studio**, **Hub Fiduciaire**, and **Pont LSQ** remain 100% proprietary products of **Trasunto inc.** An automated test in `test/agent-governor.test.mjs` continuously verifies zero proprietary vertical runtime leakage into `src/`.

---

## Guardrail 4 — Monetize Organizations, Never Individual Developer Gates

* **Solo & Team Local Gates Are Free Forever:** There are no login walls, nag screens, API keys, or artificial rate limits on any local gate (`init`, `check`, `red-first`, `red-to-green`, `source-pin`, `browser-click`, `contrast`, `mcp`, `cockpit`).
* **Standard Verdict Envelope (`schemas/verdict-envelope.v1.json`):** Local checks emit standard SHA-256-signed JSONL envelopes (`.agent-governor/verdicts.jsonl`). Organizations requiring centralized multi-repository policy distribution, immutable compliance retention (`SOC 2`, `ISO 27001`, Quebec `Law 25`), and `SSO/RBAC` may adopt commercial enterprise control-plane tooling without any restriction on local open-source usage.

---

## Guardrail 5 — Stable Protocols Only & Bounded Maintainer Support

* **Zero Editor Forking:** `Agent Governor` will never ship a forked IDE or bind to fragile undocumented editor UI internals. It integrates exclusively through four durable standards:
  1. POSIX **Git hooks** (`.githooks/pre-commit`),
  2. Declarative **`hooks.json`** (`Claude Code`, `OpenAI Codex CLI`, `Gemini CLI`),
  3. **Model Context Protocol (`MCP stdio`)** (`Cursor`, `Claude Code`, `Antigravity`, `Windsurf`),
  4. **Google Antigravity `plugin.json`**.
* **Community Adapter Policy:** The zero-dependency deterministic core (`Node.js >= 18.0.0`) is actively maintained with automated regression gates; adapters for experimental third-party agent hosts are accepted and maintained via community pull requests with reproducible tests.
