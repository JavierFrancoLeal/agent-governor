#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { runGovernorCheck, initGovernorRepo } from "./governor.mjs";
import { createCockpitServer } from "./cockpit.mjs";
import { evaluateRedFirst, evaluateRedToGreen } from "./engines/red-first-gate.mjs";
import { verifySourcePin } from "./engines/forensic-contracts.mjs";
import { evaluateClickGate } from "./engines/governed-browser.mjs";
import { auditColorPair } from "./engines/contrast-guard.mjs";
import { runBrainCli } from "./brain/cli.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NOOP_FLAGS = new Set(["--help", "-h", "--version", "-V"]);
// Options that consume the next argv element, per subcommand: its value must never be read as a
// flag, and an option of another subcommand must never hide a --help request either.
const VALUE_OPTS_BY_SUB = {
  init: new Set(["--repo"]),
  check: new Set(["--repo", "--max-tier0"]),
  "red-first": new Set(["--repo", "--base", "--oracle", "--cmd", "--symbol"]),
  "red-to-green": new Set(["--repo", "--base", "--head", "--oracle", "--cmd", "--symbol"]),
  "source-pin": new Set(["--file", "--quote"]),
  "browser-click": new Set(["--selector", "--label", "--href"]),
  contrast: new Set(["--fg", "--bg"]),
  cockpit: new Set(["--repo", "--host", "--port"]),
  // `brain` delegates to the brain CLI, which scans its own options.
  brain: new Set([]),
};

function findNoopFlag(args, sub = "") {
  const valueOpts = VALUE_OPTS_BY_SUB[sub] || new Set();
  for (let i = 0; i < args.length; i += 1) {
    if (valueOpts.has(args[i])) {
      // A long option is never a value: `check --max-tier0 --help` must print help instead of
      // running check with a flag it cannot parse. A short token such as -h stays a value, so a
      // real quote or selector that looks like a flag is never hijacked.
      const next = args[i + 1];
      if (next !== undefined && next.startsWith("--")) continue;
      i += 1;
      continue;
    }
    if (NOOP_FLAGS.has(args[i])) return args[i];
  }
  return undefined;
}

function getFlag(args, name, fallback = null) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
  }
  return fallback;
}

function getMultiFlag(args, name) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name && i + 1 < args.length) out.push(args[i + 1]);
    else if (args[i].startsWith(`${name}=`)) out.push(args[i].slice(name.length + 1));
  }
  return out;
}

function printHelp() {
  console.log(`agent-governor v1.1.1 — Watt's Deterministic Governor for Autonomous Coding Agents
Zero Dependencies · Apache-2.0 · 100% Local-First (127.0.0.1)

Usage:
  agent-governor init [--repo <dir>] [--force]
  agent-governor check [--repo <dir>] [--max-tier0 <tokens>] [--require-contracts] [--persist] [--json]
  agent-governor red-first --repo <dir> --oracle <relPath> --cmd "<testCmd>" [--base HEAD] [--symbol <fn>]
  agent-governor red-to-green --repo <dir> --base <ref> [--head <ref>] --oracle <relPath> --cmd "<testCmd>"
  agent-governor source-pin --file <path> --quote "<exact literal substring>"
  agent-governor browser-click --selector <css> --label "<button text>"
  agent-governor contrast --fg "<#hex>" --bg "<#hex|gradient>" [--large]
  agent-governor cockpit [--repo <dir>] [--port 4787]
  agent-governor brain <status|capsule|models|health|policy|context|audit|council|resume|arbitrate|lock-status|recover>
  agent-governor mcp`);
}

