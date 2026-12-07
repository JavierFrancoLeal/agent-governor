/**
 * @franco/red-first-gate — Deterministic 4IR Stage-0 Non-Vacuous Oracle Engine (Zero Dependencies)
 *
 * Enforces three purely mechanical CPU invariants at 0 LLM tokens:
 *  1. Oracle Binding Gate: oracle file references the target symbol/module and contains non-trivial assertions.
 *  2. Baseline RED Proof: oracle MUST fail on the untouched baseline BECAUSE of an assertion/target defect
 *     (rejects both vacuous exit-0 passes AND broken harness/syntax/missing-binary failures).
 *  3. Red-to-Green Differential Proof: identical oracle fails RED on `--base` and passes GREEN on `--head`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ASSERTION_CALL_RE =
  /\b(?:assert\s*\.\s*(?:equal|strictEqual|deepEqual|deepStrictEqual|notEqual|notDeepEqual|throws|rejects|match|doesNotMatch|fail|ok)|expect\s*\()/;
const TAUTOLOGY_ONLY_RE = /^\s*assert\.(?:ok|equal|strictEqual)\s*\(\s*(?:true|1\s*,\s*1|'a'\s*,\s*'a')\s*\)\s*;?\s*$/gm;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/~^-]*$/;

// Scoped strictly to runner/loader/compiler boot failures (avoids false positives when target code throws ENOENT in an assertion)
const HARNESS_CRASH_PATTERNS = [
  { code: "CMD_NOT_FOUND", re: /(?:^|\n).*\bcommand not found\b/i },
  { code: "SYNTAX_ERROR", re: /(?:^|\n)\s*SyntaxError\s*:/ },
  { code: "MODULE_NOT_FOUND", re: /\bERR_MODULE_NOT_FOUND\b|(?:^|\n)Error:\s*Cannot find module\b/ },
  { code: "TS_COMPILE_HARNESS_ERROR", re: /\berror TS\d+\s*:/ },
  {
    code: "SANDBOX_INFRA_ERROR",
    re: /(?:Error:\s*(?:listen|bind|connect|mkdtemp|open|mkdir)\s+(?:EPERM|EACCES|EROFS|EADDRINUSE)|code:\s*['"](?:EPERM|EACCES|EROFS|EADDRINUSE)['"]|syscall:\s*['"](?:listen|bind|mkdtemp)['"][\s\S]{0,80}(?:EPERM|EACCES|EADDRINUSE)|(?:^|\n)[^\n]*:\s*(?:Operation not permitted|Permission denied|Read-only file system)\b)/i,
  },
];

function stripComments(source) {
  return String(source || "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

/**
 * Validates `rawRef` against git option injection (rejects leading `-` and shell/whitespace chars)
 * and resolves it to an immutable 40-hex commit SHA via `git rev-parse --verify`.
 */
