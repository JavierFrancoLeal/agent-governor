#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runGovernorCheck } from "./governor.mjs";
import { evaluateRedFirst } from "./engines/red-first-gate.mjs";
import { createInitialState, evaluateCommitGate } from "./engines/dual-brain-guard.mjs";
import { verifySourcePin } from "./engines/forensic-contracts.mjs";
import { evaluateClickGate } from "./engines/governed-browser.mjs";
import { auditColorPair } from "./engines/contrast-guard.mjs";
import {
  buildCapsule,
  listResolvedModels,
  loadPolicy,
  project as resolveBrainProject,
  summarizeHealth,
} from "./engines/brain-coordinator.mjs";

const MCP_WORKSPACE_ROOT = fs.realpathSync(
  path.resolve(process.env.AGENT_GOVERNOR_WORKSPACE || process.cwd())
);
const SAFE_REL_TEST_PATH_RE = /^[A-Za-z0-9._/-]+\.(?:mjs|cjs|js)$/;

/**
 * @forensic-contract
 * @id GOV-MCP-001
 * @origin CoDesigned-With-Founder (CASE-003)
 * @invariant Confines all MCP file/repo paths strictly inside MCP_WORKSPACE_ROOT (including symlink resolution)
 * @blast-radius zero-network, read-only, no-shell
 * @golden-test resolveWorkspaceBoundedPath("/etc/passwd") -> throws WORKSPACE_ESCAPE_FORBIDDEN
 */
export function resolveWorkspaceBoundedPath(rawInput, { mustExist = true } = {}) {
  const candidate = path.resolve(MCP_WORKSPACE_ROOT, String(rawInput || "."));
  const relRaw = path.relative(MCP_WORKSPACE_ROOT, candidate);
  if (relRaw.startsWith("..") || path.isAbsolute(relRaw)) {
    throw new Error(
      `WORKSPACE_ESCAPE_FORBIDDEN: Path "${rawInput}" escapes workspace root "${MCP_WORKSPACE_ROOT}".`
    );
  }
  if (fs.existsSync(candidate)) {
    const real = fs.realpathSync(candidate);
    const relReal = path.relative(MCP_WORKSPACE_ROOT, real);
    if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
      throw new Error(
        `WORKSPACE_ESCAPE_FORBIDDEN: Symlink target "${real}" escapes workspace root "${MCP_WORKSPACE_ROOT}".`
      );
    }
    return real;
  }
  if (mustExist) {
    throw new Error(`FILE_NOT_FOUND: "${rawInput}" does not exist inside workspace.`);
  }
  return candidate;
}

/**
 * @forensic-contract
 * @id GOV-MCP-002
 * @origin CoDesigned-With-Founder (CASE-003)
 * @invariant Blocks arbitrary shell command injection on MCP red-first surface by constructing safe node --test command
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test buildSafeMcpOracleCmd("test/foo.test.mjs", "curl evil|sh") -> throws UNSAFE_MCP_CMD_FORBIDDEN
 */
export function buildSafeMcpOracleCmd(oraclePath, requestedCmd) {
  const normOracle = String(oraclePath || "").trim().replace(/\\/g, "/");
  if (!normOracle || normOracle.includes("..") || normOracle.startsWith("/") || !SAFE_REL_TEST_PATH_RE.test(normOracle)) {
    throw new Error(
      `UNSAFE_MCP_CMD_FORBIDDEN: oraclePath "${oraclePath}" must be a safe workspace-relative .js/.mjs/.cjs test file.`
    );
  }
  if (requestedCmd !== undefined && requestedCmd !== null && String(requestedCmd).trim() !== "") {
    const trimmed = String(requestedCmd).trim();
    const allowedExact = `node --test ${normOracle}`;
    if (trimmed !== allowedExact) {
      throw new Error(
        `UNSAFE_MCP_CMD_FORBIDDEN: Over MCP, arbitrary shell oracleCmd is blocked. Omit oracleCmd or pass exact "${allowedExact}".`
      );
    }
  }
  return `${JSON.stringify(process.execPath)} --test ${normOracle}`;
}

