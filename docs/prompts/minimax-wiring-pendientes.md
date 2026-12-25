Cierra los problemas que quedaron abiertos al verificar el cableado de MiniMax como 5º
cerebro. El primer prompt (contador minimaxAudits + dataContribution) YA se está ejecutando
en otra conversación: NO lo repitas, no rehagas la rama del contador, no re-verifiques el
contador y no toques ~/.minimax/config.yaml.

CONTEXTO YA VERIFICADO (no re-investigar)
- Repo del Core: ~/Documents/deepseek-harness/default-workspace/agent-governor (rama main).
  El worktree tiene el cambio del contador SIN commitear y otra conversación puede estar
  tocándolo: comprueba `git status` y el DISK_LOCK del ledger antes de escribir ahí.
- El Core que usa el runtime ES el repo: ~/.local/bin/agent-governor es symlink a
  <repo>/src/cli.mjs y resolveGovernorRoot() devuelve el repo.
- El adaptador de hooks de MiniMax Code vive SOLO como copia instalada sin versionar:
  ~/.agent-governor/hooks/minimax-dispatch.mjs. No existe en <repo>/src/hooks/.
- Cableado: ~/.minimax/hooks.json -> minimax-dispatch.mjs {context, prompt, pretool,
  posttool, stop}. El payload de MiniMax Code usa tool_name, tool_input, tool_response,
  session_id y cwd.
- Hallazgo central: en la sesión de verificación NINGUNA auditoría se acreditó (0/2), ni
  la de Codex con VERDICT: PASS y hash correcto. El cambio del contador no es la causa.

PROBLEMA 1 — Diagnóstico pendiente: la forma real del payload
- El adaptador tiene un modo probe (minimax-dispatch.mjs:16 y 515) que vuelca el evento
  crudo, pero no hay log. No se pudo confirmar la forma de tool_response para run_code ni
  si el runtime dispara eventos por llamada interna (el registro de mutación con la ruta
  resuelta sugiere que sí).
- Qué quiero: capturar el payload real con un hook probe temporal y reversible en
  ~/.minimax/hooks.json (pide mi permiso antes de tocarlo; surte efecto desde el siguiente
  turno) y dejar escrito qué campos llegan exactamente.
- Verificación: un log de probe con al menos un evento PostToolUse real de bash y otro de
  run_code.

PROBLEMA 2 — La ruta PTC (run_code) del adaptador rompe la acreditación de auditorías
Archivo: ~/.agent-governor/hooks/minimax-dispatch.mjs
- Defecto A (líneas 119-125, innerShellCommands): extrae el texto CRUDO del comando del
  código fuente, así que las plantillas ${...} llegan sin resolver al tracker. En
  src/hooks/brain-coordinator-tracker.mjs:1224-1244, resolveDir descarta cualquier valor
  con $ y auditTarget devuelve null; sin snap, applyAuditOutcome nunca alcanza la ruta de
  éxito (src/hooks/brain-coordinator-state.mjs:647).
- Defecto B (líneas 193-211 y 446-473): toCorePayload reenvía payload.tool_response del
  run_code como toolResponse de CADA operación interna, así que extractToolOutputInfo
  (tracker:1074-1125) nunca ve el stdout del comando auditado y la auditoría cae en la
  rama de fallo, que corre antes del chequeo de snap (brain-coordinator-state.mjs:611-647).
- Qué quiero: que una auditoría emitida desde run_code no se registre como fallo
  silencioso. Elige y aplica una de estas dos, y documéntala: (a) fail-closed explícito, no
  acreditar auditorías dentro de run_code y no contarlas como fallos; (b) acreditar solo
  cuando la salida sea atribuible al comando auditado.
- Verificación: con run_code y con llamada bash directa el estado debe distinguir los dos
  casos, y ninguna auditoría puede quedar como fallo por salida ausente o vacía.

PROBLEMA 3 — La ruta de auditoría minimax no emite veredicto parseable
- src/brain/cli.mjs:543-546: el prompt de auditoría no exige VERDICT:.
- src/brain/adapters.mjs:315-336: el adaptador minimax ejecuta
  `mcode exec review --cwd <root> --output-format text --permission smart --model ...`
  con --append-system-prompt; el review ignora la instrucción (verificado 4 veces) y el
  subcomando review rechaza --output-schema, que es opción global de mcode exec.
- src/hooks/brain-coordinator-state.mjs:591-599 exige un veredicto positivo, así que la
  salida queda como no parseada aunque la auditoría sea correcta.
- Qué quiero: que la ruta minimax entregue un veredicto parseable, en el prompt del
  governor y/o en el adaptador, sin cambiar el comportamiento de codex, dsh ni
  mistral-vibe.
