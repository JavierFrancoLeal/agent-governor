import fs from "node:fs";
import path from "node:path";

import { evaluateCasebook } from "./engines/casebook.mjs";
import { runForensicCodebaseAudit } from "./engines/forensic-contracts.mjs";
import { verifyAuditChain } from "./engines/governed-browser.mjs";
import { auditColorPair } from "./engines/contrast-guard.mjs";
import { parseSupervisionLog, gradeEvents } from "./engines/autonomy-ladder.mjs";
import { createVerdictEnvelope, appendVerdictLedger } from "./envelope.mjs";

export const COCKPIT_THEME_PAIRS = [
  { label: "light-body-ink", fg: "#0f172a", bg: "#f8fafc", isLargeText: false },
  { label: "light-card-ink", fg: "#0f172a", bg: "#ffffff", isLargeText: false },
  { label: "light-badge-pass", fg: "#065f46", bg: "#ecfdf5", isLargeText: false },
  { label: "light-badge-block", fg: "#991b1b", bg: "#fef2f2", isLargeText: false },
  { label: "dark-body-ink", fg: "#f8fafc", bg: "#0b1220", isLargeText: false },
  { label: "dark-card-ink", fg: "#e2e8f0", bg: "#131c31", isLargeText: false },
  { label: "dark-badge-pass", fg: "#6ee7b7", bg: "#064e3b", isLargeText: false },
  { label: "dark-badge-block", fg: "#fca5a5", bg: "#7f1d1d", isLargeText: false },
];

/**
 * @forensic-contract
 * @id GOV-CORE-001
 * @origin CoDesigned-With-Founder
 * @invariant Verifies WCAG 2.1 contrast on all built-in Governor UI palettes at 0 tokens
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test verifyBuiltInContrastPalettes().pass -> true
 */
export function verifyBuiltInContrastPalettes(pairs = COCKPIT_THEME_PAIRS) {
  const results = pairs.map((p) => {
    const res = auditColorPair({ fg: p.fg, bg: p.bg, isLargeText: Boolean(p.isLargeText) });
    return { ...p, ...res };
  });
  const failures = results.filter((r) => !r.pass);
  return {
    pass: failures.length === 0,
    checkedCount: results.length,
    failures,
    results,
  };
}

/**
 * @forensic-contract
 * @id GOV-CORE-002
 * @origin CoDesigned-With-Founder
 * @invariant Conservative Stratum-0 token savings estimate vs equivalent LLM code/memory review
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test computeThermodynamicSavings({ deterministicGatesExecuted: 5, compiledCasesCount: 1 }).estimatedTokensSaved -> 8500
 */
export function computeThermodynamicSavings({
  deterministicGatesExecuted = 0,
  compiledCasesCount = 0,
  auditedFilesCount = 0,
} = {}) {
  const gateSavings = Math.max(0, Number(deterministicGatesExecuted)) * 1200;
  const compiledCaseSavings = Math.max(0, Number(compiledCasesCount)) * 2500;
  const fileScanSavings = Math.max(0, Number(auditedFilesCount)) * 250;
  return {
    stratum: 0,
    tokensUsed: 0,
    deterministicGatesExecuted: Number(deterministicGatesExecuted),
    compiledCasesCount: Number(compiledCasesCount),
    auditedFilesCount: Number(auditedFilesCount),
    estimatedTokensSaved: gateSavings + compiledCaseSavings + fileScanSavings,
  };
}

/**
 * @forensic-contract
 * @id GOV-CORE-003
 * @origin CoDesigned-With-Founder
 * @invariant Runs all Stratum-0 deterministic CPU gates without network calls and emits SHA-256 VerdictEnvelope
 * @blast-radius zero-network, local-fs-write, no-shell
 * @golden-test runGovernorCheck({ repoRoot: "." }).verdict -> "PASS"
 */
function readRepoGovernorConfig(resolvedRoot) {
  const cfgPath = path.join(resolvedRoot, ".agent-governor", "config.json");
  if (!fs.existsSync(cfgPath)) return { exists: false, corrupt: false, config: null, error: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { exists: true, corrupt: true, config: null, error: "config.json must be a JSON object" };
    }
    return { exists: true, corrupt: false, config: parsed, error: null };
  } catch (err) {
    return { exists: true, corrupt: true, config: null, error: String(err?.message || err) };
  }
}