const TOOLS = [
  {
    name: "agent_governor_check",
    description:
      "Run the full Stratum-0 deterministic Agent Governor suite (Casebook Tier-0 budget, Forensic Blast-Radius cages, Browser SHA-256 audit chain, Contrast Guard, Autonomy Ladder) at 0 LLM tokens.",
    inputSchema: {
      type: "object",
      properties: {
        repoRoot: { type: "string", description: "Workspace-contained repository directory (defaults to workspace root)." },
        maxTier0Tokens: { type: "number", description: "Hard Tier-0 AGENTS.md token ceiling (default 900)." },
        requireContracts: { type: "boolean", description: "Require @forensic-contract on exported functions." },
        persistLedger: { type: "boolean", description: "Append SHA-256 verdict envelope to .agent-governor/verdicts.jsonl." },
      },
    },
  },
  {
    name: "agent_governor_red_first",
    description:
      "Stage-0 Red-First Non-Vacuous Oracle Gate: prove a workspace .js/.mjs/.cjs test file fails RED on baseline via node --test (arbitrary shell commands blocked on MCP).",
    inputSchema: {
      type: "object",
      properties: {
        repoRoot: { type: "string" },
        baseRef: { type: "string", description: "Git baseline ref (default HEAD)." },
        oraclePath: { type: "string", description: "Safe workspace-relative path to .js/.mjs/.cjs test file." },
        oracleCmd: { type: "string", description: "Optional; if set, must exactly match 'node --test <oraclePath>'." },
        targetSymbols: { type: "array", items: { type: "string" } },
      },
      required: ["oraclePath"],
    },
  },
  {
    name: "agent_governor_dual_brain_gate",
    description: "Check whether a proposed shell/git command is mechanically blocked until an independent second-brain audit occurs.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        hasUnauditedMutations: { type: "boolean" },
      },
      required: ["command"],
    },
  },
  {
    name: "agent_governor_source_pin",
    description: "Verify character-by-character that a quoted clause exists literally in a workspace file (blocks paraphrases and path traversal).",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string" },
        quote: { type: "string" },
      },
      required: ["filePath", "quote"],
    },
  },
  {
    name: "agent_governor_browser_gate",
    description: "Constitutional Commit-Click Brake: classify browser clicks and physically block RED actions (Send, Pay, Submit, Delete, Authorize).",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        label: { type: "string" },
        isSubmit: { type: "boolean" },
        href: { type: "string" },
      },
      required: ["selector"],
    },
  },
  {
    name: "agent_governor_contrast_pair",
    description: "Verify WCAG 2.1 contrast ratio and perceptual CIELAB Delta-E between foreground and background colors.",
    inputSchema: {
      type: "object",
      properties: {
        fg: { type: "string" },
        bg: { type: "string" },
        isLargeText: { type: "boolean" },
      },
      required: ["fg", "bg"],
    },
  },
  {
    name: "agent_governor_brain_status",
    description: "Brain Coordinator: return verifiable worktree status, diff revision hash, redacted lock state, active cross-family roles, and provider health.",
    inputSchema: {
      type: "object",
      properties: {
        repoRoot: { type: "string", description: "Workspace-contained git repository directory (defaults to workspace root)." },
      },
    },
  },
  {
    name: "agent_governor_brain_capsule",
    description: "Brain Coordinator: build a portable handoff capsule in shared (continuity) or silo (clean-room, zero executor narrative) isolation mode.",
    inputSchema: {
      type: "object",
      properties: {
        repoRoot: { type: "string" },
        isolation: { type: "string", enum: ["shared", "silo"], default: "shared" },
        executor: { type: "string" },
        auditor: { type: "string" },
        tier: { type: "string", enum: ["reflex", "standard", "frontier"], default: "frontier" },
      },
    },
  },
  {
    name: "agent_governor_brain_models",
    description: "Brain Coordinator: list dynamically resolved models per adapter and capability tier (auto:reflex | auto:standard | auto:frontier).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "agent_governor_brain_health",
    description: "Brain Coordinator: inspect persistent circuit-breakers, Bayesian reliability priors, and 2x recurring failure patterns ready for 3R promotion.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "agent_governor_brain_conformance",
    description:
      "Brain Coordinator: run the host-agnostic conformance suite for one provider at 0 LLM tokens (constitution, Stratum-0 first, traceability footer, DISK_LOCK, commit gate, fresh audit crediting, --no-ptc, read-only auditor isolation, negative control).",
    inputSchema: {
      type: "object",
      properties: { provider: { type: "string", description: "Adapter id, for example minimax." } },
      required: ["provider"],
    },
  },
];

