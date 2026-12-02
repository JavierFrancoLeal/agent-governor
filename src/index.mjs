export function evaluateCasebook() {
  return { status: "STUB", failures: [], warnings: [], tier0Tokens: 0 };
}

export function createVerdictEnvelope() {
  return {};
}

export function validateVerdictEnvelope() {
  return { valid: false, errors: ["not_implemented"] };
}

export function runGovernorCheck() {
  return { status: "STUB", gates: {} };
}

export function initGovernorRepo() {
  return { created: [] };
}

export function createCockpitServer() {
  throw new Error("NOT_IMPLEMENTED");
}
