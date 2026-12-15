import { basename } from 'node:path';
import { buildCapsule } from './capsule.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const VALID_MODELS = new Set(['flash_lite', 'flash', 'pro']);

/**
 * @forensic-contract
 * @id brain-relay-loopback-guard
 * @origin agent-governor/src/brain/relay.mjs
 * @invariant Strictly permits only loopback host:port endpoints for ConversationService so CSRF tokens can never exfiltrate
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test test/brain-relay.test.mjs
 */
export function assertLoopbackAddress(lsAddress) {
  const raw = String(lsAddress || '').trim();
  if (!raw || /[\s/@?#]/.test(raw)) {
    throw new Error(`Refused: ANTIGRAVITY_LS_ADDRESS must be a strict loopback host:port (got "${raw}")`);
  }
  let parsed;
  try {
    parsed = new URL(`http://${raw}`);
  } catch {
    throw new Error(`Refused: malformed loopback address "${raw}"`);
  }
  const host = parsed.hostname.toLowerCase();
  const portNum = Number(parsed.port);
  if (
    !LOOPBACK_HOSTS.has(host) ||
    !Number.isInteger(portNum) ||
    portNum < 1 ||
    portNum > 65535 ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(`Refused: non-loopback or invalid ConversationService address "${raw}"`);
  }
  return `${parsed.hostname}:${portNum}`;
}

/**
 * @forensic-contract
 * @id brain-relay-prompt-builder
 * @origin agent-governor/src/brain/relay.mjs
 * @invariant Produces a compact (<4KB) deterministic handoff capsule prompt from Stratum-0 git/brain state
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test test/brain-relay.test.mjs
 */
export function buildRelayPrompt({ capsule, note = '', sourceConversationId = '' }) {
  const repoName = basename(capsule?.root || process.cwd());
  const headShort = String(capsule?.head || 'unknown').slice(0, 12);
  const revShort = String(capsule?.revision || 'unknown').slice(0, 12);
  const changesLines = String(capsule?.changes || '')
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(0, 12);
  const roles = capsule?.roles || {};
  const lines = [
    `[HANDOFF CAPSULE — Automated relay${sourceConversationId ? ` from ${sourceConversationId}` : ''}]`,
    '',
    `Repo: ${repoName} (${capsule?.root || ''})`,
    `Git HEAD: ${headShort} | State revision: ${revShort}`,
    `Roles: executor=${roles.executor || 'antigravity'}, auditor=${roles.auditor || 'codex'}, arbiter=${roles.arbiter || 'dsh'}`,
    changesLines.length > 0
      ? `Working tree (${changesLines.length} shown):\n${changesLines.map((l) => `  ${l}`).join('\n')}`
      : 'Working tree: clean',
  ];
  if (note && String(note).trim()) {
    lines.push('', `Founder/Session note: ${String(note).trim().slice(0, 800)}`);
  }
  lines.push(
    '',
    'Instruction: briefly confirm receipt of this capsule in 2-3 lines and wait for the user next order (do NOT run commands or edit files yet).',
  );
  return lines.join('\n').slice(0, 3800);
}

/**
 * @forensic-contract
 * @id brain-relay-execute
 * @origin agent-governor/src/brain/relay.mjs
 * @invariant Creates a pre-seeded Antigravity conversation strictly over loopback HTTP+JSON or previews safely under dryRun
 * @blast-radius no-fs, no-shell
 * @golden-test test/brain-relay.test.mjs
 */
export async function executeRelay({
  cwd = process.cwd(),
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || '',
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '',
  projectId = process.env.ANTIGRAVITY_PROJECT_ID || '',
  sourceConversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || '',
  title = '',
  model = 'flash',
  tags = ['brain-coordinator', 'handoff-capsule'],
  note = '',
  dryRun = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const capsule = buildCapsule(cwd, { isolation: 'shared' });
  const repoName = basename(capsule.root || cwd);
  const resolvedTitle = String(title || '').trim() || `Relay: ${repoName} (${String(capsule.head || '').slice(0, 7)})`;
  const resolvedModel = VALID_MODELS.has(String(model)) ? String(model) : 'flash';
  const prompt = buildRelayPrompt({ capsule, note, sourceConversationId });

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      title: resolvedTitle,
      model: resolvedModel,
      tags,
      prompt,
      promptLength: prompt.length,
      head: capsule.head,
      revision: capsule.revision,
    };
  }

  const safeAddr = assertLoopbackAddress(lsAddress);
  const token = String(csrfToken || '').trim();
  if (!token) {
    throw new Error('Refused: missing ANTIGRAVITY_CSRF_TOKEN for ConversationService relay');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('Refused: fetch API unavailable in this Node runtime');
  }

  const body = {
    title: resolvedTitle,
    model: resolvedModel,
    tags: Array.isArray(tags) ? tags : ['brain-coordinator', 'handoff-capsule'],
    prompt: [{ text: prompt }],
  };
  if (projectId && String(projectId).trim()) {
    body.projectId = String(projectId).trim();
  }

  const res = await fetchImpl(`http://${safeAddr}/product.v1.ConversationService/CreateConversation`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': token,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    const safeExcerpt = text.replaceAll(token, '[REDACTED]').slice(0, 300);
    throw new Error(`ConversationService CreateConversation failed (HTTP ${res.status}): ${safeExcerpt}`);
  }
  const parsed = JSON.parse(text);
  const conversationId = parsed?.conversation?.id || null;
  if (!conversationId) {
    throw new Error('ConversationService CreateConversation returned no conversation.id');
  }
  return {
    ok: true,
    dryRun: false,
    conversationId,
    link: `conversation://${conversationId}`,
    title: resolvedTitle,
    model: resolvedModel,
    projectId: body.projectId || null,
    promptLength: prompt.length,
    head: capsule.head,
    revision: capsule.revision,
  };
}