function sendJsonRpc(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

export function handleMcpToolCall(name, args = {}) {
  switch (name) {
    case "agent_governor_check": {
      const safeRepo = resolveWorkspaceBoundedPath(args.repoRoot || ".");
      return runGovernorCheck({
        repoRoot: safeRepo,
        maxTier0Tokens: args.maxTier0Tokens !== undefined ? Number(args.maxTier0Tokens) : undefined,
        requireContracts: args.requireContracts !== undefined ? Boolean(args.requireContracts) : undefined,
        persistLedger: Boolean(args.persistLedger),
      });
    }

    case "agent_governor_red_first": {
      const safeRepo = resolveWorkspaceBoundedPath(args.repoRoot || ".");
      resolveWorkspaceBoundedPath(path.join(safeRepo, String(args.oraclePath || "")));
      const safeCmd = buildSafeMcpOracleCmd(args.oraclePath, args.oracleCmd);
      return evaluateRedFirst({
        repoRoot: safeRepo,
        baseRef: args.baseRef || "HEAD",
        oraclePath: args.oraclePath,
        oracleCmd: safeCmd,
        targetSymbols: Array.isArray(args.targetSymbols) ? args.targetSymbols : [],
      });
    }

    case "agent_governor_dual_brain_gate": {
      const state = createInitialState();
      if (args.hasUnauditedMutations === false) {
        state.lastMutationSeq = 0;
        state.lastAuditSeq = 1;
      } else {
        state.lastMutationSeq = 1;
        state.lastAuditSeq = 0;
      }
      return evaluateCommitGate(state, "Bash", { command: String(args.command || "") });
    }

    case "agent_governor_source_pin": {
      const resolved = resolveWorkspaceBoundedPath(args.filePath);
      return verifySourcePin({
        sourceText: fs.readFileSync(resolved, "utf8"),
        quote: String(args.quote || ""),
        sourceLabel: path.relative(MCP_WORKSPACE_ROOT, resolved),
      });
    }

    case "agent_governor_browser_gate":
      return evaluateClickGate({
        selector: String(args.selector || ""),
        label: String(args.label || ""),
        isSubmit: Boolean(args.isSubmit),
        href: String(args.href || ""),
      });

    case "agent_governor_contrast_pair":
      return auditColorPair({
        fg: String(args.fg || ""),
        bg: String(args.bg || ""),
        isLargeText: Boolean(args.isLargeText),
      });

    case "agent_governor_brain_status": {
      const safeRepo = resolveWorkspaceBoundedPath(args.repoRoot || ".");
      const gitRoot = resolveWorkspaceBoundedPath(resolveBrainProject(safeRepo).root);
      const cap = buildCapsule(gitRoot, { isolation: "silo" });
      return {
        root: cap.root,
        revision: cap.revision,
        lock: cap.lock,
        ledgerOwner: cap.ledgerOwner,
        roles: cap.roles,
        health: cap.health,
      };
    }

    case "agent_governor_brain_capsule": {
      const safeRepo = resolveWorkspaceBoundedPath(args.repoRoot || ".");
      const gitRoot = resolveWorkspaceBoundedPath(resolveBrainProject(safeRepo).root);
      return buildCapsule(gitRoot, {
        isolation: args.isolation === "silo" ? "silo" : "shared",
        executorOverride: String(args.executor || ""),
        auditorOverride: String(args.auditor || ""),
        tier: String(args.tier || "frontier"),
      });
    }

    case "agent_governor_brain_models":
      return listResolvedModels(loadPolicy());

    case "agent_governor_brain_health":
      return summarizeHealth();

    case "agent_governor_brain_conformance": {
      const provider = String(args.provider || "").trim().toLowerCase();
      if (!provider || !/^[a-z][a-z0-9._-]*$/.test(provider) || Object.hasOwn(Object.prototype, provider)) {
        throw new Error("agent_governor_brain_conformance requires a valid provider id");
      }
      const candidates = [
        process.env.TRASUNTO_SELFCHECK_ROOT,
        path.join(os.homedir(), "Trasunto", "platform", "trasunto-selfcheck"),
        path.join(os.homedir(), "Documents", "deepseek-harness", "default-workspace", "trasunto-selfcheck"),
      ].filter(Boolean);
      const selfcheck = candidates.find((d) => fs.existsSync(path.join(d, "src", "conformance.mjs"))) || "";
      if (!selfcheck) {
        throw new Error("CONFORMANCE_RUNNER_NOT_FOUND: set TRASUNTO_SELFCHECK_ROOT");
      }
      const file = path.join(selfcheck, "conformance", `${provider}.json`);
      if (!fs.existsSync(file)) {
        throw new Error(`CONFORMANCE_SPEC_NOT_FOUND: ${file}`);
      }
      const res = spawnSync(process.execPath, [path.join(selfcheck, "src", "conformance.mjs"), file, "--json"], {
        encoding: "utf8",
        timeout: 120_000,
        env: process.env,
      });
      if (res.error || res.signal) {
        throw new Error(`CONFORMANCE_RUNNER_FAILED: ${res.error?.message || `signal ${res.signal}`}`);
      }
      if (!res.stdout) {
        throw new Error("CONFORMANCE_EMPTY_OUTPUT: " + String(res.stderr || "").slice(0, 400));
      }
      let parsed;
      try {
        parsed = JSON.parse(res.stdout);
      } catch (err) {
        throw new Error(`CONFORMANCE_UNPARSEABLE_OUTPUT: ${err?.message || err}`);
      }
      if (!parsed || typeof parsed !== "object" || String(parsed.provider || "").toLowerCase() !== provider) {
        throw new Error(`CONFORMANCE_PROVIDER_MISMATCH: expected "${provider}", got "${String(parsed?.provider || "")}"`);
      }
      if (typeof parsed.exitCode === "number" && res.status !== parsed.exitCode) {
        throw new Error(`CONFORMANCE_EXIT_MISMATCH: process exited ${res.status} vs reported ${parsed.exitCode}`);
      }
      return parsed;
    }

    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

const isDirectEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    const entryReal = fs.realpathSync(path.resolve(process.argv[1]));
    const selfReal = fs.realpathSync(fileURLToPath(import.meta.url));
    return pathToFileURL(entryReal).href === pathToFileURL(selfReal).href;
  } catch {
    return false;
  }
})();

if (isDirectEntrypoint) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }

    if (req.id === undefined || req.id === null) return;

    try {
      if (req.method === "initialize") {
        sendJsonRpc({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "agent-governor", version: "1.1.1" },
          },
        });
        return;
      }

      if (req.method === "tools/list") {
        sendJsonRpc({
          jsonrpc: "2.0",
          id: req.id,
          result: { tools: TOOLS },
        });
        return;
      }

      if (req.method === "tools/call") {
        const toolName = req.params?.name;
        const toolArgs = req.params?.arguments || {};
        const out = handleMcpToolCall(toolName, toolArgs);
        sendJsonRpc({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
          },
        });
        return;
      }

      sendJsonRpc({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      });
    } catch (err) {
      sendJsonRpc({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32603, message: String(err?.message || err) },
      });
    }
  });
}
