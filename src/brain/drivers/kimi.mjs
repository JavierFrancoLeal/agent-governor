// Stratum-0 (3RI) isolated harness driver for Kimi CLI (`kimi`).
// Zero-dependency plug-and-play driver for Kimi when installed locally.
export const kimiDriver = {
  id: 'kimi',
  family: 'moonshot',
  bin: 'kimi',
  versionArgs: ['--version'],
  auditMode: 'print-readonly',
  knownQuirks: [
    'Optional harness; join the pool anytime with `agent-governor brain join kimi`.',
  ],
  checkInvariants() {
    return [];
  },
};
