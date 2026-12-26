# Agent Install & Onboarding Guide (`@franco/agent-governor`)

> Portable, executable instructions for **any AI coding agent** (Codex, DSH, MiniMax, Mistral Vibe, Kimi, Antigravity) or the **Trasunto** App / Metaharness to wire, verify, and operate multi-brain governance in under 60 seconds.

## Step 1 — Wire the Repository (Idempotent, Zero Dependencies)

```bash
npx --yes github:JavierFrancoLeal/agent-governor init --repo .
```

## Step 2 — Run Live Preflight (`0` LLM Tokens)

Always inspect live host state instead of pasting old chat transcripts:

```bash
# Machine-readable JSON (for Trasunto Cockpit / Metaharness UI)
agent-governor brain doctor --repo .

# Compact live onboarding prompt (for any LLM session)
agent-governor brain doctor --repo . --prompt
```

Stop and resolve any `BLOCKED` check before editing production code:
- **`minimax-ptc-conflict`**: set `beta.ptc: false` in `$HOME/.minimax/config.yaml` or run `mcode --no-ptc`.
- **`minimax-internal-cwd`**: open the real repository directory as project in MiniMax Desktop (not `$HOME/.minimax/sessions/.../workspace`).
- **`executor-unavailable` / `quorum-insufficient`**: check logins/quotas via `agent-governor brain health` or switch executor in Step 3.
- **`writer-lock-orphaned`**: ask the human to confirm no writers are running, then run `agent-governor brain recover <token> --writers-stopped`.

## Step 3 — Select Active Primary Orchestrator (Human Sovereignty)

Switch executors cleanly when credits run out or preferences change (validates availability, PTC safety, and cross-family quorum **before** writing `policy.json`):

```bash
agent-governor brain use-executor <minimax|codex|dsh|antigravity>
```

## Step 4 — Read the Neutral Contract

Read [docs/HARNESS_CONTRACT.md](./docs/HARNESS_CONTRACT.md) (under 900 tokens, zero mutable state) for per-harness flags, Round Cap (`<= 2`), and `writer.lock` rules.

## Step 5 — Execute Governed Work Loop

1. Run **Stage-0 Red-First** tests before editing production logic.
2. Run Stratum-0 checks: `agent-governor check --repo .` and `node tools/sync-engines.mjs --check` (when present).
3. Request clean-room read-only audits from **at least 2 independent families** different from the active executor (`agent-governor brain audit --auditor <adapter>`).
4. **Round Cap <= 2:** if Round 2 returns `REJECT`, stop editing and present 3 concrete options (waive / narrow / switch-or-arbitrate) to the human.
5. Hand off cleanly across credit limits using `agent-governor brain doctor --prompt` in the next harness.

## Integrating with Trasunto App / Metaharness

- Call `agent-governor brain doctor --repo <path>` to populate role badges, quota/circuit indicators, conflict banners, and orphaned-lock recovery actions.
- Call `agent-governor brain use-executor <id>` from the UX-A role picker to rotate executors safely without editing JSON by hand.
- Use `src/brain/adapters.mjs` (`ADAPTER_CAPABILITIES` / `getAdapterContract`) as the single capability matrix.
