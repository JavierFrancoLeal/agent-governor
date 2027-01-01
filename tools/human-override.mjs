#!/usr/bin/env node
// Human-only, one-shot exception for a blocked DSH governance operation.
// Run this from a real terminal, outside the agent loop. The command refuses
// non-interactive stdin and requires the operator to type OVERRIDE.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { randomUUID } from "node:crypto";
import { project, revision } from "../src/brain/coordinator.mjs";
import { ensureOverrideKeyPair, signOverride } from "../src/brain/receipt-integrity.mjs";

function parseArgs(argv) {
  const out = {};
  const KNOWN_OPTIONS = new Set(["repo", "action", "reason", "expires-min", "expiresMin", "destination", "governor-root"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq > 2) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || (value.startsWith("--") && KNOWN_OPTIONS.has(value.slice(2).split("=")[0]))) {
      out[key] = true;
    } else {
      out[key] = value;
      i += 1;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const action = String(args.action || "").trim().toLowerCase();
if (!["commit", "push", "mutation"].includes(action)) {
  console.error("Usage: human-override.mjs --repo <dir> --action commit|push|mutation --reason <text> [--expires-min 15] [--destination <ref>]");
  process.exit(1);
}
if (!args.repo || !args.reason) {
  console.error("--repo and --reason are required.");
  process.exit(1);
}
if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("REFUSED: human override must be issued from an interactive terminal, outside the agent loop.");
  process.exit(2);
}

let repo;
try {
  repo = project(String(args.repo));
} catch (error) {
  console.error(`Not a Git repository: ${args.repo} (${error?.message || error})`);
  process.exit(2);
}
const revisionBefore = revision(repo.root);
const parsedExpires = Number(args.expiresMin ?? args["expires-min"] ?? 15);
if (!Number.isFinite(parsedExpires) || parsedExpires <= 0) {
  console.error("--expires-min must be a positive number.");
  process.exit(1);
}
const expiresMinutes = Math.max(1, Math.min(24 * 60, parsedExpires));
const destination = String(args.destination || "").trim();
const record = {
  version: 1,
  override_id: randomUUID(),
  repo_root: repo.root,
  revision: revisionBefore,
  action,
  destination,
  reason: String(args.reason).trim(),
  approved_by: os.userInfo().username,
  created_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + expiresMinutes * 60_000).toISOString(),
};

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
console.log("HUMAN OVERRIDE — one-shot exception");
console.log(`repository: ${record.repo_root}`);
console.log(`revision:   ${record.revision}`);
console.log(`action:     ${record.action}${destination ? ` → ${destination}` : ""}`);
console.log(`expires:    ${record.expires_at}`);
console.log(`reason:     ${record.reason}`);
const answer = await new Promise((resolve) => rl.question("Type OVERRIDE to sign and issue: ", resolve));
rl.close();
if (answer !== "OVERRIDE") {
  console.error("Override not issued.");
  process.exit(2);
}
const revisionAfter = revision(repo.root);
if (revisionAfter !== revisionBefore) {
  console.error("REFUSED: the repository changed while the override was being confirmed.");
  process.exit(2);
}
// Keep the override record and its signing key in the same governor home.
const home = process.env.AGENT_GOVERNOR_HOME || path.join(os.homedir(), ".agent-governor");
ensureOverrideKeyPair(home);
const signed = signOverride(record, { home });
const dir = path.join(home, "overrides");
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const recordPath = path.join(dir, `${signed.override_id}.json`);
fs.writeFileSync(recordPath, JSON.stringify(signed, null, 2) + "\n", { mode: 0o600, flag: "wx" });
fs.appendFileSync(
  path.join(home, "overrides-log.jsonl"),
  JSON.stringify({ event: "issued", at: new Date().toISOString(), ...signed }) + "\n",
  { mode: 0o600 }
);
console.log(JSON.stringify({ issued: recordPath, overrideId: signed.override_id, action, revision: signed.revision }, null, 2));
