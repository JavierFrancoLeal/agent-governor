# Harness Contract (Vendor-Neutral Multi-Brain Parity)

> Single static contract for **Trasunto** (App + Metaharness), **Antigravity**, **MiniMax**, **Codex**, **DSH**, **Mistral Vibe**, and **Kimi**. Zero mutable state lives here; run `agent-governor brain doctor --prompt` for live roles, repo status, quotas, and open loops.

## 1. Strata & Role Parity

| Layer | Name | Tokens | Rule |
|---|---|---|---|
| **3R** | Deterministic Containment | `0` | Run `agent-governor check --repo .`, Stage-0 Red-First tests, and `sync-engines.mjs --check` before waking LLMs. |
| **4R** | Cross-Family Governance | Low-High | Minimum `2` independent model families different from `executor`. **Hard Round Cap <= 2** rejected rounds; then freeze and escalate 3 options to the human. |
| **5R** | Human Sovereignty | Human | Human picks `executor`, `auditor`, `arbiter`, commit/push sign-off, and dead-lock recovery. Never delete `writer.lock` directly. |
| **UX-A** | Agentic Surface | Minimal | Trasunto Cockpit / Metaharness renders `brain doctor` JSON, role picker, quotas, and lock recovery without CLI memorization. |

No model is permanently privileged. Switch anytime with `agent-governor brain use-executor <adapter>` (fails closed if read-only, unavailable, PTC-conflicted, or lacking an independent verifier).

## 2. Per-Harness Runtime Gotchas

| Harness | Mode / Flags | Known Gotcha |
|---|---|---|
| **Antigravity / Gemini** | Native GUI + `antigravity-dispatch.mjs` | Background `run_command` (>10s) bypasses sync `PostToolUse`; Gemini-local `Stop` dedup suppresses repeated identical blocks (never suppresses Round Cap or corrupt state). |
| **MiniMax Desktop / CLI** | `beta.ptc: false` or `mcode --no-ptc` | `MINIMAX_STRICT_NO_PTC=1` denies all `run_code`. Open the **repo folder as project** (never the empty `$HOME/.minimax/sessions/.../workspace`), or MiniMax Desktop rejects relative paths inside `$HOME/.minimax/`. Audit fallback runs `mcode exec --no-ptc` in an isolated temp `siloDir` including untracked files. Read-only MiniMax audit sessions may acquire `writer.lock` on non-read-only commands — verify PID with `brain lock-status` before recovering. |
| **OpenAI Codex CLI** | `codex exec --ignore-user-config -s read-only --ephemeral` | Use `--effort` (not deprecated `-c model_reasoning_effort`). Watch usage-limit resets. |
| **DSH (DeepSeek Harness)** | `dsh --profile headless --patch <overlay> --permission-mode read-only` | Prefer `16:30-00:30 UTC` off-peak window (50% discount); handle `ACCOUNT_QUOTA` via automatic failover. |
| **Mistral Vibe** | `vibe --output text --approval-policy smart-approve --enabled-tools read_file --max-turns 10 --time-limit 90` | Shell/bash is disabled in read-only auditor mode; use `read_file` only. |
| **Z.ai GLM 5.3 (Vibe)** | `vibe ... --model zai-glm-5-3` | Family `zai`; read-only audit; shares Vibe quota with Mistral (distinct model family, not an independent quota source). |
| **Kimi / Future Harnesses** | Thin adapter via `AGENT_INSTALL.md` | Declare capabilities in `ADAPTER_CAPABILITIES` (`src/brain/adapters.mjs`) and consume `brain doctor` JSON before wiring into Core. |

## 3. Session Hygiene

- One writer per Git worktree (`writer.lock`). If orphaned (dead PID), ask the human to run `agent-governor brain recover <token> --writers-stopped`.
- Always end substantive replies with: `> **Brain Coordinator:** <Provider(s)> (<tier/model>, <what was audited/verified>)`.
- Chat with the founder in Spanish; keep public docs, READMEs, and `CASE-NNN` postmortems in English.