export function runGovernorCheck({
  repoRoot = process.cwd(),
  maxTier0Tokens,
  requireContracts,
  persistLedger = false,
} = {}) {
  const startedAt = Date.now();
  const resolvedRoot = path.resolve(repoRoot);
  const cfgLoad = readRepoGovernorConfig(resolvedRoot);
  const repoCfg = cfgLoad.config;
  const effMaxTier0 =
    maxTier0Tokens !== undefined && Number.isFinite(Number(maxTier0Tokens))
      ? Number(maxTier0Tokens)
      : Number(repoCfg?.maxTier0Tokens || 900);
  const effRequireContracts =
    requireContracts !== undefined
      ? Boolean(requireContracts)
      : Boolean(repoCfg?.requireForensicContracts);
  const gates = {};
  const allFindings = [];

  if (cfgLoad.corrupt) {
    gates["governor-config"] = {
      verdict: "BLOCK",
      error: cfgLoad.error,
    };
    allFindings.push({
      oracle: "governor-config",
      severity: "BLOCK",
      message: `Corrupt .agent-governor/config.json (fail-closed): ${cfgLoad.error}`,
    });
  }

  // 1. Casebook 4-Tier Memory Gate
  const cb = evaluateCasebook(resolvedRoot, { maxTier0Tokens: effMaxTier0 });
  const cbVerdict = cb.status === "BLOCK" ? "BLOCK" : cb.warnings.length > 0 ? "WARN" : "PASS";
  gates.casebook = {
    verdict: cbVerdict,
    tier0Tokens: cb.tier0Tokens,
    maxTier0Tokens: cb.maxTier0Tokens,
    compiledCases: cb.counts.compiled,
    openSymptoms: cb.counts.open,
    failures: cb.failures,
    warnings: cb.warnings,
  };
  for (const f of cb.failures) {
    allFindings.push({ oracle: "casebook", severity: "BLOCK", message: f });
  }
  for (const w of cb.warnings) {
    allFindings.push({ oracle: "casebook", severity: "WARN", message: w });
  }

  // 2. Forensic Contracts & Blast-Radius Cage Gate
  const srcCandidate = path.join(resolvedRoot, "src");
  const scanTarget = fs.existsSync(srcCandidate) ? srcCandidate : resolvedRoot;
  const forensic = fs.existsSync(scanTarget)
    ? runForensicCodebaseAudit(scanTarget, { requireContracts: effRequireContracts })
    : { totalFilesScanned: 0, documentedForensicContractsCount: 0, criticalCount: 0, warningCount: 0, findings: [] };

  const forensicBlocked =
    (forensic.criticalCount || 0) > 0 ||
    (Array.isArray(forensic.findings) &&
      forensic.findings.some(
        (f) =>
          f.severity === "CRITICAL_BLOCKER" ||
          f.severity === "ERROR" ||
          (effRequireContracts && f.ruleId === "FORENSIC-CONTRACT-MISSING")
      ));
  gates["forensic-contracts"] = {
    verdict: forensicBlocked ? "BLOCK" : "PASS",
    filesScanned: forensic.totalFilesScanned || 0,
    contractsFound: forensic.documentedForensicContractsCount || 0,
    findings: forensic.findings || [],
  };
  for (const f of forensic.findings || []) {
    if (
      f.severity === "CRITICAL_BLOCKER" ||
      f.severity === "ERROR" ||
      (effRequireContracts && f.ruleId === "FORENSIC-CONTRACT-MISSING")
    ) {
      allFindings.push({
        oracle: "forensic-contracts",
        severity: "BLOCK",
        file: f.file,
        line: f.line,
        message: f.message,
      });
    }
  }

  // 3. Governed Browser SHA-256 Audit Chain Gate (if audit log exists)
  const auditCandidates = [
    path.join(resolvedRoot, ".agent-governor", "browser-audit.jsonl"),
    path.join(resolvedRoot, "audit.jsonl"),
  ];
  const existingAudit = auditCandidates.find((p) => fs.existsSync(p));
  if (existingAudit) {
    const chain = verifyAuditChain(existingAudit);
    gates["governed-browser"] = {
      verdict: chain.valid ? "PASS" : "BLOCK",
      entriesChecked: chain.count,
      auditFile: path.relative(resolvedRoot, existingAudit),
      error: chain.error || null,
    };
    if (!chain.valid) {
      allFindings.push({
        oracle: "governed-browser",
        severity: "BLOCK",
        message: `Browser audit SHA-256 chain broken in ${existingAudit}: ${chain.error}`,
      });
    }
  } else {
    gates["governed-browser"] = {
      verdict: "NO_EVIDENCE",
      entriesChecked: 0,
      searchedPaths: auditCandidates.map((p) => path.relative(resolvedRoot, p)),
      note: "No browser audit log found at searched paths; RED commit-click brake ready.",
    };
  }

  // 4. Contrast Guard WCAG 2.1 + CIELAB Verification
  const contrastCheck = verifyBuiltInContrastPalettes();
  gates["contrast-guard"] = {
    verdict: contrastCheck.pass ? "PASS" : "BLOCK",
    palettesVerified: contrastCheck.checkedCount,
    failures: contrastCheck.failures,
  };
  if (!contrastCheck.pass) {
    allFindings.push({
      oracle: "contrast-guard",
      severity: "BLOCK",
      message: `${contrastCheck.failures.length} UI color pair(s) failed WCAG 2.1 contrast.`,
    });
  }

  // 5. Autonomy Ladder Evidence Trust Gate
  const supervisionCandidates = [
    path.join(resolvedRoot, ".agent-governor", "supervision.jsonl"),
    path.join(resolvedRoot, "supervision.jsonl"),
  ];
  const existingSupervision = supervisionCandidates.find((p) => fs.existsSync(p));
  if (existingSupervision) {
    const events = parseSupervisionLog(fs.readFileSync(existingSupervision, "utf8"));
    const report = gradeEvents(events);
    const hasGradeD = (report.patterns || []).some((p) => p.grade === "D");
    gates["autonomy-ladder"] = {
      verdict: hasGradeD ? "BLOCK" : "PASS",
      eventsAnalyzed: events.length,
      patterns: report.patterns || [],
    };
    if (hasGradeD) {
      allFindings.push({
        oracle: "autonomy-ladder",
        severity: "BLOCK",
        message: "Grade D autonomy regression detected in supervision log.",
      });
    }
  } else {
    gates["autonomy-ladder"] = {
      verdict: "NO_EVIDENCE",
      eventsAnalyzed: 0,
      searchedPaths: supervisionCandidates.map((p) => path.relative(resolvedRoot, p)),
      note: "No supervision log found at searched paths (standby).",
    };
  }

  // Deterministic Backup Drive Manifest freshness oracle (0 tokens)
  const backupManifestPath = path.join(resolvedRoot, "docs", "BACKUP_GDRIVE_MANIFEST.json");
  if (fs.existsSync(backupManifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(backupManifestPath, "utf8"));
      if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
        throw new Error("BACKUP_GDRIVE_MANIFEST.json must be a JSON object");
      }
      const lastSyncMs = Date.parse(
        String(manifest.lastSyncedAt || manifest.updatedAt || manifest.lastBackupDate || ""),
      );
      const rawEntries = Array.isArray(manifest.files)
        ? manifest.files.map((item) => (typeof item === "string" ? item : item?.localPath || item?.path || ""))
        : manifest.syncedFiles && typeof manifest.syncedFiles === "object" && !Array.isArray(manifest.syncedFiles)
          ? Object.entries(manifest.syncedFiles).map(([key, val]) =>
              typeof val === "object" && val && (val.localPath || val.path) ? String(val.localPath || val.path) : key,
            )
          : null;
      if (!rawEntries || rawEntries.length === 0) {
        gates["backup-manifest"] = { verdict: "WARN", reason: "empty-or-missing-files-list" };
        allFindings.push({
          oracle: "backup-manifest",
          severity: "WARN",
          message: "BACKUP_GDRIVE_MANIFEST.json has no valid non-empty files/syncedFiles list",
        });
      } else {
        const staleFiles = [];
        const missingFiles = [];
        for (const rel of rawEntries) {
          const trimmed = String(rel || "").trim();
          if (!trimmed) {
            missingFiles.push("(empty)");
            continue;
          }
          const abs = path.resolve(resolvedRoot, trimmed);
          const workspaceParent = path.dirname(resolvedRoot);
          const inRepo = abs.startsWith(resolvedRoot + path.sep);
          const siblingMatch = /^\.\.\/([^/\\]+)\/.+/.exec(trimmed.replace(/\\/g, "/"));
          const siblingRoot = siblingMatch ? path.join(workspaceParent, siblingMatch[1]) : null;
          const inSiblingRepo =
            Boolean(siblingRoot) &&
            abs.startsWith(siblingRoot + path.sep) &&
            fs.existsSync(path.join(siblingRoot, ".git"));
          let isRegularFile = false;
          if ((inRepo || inSiblingRepo) && fs.existsSync(abs)) {
            try {
              const realAbs = fs.realpathSync(abs);
              const realBase = fs.realpathSync(inRepo ? resolvedRoot : siblingRoot);
              isRegularFile = realAbs.startsWith(realBase + path.sep) && fs.statSync(realAbs).isFile();
            } catch {
              isRegularFile = false;
            }
          }
          if (!isRegularFile) {
            missingFiles.push(trimmed);
            continue;
          }
          if (!Number.isFinite(lastSyncMs) || fs.statSync(abs).mtimeMs > lastSyncMs) {
            staleFiles.push(trimmed);
          }
        }
        if (staleFiles.length > 0 || missingFiles.length > 0) {
          gates["backup-manifest"] = { verdict: "WARN", staleFiles, missingFiles };
          allFindings.push({
            oracle: "backup-manifest",
            severity: "WARN",
            message: `BACKUP_GDRIVE_MANIFEST.json drift: ${staleFiles.length} unsynced, ${missingFiles.length} missing`,
          });
        } else {
          gates["backup-manifest"] = { verdict: "PASS", checkedFiles: rawEntries.length };
        }
      }
    } catch (err) {
      gates["backup-manifest"] = { verdict: "BLOCK", error: String(err?.message || err) };
      allFindings.push({
        oracle: "backup-manifest",
        severity: "BLOCK",
        message: `Corrupt docs/BACKUP_GDRIVE_MANIFEST.json: ${String(err?.message || err)}`,
      });
    }
  }

  const gateVerdicts = Object.values(gates).map((g) => g.verdict);
  const overallVerdict = gateVerdicts.includes("BLOCK")
    ? "BLOCK"
    : gateVerdicts.includes("WARN")
      ? "WARN"
      : "PASS";

  const thermodynamics = computeThermodynamicSavings({
    deterministicGatesExecuted: Object.keys(gates).length,
    compiledCasesCount: cb.counts.compiled,
    auditedFilesCount: forensic.totalFilesScanned || 0,
  });

  const durationMs = Date.now() - startedAt;
  const envelope = createVerdictEnvelope({
    oracle: "agent-governor-suite",
    verdict: overallVerdict,
    stratum: 0,
    tokensUsed: 0,
    summary: `Agent Governor Stratum-0 check: ${overallVerdict} across ${Object.keys(gates).length} gates in ${durationMs}ms (0 LLM tokens).`,
    findings: allFindings,
    metrics: {
      durationMs,
      ...thermodynamics,
    },
  });

  if (persistLedger) {
    const ledgerPath = path.join(resolvedRoot, ".agent-governor", "verdicts.jsonl");
    appendVerdictLedger(ledgerPath, envelope);
  }

  return {
    verdict: overallVerdict,
    durationMs,
    repoRoot: resolvedRoot,
    effectivePolicy: {
      maxTier0Tokens: effMaxTier0,
      requireContracts: effRequireContracts,
      configLoaded: Boolean(repoCfg),
    },
    gates,
    thermodynamics,
    envelope,
  };
}