async function main() {
  const args = process.argv.slice(2);
  const sub = args[0];

  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    printHelp();
    process.exit(0);
  }

  if (sub === "--version" || sub === "-v") {
    console.log("1.1.1");
    process.exit(0);
  }

  // P6: --help/-h/--version must never execute anything, in any subcommand.
  const noopFlag = findNoopFlag(args.slice(1), sub);
  if (noopFlag) {
    if (sub === "brain") {
      await runBrainCli(args.slice(1));
      return;
    }
    if (noopFlag === "--version" || noopFlag === "-V") {
      console.log("1.1.1");
      process.exit(0);
    }
    printHelp();
    process.exit(0);
  }

  if (sub === "init") {
    const repoRoot = getFlag(args, "--repo", process.cwd());
    const force = args.includes("--force");
    const res = initGovernorRepo({ repoRoot, force });
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  }

  if (sub === "check" || sub === "doctor") {
    const repoRoot = getFlag(args, "--repo", process.cwd());
    const rawMaxTier0 = getFlag(args, "--max-tier0", null);
    const maxTier0Tokens = rawMaxTier0 !== null ? Number(rawMaxTier0) : undefined;
    const requireContracts = args.includes("--require-contracts") ? true : undefined;
    const persistLedger = args.includes("--persist");
    const asJson = args.includes("--json");

    const res = runGovernorCheck({ repoRoot, maxTier0Tokens, requireContracts, persistLedger });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[Agent Governor] Verdict: ${res.verdict} (${res.durationMs}ms · 0 LLM tokens · ~${res.thermodynamics.estimatedTokensSaved} tok saved)`);
      for (const [name, g] of Object.entries(res.gates)) {
        console.log(`  - ${name.padEnd(20)} [${g.verdict}]`);
      }
      if (res.envelope.findings.length > 0) {
        console.log("\nFindings:");
        for (const f of res.envelope.findings) {
          console.log(`  [${f.severity}] (${f.oracle}) ${f.message}`);
        }
      }
    }
    if (res.verdict === "BLOCK") {
      const reasons = res.envelope.findings
        .filter((f) => f.severity === "BLOCK")
        .map((f) => `[${f.oracle}] ${f.message}`)
        .join("; ");
      process.stderr.write(`[Agent Governor BLOCK] ${reasons || res.envelope.summary}\n`);
    }
    process.exit(res.verdict === "BLOCK" ? 2 : 0);
  }

  if (sub === "red-first") {
    const res = evaluateRedFirst({
      repoRoot: getFlag(args, "--repo", process.cwd()),
      baseRef: getFlag(args, "--base", "HEAD"),
      oraclePath: getFlag(args, "--oracle", ""),
      oracleCmd: getFlag(args, "--cmd", ""),
      targetSymbols: getMultiFlag(args, "--symbol"),
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 2);
  }

  if (sub === "red-to-green") {
    const res = evaluateRedToGreen({
      repoRoot: getFlag(args, "--repo", process.cwd()),
      baseRef: getFlag(args, "--base", "HEAD~1"),
      headRef: getFlag(args, "--head", null),
      oraclePath: getFlag(args, "--oracle", ""),
      oracleCmd: getFlag(args, "--cmd", ""),
      targetSymbols: getMultiFlag(args, "--symbol"),
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 2);
  }

  if (sub === "source-pin") {
    const file = path.resolve(String(getFlag(args, "--file", "")));
    const quote = String(getFlag(args, "--quote", ""));
    if (!fs.existsSync(file)) {
      console.error(`File not found: ${file}`);
      process.exit(2);
    }
    const res = verifySourcePin({
      sourceText: fs.readFileSync(file, "utf8"),
      quote,
      sourceLabel: file,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.verified === true ? 0 : 2);
  }

  if (sub === "browser-click") {
    const res = evaluateClickGate({
      selector: getFlag(args, "--selector", "button"),
      label: getFlag(args, "--label", ""),
      isSubmit: args.includes("--submit"),
      href: getFlag(args, "--href", ""),
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.allowed ? 0 : 2);
  }

  if (sub === "contrast") {
    const res = auditColorPair({
      fg: getFlag(args, "--fg", "#0f172a"),
      bg: getFlag(args, "--bg", "#ffffff"),
      isLargeText: args.includes("--large"),
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.pass ? 0 : 2);
  }

  if (sub === "cockpit") {
    const repoRoot = getFlag(args, "--repo", process.cwd());
    const host = getFlag(args, "--host", "127.0.0.1");
    const port = Number(getFlag(args, "--port", 4787));
    const { server, host: safeHost } = createCockpitServer({ repoRoot, host, port });
    server.listen(port, safeHost, () => {
      const actualPort = server.address().port;
      console.log(`Agent Governor Cockpit listening strictly on http://${safeHost}:${actualPort} (local-only, zero telemetry)`);
    });
    return;
  }

  if (sub === "brain") {
    await runBrainCli(args.slice(1));
    return;
  }

  if (sub === "mcp") {
    const child = spawn(process.execPath, [path.join(__dirname, "mcp-server.mjs")], {
      stdio: "inherit",
    });
    child.on("exit", (code) => process.exit(code ?? 0));
    return;
  }

  console.error(`Unknown subcommand: ${sub}`);
  printHelp();
  process.exit(2);
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
