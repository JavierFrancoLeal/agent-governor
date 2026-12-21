/**
 * @franco/forensic-contracts — Deterministic Forensic Contract Linter,
 * Blast-Radius Cage Enforcer & Literal SourcePin Verifier for AI-Generated Code.
 *
 * Zero dependencies. Enforces:
 * 1. 5-Line Forensic Contract Header (@forensic-contract / @fanal-forensic-contract):
 *    - @id <stable-identifier>
 *    - @origin <provenance / co-design / incident>
 *    - @invariant <law the function must never break>
 *    - @blast-radius <allowed & forbidden side-effects, e.g. "pure, no-network, no-fs, no-shell">
 *    - @golden-test <input -> expected output>
 * 2. Blast-Radius Cage Enforcer: scans the function body immediately following the
 *    contract header and flags CRITICAL_BLOCKER if the code violates its declared
 *    @blast-radius (e.g., calls fetch/http when "no-network" or "pure" is declared,
 *    writes to disk when "no-fs" or "read-only" is declared, or spawns processes
 *    when "no-shell" / "pure" is declared).
 * 3. Universal Dangerous-Primitive Gate: flags eval(), new Function(),
 *    nodeIntegration: true, contextIsolation: false, and raw child_process.exec().
 * 4. Literal SourcePin Verifier (from jfranco-apices): verifies character-by-character
 *    with exact substring matching (plus whitespace-normalized fallback diagnostic)
 *    that an AI agent's quote exists literally in the target source file. Paraphrases
 *    are rejected as RED_PARAPHRASE.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, extname, relative } from "node:path";

export const SUPPORTED_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py"]);
export const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".venv", "__pycache__", "coverage"]);

export const REQUIRED_CONTRACT_FIELDS = ["id", "origin", "invariant", "blastRadius", "goldenTest"];

export const FORBIDDEN_CODE_PATTERNS = [
  {
    id: "FORENSIC-SEC-EVAL",
    regex: /\beval\s*\(/,
    message: "Prohibited use of eval() (arbitrary code execution risk).",
  },
  {
    id: "FORENSIC-SEC-NEW-FUNC",
    regex: /\bnew\s+Function\s*\(/,
    message: "Prohibited dynamic Function constructor.",
  },
  {
    id: "FORENSIC-SEC-NODE-INTEGRATION",
    regex: /\bnodeIntegration\s*:\s*true\b/,
    message: "Electron isolation violation: nodeIntegration must be false.",
  },
  {
    id: "FORENSIC-SEC-CONTEXT-ISO",
    regex: /\bcontextIsolation\s*:\s*false\b/,
    message: "Electron isolation violation: contextIsolation must be true.",
  },
  {
    id: "FORENSIC-SEC-RAW-SHELL",
    regex: /\b(?:child_process\s*\.\s*exec|execSync|os\.system|subprocess\.(?:run|Popen|call)\s*\([^)]*shell\s*=\s*True)\b/,
    message: "Unwhitelisted shell execution detected outside deterministic cage.",
  },
];

const NETWORK_CALL_RE =
  /\b(?:fetch|axios\.(?:get|post|put|delete|request)|http\.request|https\.request|requests\.(?:get|post|put|delete|request)|urllib\.request|new\s+WebSocket)\s*\(/;
const FS_WRITE_RE =
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|rmSync|unlinkSync|rmdirSync|createWriteStream|shutil\.rmtree|os\.remove|os\.unlink)\s*\(/;
const FS_ANY_RE =
  /\b(?:readFileSync|readFile|writeFileSync|writeFile|appendFileSync|appendFile|readdirSync|openSync|existsSync|rmSync|unlinkSync|rmdirSync|createWriteStream|shutil\.rmtree|os\.remove|os\.unlink)\s*\(/;
const SHELL_CALL_RE =
  /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|os\.system|os\.popen|subprocess\.(?:run|Popen|call|check_output))\s*\(/;

/**
 * Strip single-line and multi-line comments AND string/regex literals while preserving
 * line numbers so regex checks on function bodies do not trigger on comments, strings, or
 * regex definitions explaining what is forbidden.
 */