/**
 * @forensic-contract
 * @id GOV-CORE-004
 * @origin CoDesigned-With-Founder
 * @invariant Generates stable Git/Claude/Codex/Gemini/Cursor adapters without clobbering user files unless force=true
 * @blast-radius zero-network, local-fs-write, no-shell
 * @golden-test initGovernorRepo({ repoRoot: tmp }).created.length >= 5 -> true
 */
export function initGovernorRepo({ repoRoot = process.cwd(), force = false } = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const created = [];
  const skipped = [];

  const writeIdempotent = (relPath, content, mode = 0o644) => {
    const full = path.join(resolvedRoot, relPath);
    if (fs.existsSync(full) && !force) {
      skipped.push(relPath);
      return;
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, { encoding: "utf8", mode });
    if (mode === 0o755) {
      try {
        fs.chmodSync(full, 0o755);
      } catch {
        // Ignore chmod on non-POSIX filesystems
      }
    }
    created.push(relPath);
  };

  writeIdempotent(
    ".agent-governor/config.json",
    JSON.stringify(
      {
        schemaVersion: "1.0.0",
        maxTier0Tokens: 900,
        requireForensicContracts: false,
        cockpit: { host: "127.0.0.1", port: 4787, telemetry: "local-only" },
      },
      null,
      2
    ) + "\n"
  );

  writeIdempotent(
    ".githooks/pre-commit",
    `#!/usr/bin/env sh
# Agent Governor — Stratum-0 Deterministic Pre-Commit Gate (0 LLM tokens)
set -eu
if command -v agent-governor >/dev/null 2>&1; then
  agent-governor check --repo . --persist
else
  npx --yes github:JavierFrancoLeal/agent-governor check --repo . --persist
fi
`,
    0o755
  );

  const stdMcpServer = {
    command: "npx",
    args: ["--yes", "github:JavierFrancoLeal/agent-governor", "mcp"],
  };

  writeIdempotent(
    ".agent-governor/adapters/claude-code.hooks.json",
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  command: "agent-governor check --repo .",
                },
              ],
            },
          ],
        },
      },
      null,
      2
    ) + "\n"
  );

  writeIdempotent(
    ".agent-governor/adapters/claude-cowork.mcp.json",
    JSON.stringify(
      {
        mcpServers: {
          "agent-governor": stdMcpServer,
        },
      },
      null,
      2
    ) + "\n"
  );

  writeIdempotent(
    ".agent-governor/adapters/codex.hooks.json",
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  command: "agent-governor check --repo .",
                },
              ],
            },
          ],
        },
      },
      null,
      2
    ) + "\n"
  );

  writeIdempotent(
    ".agent-governor/adapters/codex.config.toml",
    `# Add to ~/.codex/config.toml or .codex/config.toml (requires local agent-governor binary on PATH)
[mcp_servers.agent-governor]
command = "agent-governor"
args = ["mcp"]
`
  );

  writeIdempotent(
    ".agent-governor/adapters/dsh.mcp.json",
    JSON.stringify(
      {
        mcpServers: {
          "agent-governor": stdMcpServer,
        },
      },
      null,
      2
    ) + "\n"
  );

  writeIdempotent(
    ".agent-governor/adapters/gemini-cli.hooks.json",
    JSON.stringify(
      {
        hooks: {
          BeforeTool: [
            {
              matcher: "run_shell_command",
              hooks: [
                {
                  type: "command",
                  command: "agent-governor check --repo .",
                },
              ],
            },
          ],
        },
        mcpServers: {
          "agent-governor": stdMcpServer,
        },
      },
      null,
      2
    ) + "\n"
  );

  writeIdempotent(
    ".agent-governor/adapters/antigravity.mcp.json",
    JSON.stringify(
      {
        mcpServers: {
          "agent-governor": stdMcpServer,
        },
      },
      null,
      2
    ) + "\n"
  );

  writeIdempotent(
    ".agent-governor/adapters/cursor.mcp.json",
    JSON.stringify(
      {
        mcpServers: {
          "agent-governor": stdMcpServer,
        },
      },
      null,
      2
    ) + "\n"
  );

  writeIdempotent(
    ".agent-governor/adapters/windsurf.mcp.json",
    JSON.stringify(
      {
        mcpServers: {
          "agent-governor": stdMcpServer,
        },
      },
      null,
      2
    ) + "\n"
  );

  writeIdempotent(
    ".agent-governor/adapters/cline-roo.mcp.json",
    JSON.stringify(
      {
        mcpServers: {
          "agent-governor": stdMcpServer,
        },
      },
      null,
      2
    ) + "\n"
  );

  writeIdempotent(
    ".agent-governor/adapters/vscode-copilot.mcp.json",
    JSON.stringify(
      {
        servers: {
          "agent-governor": {
            type: "stdio",
            ...stdMcpServer,
          },
        },
      },
      null,
      2
    ) + "\n"
  );

  return { repoRoot: resolvedRoot, created, skipped };
}
