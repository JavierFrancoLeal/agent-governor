// Deterministic 3-state shell mutation evidence classifier: 'none' | 'confirmed' | 'unknown'.
// Pure Stratum-0 module (Node.js >= 18 stdlib only, zero external dependencies).
// Eliminates heredoc false positives (e.g. `>` inside `python3 - <<'PY'`) while staying fail-closed
// on unclosed heredocs, pipe-to-shell, eval, inline write APIs, and confirmed partial writes.

export const DEFAULT_SHELL_MUTATION_RE =
  /(?:^|[\s;&|(`])(gdocs\s+mutate|gdrive\s+mutate|gsheets\s+mutate|gslides\s+mutate|mv\s+|cp\s+|rm\s+|mkdir\s+|touch\s+|ln\s+|sed\s+-i|perl\s+-i|tee\s+|npm\s+install|pip3?\s+install|curl\s+[^;&|\n]*(?:-o|--output)\s+|wget\s+[^;&|\n]*-O\s+|git(?:\s+(?:--?[A-Za-z0-9-]+(?:=\S+)?|-C\s+\S+|-c\s+\S+))*\s+(?:add|commit|push|merge|rebase|cherry-pick|am|revert|reset|rm|mv|clean|apply|clone|tag(?!\s+(?:-l|--list)\b)(?:\s+\S+)))|(?:[0-9&]?>{1,2})(?!\s*&)(?!\s*\/dev\/null\b)(?!\s*(?!\S*\.\.)[^\s]*\/scratch\/(?:dsh|codex|audit)_[^\s/]+(?=$|[ \t\n;&|)]))/i;

const HEREDOC_WRITE_API_RE =
  /\bopen\s*\([^\n]*['"][^'"]*[wax+]|(?:\.write_text|\.write_bytes|\.unlink|\.mkdir|\.rename|\.touch|\.symlink_to)\s*\(|\bPath\s*\([^)\n]*\)\.replace\s*\(|\bos\.(?:remove|unlink|rename|replace|makedirs|mkdir|rmdir|chmod|chown|symlink|link|system)\s*\(|\bshutil\.(?:copy|copy2|copytree|move|rmtree)\s*\(|\b(?:writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|rmSync|renameSync|mkdirSync|copyFileSync|copyFile|chmodSync|symlinkSync|createWriteStream)\s*\(|\b(?:subprocess\.(?:run|Popen|call|check_call|check_output)|execFileSync|spawnSync)\s*\([^)\n]*(?:\b(?:mv|cp|rm|mkdir|touch|tee|chmod|chown)\b|git['",\s]+(?:add|commit|push|reset|clean))/i;

const OPAQUE_UNKNOWN_SHELL_RE =
  /(?:^|[\s;&|(`])eval\s+|\|\s*(?:['"]?(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash|ksh)['"]?)(?:\s|$)/i;

const SHELL_INTERPRETER_RE = /(?:^|[\s;&|(`])['"]?(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash|ksh)['"]?(?:\s|$)/i;
const UNQUOTED_HEREDOC_CMDSUB_RE = /\$\([^)]+\)|`[^`]+`/;

function maskSimpleQuotes(line) {
  let out = '';
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        out += ch;
      } else {
        out += ' ';
      }
    } else if (quote === '"') {
      if (ch === '\\' && i + 1 < line.length) {
        out += '  ';
        i += 1;
      } else if (ch === '"') {
        quote = null;
        out += ch;
      } else {
        out += ' ';
      }
    } else if (ch === '\\' && i + 1 < line.length) {
      out += ch + line[i + 1];
      i += 1;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else {
      out += ch;
    }
  }
  return { masked: out, unclosed: quote !== null };
}

/**
 * Strip heredoc body lines (`<<EOF ... EOF`, `<<'PY' ... PY`, `<<-END ... END`) from a shell
 * command string while preserving every non-heredoc shell command line intact.
 */
export function stripHeredocBodies(cmd) {
  const lines = String(cmd || '').split(/\r?\n/);
  const headerLines = [];
  const bodies = [];
  const pending = []; // [{ delim, stripTabs, buf }]

  for (const line of lines) {
    if (pending.length > 0) {
      const current = pending[0];
      const check = current.stripTabs ? line.replace(/^\t+/, '') : line;
      if (check === current.delim) {
        bodies.push({ body: current.buf.join('\n'), quoted: current.quoted, delim: current.delim });
        pending.shift();
      } else {
        current.buf.push(line);
      }
      continue;
    }

    headerLines.push(line);
    // Find heredoc operators outside single/double quotes on this command line.
    let quote = null;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quote === "'") {
        if (ch === "'") quote = null;
        continue;
      }
      if (quote === '"') {
        if (ch === '\\' && i + 1 < line.length) {
          i += 1;
          continue;
        }
        if (ch === '"') quote = null;
        continue;
      }
      if (ch === '\\' && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      // Unquoted `#` at start of line or after whitespace/operator starts a shell comment: stop heredoc scanning on this line.
      if (ch === '#' && (i === 0 || /[\s;&|()]/.test(line[i - 1]))) {
        break;
      }
      if (ch === '<' && line[i - 1] !== '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
        // Ignore arithmetic bit-shift `<<` inside `$(( ... ))`
        const before = line.slice(0, i);
        if (/\$\(\([^)]*$/.test(before)) continue;
        const rest = line.slice(i + 2);
        const m = /^(-)?[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\?)([^\s;&|<>()'"\n]+))/.exec(rest);
        if (m) {
          const quoted = Boolean(m[2] || m[3] || m[4]);
          const delim = m[2] || m[3] || m[5];
          if (delim) {
            pending.push({ delim, stripTabs: Boolean(m[1]), quoted, buf: [] });
          }
          i += 1 + m[0].length;
        }
      }
    }
  }

  return {
    headerText: headerLines.join('\n'),
    bodies,
    unclosedHeredoc: pending.length > 0,
  };
}

/**
 * Classify a shell command's disk-mutation evidence into one of 3 states:
 * - 'none': proven no write operator, no inline write API, and no observed disk change
 * - 'confirmed': explicit shell mutation operator, inline write API, or workspaceChanged=true
 * - 'unknown': unclosed heredoc or opaque pipe-to-shell/eval (fail-closed: requiresAudit=true)
 */
export function classifyShellMutationEvidence(
  cmd,
  {
    workspaceChanged = null,
    shellMutationRe = DEFAULT_SHELL_MUTATION_RE,
    maskHeaderFn = null,
  } = {},
) {
  const reasons = [];
  if (workspaceChanged === true) {
    return { state: 'confirmed', requiresAudit: true, reasons: ['disk:workspace-changed'] };
  }

  const raw = String(cmd || '');
  if (!raw.trim()) {
    return { state: 'none', requiresAudit: false, reasons: ['shell:empty'] };
  }

  const { headerText, bodies, unclosedHeredoc } = stripHeredocBodies(raw);
  if (unclosedHeredoc) {
    return { state: 'unknown', requiresAudit: true, reasons: ['shell:unclosed-heredoc'] };
  }

  const maskedHeader = typeof maskHeaderFn === 'function'
    ? maskHeaderFn(headerText)
    : maskSimpleQuotes(headerText).masked;

  if (shellMutationRe.test(maskedHeader)) {
    reasons.push('shell:mutation-operator');
    return { state: 'confirmed', requiresAudit: true, reasons };
  }

  const isShellInterpreter = SHELL_INTERPRETER_RE.test(headerText);
  for (const entry of bodies) {
    const body = typeof entry === 'string' ? entry : entry.body;
    const isQuoted = typeof entry === 'string' ? true : Boolean(entry.quoted);
    if (!isQuoted && UNQUOTED_HEREDOC_CMDSUB_RE.test(body)) {
      reasons.push('heredoc:unquoted-command-sub');
      return { state: 'confirmed', requiresAudit: true, reasons };
    }
    if (isShellInterpreter && shellMutationRe.test(body)) {
      reasons.push('heredoc:shell-mutation');
      return { state: 'confirmed', requiresAudit: true, reasons };
    }
    if (HEREDOC_WRITE_API_RE.test(body)) {
      reasons.push('heredoc:write-api');
      return { state: 'confirmed', requiresAudit: true, reasons };
    }
  }

  if (OPAQUE_UNKNOWN_SHELL_RE.test(maskedHeader)) {
    reasons.push('shell:opaque-pipe-or-eval');
    return { state: 'unknown', requiresAudit: true, reasons };
  }

  return { state: 'none', requiresAudit: false, reasons: ['shell:verified-no-write'] };
}
