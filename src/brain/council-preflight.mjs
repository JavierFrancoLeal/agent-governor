// Honest council/verifier readiness: a closed circuit or an expired breaker is not proof of quota.
// Only a real provider quota probe (currently Antigravity `agy usage`) can clear a quota error
// without a successful call recorded after that error.
export function councilProviderReadiness({
  enabled = false,
  available = false,
  circuitOpen = false,
  quarantined = false,
  entry = null,
  quota = null,
} = {}) {
  if (!enabled) return { ready: false, reason: 'disabled', quotaSource: quota?.source || 'unavailable' };
  if (!available) return { ready: false, reason: 'cli-unavailable', quotaSource: quota?.source || 'unavailable' };
  if (circuitOpen) return { ready: false, reason: 'circuit-open', quotaSource: quota?.source || 'unavailable' };
  if (quarantined) return { ready: false, reason: 'quarantined', quotaSource: quota?.source || 'unavailable' };
  const quotaSource = quota?.source || 'unavailable';
  const realProbe = Boolean(
    quota &&
    quota.source !== 'unavailable' &&
    quota.ok &&
    Array.isArray(quota.windows) &&
    quota.windows.length > 0
  );
  if (quota?.ok && quota.exhausted) {
    return { ready: false, reason: 'quota-exhausted', quotaSource };
  }
  const lastErrorAt = Date.parse(String(entry?.lastErrorAt || ''));
  const lastSuccessAt = Date.parse(String(entry?.lastSuccessAt || ''));
  const recoveredAfterError =
    Number.isFinite(lastErrorAt) &&
    Number.isFinite(lastSuccessAt) &&
    lastSuccessAt > lastErrorAt;
  const lastErrorWasQuota = String(entry?.lastErrorClass || '').toUpperCase() === 'QUOTA_EXHAUSTED';
  if (lastErrorWasQuota && !recoveredAfterError) {
    if (realProbe) return { ready: true, reason: 'quota-probe-ok', quotaSource };
    return { ready: false, reason: 'quota-suspected', quotaSource };
  }
  return { ready: true, reason: 'ready', quotaSource };
}
