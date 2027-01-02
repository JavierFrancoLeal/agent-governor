#!/usr/bin/env node
/**
 * Provenance & SHA-256 Sync Verifier for Agent Governor's 7 Deterministic Engines.
 * Generates or verifies UPSTREAM_MANIFEST.json so vendored zero-dependency engines
 * never silently drift from their standalone upstream repositories.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MANIFEST_PATH = path.join(REPO_ROOT, "UPSTREAM_MANIFEST.json");

const ENGINES = [
  {
    id: "red-first-gate",
    localPath: "src/engines/red-first-gate.mjs",
    upstreamRepo: "https://github.com/JavierFrancoLeal/red-first-gate",
    mode: "verbatim-core",
  },
  {
    id: "dual-brain-guard",
    localPath: "src/engines/dual-brain-guard.mjs",
    upstreamRepo: "https://github.com/JavierFrancoLeal/dual-brain-guard",
    mode: "extended-brain-coordinator-v2",
  },
  {
    id: "casebook",
    localPath: "src/engines/casebook.mjs",
    upstreamRepo: "https://github.com/JavierFrancoLeal/casebook",
    mode: "hardened-pure-module-CASE-001",
  },
  {
    id: "forensic-contracts",
    localPath: "src/engines/forensic-contracts.mjs",
    upstreamRepo: "https://github.com/JavierFrancoLeal/forensic-contracts",
    mode: "verbatim-core",
  },
  {
    id: "governed-browser",
    localPath: "src/engines/governed-browser.mjs",
    upstreamRepo: "https://github.com/JavierFrancoLeal/governed-browser",
    mode: "verbatim-core",
  },
  {
    id: "contrast-guard",
    localPath: "src/engines/contrast-guard.mjs",
    upstreamRepo: "https://github.com/JavierFrancoLeal/contrast-guard",
    mode: "pure-math-node18-subset",
  },
  {
    id: "autonomy-ladder",
    localPath: "src/engines/autonomy-ladder.mjs",
    upstreamRepo: "https://github.com/JavierFrancoLeal/autonomy-ladder",
    mode: "verbatim-core",
  },
  {
    id: "brain-coordinator",
    localPath: "src/engines/brain-coordinator.mjs",
    extraPaths: [
      "src/brain/coordinator.mjs",
      "src/brain/health.mjs",
      "src/brain/models.mjs",
      "src/brain/task-router.mjs",
      "src/brain/via-negativa.mjs",
      "src/brain/lock-backend.mjs",
      "src/brain/policy.mjs",
      "src/brain/capsule.mjs",
      "src/brain/council-preflight.mjs",
      "src/brain/adapters.mjs",
      "src/brain/doctor.mjs",
      "src/brain/drivers/index.mjs",
      "src/brain/drivers/antigravity.mjs",
      "src/brain/drivers/codex.mjs",
      "src/brain/drivers/dsh.mjs",
      "src/brain/drivers/mistral-vibe.mjs",
      "src/brain/drivers/glm-vibe.mjs",
      "src/brain/drivers/minimax.mjs",
      "src/brain/drivers/kimi.mjs",
      "src/brain/budget.mjs",
      "src/brain/radar.mjs",
      "src/brain/relay.mjs",
      "src/brain/symmetric.mjs",
      "src/brain/task-ledger.mjs",
      "src/brain/host-state.mjs",
      "src/brain/conversation-index.mjs",
      "src/brain/cli.mjs",
      "src/brain/receipt-integrity.mjs",
    ],
    upstreamRepo: "https://github.com/JavierFrancoLeal/agent-governor",
    mode: "native-unified-v3",
  },
];

function sha256File(absPath) {
  return createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
}

function sha256Engine(eng) {
  const paths = [eng.localPath, ...(eng.extraPaths || [])];
  if (paths.length === 1) {
    const abs = path.join(REPO_ROOT, paths[0]);
    if (!fs.existsSync(abs)) throw new Error(`Missing engine file: ${paths[0]}`);
    return { sha256: sha256File(abs), bytes: fs.statSync(abs).size };
  }
  const h = createHash("sha256");
  let totalBytes = 0;
  for (const rel of paths) {
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs)) throw new Error(`Missing engine file: ${rel}`);
    const buf = fs.readFileSync(abs);
    totalBytes += buf.length;
    h.update(rel + "\0");
    h.update(buf);
  }
  return { sha256: h.digest("hex"), bytes: totalBytes };
}

const checkMode = process.argv.includes("--check");

const computed = ENGINES.map((eng) => {
  const { sha256, bytes } = sha256Engine(eng);
  return {
    ...eng,
    sha256,
    bytes,
  };
});

if (checkMode) {
  if (!fs.existsSync(MANIFEST_PATH)) {
    console.error("UPSTREAM_MANIFEST.json missing.");
    process.exit(2);
  }
  const saved = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  for (const item of computed) {
    const match = (saved.engines || []).find((e) => e.id === item.id);
    if (!match || match.sha256 !== item.sha256) {
      console.error(`SHA-256 mismatch for ${item.id}: expected ${match?.sha256}, got ${item.sha256}`);
      process.exit(2);
    }
  }
  console.log(`PROVENANCE CHECK PASSED: ${computed.length}/${ENGINES.length} deterministic engines match SHA-256 pins.`);
  process.exit(0);
}

const manifest = {
  schemaVersion: "1.0.0",
  suite: "@franco/agent-governor",
  license: "Apache-2.0",
  engines: computed,
};

fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + "\n", "utf8");
console.log(`Wrote UPSTREAM_MANIFEST.json (${computed.length} engines pinned).`);
