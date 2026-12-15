/**
 * Stratum-0 Deterministic Capability Radar (0 LLM tokens).
 * Applies the Casebook Entropy Law to AI vendor updates:
 * - Whitelist of active local ecosystems ONLY (e.g., antigravity, codex, dsh)
 * - Version/model-slug deduplication against persistent state (silent on no-change)
 * - Hard anti-FOMO budget ceiling (maxCandidatesPerWeek = 3)
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveGovernorHome } from './health.mjs';

export const DEFAULT_RADAR_STATE_PATH = join(resolveGovernorHome(), 'radar-state.json');
export const DEFAULT_MAX_CANDIDATES = 3;

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function probeVersion(bin, args = ['--version']) {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n')[0] || '';
  } catch {
    return '';
  }
}

export function collectLocalCapabilitySnapshot({
  homeDir = homedir(),
  activeEcosystems = ['antigravity', 'codex', 'dsh'],
  probeCli = true,
} = {}) {
  const active = new Set(activeEcosystems);
  const snapshot = {};

  if (active.has('codex')) {
    const cache = readJsonSafe(join(homeDir, '.codex', 'models_cache.json'));
    const models = Array.isArray(cache?.models)
      ? [...new Set(cache.models.map((m) => m.slug || m.id).filter(Boolean))].sort()
      : [];
    snapshot.codex = {
      cliVersion: probeCli ? probeVersion('codex') : '',
      models,
      readable: cache !== null,
    };
  }

  if (active.has('antigravity')) {
    const cache = readJsonSafe(join(homeDir, '.dsh', 'antigravity', 'models-cache.json'));
    const fromList = Array.isArray(cache?.models)
      ? cache.models.map((m) => m.id || m.slug || m.label).filter(Boolean)
      : [];
    const fromTiers =
      cache?.tiers && typeof cache.tiers === 'object'
        ? Object.values(cache.tiers)
            .map((t) => (typeof t === 'string' ? t : t?.id || t?.slug || t?.model))
            .filter(Boolean)
        : [];
    const models = [...new Set([...fromList, ...fromTiers])].sort();
    snapshot.antigravity = {
      cliVersion: probeCli ? probeVersion('agy') : '',
      models,
      readable: cache !== null,
    };
  }

  if (active.has('dsh')) {
    snapshot.dsh = {
      cliVersion: probeCli ? probeVersion('dsh') : '',
      models: [],
      readable: true,
    };
  }

  return snapshot;
}

export function diffCapabilitySnapshots(prev = {}, next = {}) {
  const deltas = [];
  for (const [eco, curr] of Object.entries(next)) {
    const old = prev?.[eco] || { cliVersion: '', models: [] };
    if (curr.cliVersion && curr.cliVersion !== old.cliVersion) {
      deltas.push({
        ecosystem: eco,
        kind: 'cli-version',
        previous: old.cliVersion || null,
        current: curr.cliVersion,
      });
    }
    const oldSet = new Set(Array.isArray(old.models) ? old.models : []);
    for (const m of new Set(Array.isArray(curr.models) ? curr.models : [])) {
      if (!oldSet.has(m)) {
        deltas.push({
          ecosystem: eco,
          kind: 'new-model',
          previous: null,
          current: m,
        });
      }
    }
  }
  return deltas;
}

export function runCapabilityRadar({
  homeDir = homedir(),
  statePath = '',
  activeEcosystems = ['antigravity', 'codex', 'dsh'],
  maxCandidates = DEFAULT_MAX_CANDIDATES,
  save = false,
  probeCli = true,
} = {}) {
  const resolvedStatePath =
    statePath ||
    (homeDir === homedir()
      ? join(resolveGovernorHome(), 'radar-state.json')
      : join(homeDir, existsSync(join(homeDir, '.agent-governor')) ? '.agent-governor' : '.brain-coordinator', 'radar-state.json'));
  const prevState = readJsonSafe(resolvedStatePath);
  const snapshot = collectLocalCapabilitySnapshot({ homeDir, activeEcosystems, probeCli });

  const isBaseline = !prevState || !prevState.snapshot;
  const deltas = isBaseline ? [] : diffCapabilitySnapshots(prevState.snapshot, snapshot);
  const nowMs = Date.now();
  const WEEK_MS = 7 * 86400 * 1000;
  const prevWindowMs = prevState?.weeklyWindowStart ? Date.parse(prevState.weeklyWindowStart) : 0;
  const sameWeek = Number.isFinite(prevWindowMs) && prevWindowMs > 0 && nowMs - prevWindowMs < WEEK_MS;
  const weeklyWindowStart = sameWeek ? prevState.weeklyWindowStart : new Date(nowMs).toISOString();
  const prevWeeklyCount = sameWeek ? Number(prevState?.weeklySurfacedCount || 0) : 0;
  const remainingWeeklyBudget = Math.max(0, maxCandidates - prevWeeklyCount);
  const cappedDeltas = deltas.slice(0, remainingWeeklyBudget);
  const weeklySurfacedCount = prevWeeklyCount + cappedDeltas.length;
  const updatedAt = new Date(nowMs).toISOString();

  if (save) {
    // Preserve disabled ecosystems' snapshots and only advance surfaced deltas so overflow stays queued
    const mergedSnapshot = { ...(prevState?.snapshot || {}) };
    if (isBaseline) {
      for (const [eco, curr] of Object.entries(snapshot)) {
        mergedSnapshot[eco] = {
          cliVersion: curr.cliVersion || '',
          models: Array.isArray(curr.models) ? curr.models : [],
        };
      }
    } else {
      for (const [eco, curr] of Object.entries(snapshot)) {
        const prevEco = prevState?.snapshot?.[eco];
        const prevModels = new Set(Array.isArray(prevEco?.models) ? prevEco.models : []);
        let cliVersion = prevEco?.cliVersion || '';
        for (const d of cappedDeltas) {
          if (d.ecosystem !== eco) continue;
          if (d.kind === 'cli-version') cliVersion = d.current;
          if (d.kind === 'new-model') prevModels.add(d.current);
        }
        mergedSnapshot[eco] = { cliVersion, models: [...prevModels].sort() };
      }
    }
    mkdirSync(dirname(resolvedStatePath), { recursive: true, mode: 0o700 });
    const tmp = `${resolvedStatePath}.${randomUUID()}`;
    writeFileSync(
      tmp,
      JSON.stringify(
        {
          version: 1,
          activeEcosystems,
          maxCandidates,
          weeklyWindowStart,
          weeklySurfacedCount,
          updatedAt,
          snapshot: mergedSnapshot,
        },
        null,
        2,
      ) + '\n',
      { mode: 0o600, flag: 'wx' },
    );
    renameSync(tmp, resolvedStatePath);
  }

  return {
    status: isBaseline ? 'BASELINE_INITIALIZED' : cappedDeltas.length > 0 ? 'DELTAS_DETECTED' : 'NO_CHANGES',
    activeEcosystems,
    maxCandidates,
    weeklyWindowStart,
    weeklySurfacedCount,
    totalDeltaCount: deltas.length,
    cappedDeltas,
    droppedByBudgetCount: Math.max(0, deltas.length - cappedDeltas.length),
    snapshot,
    statePath: resolvedStatePath,
    updatedAt,
  };
}