- Verificación: una auditoría minimax sobre el repo queda acreditada en el estado.

PROBLEMA 4 — El adaptador de hooks no está versionado
- ~/.agent-governor/hooks/minimax-dispatch.mjs no existe en <repo>/src/hooks/, así que sus
  cambios no se pueden auditar ni revisar.
- Qué quiero: el adaptador versionado en el repo con su ruta de instalación documentada, o
  un mecanismo equivalente que lo haga auditable.

PROBLEMA 5 — `agent-governor brain audit --help` ejecuta una auditoría
- Verificado: `cd <repo> && agent-governor brain audit --help` lanzó una auditoría real de
  Codex en vez de mostrar ayuda, y el tracker la rechazó por el flag.
- Qué quiero: que --help, -h y --version no ejecuten nada en ningún subcomando.
- Verificación: esos flags salen con ayuda o error, sin invocar adaptadores.

PROBLEMA 6 — Cobertura y consistencia (menores, opcionales)
- No existe prueba de regresión del contador minimaxAudits (lo señalaron Codex y DSH).
- src/hooks/brain-coordinator-state.mjs:534-540: el lazy-init de byProvider omite minimax
  (inocuo, pero inconsistente con defaultState()).

REGLAS
- No hagas commit ni push: deja todo en el working tree para auditoría de 2 familias y
  firma humana.
- Enruta las auditorías a Codex, DSH y Mistral Vibe (Gemini está al 7% de cuota).
- El tamper guard bloquea ejecutar o importar hooks de gobernanza directamente; no lo
  fuerces ni lo esquives.
- Si la sesión tiene PTC (run_code), las auditorías NO se acreditan: lánzalas como
  llamadas bash directas, con la ruta literal en el comando y sin plantillas ${...}.
- Al terminar, ejecuta `agent-governor check` y reporta qué quedó verificado, qué no y qué
  sigue pendiente para la firma humana.

---

## AUDIT CONTRACT — MINIMAX-WIRING-AUDIT rev 5

Sección en inglés a propósito: es el insumo que lee el auditor en silo. Es la vara de medir de
toda auditoría cruzada de este worktree; el auditor debe juzgar contra ella, no contra una
intención re-derivada. La revisión del contrato que está bajo auditoría es la de la copia staged
de este documento.

### C1 Scope
- Audited surface: every path listed in changes (staged, unstaged and untracked), plus the
  tests that exercise them. In this worktree that is the hook adapter
  src/hooks/minimax-dispatch.mjs, the coordinator hooks and brain modules under src/ (including
  src/brain/coordinator.mjs, src/brain/adapters.mjs and src/brain/cli.mjs), the minimax test
  files under test/ (including the class-level oracle test/minimax-dispatch-class.test.mjs and
  the accreditation
  envelope suite test/minimax-accreditation-envelope.test.mjs), docs/hooks/ and
  UPSTREAM_MANIFEST.json.
- UPSTREAM_MANIFEST.json carries the re-pinned sha256 of the native brain-coordinator engine
  that the previous revision produced when it changed src/brain/cli.mjs. This revision changes
  no path of that engine's extraPaths, so the pin is unchanged and no re-pin is expected. The
  other seven pins are untouched.
- This revision adds the R5-1..R5-6 regression tests to
  test/minimax-accreditation-envelope.test.mjs: a Unicode-escaped identifier, a comment between
  the namespace and its member, a regex literal after a comparison operator, two envelopes that
  declare the same family, an envelope that declares a reflex tier, a known envelope field of
  the wrong type, an empty audit text against a field verdict, a non-ok transport status, a
  failed transport that names another auditor, and a refused second entry for a task id.
- The commit produced from this worktree contains exactly one file: this document. The other
  paths are working-tree state that the installed runtime already executes (the CLI is a
  symlink into the repo and the hook adapter is synced from it). Both facts are intended and
  are not findings.

### C2 Out of scope
- This contract section and the Spanish task statement above it: findings about their wording,
  style or completeness are advisory and never block.
- Anything outside the repository. A hash mismatch between a repo file and its installed copy
  under ~/.agent-governor is a finding; the installed copy is not a second audited surface.
- policy.json, the quorum size and the family weights.

### C3 Admissibility of a blocking finding
A finding may be reported as blocking (P1) only if all five hold:
1. It cites the clause id it violates (C1-C12, I1-I18, N1-N12 or A1-A9).
2. It gives a concrete counterexample: the input (command string, hook payload or source
   snippet), the entry point that receives it, and the observed wrong decision or output.