export function stripCodeComments(code) {
  const src = String(code || "");
  let out = "";
  let i = 0;
  const n = src.length;
  let prevNonWs = "";
  const regexPrevTokens = new Set("(=,:!&|?;{[+-*~%^<>".split(""));

  while (i < n) {
    const ch = src[i];
    const nxt = i + 1 < n ? src[i + 1] : "";

    // Single-line JS/TS comment //
    if (ch === "/" && nxt === "/") {
      while (i < n && src[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    // Single-line Python comment # (when at start of line or after whitespace)
    if (ch === "#" && (i === 0 || /\s/.test(src[i - 1]))) {
      while (i < n && src[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    // Multi-line comment /* ... */
    if (ch === "/" && nxt === "*") {
      out += "  ";
      i += 2;
      while (i < n) {
        if (src[i] === "*" && i + 1 < n && src[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      continue;
    }
    // Regex literal /.../
    if (ch === "/" && (prevNonWs === "" || regexPrevTokens.has(prevNonWs))) {
      out += " ";
      i++;
      let inClass = false;
      while (i < n) {
        const c = src[i];
        if (c === "\\") {
          out += " ";
          i++;
          if (i < n) {
            out += src[i] === "\n" ? "\n" : " ";
            i++;
          }
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          out += " ";
          i++;
          while (i < n && /[a-z]/i.test(src[i])) {
            out += " ";
            i++;
          }
          break;
        } else if (c === "\n") {
          out += "\n";
          i++;
          break;
        }
        out += " ";
        i++;
      }
      prevNonWs = ")";
      continue;
    }
    // Quoted string literal '...', "...", `...`
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += " ";
      i++;
      while (i < n) {
        const c = src[i];
        if (c === "\\") {
          out += " ";
          i++;
          if (i < n) {
            out += src[i] === "\n" ? "\n" : " ";
            i++;
          }
          continue;
        }
        if (c === quote) {
          out += " ";
          i++;
          break;
        }
        out += c === "\n" ? "\n" : " ";
        i++;
      }
      prevNonWs = ")";
      continue;
    }

    out += ch;
    if (!/\s/.test(ch)) prevNonWs = ch;
    i++;
  }
  return out;
}

function maskJsStringLiteralsPreservingComments(code) {
  const src = String(code || "");
  let out = "";
  let i = 0;
  const n = src.length;
  let prevNonWs = "";
  let prevWord = "";
  const regexPrevTokens = new Set("(=,:!&|?;{[+-*~%^<>".split(""));
  const regexPrevKeywords = new Set([
    "return",
    "case",
    "throw",
    "typeof",
    "void",
    "delete",
    "in",
    "instanceof",
    "new",
    "of",
    "yield",
    "await",
    "else",
    "do",
  ]);
  // Tracks nested `${ ... }` interpolation brace depths inside template literals
  const templateBraceStack = [];

  const scanTemplateSegment = () => {
    while (i < n) {
      const c = src[i];
      if (c === "\\") {
        out += " ";
        i++;
        if (i < n) {
          out += src[i] === "\n" ? "\n" : " ";
          i++;
        }
        continue;
      }
      if (c === "$" && i + 1 < n && src[i + 1] === "{") {
        out += "${";
        i += 2;
        prevNonWs = "{";
        templateBraceStack.push(1);
        return;
      }
      if (c === "`") {
        out += " ";
        i++;
        prevNonWs = ")";
        prevWord = "";
        return;
      }
      out += c === "\n" ? "\n" : " ";
      i++;
    }
  };

  while (i < n) {
    const ch = src[i];
    const nxt = i + 1 < n ? src[i + 1] : "";
    // Preserve // single-line comments
    if (ch === "/" && nxt === "/") {
      while (i < n && src[i] !== "\n") {
        out += src[i++];
      }
      continue;
    }
    // Preserve /* ... */ multi-line / JSDoc comments verbatim
    if (ch === "/" && nxt === "*") {
      out += "/*";
      i += 2;
      while (i < n) {
        if (src[i] === "*" && i + 1 < n && src[i + 1] === "/") {
          out += "*/";
          i += 2;
          break;
        }
        out += src[i++];
      }
      continue;
    }
    // Preserve regex literals /.../ verbatim so quotes inside /['"]/ never open a string
    if (ch === "/" && (prevNonWs === "" || regexPrevTokens.has(prevNonWs) || regexPrevKeywords.has(prevWord))) {
      out += "/";
      i++;
      let inClass = false;
      while (i < n) {
        const c = src[i];
        if (c === "\\") {
          out += c;
          i++;
          if (i < n) {
            out += src[i++];
          }
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          out += "/";
          i++;
          while (i < n && /[a-z]/i.test(src[i])) {
            out += src[i++];
          }
          break;
        } else if (c === "\n") {
          out += "\n";
          i++;
          break;
        }
        out += c;
        i++;
      }
      prevNonWs = ")";
      prevWord = "";
      continue;
    }
    // Track braces inside template literal `${ ... }` expressions
    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1] += 1;
        out += ch;
        prevNonWs = ch;
        i++;
        continue;
      }
      if (ch === "}") {
        templateBraceStack[templateBraceStack.length - 1] -= 1;
        out += ch;
        i++;
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          scanTemplateSegment();
        } else {
          prevNonWs = ch;
        }
        continue;
      }
    }
    // Mask template literals while preserving `${ ... }` JS expressions
    if (ch === "`") {
      out += " ";
      i++;
      scanTemplateSegment();
      continue;
    }
    // Mask single/double quoted string literals while preserving line numbers
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += " ";
      i++;
      while (i < n) {
        const c = src[i];
        if (c === "\\") {
          out += " ";
          i++;
          if (i < n) {
            out += src[i] === "\n" ? "\n" : " ";
            i++;
          }
          continue;
        }
        if (c === quote) {
          out += " ";
          i++;
          break;
        }
        out += c === "\n" ? "\n" : " ";
        i++;
      }
      prevNonWs = ")";
      prevWord = "";
      continue;
    }
    // Track identifier/keyword tokens so keyword-preceded regexes like `return /'/;` are recognized,
    // while property accesses like `stats.return / parseInt("2/day", 10)` remain division.
    if (/[A-Za-z_$]/.test(ch)) {
      const wasPropertyAccess = prevNonWs === ".";
      let word = "";
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) {
        word += src[i];
        out += src[i];
        i++;
      }
      prevWord = wasPropertyAccess ? "" : word;
      prevNonWs = word[word.length - 1];
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) {
      prevNonWs = ch;
      prevWord = "";
    }
    i++;
  }
  return out;
}

/**
 * @forensic-contract
 * @id FN-FORENSIC-001
 * @origin Founder-Doctrine (jfranco-forensic-contracts)
 * @invariant Parses all 5-line @forensic-contract blocks with deterministic tag extraction
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test parseForensicContracts("/** @forensic-contract ... *\/") -> [Contract]
 */
export function parseForensicContracts(code, filePath = "<memory>") {
  const text = String(code || "");
  const ext = extname(String(filePath || "")).toLowerCase();
  const isPython =
    ext === ".py" ||
    (ext === "" && /(?:"""|''')[\s\S]*?@(?:fanal-)?forensic-contract/i.test(text) && !/^[ \t]*\/\*\*/m.test(text));
  const scanText = isPython ? text : maskJsStringLiteralsPreservingComments(text);
  const lines = text.split("\n");
  const contracts = [];

  // Match JSDoc /** ... */ or Python triple-quoted """ ... """ where @forensic-contract is a standalone tag line
  const blockRegex = isPython
    ? /("""[\s\S]*?"""|'''[\s\S]*?''')/g
    : /(\/\*\*[\s\S]*?\*\/)/g;
  let match;
  while ((match = blockRegex.exec(scanText)) !== null) {
    const rawBlock = match[0];
    if (!/^[ \t*]*@(?:fanal-)?forensic-contract[ \t]*$/im.test(rawBlock)) continue;

    const startOffset = match.index;
    const endOffset = startOffset + rawBlock.length;
    const startLine = text.slice(0, startOffset).split("\n").length;
    const endLine = text.slice(0, endOffset).split("\n").length;

    const extractTag = (tag) => {
      const m = rawBlock.match(new RegExp(`^[ \\t*]*@${tag}[ \\t]+([^\\r\\n]*?)(?:\\*\\/)?[ \\t]*\\r?$`, "im"));
      return m && m[1] !== undefined ? m[1].trim() : "";
    };

    const id = extractTag("id");
    const origin = extractTag("origin");
    const invariant = extractTag("invariant");
    const blastRadius = extractTag("blast-radius");
    const goldenTest = extractTag("golden-test");

    const fields = { id, origin, invariant, blastRadius, goldenTest };
    const missingFields = REQUIRED_CONTRACT_FIELDS.filter((k) => !fields[k]);

    // Extract the bounded function body immediately following the contract (up to next contract or ~60 lines / brace balance)
    const afterText = text.slice(endOffset);
    const bodySlice = extractFollowingFunctionBody(afterText, lines.slice(endLine));

    contracts.push({
      file: filePath,
      startLine,
      endLine,
      functionName: bodySlice.functionName || "anonymous",
      id: id || "UNNAMED",
      origin,
      invariant,
      blastRadius,
      goldenTest,
      missingFields,
      complete: missingFields.length === 0,
      bodyText: bodySlice.bodyText,
      bodyStartLine: endLine + 1,
    });
  }

  return contracts;
}

/**
 * Extract the function signature name and body immediately following a contract comment,
 * stopping cleanly at the end of the function block (brace balance for JS/TS or top-level def/class for Python)
 * or at the next @forensic-contract header so adjacent functions never bleed into the cage check.
 */
function extractFollowingFunctionBody(afterText, remainingLines) {
  const maxLines = Math.min(remainingLines.length, 240);
  const windowLines = remainingLines.slice(0, maxLines);
  const windowText = windowLines.join("\n");

  const nextContractIdx = windowText.search(/@(?:fanal-)?forensic-contract\b/i);
  const preContract = nextContractIdx > 0 ? windowText.slice(0, nextContractIdx) : windowText;

  // Detect function name (JS/TS function foo, const foo =, export function foo, or Python def foo)
  let functionName = "anonymous";
  const fnMatch =
    preContract.match(/\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/) ||
    preContract.match(/\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/) ||
    preContract.match(/\bdef\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
  if (fnMatch && fnMatch[1]) {
    functionName = fnMatch[1];
  }

  // Strip comments/strings preserving positions so brace balancing or Python indentation is exact
  const stripped = stripCodeComments(preContract);
  const isPythonDef = /^\s*(?:async\s+)?def\s+[A-Za-z_]/m.test(stripped);

  if (isPythonDef) {
    const pyLines = preContract.split("\n");
    let defLineIdx = -1;
    let baseIndent = 0;
    for (let i = 0; i < pyLines.length; i++) {
      const m = pyLines[i].match(/^(\s*)(?:async\s+)?def\s+[A-Za-z_]/);
      if (m) {
        defLineIdx = i;
        baseIndent = m[1].length;
        break;
      }
    }
    if (defLineIdx !== -1) {
      let endIdx = pyLines.length;
      for (let i = defLineIdx + 1; i < pyLines.length; i++) {
        const line = pyLines[i];
        if (!line.trim() || line.trim().startsWith("#")) continue;
        const indent = (line.match(/^(\s*)/) || ["", ""])[1].length;
        if (indent <= baseIndent && /^(?:async\s+def|def|class|@)\b/.test(line.trim())) {
          endIdx = i;
          break;
        }
      }
      return { functionName, bodyText: pyLines.slice(0, endIdx).join("\n") };
    }
  }

  // JS/TS brace-balanced extraction: once the function's opening '{' is entered, stop when depth returns to 0
  let depth = 0;
  let seenOpenBrace = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === "{") {
      depth += 1;
      seenOpenBrace = true;
    } else if (ch === "}" && seenOpenBrace) {
      depth -= 1;
      if (depth === 0) {
        return { functionName, bodyText: preContract.slice(0, i + 1) };
      }
    }
  }

  return { functionName, bodyText: preContract };
}

/**
 * @forensic-contract
 * @id FN-FORENSIC-002
 * @origin Founder-Doctrine (jfranco-forensic-contracts)
 * @invariant Enforces declared @blast-radius constraints against stripped function body code
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test checkBlastRadiusViolations({ blastRadius: "pure", bodyText: "fetch(u)" }) -> [CRITICAL_BLOCKER]
 */
export function checkBlastRadiusViolations(contract) {
  const violations = [];
  const radius = String(contract.blastRadius || "").toLowerCase();
  if (!radius) return violations;

  const strippedBody = stripCodeComments(contract.bodyText);

  const forbidsNetwork =
    /\b(?:zero-network|no-network|pure|pure-function|offline| forbidden:\s*[^;\n]*network)\b/i.test(radius) ||
    /zero\s+network/i.test(radius);
  const forbidsFsWrite =
    /\b(?:no-fs-write|read-only|readonly|no-fs|zero-fs|pure|pure-function)\b/i.test(radius);
  const forbidsAllFs = /\b(?:no-fs|zero-fs|pure|pure-function)\b/i.test(radius);
  const forbidsShell =
    /\b(?:no-shell|zero-shell|no-exec|pure|pure-function)\b/i.test(radius);

  if (forbidsNetwork && NETWORK_CALL_RE.test(strippedBody)) {
    violations.push({
      severity: "CRITICAL_BLOCKER",
      ruleId: "FORENSIC-CAGE-NETWORK",
      file: contract.file,
      line: contract.bodyStartLine,
      contractId: contract.id,
      functionName: contract.functionName,
      message: `Contract ${contract.id} (${contract.functionName}) declares @blast-radius "${contract.blastRadius}" but body performs a network call.`,
    });
  }

  if (forbidsAllFs && FS_ANY_RE.test(strippedBody)) {
    violations.push({
      severity: "CRITICAL_BLOCKER",
      ruleId: "FORENSIC-CAGE-FS",
      file: contract.file,
      line: contract.bodyStartLine,
      contractId: contract.id,
      functionName: contract.functionName,
      message: `Contract ${contract.id} (${contract.functionName}) declares @blast-radius "${contract.blastRadius}" but body accesses the filesystem.`,
    });
  } else if (forbidsFsWrite && FS_WRITE_RE.test(strippedBody)) {
    violations.push({
      severity: "CRITICAL_BLOCKER",
      ruleId: "FORENSIC-CAGE-FS-WRITE",
      file: contract.file,
      line: contract.bodyStartLine,
      contractId: contract.id,
      functionName: contract.functionName,
      message: `Contract ${contract.id} (${contract.functionName}) declares read-only @blast-radius "${contract.blastRadius}" but body mutates the filesystem.`,
    });
  }

  if (forbidsShell && SHELL_CALL_RE.test(strippedBody)) {
    violations.push({
      severity: "CRITICAL_BLOCKER",
      ruleId: "FORENSIC-CAGE-SHELL",
      file: contract.file,
      line: contract.bodyStartLine,
      contractId: contract.id,
      functionName: contract.functionName,
      message: `Contract ${contract.id} (${contract.functionName}) declares @blast-radius "${contract.blastRadius}" but body spawns a child process.`,
    });
  }

  return violations;
}

/**
 * Audit a single file for forensic contracts, incomplete headers, blast-radius violations,
 * and forbidden dangerous primitives.
 */
export function auditSourceText(code, filePath = "<memory>", options = {}) {
  const text = String(code || "");
  const stripped = stripCodeComments(text);
  const strippedLines = stripped.split("\n");
  const rawLines = text.split("\n");
  const findings = [];

  // 1. Scan for forbidden dangerous primitives on non-comment lines
  strippedLines.forEach((lineText, idx) => {
    for (const rule of FORBIDDEN_CODE_PATTERNS) {
      if (rule.regex.test(lineText)) {
        findings.push({
          severity: "CRITICAL_BLOCKER",
          ruleId: rule.id,
          file: filePath,
          line: idx + 1,
          message: rule.message,
          snippet: (rawLines[idx] || "").trim().slice(0, 120),
        });
      }
    }
  });

  // 2. Parse forensic contracts and verify completeness + blast-radius cage
  const contracts = parseForensicContracts(text, filePath);
  for (const c of contracts) {
    if (!c.complete) {
      findings.push({
        severity: "CRITICAL_BLOCKER",
        ruleId: "FORENSIC-CONTRACT-INCOMPLETE",
        file: filePath,
        line: c.startLine,
        contractId: c.id,
        functionName: c.functionName,
        message: `Forensic contract ${c.id} (${c.functionName}) is missing required tags: ${c.missingFields.map((f) => "@" + f.replace("blastRadius", "blast-radius").replace("goldenTest", "golden-test")).join(", ")}`,
      });
    }
    findings.push(...checkBlastRadiusViolations(c));
  }

  if (options.requireContracts && contracts.length === 0) {
    findings.push({
      severity: "WARNING_AUDIT",
      ruleId: "FORENSIC-CONTRACT-MISSING",
      file: filePath,
      line: 1,
      message: "File contains zero @forensic-contract blocks while --require-contracts is active.",
    });
  }

  const sha256_16 = createHash("sha256").update(text).digest("hex").slice(0, 16);

  return {
    file: filePath,
    sha256_16,
    contractsCount: contracts.length,
    contracts: contracts.map(({ bodyText, ...rest }) => rest),
    findings,
  };
}

/**
 * Recursively collect auditable source files from a file or directory path.
 */
export function collectSourceFiles(targetPath) {
  if (!existsSync(targetPath)) {
    throw new Error(`Target path does not exist: ${targetPath}`);
  }
  const st = statSync(targetPath);
  if (st.isFile()) return [targetPath];

  const out = [];
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && SUPPORTED_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        out.push(full);
      }
    }
  }
  walk(targetPath);
  return out.sort();
}

/**
 * Run a full forensic audit over a directory or file.
 */
export function runForensicCodebaseAudit(targetPath, options = {}) {
  const files = collectSourceFiles(targetPath);
  const baseDir = statSync(targetPath).isDirectory() ? targetPath : join(targetPath, "..");
  const allFindings = [];
  const allContracts = [];
  const fileIntegrityHashes = {};

  for (const fp of files) {
    const rel = relative(baseDir, fp) || fp;
    const code = readFileSync(fp, "utf8");
    const res = auditSourceText(code, rel, options);
    fileIntegrityHashes[rel] = res.sha256_16;
    allContracts.push(...res.contracts);
    allFindings.push(...res.findings);
  }

  const criticalCount = allFindings.filter((f) => f.severity === "CRITICAL_BLOCKER").length;
  const warningCount = allFindings.filter((f) => f.severity === "WARNING_AUDIT").length;

  return {
    auditedAtIso: new Date().toISOString(),
    totalFilesScanned: files.length,
    passedZeroCriticalBlockers: criticalCount === 0,
    criticalCount,
    warningCount,
    documentedForensicContractsCount: allContracts.length,
    fileIntegrityHashes,
    verifiedContracts: allContracts,
    findings: allFindings,
  };
}

/**
 * @forensic-contract
 * @id FN-FORENSIC-003
 * @origin Founder-Doctrine (jfranco-apices sourcePin)
 * @invariant Verifies character-by-character literal quote existence; paraphrases go RED
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test verifySourcePin({ sourceText: "abc", quote: "abc" }) -> { verified: true, tier: "GREEN" }
 */
export function verifySourcePin({ sourceText, quote, sourceLabel = "<document>" }) {
  const src = String(sourceText ?? "");
  const q = String(quote ?? "");

  if (!q.trim()) {
    return {
      verified: false,
      tier: "RED",
      status: "EMPTY_QUOTE",
      source: sourceLabel,
      line: null,
      reason: "Quote is empty; a sourcePin requires a non-empty literal substring.",
    };
  }

  const exactIdx = src.indexOf(q);
  if (exactIdx !== -1) {
    const line = src.slice(0, exactIdx).split("\n").length;
    return {
      verified: true,
      tier: "GREEN",
      status: "LITERAL_MATCH",
      source: sourceLabel,
      line,
      offset: exactIdx,
      reason: `Verified character-by-character literal match in ${sourceLabel} at line ${line}.`,
    };
  }

  // Diagnostic check: did the agent only collapse whitespace, or did it paraphrase words?
  const normSrc = src.replace(/\s+/g, " ");
  const normQ = q.trim().replace(/\s+/g, " ");
  const whitespaceOnlyDrift = normSrc.includes(normQ);

  return {
    verified: false,
    tier: "RED",
    status: whitespaceOnlyDrift ? "RED_WHITESPACE_DRIFT" : "RED_PARAPHRASE",
    source: sourceLabel,
    line: null,
    reason: whitespaceOnlyDrift
      ? "Quote matches only after collapsing whitespace/newlines; strict character-by-character sourcePin requires exact literal preservation."
      : "Quote does NOT exist literally in source document (paraphrase or hallucinated citation — rejected as RED).",
  };
}
