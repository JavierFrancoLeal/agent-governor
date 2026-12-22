#!/usr/bin/env node
// Casebook Mechanical Tier-0 Entropy Guard (PreToolUse)
// Mechanically enforces the Casebook Tier-0 token ceiling on always-loaded constitution files
// (AGENTS.md / CLAUDE.md <= 900 tokens; global GEMINI.md / CLAUDE.md <= 1,500 tokens),
// preventing `/learn` or ad-hoc appends from bloating Tier 0. Shrinking/compacting edits are always allowed.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const TIER0_BASENAMES = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);
const REPO_MAX_TOKENS = 900;
const GLOBAL_MAX_TOKENS = 1500;

export function approxTokens(str) {
  return Math.ceil(Buffer.byteLength(String(str || ''), 'utf8') / 4);
}

export function resolveTier0Budget(targetPath) {
  const abs = path.resolve(String(targetPath || ''));
  const base = path.basename(abs);
  if (!TIER0_BASENAMES.has(base)) return null;
  const home = os.homedir();
  const isGlobal =
    abs === path.join(home, '.gemini', 'config', 'GEMINI.md') ||
    abs === path.join(home, '.claude', 'CLAUDE.md') ||
    abs === path.join(home, '.codex', 'AGENTS.md');
  return {
    abs,
    base,
    isGlobal,
    maxTokens: isGlobal ? GLOBAL_MAX_TOKENS : REPO_MAX_TOKENS,
  };
}

function replaceLiteral(text, target, replacement, replaceAll = false) {
  if (!target || !text.includes(target)) return text;
  if (replaceAll) return text.split(target).join(replacement);
  const idx = text.indexOf(target);
  return text.slice(0, idx) + replacement + text.slice(idx + target.length);
}

function replaceInLineRange(text, target, replacement, replaceAll = false, startLine = 0, endLine = 0) {
  if (!target) return text;
  const s = Number(startLine || 0);
  const e = Number(endLine || 0);
  if (s >= 1 && e >= s) {
    const lines = text.split('\n');
    const before = lines.slice(0, s - 1).join('\n');
    const slice = lines.slice(s - 1, e).join('\n');
    const after = lines.slice(e).join('\n');
    const updated = replaceLiteral(slice, target, replacement, replaceAll);
    const parts = [];
    if (s > 1) parts.push(before);
    parts.push(updated);
    if (e < lines.length) parts.push(after);
    return parts.join('\n');
  }
  return replaceLiteral(text, target, replacement, replaceAll);
}

function simulateResultingContent(toolName, args, absPath) {
  const existing = fs.existsSync(absPath) ? fs.readFileSync(absPath, 'utf8') : '';
  if (toolName === 'write_file' || toolName === 'write_to_file') {
    const content = String(args.Content ?? args.CodeContent ?? args.content ?? '');
    if (args.Append === true) return { existing, next: existing + content };
    return { existing, next: content };
  }
  if (toolName === 'edit_file') {
    const target = String(args.Target ?? args.old_string ?? '');
    const replacement = String(args.Replacement ?? args.new_string ?? '');
    return { existing, next: replaceLiteral(existing, target, replacement, true) };
  }
  if (toolName === 'replace_file_content') {
    const target = String(args.TargetContent ?? '');
    const replacement = String(args.ReplacementContent ?? '');
    return {
      existing,
      next: replaceInLineRange(existing, target, replacement, args.AllowMultiple === true, args.StartLine, args.EndLine),
    };
  }
  if (toolName === 'multi_replace_file_content' && Array.isArray(args.ReplacementChunks)) {
    let next = existing;
    const chunks = [...args.ReplacementChunks].sort((a, b) => Number(b?.StartLine || 0) - Number(a?.StartLine || 0));
    for (const chunk of chunks) {
      const t = String(chunk?.TargetContent ?? '');
      const r = String(chunk?.ReplacementContent ?? '');
      next = replaceInLineRange(next, t, r, chunk?.AllowMultiple === true, chunk?.StartLine, chunk?.EndLine);
    }
    return { existing, next };
  }
  return { existing, next: existing };
}

