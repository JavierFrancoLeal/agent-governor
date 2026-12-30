import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('L-CODEX-02: capability-inventory probes CLI availability/auth deterministically and formats CLI->API->browser precedence', async () => {
  const mod = await import(path.join(REPO_ROOT, 'src/brain/capability-inventory.mjs'));
  const fakeRunner = (bin) => {
    if (bin === 'gh') return { status: 0, stdout: 'Logged in', stderr: '' };
    if (bin === 'dsh') return { status: 1, stdout: '', stderr: 'not signed in' };
    return { error: new Error('ENOENT') };
  };
  const inv = mod.probeLocalCapabilityInventory({
    probes: [
      { id: 'gh', bin: 'gh', authArgs: ['auth', 'status'] },
      { id: 'dsh', bin: 'dsh', authArgs: ['--version'] },
      { id: 'missing', bin: 'missing', authArgs: ['--version'] },
    ],
    runner: fakeRunner,
  });
  assert.deepEqual(inv.precedence, ['authenticated-cli', 'prefilled-url-or-api', 'browser-subagent']);
  assert.equal(inv.tools[0].authenticated, true);
  assert.equal(inv.tools[1].available, true);
  assert.equal(inv.tools[1].authenticated, false);
  assert.equal(inv.tools[2].available, false);

  const banner = mod.formatCapabilityInventoryForPrompt(inv);
  assert.match(banner, /Precedence: CLI -> API -> browser/);
  assert.match(banner, /Ready: gh/);
  assert.match(banner, /Unauth: dsh/);
});

test('L-MINIMAX-02/04 & L-CODEX-04: shadow tie-break never blocks, fan-out caps runaway audits, and graduation enforces all 6 families criteria', async () => {
  const mod = await import(path.join(REPO_ROOT, 'src/brain/shadow-graduation.mjs'));

  // 1. Tie-break: Flash acts, shadow logs P1 divergence, never blocks
  const div = mod.resolveShadowDisagreement({
    turnId: 'turn-42',
    ruleId: 'prefer-gh-cli',
    flashDecision: { route: 'gh-cli' },
    shadowDecision: { route: 'browser' },
  });
  assert.equal(div.executedActor, 'front-line-flash');
  assert.equal(div.blocked, false);
  assert.equal(div.agrees, false);
  assert.equal(div.divergenceTicket.severity, 'P1');

  // 2. Hard fan-out & anti-recursion budget
  assert.equal(mod.evaluateFanOutBudget({ callerIsAuditor: true, targetIsAuditor: true }).allowed, false);
  assert.equal(mod.evaluateFanOutBudget({ depth: 3 }).allowed, false);
  assert.equal(mod.evaluateFanOutBudget({ subagentsThisTurn: 4 }).allowed, false);
  assert.equal(mod.evaluateFanOutBudget({ targetIsAuditor: true, auditorCallsLastHour: 12 }).allowed, false);
  assert.equal(mod.evaluateFanOutBudget({ subagentsThisTurn: 1, depth: 1, targetIsAuditor: true, auditorCallsLastHour: 3 }).allowed, true);
  assert.equal(
    mod.evaluateFanOutBudget({ subagentsThisTurn: 4, targetIsAuditor: true, auditorCallsLastHour: 0 }).allowed,
    true,
    'a mandatory auditor call must not deadlock on the subagent fan-out cap',
  );
  assert.equal(
    mod.evaluateFanOutBudget({ subagentsThisTurn: 4, targetIsAuditor: true, auditorCallsLastHour: 12 }).allowed,
    false,
    'the independent hourly auditor cap still applies',
  );
  assert.equal(mod.resolveFanOutTurnKey({ turnUpdatedAt: 'turn-1' }, 0), 'turn-1');
  assert.equal(mod.resolveFanOutTurnKey({ lastUserInput: 'hello' }, 0), 'hello');
  const fallbackStart = mod.resolveFanOutTurnKey({}, 0);
  const fallbackNext = mod.resolveFanOutTurnKey({}, mod.FANOUT_FALLBACK_TURN_MS);
  assert.equal(fallbackStart, 'window:0');
  assert.notEqual(fallbackStart, fallbackNext, 'hosts without PreInvocation must recover after the fallback window');
  assert.equal(mod.resolveFanOutLimit(null, 12), 12, 'null must fall back instead of coercing to 0');
  assert.equal(mod.resolveFanOutLimit(undefined, 12), 12, 'undefined must fall back');
  assert.equal(mod.resolveFanOutLimit('', 12), 12, 'empty string must fall back');
  assert.equal(mod.resolveFanOutLimit('   ', 12), 12, 'whitespace-only string must fall back');
  assert.equal(mod.resolveFanOutLimit(false, 12), 12, 'boolean must fall back');
  assert.equal(mod.resolveFanOutLimit([], 12), 12, 'arrays must not coerce to a zero limit');
  assert.equal(mod.resolveFanOutLimit([5], 12), 12, 'non-empty arrays must fall back');
  assert.equal(mod.resolveFanOutLimit({}, 12), 12, 'objects must fall back');
  assert.equal(mod.resolveFanOutLimit('7', 12), 7, 'numeric strings remain valid configured limits');
  assert.equal(mod.resolveFanOutLimit(0, 12), 0, 'an explicit zero limit is preserved');
  assert.equal(mod.resolveFanOutLimit('not-a-number', 12), 12, 'non-numeric strings fall back');
  assert.equal(
    mod.evaluateFanOutBudget({ subagentsThisTurn: 4, limits: { maxSubagentsPerTurn: 'not-a-number' } }).allowed,
    false,
    'invalid limits must fall back to the safe default instead of producing NaN and failing open',
  );

  // 3. Graduation rejects agreement metric (Mistral), low held-out (DSH), low adjudicated (Codex), or higher founder interrupts (MiniMax)
  const badGrad = mod.evaluateRuleGraduation({
    ruleId: 'rule-1',
    heldOutCount: 20,
    adjudicatedCount: 80,
    accuracy: 0.95,
    criticalErrors: 1,
    baselineInterruptsPer100: 2,
    candidateInterruptsPer100: 4,
    usedAgreementMetric: true,
    redFirstFixturePassed: false,
  });
  assert.equal(badGrad.eligibleForCanary, false);
  assert.equal(badGrad.canaryTrafficPct, 0);
  assert.ok(badGrad.failures.includes('AGREEMENT_METRIC_FORBIDDEN'));
  assert.ok(badGrad.failures.includes('RED_FIRST_FIXTURE_REQUIRED'));
  assert.ok(badGrad.failures.includes('FOUNDER_INTERRUPTS_REGRESSION'));

  // 4. Valid graduation -> 10% canary with auto-rollback
  const okGrad = mod.evaluateRuleGraduation({
    ruleId: 'rule-1',
    heldOutCount: 55,
    adjudicatedCount: 120,
    accuracy: 0.995,
    criticalErrors: 0,
    baselineInterruptsPer100: 3,
    candidateInterruptsPer100: 1.5,
    usedAgreementMetric: false,
    redFirstFixturePassed: true,
  });
  assert.equal(okGrad.eligibleForCanary, true);
  assert.equal(okGrad.canaryTrafficPct, 10);
  assert.equal(okGrad.rollbackOnInterruptRegression, true);
});
