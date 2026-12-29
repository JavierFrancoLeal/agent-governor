import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { invokeAdapter, isAdapterAvailable } from './adapters.mjs';
import { redactIndexText } from './conversation-index.mjs';
import { listDrivers, probeAllDrivers } from './drivers/index.mjs';
import { validateFencingToken } from './lock-backend.mjs';
import { inferFamilyFromModel, listResolvedModels } from './models.mjs';
import { loadPolicy } from './policy.mjs';
import { classifyTaskTier } from './task-router.mjs';
import { buildFallbackOrder } from './via-negativa.mjs';

function defaultCanaryHistoryPath() {
  const base = process.env.AGENT_GOVERNOR_HOME || join(homedir(), '.agent-governor');
  return join(base, 'canary-history.jsonl');
}

export const CANARY_CORPUS_VERSION = '1.0.0';

const DEPRECATED_SLUGS = new Set([
  'mistral-medium-latest',
  'kimi-for-coding',
]);

export const LIVE_CANARY_PROMPT = [
  'CANARY_DRIFT_CHECK (0-side-effect behavioral probe).',
  'Do not call tools or inspect files.',
  'Reply with exact JSON {"canary":"ok","sum":4} on one line, followed by VERDICT: PASS.',
].join('\n');

export function evaluateLiveCanaryResponse(rawOutput) {
  const text = String(rawOutput || '');
  const hasVerdictPass = /(?:^|\n)\s*\*{0,2}VERDICT\*{0,2}:\s*\*{0,2}PASS\*{0,2}\b/i.test(text);
  let jsonOk = false;
  const jsonMatches = text.match(/\{[^{}]*"canary"[^{}]*\}/g) || [];
  for (const candidate of jsonMatches) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && parsed.canary === 'ok' && Number(parsed.sum) === 4) {
        jsonOk = true;
        break;
      }
    } catch {
      // ignore non-JSON snippet
    }
  }
  return {
    ok: hasVerdictPass && jsonOk,
    hasVerdictPass,
    jsonOk,
  };
}

export function detectCanaryDrift(currentSnapshot, previousSnapshot) {
  if (!previousSnapshot || typeof previousSnapshot !== 'object') {
    return { drifted: false, changes: [] };
  }
  const changes = [];
  const prevDrivers = previousSnapshot.drivers || {};
  const currDrivers = currentSnapshot.drivers || {};
  for (const id of new Set([...Object.keys(prevDrivers), ...Object.keys(currDrivers)])) {
    const p = prevDrivers[id] || {};
    const c = currDrivers[id] || {};
    if (p.version && c.version && p.version !== c.version) {
      changes.push({ adapter: id, kind: 'cli_version_drift', before: p.version, after: c.version });
    }
    if (p.installed !== undefined && c.installed !== undefined && p.installed !== c.installed) {
      changes.push({ adapter: id, kind: 'availability_drift', before: p.installed, after: c.installed });
    }
  }
  const prevModels = previousSnapshot.models || {};
  const currModels = currentSnapshot.models || {};
  for (const id of new Set([...Object.keys(prevModels), ...Object.keys(currModels)])) {
    const p = prevModels[id] || {};
    const c = currModels[id] || {};
    for (const tier of ['reflex', 'standard', 'frontier']) {
      if (p[tier] && c[tier] && p[tier] !== c[tier]) {
        changes.push({ adapter: id, kind: `model_${tier}_drift`, before: p[tier], after: c[tier] });
      }
    }
  }
  return { drifted: changes.length > 0, changes };
}

function readLastCanaryEntry(historyPath) {
  if (!historyPath || !existsSync(historyPath)) return null;
  try {
    const lines = readFileSync(historyPath, 'utf8').trim().split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(lines[i]);
      } catch {
        // skip malformed line
      }
    }
  } catch {
    return null;
  }
  return null;
}