export function validatePostmortemsContent(text) {
  const failures = [];
  const fmMatch = String(text || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) {
    failures.push('Missing YAML front-matter index at top of docs/ENGINEERING_POSTMORTEMS.md');
  }
  const frontMatterTags = new Set();
  if (fmMatch) {
    let inTags = false;
    for (const line of fmMatch[1].split(/\r?\n/)) {
      const inlineMatch = line.match(/^tags:\s*\[([^\]]*)\]\s*$/);
      if (inlineMatch) {
        for (const item of inlineMatch[1].split(',')) {
          const clean = item.trim().replace(/^["']|["']$/g, '');
          if (clean) frontMatterTags.add(clean);
        }
        inTags = false;
        continue;
      }
      if (/^tags:\s*$/.test(line)) {
        inTags = true;
        continue;
      }
      if (inTags) {
        const m = line.match(/^\s+-\s+["']?([a-z0-9-]+)["']?\s*$/);
        if (m) frontMatterTags.add(m[1]);
        else if (/^\S/.test(line)) inTags = false;
      }
    }
  }
  const caseHeaderRe =
    /^- \*\*(CASE-\d{3})\*\*\s+`\[([^\]]+)\]`(?:\s+·\s+`([^`]+)`)?\s+·\s+`status:\s*(compiled|prose|open)`/;
  const anyCaseBulletRe = /^- \*\*(CASE-\d+|case-\d+|Case-\d+)\*\*/i;
  const splitBracketsRe = /^- \*\*(CASE-\d{3})\*\*\s+`\[[^\]]+\]`\s+`\[[^\]]+\]`/;
  const seenIds = new Set();
  // Strip HTML comments and fenced code blocks so examples/templates never trigger false positives
  const stripped = String(text || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/```[\s\S]*?```/g, '');
  for (const line of stripped.split(/\r?\n/)) {
    const anyCase = line.match(anyCaseBulletRe);
    if (!anyCase) continue;
    const rawId = anyCase[1];
    if (!/^CASE-\d{3}$/.test(rawId)) {
      failures.push(`Malformed case ID "${rawId}" (must be uppercase 3-digit CASE-NNN)`);
      continue;
    }
    const split = line.match(splitBracketsRe);
    if (split) {
      failures.push(`${split[1]} uses separate tag brackets; combine tags inside one bracket: \`[tag1, tag2]\``);
      continue;
    }
    const m = line.match(caseHeaderRe);
    if (!m) {
      failures.push(`${rawId} header must match \`- **CASE-NNN** \`[tag1, tag2]\` · \`status: compiled|prose|open\`\``);
      continue;
    }
    const [, id, rawTags] = m;
    if (seenIds.has(id)) {
      failures.push(`Duplicate case ID detected: ${id}`);
      continue;
    }
    seenIds.add(id);
    if (fmMatch) {
      for (const tag of rawTags.split(',').map((t) => t.trim()).filter(Boolean)) {
        if (!frontMatterTags.has(tag)) {
          failures.push(`Tag "${tag}" in ${id} is missing from YAML front-matter tags index`);
        }
      }
    }
  }
  return failures;
}

export function evaluateTier0Write(payload) {
  const tc = payload?.toolCall || {};
  const toolName = String(tc.name || '').toLowerCase();
  if (!WRITE_TOOLS.has(toolName)) return { decision: 'allow' };

  const args = tc.args || tc.arguments || {};
  const rawPath = String(args.Path || args.TargetFile || args.file_path || args.path || '');
  if (!rawPath) return { decision: 'allow' };

  const baseDir = String(payload?.cwd || (Array.isArray(payload?.workspacePaths) ? payload.workspacePaths[0] : '') || process.cwd());
  const resolvedPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseDir, rawPath);

  // Layer 2: Mechanical Casebook Tier-3 syntax & tag-index guard on docs/ENGINEERING_POSTMORTEMS.md
  const normPath = resolvedPath.replace(/\\/g, '/');
  if (/\/docs\/ENGINEERING_POSTMORTEMS\.md$/i.test(normPath)) {
    const { next } = simulateResultingContent(toolName, args, resolvedPath);
    const cbFailures = validatePostmortemsContent(next);
    if (cbFailures.length > 0) {
      return {
        decision: 'deny',
        reason:
          `[CASEBOOK TIER-3 GUARD] Blocked malformed write to docs/ENGINEERING_POSTMORTEMS.md: ` +
          cbFailures.join('; '),
      };
    }
    return { decision: 'allow' };
  }

  const budget = resolveTier0Budget(resolvedPath);
  if (!budget) return { decision: 'allow' };

  const { existing, next } = simulateResultingContent(toolName, args, budget.abs);
  const oldTok = approxTokens(existing);
  const newTok = approxTokens(next);

  // Always allow compacting/shrinking edits even if the file started over budget
  if (newTok <= budget.maxTokens || newTok <= oldTok) {
    return { decision: 'allow' };
  }

  return {
    decision: 'deny',
    reason:
      `[CASEBOOK TIER-0 GUARD] Blocked write to ${budget.base}: projected size is ~${newTok} tokens ` +
      `(budget <= ${budget.maxTokens} tok, was ~${oldTok} tok). ` +
      `Never bloat Tier 0 with /learn captures or bug-specific patches — route them to Tier 3 ` +
      `(docs/ENGINEERING_POSTMORTEMS.md ## Open Symptoms Radar) or compile into a Tier 2 executable test/hook (0 tokens).`,
  };
}

// Execute when run as CLI hook
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const payload = raw.trim() ? JSON.parse(raw) : {};
    process.stdout.write(JSON.stringify(evaluateTier0Write(payload)));
  } catch {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  }
}
