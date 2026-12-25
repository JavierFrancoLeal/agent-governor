# MiniMax Code hook adapter

`src/hooks/minimax-dispatch.mjs` is the versioned source of truth for the hook adapter that
translates MiniMax Code hook events into the vendor-agnostic payload the Agent Governor Core
hooks expect. It holds no quorum, mutex, failover, routing or policy logic.

## Install

The runtime uses the repository as the Core, and the adapter is installed as a plain copy. After
every change to the versioned files, re-copy both:

    cp <repo>/src/hooks/minimax-dispatch.mjs ~/.agent-governor/hooks/minimax-dispatch.mjs
    cp <repo>/test/minimax-dispatch.test.mjs ~/.agent-governor/hooks/test-minimax-dispatch.mjs

`~/.minimax/hooks.json` registers the installed copy for `SessionStart`, `UserPromptSubmit`,
`PreToolUse`, `PostToolUse`, `Stop` and `SessionEnd`, always with an absolute interpreter
path and the mode as `argv[2]`. The installed and versioned copies must have the same SHA-256.

## Modes

| Mode | Event | Purpose |
| --- | --- | --- |
| `context` | SessionStart | inject the Brain Coordinator briefing |
| `prompt` | UserPromptSubmit | save a checkpoint for cross-brain resume |
| `pretool` | PreToolUse | commit gate, writer mutex and ledger DISK_LOCK gate |
| `posttool` | PostToolUse | record mutations and audits through the Core tracker |
| `stop` / `end` | Stop / SessionEnd | release every lock the session holds |
| `probe` | any | append the raw event to `probe.jsonl` (diagnostics) |

## Tests

    node --test <repo>/test/minimax-dispatch.test.mjs

The suite runs the adapter as a real subprocess with a hermetic HOME and hooks-data directory, and
checks the Core contract against a fake governor root, so a Core behaviour cannot mask an adapter
defect.

## Fail-closed rules

- `pretool` is the only mode that authorises work, so it is the only one that must fail closed:
  an unreadable event, a non-object payload, a missing `session_id` or a missing `tool_name`
  denies the call instead of waving it through, and an adapter failure while gating also denies.
- Every other mode must never break the Agent pipeline, so it exits 0 on an unreadable event.
- A writer mutex is taken only after its journal entry is on disk. If the journal cannot be
  written, the call is refused: a lock without a releasable record would strand the worktree.
- A vote this brain produced is never credited: `brain audit` and `brain resume` report
  `auditor`, while `brain council` publishes one `adapter` (with its `family`) per
  participant.
- A bare `brain audit` / `brain resume` (no `--auditor`) is refused when the auditor that the
  policy of the *audited repository* resolves to is this brain. The decision reads
  `loadPolicy(root)` for the repository the command will audit — the same policy the CLI uses —
  so a repo-local `roles` override can never hide that MiniMax would produce the verdict. An
  unresolvable working directory or an unreadable policy denies.