3. That entry point is public: a CLI subcommand, a hook mode (pretool, posttool, stop, end,
   context, prompt, probe) with a stdin payload, or an exported function of a module under
   src/. An internal helper's hypothetical misuse is not admissible.
4. It is not covered by C8 (non-goals) or C9 (rejected alternatives).
5. It is not about this contract or the task statement (C2).
Everything else is advisory (P2 or P3) and never blocks a quorum.

### C4 Severity
- P1 blocking: a wrong allow or deny decision; a verdict credited to a family that did not
  produce it, or lost; a mutex released while its holder is still running; state that is
  corrupted or silently dropped; a test that passes while the behaviour it claims to pin is
  wrong.
- P2 advisory: robustness, naming, ergonomics, a missing option, dead code, missing coverage
  of behaviour that is already correct.
- P3 advisory: style, comments, documentation.

### C5 Verdict format
- Last line, alone: VERDICT: PASS when there is no P1 finding, VERDICT: REJECT when there is
  at least one.
- Before it, one block per finding with id, severity, clause, evidence (file:line),
  counterexample, and optionally fix.
- Any other shape is read as UNPARSED: it is neither a vote nor a veto.

### C6 Evidence and sandbox limits
- A finding that cannot be executed in the auditor's sandbox is still admissible when the
  counterexample is deterministic from the source (a parser, a lexer, a decision table) or when
  the exact reproducing command is given. Label it static and say why it could not be executed.
  The static label never lowers severity by itself.
- A finding without a counterexample is advisory.

### C7 Declared intent (do not re-derive)
- I1: the lexical scanner classifies each position as executable or inside a string, comment or
  regex literal, and only executable positions may yield an operation. A value is accepted only
  when its text is statically known: a single literal, or an identifier bound exactly once to
  such a literal. Concatenations, interpolated templates, calls and member expressions are
  refused by design. A comment is trivia in every position the scanner reads: between a keyword
  and its operand, between an identifier and its operator, and around an initializer. A comment
  never hides a rebinding and never turns a regular expression literal into an operation. A comment
  between the tools namespace and its member is trivia as well: tools /* note */ .read(...) is the
  reference it looks like, and the reference patterns run over a copy of the source whose comments
  are blanked with spaces of the same length, so every index and the mask stay aligned. An
  identifier may be spelled with Unicode escapes (tool\u0073, \u0074ools, \u0065val): a backslash in
  an executable position is refused, because the escaped spelling is executable code that no
  pattern over the source text can read, and the program is not what the adapter reads.
