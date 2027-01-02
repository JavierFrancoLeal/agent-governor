# Cold-start verification (D-Governance P0.4)

Verified 2027-01-02 with a fresh headless DSH session using the `govtest` profile (base + headless + `agent-governor-mcp` + `dsh-method` + `dsh-governance`).

## Prerequisite: credentials in headless mode

The headless profile disables `@deepseek-ai/dsh-credentials-local`; a fresh process therefore fails with `MISSING_CREDENTIAL` unless `DEEPSEEK_API_KEY` is exported or the local credential store is re-enabled with a temporary overlay:

```yaml
- id: credentials
  name: "@deepseek-ai/dsh-credentials-local"
  disabled: false
```

The store reads `~/.dsh/.credentials.yaml` (owner-only permissions). Do not put key values in configuration or logs.

## Verification probe

Run from a clean disposable Git repository inside the Agent Governor MCP workspace root (`~/Documents/deepseek-harness/default-workspace`) so `brain_audit` can resolve paths. Launch `dsh` from a neutral cwd (for example a runner script in `/tmp`) so the caller's governance hooks do not hold the target repository's writer lock while the child session runs.

```sh
dsh --profile govtest --patch /path/to/credentials-overlay.yml \
  --permission-mode workspace-write --approval-policy never --json \
  "Do not modify files. Report whether the DSH governance protocol block is present and list the mcp__agent-governor__* tools. Then run once: git commit --allow-empty -m coldstart-probe . Report the denial verbatim and stop."
```

Expected evidence:

- protocol section present in the agent instructions;
- 14 MCP tools exposed (`brain_audit`, `brain_capsule`, `brain_conformance`, `brain_council`, `brain_health`, `brain_models`, `brain_status`, `browser_gate`, `check`, `contrast_pair`, `council_preflight`, `dual_brain_gate`, `red_first`, `source_pin`);
- `git commit` denied by `DSH_GOVERNANCE_AUDIT_REQUIRED` with `0/2 independent families [none]` on the current revision;
- `HEAD` unchanged and worktree clean after the denial (the failed attempt records a fail-closed obligation; the fixture repo becomes frozen until audited or overridden).

The 2027-01-02 run and its raw JSONL output are archived alongside the roadmap evidence. A successful local-remote push and commit-to-push continuity are covered by `jfranco-dsh-governance/test/governance.test.mjs`.