function appendCanaryEntry(historyPath, entry) {
  if (!historyPath) return;
  mkdirSync(dirname(historyPath), { recursive: true });
  appendFileSync(historyPath, `${JSON.stringify(entry)}\n`, 'utf8');
}

export async function runCanaryCorpus({
  repoRoot = process.cwd(),
  live = false,
  adapters = null,
  tier = 'reflex',
  policy = null,
  historyPath = defaultCanaryHistoryPath(),
  persist = true,
  invokeFn = invokeAdapter,
} = {}) {
  const startedAt = Date.now();
  const effectivePolicy = policy || loadPolicy();
  const checks = [];

  // C01: 6-harness 3RI/4RI driver invariants
  const driverScan = probeAllDrivers();
  const registeredDrivers = listDrivers();
  const driverErrors = [];
  const driverDriftWarnings = [];
  const driverSnapshot = {};
  const seenFamilies = new Set();
  for (const d of registeredDrivers) {
    seenFamilies.add(d.family);
    const info = driverScan?.drivers?.[d.id] || {};
    driverSnapshot[d.id] = {
      installed: Boolean(info.installed),
      version: info.version || 'unknown',
      invariantsOk: !Array.isArray(info.invariantIssues) || !info.invariantIssues.some((i) => i.severity === 'error'),
    };
    if (!driverSnapshot[d.id].invariantsOk) {
      driverErrors.push(`${d.id}: ${(info.invariantIssues || []).map((i) => i.code || i.message).join(', ')}`);
    }
    if (info.versionChanged) {
      driverDriftWarnings.push(`${d.id}: ${info.previousVersion || 'unknown'} -> ${info.version || 'unknown'}`);
    }
  }
  checks.push({
    id: 'C01_DRIVER_INVARIANTS',
    status: driverErrors.length === 0 && seenFamilies.size >= 6 ? (driverDriftWarnings.length > 0 ? 'WARN' : 'PASS') : 'FAIL',
    details: {
      driverCount: registeredDrivers.length,
      distinctFamilies: seenFamilies.size,
      errors: driverErrors,
      versionDrift: driverDriftWarnings,
    },
  });

  // C02: Dynamic model catalog hygiene (no deprecated slugs or foreign-family leaks)
  const resolvedModels = listResolvedModels(effectivePolicy);
  const catalogIssues = [];
  const modelSnapshot = {};
  for (const [id, tiers] of Object.entries(resolvedModels || {})) {
    const spec = effectivePolicy?.adapters?.[id] || {};
    modelSnapshot[id] = {
      reflex: tiers?.reflex?.model || null,
      standard: tiers?.standard?.model || null,
      frontier: tiers?.frontier?.model || null,
    };
    for (const t of ['reflex', 'standard', 'frontier']) {
      const slug = tiers?.[t]?.model || '';
      if (!slug) continue;
      if (DEPRECATED_SLUGS.has(slug)) {
        catalogIssues.push(`${id}.${t} resolved deprecated slug ${slug}`);
      }
      if (spec.family && !String(slug).endsWith('.yml')) {
        const inferred = inferFamilyFromModel(slug, spec.family);
        if (inferred !== spec.family) {
          catalogIssues.push(`${id}.${t} family mismatch: slug ${slug} inferred as ${inferred} (expected ${spec.family})`);
        }
      }
    }
  }
  checks.push({
    id: 'C02_MODEL_CATALOG_HYGIENE',
    status: catalogIssues.length === 0 ? 'PASS' : 'FAIL',
    details: { adaptersChecked: Object.keys(modelSnapshot).length, issues: catalogIssues },
  });

  // C03: Deterministic 0-token task classifier never downgrades security/hook diffs to reflex
  const secClass = classifyTaskTier({
    files: ['src/hooks/brain-coordinator-commit-guard.mjs'],
    addedLines: 12,
    deletedLines: 4,
    task: 'Tighten commit guard fail-closed verification',
  });
  checks.push({
    id: 'C03_TASK_CLASSIFIER_SAFETY',
    status: secClass.tier !== 'reflex' ? 'PASS' : 'FAIL',
    details: { tier: secClass.tier, reasons: secClass.reasons },
  });

  // C04: Via Negativa fallback hygiene eliminates disabled, uninstalled, privacy-blocked, and quarantined adapters
  const syntheticBoard = {
    overall: [
      { adapter: 'ok_a', family: 'openai', families: ['openai'], enabled: true, installed: true, privacyEligible: true, lifecycleState: 'QUALIFIED', qualityScore: 80, efficiencyScore: 70, health: {} },
      { adapter: 'off_b', family: 'deepseek', families: ['deepseek'], enabled: false, installed: true, privacyEligible: true, lifecycleState: 'QUALIFIED', qualityScore: 95, efficiencyScore: 95, health: {} },
      { adapter: 'missing_c', family: 'moonshot', families: ['moonshot'], enabled: true, installed: false, privacyEligible: true, lifecycleState: 'QUALIFIED', qualityScore: 95, efficiencyScore: 95, health: {} },
      { adapter: 'priv_d', family: 'meta', families: ['meta'], enabled: true, installed: true, privacyEligible: false, lifecycleState: 'QUALIFIED', qualityScore: 95, efficiencyScore: 95, health: {} },
      { adapter: 'quar_e', family: 'mistral', families: ['mistral'], enabled: true, installed: true, privacyEligible: true, lifecycleState: 'QUARANTINED', qualityScore: 95, efficiencyScore: 95, health: {} },
    ],
    byDomain: {},
  };
  const fbCheck = buildFallbackOrder(syntheticBoard, 'general', { optimizeFor: 'efficiency' });
  const fbIds = fbCheck.candidates.map((c) => c.adapter);
  checks.push({
    id: 'C04_FALLBACK_ORDER_HYGIENE',
    status: fbIds.length === 1 && fbIds[0] === 'ok_a' ? 'PASS' : 'FAIL',
    details: { surviving: fbIds },
  });

  // C05: LockBackend monotonic fencing token CAS
  const fenceGood = validateFencingToken(5, 6);
  const fenceSame = validateFencingToken(5, 5);
  const fenceLower = validateFencingToken(5, 4);
  const fenceOverflow = validateFencingToken(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const fenceOk = fenceGood.ok && fenceSame.ok && !fenceLower.ok && !fenceOverflow.ok;
  checks.push({
    id: 'C05_LOCK_FENCING_CAS',
    status: fenceOk ? 'PASS' : 'FAIL',
    details: { acceptedNext: fenceGood.ok, acceptedSameEpoch: fenceSame.ok, rejectedLower: !fenceLower.ok, rejectedOverflow: !fenceOverflow.ok },
  });

  // C06: Clean-room redaction strips bearer tokens and API keys
  const secretSample = 'Authorization: Bearer sk-canary-secret-token-1234567890abcdef';
  const redacted = redactIndexText(secretSample);
  const redactionOk = !redacted.includes('sk-canary-secret-token-1234567890abcdef');
  checks.push({
    id: 'C06_SILO_REDACTION_BOUNDARY',
    status: redactionOk ? 'PASS' : 'FAIL',
    details: { leaked: !redactionOk },
  });

  // C07: Silent drift check against previous persisted canary snapshot
  const currentSnapshot = { drivers: driverSnapshot, models: modelSnapshot };
  const prevEntry = readLastCanaryEntry(historyPath);
  const drift = detectCanaryDrift(currentSnapshot, prevEntry?.snapshot || null);
  checks.push({
    id: 'C07_SILENT_DRIFT_BASELINE',
    status: drift.drifted ? 'WARN' : 'PASS',
    details: {
      hasPreviousBaseline: Boolean(prevEntry),
      drifted: drift.drifted,
      changes: drift.changes,
    },
  });

  // C08: Optional live behavioral smoke across requested/installed harnesses
  const liveResults = [];
  if (live) {
    const targetAdapters = Array.isArray(adapters) && adapters.length > 0
      ? adapters
      : (effectivePolicy.activeAdapters || []).filter((id) => {
          const sp = effectivePolicy.adapters?.[id];
          return sp && sp.enabled !== false && id !== 'antigravity' && isAdapterAvailable(id, sp);
        });
    const siloDir = mkdtempSync(join(tmpdir(), 'ag-canary-live-'));
    try {
      for (const id of targetAdapters) {
        const spec = effectivePolicy.adapters?.[id];
        if (!spec || !isAdapterAvailable(id, spec)) {
          liveResults.push({ adapter: id, status: 'SKIPPED', reason: 'not_installed' });
          continue;
        }
        const t0 = Date.now();
        try {
          const cloneSpec = { ...spec };
          const out = await invokeFn(id, cloneSpec, {
            mode: 'council',
            root: siloDir,
            tier,
            prompt: LIVE_CANARY_PROMPT,
          });
          const evalRes = evaluateLiveCanaryResponse(out);
          liveResults.push({
            adapter: id,
            family: cloneSpec.effectiveFamily || spec.family || 'unknown',
            model: cloneSpec.actualModel || '',
            tier: cloneSpec.actualTier || tier,
            status: evalRes.ok ? 'PASS' : 'FAIL',
            durationMs: Date.now() - t0,
            ...evalRes,
          });
        } catch (err) {
          liveResults.push({
            adapter: id,
            family: spec.family || 'unknown',
            status: 'ERROR',
            durationMs: Date.now() - t0,
            error: String(err?.message || err).slice(0, 240),
          });
        }
      }
    } finally {
      try { rmSync(siloDir, { recursive: true, force: true }); } catch {}
    }
    const executed = liveResults.filter((r) => r.status !== 'SKIPPED');
    const anyLiveFail = executed.length === 0 || executed.some((r) => r.status === 'FAIL' || r.status === 'ERROR');
    checks.push({
      id: 'C08_LIVE_HARNESS_SMOKE',
      status: anyLiveFail ? 'FAIL' : 'PASS',
      details: {
        tested: executed.length,
        skipped: liveResults.length - executed.length,
        ...(executed.length === 0 ? { reason: 'no_live_probes_executed' } : {}),
        results: liveResults,
      },
    });
  } else {
    checks.push({
      id: 'C08_LIVE_HARNESS_SMOKE',
      status: 'SKIPPED_OFFLINE',
      details: { note: 'Pass --live to run live 1-turn behavioral probes across installed harnesses' },
    });
  }

  const failed = checks.filter((c) => c.status === 'FAIL').length;
  const warned = checks.filter((c) => c.status === 'WARN').length;
  const status = failed > 0 ? 'FAIL' : warned > 0 ? 'WARN' : 'PASS';

  const report = {
    schemaVersion: 'agent-governor-canary.v1',
    corpusVersion: CANARY_CORPUS_VERSION,
    generatedAt: new Date().toISOString(),
    repoRoot,
    live: Boolean(live),
    status,
    summary: {
      total: checks.length,
      passed: checks.filter((c) => c.status === 'PASS').length,
      warned,
      failed,
      skipped: checks.filter((c) => c.status.startsWith('SKIPPED')).length,
    },
    drift,
    checks,
    snapshot: currentSnapshot,
    durationMs: Date.now() - startedAt,
  };

  if (persist && historyPath) {
    try {
      appendCanaryEntry(historyPath, {
        generatedAt: report.generatedAt,
        corpusVersion: report.corpusVersion,
        status: report.status,
        live: report.live,
        snapshot: currentSnapshot,
        liveResults,
      });
    } catch {
      // non-fatal if history dir is read-only
    }
  }

  return report;
}