export function resolveCommitSha(repoRoot, rawRef) {
  const ref = String(rawRef || "").trim();
  if (!ref || ref.startsWith("-") || !SAFE_GIT_REF_RE.test(ref)) {
    return {
      ok: false,
      verdict: "REJECT_INVALID_REF",
      reason: `Unsafe or malformed git ref "${ref}" (must not start with '-' or contain control characters).`,
    };
  }
  try {
    const sha = execFileSync("git", ["-C", path.resolve(repoRoot), "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (!/^[0-9a-f]{40}$/i.test(sha)) {
      return { ok: false, verdict: "REJECT_INVALID_REF", reason: `Git ref "${ref}" did not resolve to a commit SHA.` };
    }
    return { ok: true, sha };
  } catch {
    return { ok: false, verdict: "REJECT_INVALID_REF", reason: `Git commit ref not found in repository: "${ref}".` };
  }
}

/**
 * Gate 1 — Static binding & non-trivial assertion check on the oracle file content.
 */
export function verifyOracleBindings(oracleSource, { targetSymbols = [], targetModuleHint = "" } = {}) {
  const code = stripComments(oracleSource);
  if (!code.trim()) {
    return { ok: false, verdict: "REJECT_EMPTY_ORACLE", reason: "Oracle source is empty after stripping comments." };
  }

  const cleanedWithoutTautologies = code.replace(TAUTOLOGY_ONLY_RE, "");
  if (!ASSERTION_CALL_RE.test(cleanedWithoutTautologies)) {
    return {
      ok: false,
      verdict: "REJECT_NO_ASSERTIONS",
      reason: "Oracle contains no real non-tautological assertions (assert.* / expect()).",
    };
  }

  for (const sym of targetSymbols) {
    const trimmed = String(sym || "").trim();
    if (!trimmed) continue;
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const symRe = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`);
    if (!symRe.test(code)) {
      return {
        ok: false,
        verdict: "REJECT_MISSING_TARGET_SYMBOL",
        reason: `Oracle never references required target symbol "${trimmed}".`,
      };
    }
  }

  if (targetModuleHint) {
    const hint = String(targetModuleHint).trim();
    if (hint && !code.includes(hint)) {
      return {
        ok: false,
        verdict: "REJECT_MISSING_TARGET_MODULE",
        reason: `Oracle never imports or references target module "${hint}".`,
      };
    }
  }

  return { ok: true, verdict: "PASS_BINDINGS" };
}

/**
 * Classifies an execution outcome on the untouched baseline:
 * - exit 0 => REJECT_VACUOUS_GREEN (test passes without changing production code!)
 * - spawn error / signal / exit 126/127 / SyntaxError / MODULE_NOT_FOUND => REJECT_BROKEN_HARNESS
 * - real assertion / target runtime failure => PASS_RED_FIRST
 */
export function classifyBaselineRun({
  status,
  signal = null,
  stdout = "",
  stderr = "",
  timedOut = false,
  spawnError = null,
}) {
  const combined = `${stdout}\n${stderr}`.trim();
  if (timedOut || signal || spawnError || typeof status !== "number" || !Number.isInteger(status)) {
    return {
      ok: false,
      verdict: "REJECT_BROKEN_HARNESS",
      reason: `Baseline oracle failed to spawn, timed out, or died by signal (${spawnError || signal || "TIMEOUT"}).`,
      excerpt: combined.slice(0, 400),
    };
  }

  if (status === 0) {
    return {
      ok: false,
      verdict: "REJECT_VACUOUS_GREEN",
      reason:
        "VACUOUS ORACLE DETECTED: Oracle exited 0 (GREEN) on the untouched baseline! It proves zero new behavior.",
      excerpt: combined.slice(0, 400),
    };
  }

  if (status === 126 || status === 127) {
    return {
      ok: false,
      verdict: "REJECT_BROKEN_HARNESS",
      reason: `Harness command failed to execute (exit ${status}).`,
      excerpt: combined.slice(0, 400),
    };
  }

  for (const pat of HARNESS_CRASH_PATTERNS) {
    if (pat.re.test(combined)) {
      return {
        ok: false,
        verdict: "REJECT_BROKEN_HARNESS",
        reason: `Baseline failed due to broken test harness (${pat.code}), not a behavioral assertion.`,
        excerpt: combined.slice(0, 400),
      };
    }
  }

  return {
    ok: true,
    verdict: "PASS_RED_FIRST",
    reason: `Baseline failed RED as required (exit ${status}). Non-vacuity mechanically proven.`,
    excerpt: combined.slice(0, 400),
  };
}

function executeOracleCommand(cwd, oracleCmd, timeoutMs = 30000, extraEnv = {}) {
  const start = Date.now();
  const proc = spawnSync("/bin/sh", ["-c", oracleCmd], {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    env: { ...process.env, ...extraEnv },
  });
  const durationMs = Date.now() - start;
  const timedOut = Boolean(proc.error && proc.error.code === "ETIMEDOUT");
  const spawnError = proc.error && !timedOut ? String(proc.error.code || proc.error.message) : null;
  return {
    status: proc.status,
    signal: proc.signal,
    stdout: proc.stdout || "",
    stderr: proc.stderr || "",
    timedOut,
    spawnError,
    durationMs,
  };
}

function writeOracleSafelyInsideWorktree(tmpWorktree, oracleRelPath, oracleContent) {
  const realRoot = fs.realpathSync(tmpWorktree);
  const parts = oracleRelPath.split(/[/\\]+/).filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === "." || p === "..")) {
    throw new Error(`Refused unsafe oracleRelPath: ${oracleRelPath}`);
  }

  let cursor = realRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cursor = path.join(cursor, parts[i]);
    if (fs.existsSync(cursor)) {
      if (fs.lstatSync(cursor).isSymbolicLink()) {
        throw new Error(`Refused symlink ancestor in worktree path: ${parts.slice(0, i + 1).join("/")}`);
      }
    } else {
      fs.mkdirSync(cursor, { mode: 0o700 });
    }
  }

  const dest = path.join(cursor, parts[parts.length - 1]);
  if (fs.existsSync(dest) && fs.lstatSync(dest).isSymbolicLink()) {
    throw new Error(`Refused symlink target at oracle path: ${oracleRelPath}`);
  }
  const realParent = fs.realpathSync(cursor);
  if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
    throw new Error(`Refused worktree escape on oracle write: ${oracleRelPath}`);
  }
  fs.writeFileSync(dest, oracleContent, "utf8");
}

/**
 * Materializes a detached temporary git worktree at immutable 40-hex `commitSha`, writes `oracleRelPath`
 * safely without following symlinks, runs `oracleCmd`, and cleans up deterministically.
 */
export function runOracleAgainstGitRef({
  repoRoot,
  commitSha,
  oracleRelPath,
  oracleContent,
  oracleCmd,
  shareNodeModules = true,
  timeoutMs = 30000,
}) {
  const absRepo = path.resolve(repoRoot);
  const tmpWorktree = fs.mkdtempSync(path.join(os.tmpdir(), "rfg-wt-"));
  fs.rmdirSync(tmpWorktree);

  try {
    execFileSync("git", ["-C", absRepo, "worktree", "add", "--detach", tmpWorktree, commitSha], {
      stdio: "pipe",
    });

    const parentNm = path.join(absRepo, "node_modules");
    const wtNm = path.join(tmpWorktree, "node_modules");
    const extraEnv = {};
    if (shareNodeModules && fs.existsSync(parentNm) && !fs.existsSync(wtNm)) {
      fs.symlinkSync(parentNm, wtNm, "dir");
      extraEnv.NODE_PATH = parentNm;
    }

    if (oracleRelPath && oracleContent != null) {
      writeOracleSafelyInsideWorktree(tmpWorktree, oracleRelPath, oracleContent);
    }

    return executeOracleCommand(tmpWorktree, oracleCmd, timeoutMs, extraEnv);
  } finally {
    try {
      const wtNm = path.join(tmpWorktree, "node_modules");
      if (fs.existsSync(wtNm) && fs.lstatSync(wtNm).isSymbolicLink()) {
        fs.unlinkSync(wtNm);
      }
    } catch {}
    try {
      execFileSync("git", ["-C", absRepo, "worktree", "remove", "--force", tmpWorktree], { stdio: "pipe" });
    } catch {
      fs.rmSync(tmpWorktree, { recursive: true, force: true });
    }
  }
}

/**
 * Full Stage-0 Red-First Gate (`check-red`): proves bindings + RED on baseline ref.
 */
export function evaluateRedFirst({
  repoRoot,
  baseRef = "HEAD",
  oraclePath,
  oracleCmd,
  targetSymbols = [],
  targetModuleHint = "",
  shareNodeModules = true,
  timeoutMs = 30000,
}) {
  const absRepo = path.resolve(String(repoRoot || ""));
  const resolvedBase = resolveCommitSha(absRepo, baseRef);
  if (!resolvedBase.ok) return resolvedBase;

  const absOracle = path.resolve(absRepo, String(oraclePath || ""));
  if (!fs.existsSync(absOracle)) {
    return { ok: false, verdict: "REJECT_MISSING_ORACLE", reason: `Oracle file not found: ${absOracle}` };
  }
  const relOracle = path.relative(absRepo, absOracle);
  if (relOracle.startsWith("..") || path.isAbsolute(relOracle)) {
    return { ok: false, verdict: "REJECT_OUTSIDE_REPO", reason: `Oracle must reside inside repoRoot: ${relOracle}` };
  }

  const oracleSource = fs.readFileSync(absOracle, "utf8");
  const bindingCheck = verifyOracleBindings(oracleSource, { targetSymbols, targetModuleHint });
  if (!bindingCheck.ok) return bindingCheck;

  try {
    const baseRun = runOracleAgainstGitRef({
      repoRoot: absRepo,
      commitSha: resolvedBase.sha,
      oracleRelPath: relOracle,
      oracleContent: oracleSource,
      oracleCmd,
      shareNodeModules,
      timeoutMs,
    });

    const baseVerdict = classifyBaselineRun(baseRun);
    return {
      ...baseVerdict,
      durationMs: baseRun.durationMs,
      baseExitCode: baseRun.status,
    };
  } catch (err) {
    return {
      ok: false,
      verdict: "REJECT_UNSAFE_WORKTREE",
      reason: String(err?.message || err),
    };
  }
}

/**
 * Full Differential Gate (`red-to-green`): proves identical oracle is RED on `baseRef` and GREEN on `headRef` (or live working tree).
 */
export function evaluateRedToGreen({
  repoRoot,
  baseRef,
  headRef = null,
  oraclePath,
  oracleCmd,
  targetSymbols = [],
  targetModuleHint = "",
  shareNodeModules = true,
  timeoutMs = 30000,
}) {
  const absRepo = path.resolve(String(repoRoot || ""));
  const resolvedBase = resolveCommitSha(absRepo, baseRef);
  if (!resolvedBase.ok) return resolvedBase;

  let resolvedHead = null;
  if (headRef) {
    resolvedHead = resolveCommitSha(absRepo, headRef);
    if (!resolvedHead.ok) return resolvedHead;
  }

  const relOracle = path.relative(absRepo, path.resolve(absRepo, String(oraclePath || "")));
  if (!relOracle || relOracle.startsWith("..") || path.isAbsolute(relOracle)) {
    return { ok: false, verdict: "REJECT_OUTSIDE_REPO", reason: `Oracle must reside inside repoRoot: ${relOracle}` };
  }

  let oracleSource = "";
  if (resolvedHead) {
    try {
      oracleSource = execFileSync("git", ["-C", absRepo, "show", `${resolvedHead.sha}:${relOracle}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      return {
        ok: false,
        verdict: "REJECT_MISSING_ORACLE",
        reason: `Could not read ${relOracle} at headRef ${headRef}: ${err.message}`,
      };
    }
  } else {
    const absOracle = path.resolve(absRepo, relOracle);
    if (!fs.existsSync(absOracle)) {
      return { ok: false, verdict: "REJECT_MISSING_ORACLE", reason: `Oracle file not found: ${absOracle}` };
    }
    oracleSource = fs.readFileSync(absOracle, "utf8");
  }

  const bindingCheck = verifyOracleBindings(oracleSource, { targetSymbols, targetModuleHint });
  if (!bindingCheck.ok) return bindingCheck;

  try {
    const baseRun = runOracleAgainstGitRef({
      repoRoot: absRepo,
      commitSha: resolvedBase.sha,
      oracleRelPath: relOracle,
      oracleContent: oracleSource,
      oracleCmd,
      shareNodeModules,
      timeoutMs,
    });
    const baseVerdict = classifyBaselineRun(baseRun);
    if (!baseVerdict.ok) {
      return {
        ok: false,
        verdict: baseVerdict.verdict,
        reason: `[BASE ${baseRef}] ${baseVerdict.reason}`,
        baseExitCode: baseRun.status,
        excerpt: baseVerdict.excerpt,
        durationMs: baseRun.durationMs,
      };
    }

    const headRun = resolvedHead
      ? runOracleAgainstGitRef({
          repoRoot: absRepo,
          commitSha: resolvedHead.sha,
          oracleRelPath: relOracle,
          oracleContent: oracleSource,
          oracleCmd,
          shareNodeModules,
          timeoutMs,
        })
      : executeOracleCommand(absRepo, oracleCmd, timeoutMs);

    if (
      headRun.status !== 0 ||
      headRun.timedOut ||
      headRun.signal ||
      headRun.spawnError ||
      typeof headRun.status !== "number"
    ) {
      const combined = `${headRun.stdout}\n${headRun.stderr}`.trim();
      return {
        ok: false,
        verdict: "REJECT_HEAD_STILL_RED",
        reason: `Oracle passed RED-First on ${baseRef} (exit ${baseRun.status}), but FAILED on ${headRef || "WORKTREE"} (exit ${headRun.status}).`,
        baseExitCode: baseRun.status,
        headExitCode: headRun.status,
        excerpt: combined.slice(0, 400),
        durationMs: baseRun.durationMs + headRun.durationMs,
      };
    }

    return {
      ok: true,
      verdict: "PASS_RED_TO_GREEN",
      reason: `Differential proof verified: RED on ${baseRef} (exit ${baseRun.status}) -> GREEN on ${headRef || "WORKTREE"} (exit 0).`,
      baseExitCode: baseRun.status,
      headExitCode: 0,
      baseFailureExcerpt: baseVerdict.excerpt,
      durationMs: baseRun.durationMs + headRun.durationMs,
    };
  } catch (err) {
    return {
      ok: false,
      verdict: "REJECT_UNSAFE_WORKTREE",
      reason: String(err?.message || err),
    };
  }
}
