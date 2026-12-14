/**
 * Stratum-0 Deterministic Backpack Budget & Session Hygiene Gate (0 LLM tokens).
 * Replaces static plugin denylists with hard numeric budgets + whitelists so
 * newly installed/updated heavy plugins or marathon threads are caught immediately.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_BUDGET = {
  maxEnabledPluginRuleBytes: 3000,
  maxSinglePluginRuleBytes: 1500,
  maxActiveMcpServers: 3,
  maxTranscriptBytes: 350_000,
};

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function checkBackpackBudget({
  homeDir = homedir(),
  pluginsDir = '',
  configPath = '',
  mcpConfigPath = '',
  transcriptPath = '',
  maxEnabledPluginRuleBytes = DEFAULT_BUDGET.maxEnabledPluginRuleBytes,
  maxSinglePluginRuleBytes = DEFAULT_BUDGET.maxSinglePluginRuleBytes,
  maxActiveMcpServers = DEFAULT_BUDGET.maxActiveMcpServers,
  maxTranscriptBytes = DEFAULT_BUDGET.maxTranscriptBytes,
} = {}) {
  const geminiCfgRoot = join(homeDir, '.gemini', 'config');
  const pDir = pluginsDir || join(geminiCfgRoot, 'plugins');
  const cfgFile = configPath || join(geminiCfgRoot, 'config.json');
  const mcpFile = mcpConfigPath || join(geminiCfgRoot, 'mcp_config.json');

  const cfg = readJsonSafe(cfgFile);
  const pluginState = cfg?.plugins && typeof cfg.plugins === 'object' ? cfg.plugins : {};

  const enabledPlugins = [];
  const offendingPlugins = [];
  let totalEnabledRuleBytes = 0;

  if (existsSync(pDir)) {
    for (const entry of readdirSync(pDir, { withFileTypes: true })) {
      if ((!entry.isDirectory() && !entry.isSymbolicLink()) || entry.name.startsWith('.')) continue;
      const name = entry.name;
      if (pluginState[name]?.enabled === false) continue;

      let ruleBytes = 0;
      const rulesDir = join(pDir, name, 'rules');
      if (existsSync(rulesDir)) {
        for (const rf of readdirSync(rulesDir, { withFileTypes: true })) {
          if (!rf.isFile()) continue;
          try {
            ruleBytes += statSync(join(rulesDir, rf.name)).size;
          } catch {}
        }
      }

      enabledPlugins.push({ name, ruleBytes, ruleTokensEst: Math.ceil(ruleBytes / 4) });
      totalEnabledRuleBytes += ruleBytes;
      if (ruleBytes > maxSinglePluginRuleBytes) {
        offendingPlugins.push({ name, ruleBytes, ruleTokensEst: Math.ceil(ruleBytes / 4) });
      }
    }
  }

  const mcpCfg = readJsonSafe(mcpFile);
  const activeMcpServers = Object.keys(mcpCfg?.mcpServers || {}).filter(
    (k) => mcpCfg.mcpServers[k]?.disabled !== true,
  );

  let transcriptBytes = 0;
  if (transcriptPath && existsSync(transcriptPath)) {
    try {
      transcriptBytes = statSync(transcriptPath).size;
    } catch {}
  }

  const violations = [];
  const recommendations = [];

  if (totalEnabledRuleBytes > maxEnabledPluginRuleBytes) {
    violations.push({
      code: 'BACKPACK_TOTAL_RULE_BUDGET_EXCEEDED',
      severity: 'FAIL',
      message: `Enabled plugin rules total ${totalEnabledRuleBytes} bytes (~${Math.ceil(totalEnabledRuleBytes / 4)} tok/turn) > ceiling ${maxEnabledPluginRuleBytes} bytes`,
    });
  }
  for (const p of offendingPlugins) {
    violations.push({
      code: 'BACKPACK_SINGLE_PLUGIN_TOO_HEAVY',
      severity: 'FAIL',
      plugin: p.name,
      message: `Plugin "${p.name}" injects ${p.ruleBytes} bytes (~${p.ruleTokensEst} tok/turn) > single-plugin ceiling ${maxSinglePluginRuleBytes} bytes`,
    });
    recommendations.push(`agy plugin disable ${p.name}`);
  }
  if (activeMcpServers.length > maxActiveMcpServers) {
    violations.push({
      code: 'BACKPACK_MCP_CEILING_EXCEEDED',
      severity: 'WARN',
      message: `${activeMcpServers.length} active MCP servers > ceiling ${maxActiveMcpServers}`,
    });
  }
  if (transcriptBytes > maxTranscriptBytes) {
    violations.push({
      code: 'SESSION_TRANSCRIPT_BLOAT',
      severity: 'WARN',
      message: `Conversation transcript is ${(transcriptBytes / 1024).toFixed(1)} KB > ceiling ${(maxTranscriptBytes / 1024).toFixed(0)} KB`,
    });
    recommendations.push('Run /compact or start a fresh thread using `brain-coordinator capsule`');
  }

  const hasFail = violations.some((v) => v.severity === 'FAIL');
  const hasWarn = violations.some((v) => v.severity === 'WARN');
  const verdict = hasFail ? 'FAIL' : hasWarn ? 'WARN' : 'PASS';

  return {
    verdict,
    metrics: {
      enabledPluginCount: enabledPlugins.length,
      totalEnabledRuleBytes,
      totalEnabledRuleTokensEst: Math.ceil(totalEnabledRuleBytes / 4),
      maxEnabledPluginRuleBytes,
      maxSinglePluginRuleBytes,
      activeMcpServerCount: activeMcpServers.length,
      maxActiveMcpServers,
      transcriptBytes,
      maxTranscriptBytes,
    },
    offendingPlugins,
    violations,
    recommendations,
  };
}