- I7: the scanner is span based. Every string, comment and regex literal is recorded with its
  kind, so a later stage can tell trivia from a value. A regex literal is recognised after a
  keyword, after a regex-preceding token and after the closing parenthesis of a control
  statement head (if / while / for / with); a slash after any other closing parenthesis, or
  after a closed literal, is a division. The regex-preceding tokens are the ones that cannot
  continue an operand as a division: ( , = : [ ! & | ? { ; and the comparison, multiplicative,
  remainder, bitwise-xor and bitwise-not operators ( > < * % ^ ~ ), so 1 > /tools.unknown/ is a
  pattern and never a call. The update operators ++ and -- are deliberately absent, because a
  slash after them is a division and reading it as a pattern would hide an operation inside the
  pattern. A regex literal is recognised after a keyword even when
  a comment sits between the keyword and the slash, and a word that lies inside a literal is
  never a keyword. A mutating tools call written inside a regex literal is refused, because the
  pattern is executable text the governor must see.
- I8: a binding is resolved only from its own initializer. A declaration without a value, a
  declarator whose value is not exactly one non-interpolated literal, a rebinding (assignment,
  update, for-of or for-in head, parameter, destructuring pattern) and a declaration that is
  not at the top level of the program all refuse the argument. Comments and whitespace around
  the initializer, and between the identifier and its operator, are trivia, never part of the
  value: a rebinding written as cmd /* note */ = "x" is a rebinding.
- I9: the effective directory of a command is resolved from its structure, not from a blind
  split. A separator inside quotes is text; a command substitution is scanned on its own, and a
  scope change hidden inside it is refused. A segment is inspected after its group openers are
  skipped, so a scope change inside a subshell, as in $( (cd /tmp && pwd) ), is refused like
  any other.
- I2: for the minimax family only the structured review.result yields PASS or REJECT. Prose is
  never a vote and never a veto; an inconclusive or unstructured review renders
  VERDICT: UNPARSED; a blocking finding can only overturn a positive verdict; uncreditable is
  not a provider failure. The same normaliser decides on the tracker's direct path, so a raw
  mcode exec review output reaches the ledger through it, and the verdict enum recognises
  needs_changes as a rejection.
- I3: the held-lock journal is append-only. An entry is appended before the mutex is acquired
  and marked released: true after a successful release; the file is never truncated.
- I4: one writer per worktree. A mutex is released only by the session that holds it, and Stop
  or SessionEnd release only the keys their journal snapshot names.
- I5: a verdict is credited only when the audit output is attributable to the audited command
  (a single pass-through operation, or a background banner reconciled later).
- I6: the gate fails closed: an unreadable policy, an unresolvable scope or an unclassifiable
  call is refused, never waved through.
- I10: an accreditation decision belongs to exactly one operation. A payload whose text is the
  aggregated result of several operations never delivers a verdict and never delivers a
  background banner; a task id identifies one background task, and a second pending entry for
  the same task id with another audited target or auditor is refused and recorded as
  uncreditable instead of replacing the first. A payload is one operation only when it performs
  exactly one executable tools call, read-only calls included: one mutating call beside
  read-only calls is still an aggregated payload and delivers neither a verdict nor a banner.
- I11: an audit is scoped by the revision it names. An audit whose envelope names a revision
  other than the candidate's is out of scope: it is neither a vote nor a veto, it is not a
  provider failure, and it never voids a vote another family cast on the candidate. A veto voids
  only the votes cast on the revision it rejected; an audit whose target could not be resolved
  keeps the fail-closed reset, because it cannot be scoped. A late veto of the candidate
  revision voids the votes cast on it whatever order the results arrive in; only an audit whose
  target could not be resolved keeps the out-of-order guard.
- I12: only an explicit veto can void a vote. An inconclusive, unparsed, empty or failed audit
  never erases a vote, and an uncreditable refusal is never counted as a provider failure. The
  transport state is a field, not a word: a result that arrives with hasError is a provider
  failure, never a veto, and it never voids a vote whatever verdict its text carries. The
  transport is decided before any provenance question: a result that arrives with hasError, or an
  envelope whose status field is not ok, is a provider failure whatever auditor, family or tier
  the envelope names, and the failure is attributed to the auditor the envelope names, because
  that is the provider that ran. An empty audit text never overrides a verdict the envelope
  declares as a field.
- I13: an environment assignment in front of the auditor binary (PATH=/tmp/evil codex ...) is not
  a recognised audit: the token the invocation regex captures would still be the bare trusted
  name, so the command is refused and recorded as uncreditable with reason env-prefixed-audit.
  env is not an accepted wrapper either.
- I14: a Stratum-0 refusal is the structured status the Core writes (mode or status) of a
  complete JSON envelope, never a keyword and never a fragment quoted inside a larger text: an
  audit whose prose merely mentions STRATUM_0_ONLY keeps its verdict.
- I15: the instant a release starts is taken before the first await, and a reference created at or
  after that instant is never released: a mutex registered while the Core is being loaded belongs
  to a PreToolUse that is still in flight.
- I16: the envelope of a Core audit carries the verdict as a field (verdict), the provenance that
  really ran (auditor, family, tier, model), the state of the transport (status) and the scope
  (root, revision). When the envelope carries a verdict field, that field is the only verdict
  channel for that audit: the prose regexes of the tracker are not consulted, so the task ledger
  and the tracker cannot disagree about the same output. An envelope that names another auditor
  than the queued one is attributed to the auditor it names, at the tier it declares; an envelope
  that names another auditor without declaring the tier it ran at is not credited (reason
  failover-provenance-unknown) and is not a provider failure. The tier and the family the
  envelope declares decide for the auditor it names as well: an envelope that declares a reflex
  tier never earns a pro vote, whatever tier the queued command carried, and the family the
  envelope declares is the family that counts, so two envelopes that declare the same family
  never satisfy a two-family quorum. A known envelope field that carries the wrong type is a
  malformed envelope: it is telemetry (unknownEnvelopeShapes, lastUnknownEnvelopeShape) and an
  uncreditable audit with reason malformed-envelope, never a vote and never a veto.
- I17: the audited root is a field of the envelope, compared with the snapshot. An envelope whose
  root is not the audited root is out of scope (reason stale-root), exactly like an envelope that
  names another revision: it is neither a vote nor a veto, it is not a provider failure and it
  never voids a vote. A root that differs only by a symlink is the same worktree.
- I18: the decision of an outcome is a closed enum - vote, veto, failure, uncreditable,
  out-of-scope, ignored - recorded in lastAuditDecision with its reason. A shape the table does
  not know (a verdict outside the closed vocabulary, a field of the wrong type) is telemetry
  (unknownEnvelopeShapes, lastUnknownEnvelopeShape), never a vote and never a veto. Every exit
  records its decision, including a refused second pending entry for a task id (uncreditable /
  task-id-collision), and the origin of the audit is counted before any early return, so a
  decision that never reaches a vote is still one audit.

### C8 Non-goals
- N1: no new external dependency and no network access; everything stays local.
- N2: no change to ~/.minimax/hooks.json, to policy.json roles or quorum, or to the family
  weights.
- N3: no commit or push of anything except this document; the commit guard is not forced or
  bypassed, and a denial is reported with its exact reason.
- N4: governance hooks are never executed or imported directly to work around the tamper guard.
- N5: the installed copies under ~/.agent-governor/hooks are synced from the repository, not
  edited in place.
- N6: the Spanish task statement above is the founder's brief and is not rewritten by an audit.
- N8: the council classifier still over-approximates a veto from a keyword in a member's output
  (BLOCK / REJECT / FAIL / REQUEST_CHANGES anywhere in the text). This is a declared deviation
  from I10: narrowing the veto surface is not part of this round, and a false veto can now only
  void the votes cast on the revision it names (I11). Revisit when the council envelope carries a
  structured per-member verdict.
- N9: the verdict field of the envelope is produced by the Core's extractAuditVerdict from the
  auditor output. For every family except minimax that extractor still reads a [P0]/[P1] marker
  as BLOCK, so the field can over-approximate a veto exactly as the prose channel did (see N8).
  Narrowing that heuristic is not part of this revision.
- N10: the decision of an outcome is recorded as a closed enum (I18), but the predicates that
  produce it are still a chain of conditions rather than a literal decision table. Turning that
  chain into a table is a refactor of the whole function and is not part of this revision.
- N11: deriveMinimaxVerdict in src/brain/adapters.mjs is an identity function and therefore dead
  code. Removing it is not part of this revision.
- N12: agent-governor -V prints nothing at the top level, because src/cli.mjs accepts only -v.
  Accepting -V is not part of this revision.
- N7: PreToolUse keeps refusing a brain council whose --members, --executor or --auditors
  include minimax. The council classifier and the tracker that would keep such a member
  uncredited live in this same repository, which the session can write, so they are not an
  independent trust domain, and a refusal before the Core runs is the only gate that cannot be
  laundered downstream. Revisit only when a deterministic end-to-end test proves that including
  the host family is operationally equivalent to excluding it before dispatch in execution,
  authority and credit, or when the council-envelope rejection becomes a hard, tamper-evident
  gate outside the session's write reach.

### C9 Rejected alternatives
- A1: auditing only the file that will be committed. Rejected: the live runtime is the working
  tree, so the executed code would stay unaudited.
- A2: letting an unparsed or failed response veto another family's verdict. Rejected: a
  transport failure is not a vote.
- A3: truncating the journal on Stop. Rejected: a concurrent PreToolUse may register a mutex
  after the snapshot, and truncation would lose the record that makes it releasable.
- A4: releasing every mutex the session holds in a repository on Stop. Rejected: it can destroy
  a mutex a concurrent PreToolUse has just taken.
- A5: re-weighting families, or passing an auditor the rejection history, the round number or
  another family's vote. Rejected: anchoring and quorum shopping.
- A6: erasing every family's vote whenever an audit fails, is empty, is unparsed or names another
  revision. Rejected: a transport failure, an inconclusive review and an out-of-scope audit are
  not evidence about the candidate, and erasing on them lets a broken auditor void a quorum it
  never examined.
- A7: crediting a background result that names a different auditor than the queued command, with
  the queued tier and target. Rejected: the tier and the audited target belong to the command that
  produced the banner, so a failover would inherit both.

### C10 Round cap and escalation
- At most one audit round runs under this contract revision.
- The auditor receives this contract and the worktree. Two independent families returning
  VERDICT: PASS allow the commit of this document.
- If that does not happen, the work stops: this document stays staged, the verdicts and the P1
  findings with their clause ids are handed to the founder, and no further round runs under this
  revision. Fixing the findings and auditing again requires a new contract revision from the
  founder.

### C11 What the auditor is not given
No rejection history, no round number, no other family's vote, no count of previous rounds. The
contract, the non-goals and the rejected alternatives are given: they are standing rules, not a
hint about the expected verdict. The revision id of this contract is not a round number and
carries no history: it does not say how many audits ran, what they concluded, or which family
produced them.

### C12 Unmapped findings
If no clause covers a defect the auditor considers blocking, report it as P2 with
clause: UNMAPPED and state which clause is missing. Do not invent a clause id and do not
promote an unmapped finding to P1.
