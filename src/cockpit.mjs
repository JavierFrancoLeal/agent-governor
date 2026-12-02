import http from "node:http";
import path from "node:path";

import { runGovernorCheck, verifyBuiltInContrastPalettes } from "./governor.mjs";
import { readVerdictLedger } from "./envelope.mjs";

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);
const STRICT_CSP =
  "default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/**
 * @forensic-contract
 * @id GOV-CKP-001
 * @origin CoDesigned-With-Founder (Guardrail #2)
 * @invariant Physically forbids binding Cockpit server to any non-loopback network interface
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test assertLoopbackOnly("0.0.0.0") -> throws NON_LOOPBACK_FORBIDDEN
 */
export function assertLoopbackOnly(host) {
  const normalized = String(host ?? "127.0.0.1").trim();
  if (!ALLOWED_LOOPBACK_HOSTS.has(normalized)) {
    throw new Error(
      `NON_LOOPBACK_FORBIDDEN: Guardrail #2 forbids binding Agent Governor Cockpit to "${normalized}". Allowed hosts: 127.0.0.1, ::1.`
    );
  }
  return normalized;
}

/**
 * @forensic-contract
 * @id GOV-CKP-002
 * @origin CoDesigned-With-Founder (Guardrail #2)
 * @invariant Renders self-contained HTML with zero inline scripts and zero external URLs
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test renderCockpitHtml().includes('/app.js') -> true
 */
export function renderCockpitHtml() {
  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Agent Governor Cockpit — 127.0.0.1 Local-Only HUD</title>
  <style>
    :root {
      --bg: #f8fafc;
      --card: #ffffff;
      --ink: #0f172a;
      --muted: #334155;
      --border: #cbd5e1;
      --accent: #1d4ed8;
      --pass-bg: #ecfdf5;
      --pass-ink: #065f46;
      --block-bg: #fef2f2;
      --block-ink: #991b1b;
    }
    html[data-theme="dark"] {
      --bg: #0b1220;
      --card: #131c31;
      --ink: #f8fafc;
      --muted: #cbd5e1;
      --border: #334155;
      --accent: #60a5fa;
      --pass-bg: #064e3b;
      --pass-ink: #6ee7b7;
      --block-bg: #7f1d1d;
      --block-ink: #fca5a5;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--ink);
      line-height: 1.5;
      padding: 24px;
    }
    .wrap { max-width: 1080px; margin: 0 auto; }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 20px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }
    h1 { font-size: 1.35rem; margin: 0; }
    .sub { color: var(--muted); font-size: 0.9rem; margin-top: 4px; }
    .pill {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 0.8rem;
      font-weight: 600;
      border: 1px solid var(--border);
      background: var(--card);
      color: var(--ink);
    }
    .pill.pass { background: var(--pass-bg); color: var(--pass-ink); border-color: transparent; }
    .pill.block { background: var(--block-bg); color: var(--block-ink); border-color: transparent; }
    button {
      cursor: pointer;
      padding: 8px 14px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--card);
      color: var(--ink);
      font-weight: 600;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
      gap: 14px;
      margin-bottom: 20px;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
    }
    .metric { font-size: 1.8rem; font-weight: 700; margin: 6px 0; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.84rem; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Agent Governor Cockpit</h1>
        <div class="sub">Watt's Deterministic Governor for Autonomous Coding Agents · <code>127.0.0.1</code> Local-Only · Zero Phone-Home</div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;">
        <span id="overallBadge" class="pill">Checking...</span>
        <button id="refreshBtn" type="button">Run Stratum-0 Check</button>
        <button id="themeBtn" type="button">Toggle Theme</button>
      </div>
    </header>

    <div class="grid">
      <div class="card">
        <div class="sub">Stratum-0 Execution</div>
        <div id="gatesCount" class="metric">-</div>
        <div class="sub">0 LLM tokens burned</div>
      </div>
      <div class="card">
        <div class="sub">Estimated Tokens Saved</div>
        <div id="tokensSaved" class="metric">-</div>
        <div class="sub">Via CPU Downward Compilation</div>
      </div>
      <div class="card">
        <div class="sub">Tier-0 Memory Budget</div>
        <div id="tier0Budget" class="metric">-</div>
        <div class="sub">Hard ceiling: 900 tokens</div>
      </div>
      <div class="card">
        <div class="sub">Privacy &amp; License Guardrail</div>
        <div class="metric" style="font-size:1.25rem;">Apache-2.0</div>
        <div class="sub">Strict CSP · Loopback Socket</div>
      </div>
    </div>

    <div class="card" style="margin-bottom:20px;">
      <h2 style="margin-top:0;font-size:1.05rem;">Deterministic Gate Matrix</h2>
      <table>
        <thead>
          <tr><th>Oracle</th><th>Verdict</th><th>Details</th></tr>
        </thead>
        <tbody id="gateRows"></tbody>
      </table>
    </div>

    <div class="card">
      <h2 style="margin-top:0;font-size:1.05rem;">Recent SHA-256 Verdict Envelopes (<code>.agent-governor/verdicts.jsonl</code>)</h2>
      <table>
        <thead>
          <tr><th>Timestamp</th><th>Verdict</th><th>Summary</th><th>SHA-256</th></tr>
        </thead>
        <tbody id="ledgerRows"></tbody>
      </table>
    </div>
  </div>
  <script src="/app.js"></script>
</body>
</html>`;
}

/**
 * @forensic-contract
 * @id GOV-CKP-003
 * @origin CoDesigned-With-Founder (CASE-003)
 * @invariant Externalizes UI script under script-src 'self' with full HTML entity escaping
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test renderCockpitClientJs().includes("esc(") -> true
 */
export function renderCockpitClientJs() {
  return `"use strict";
const htmlEl = document.documentElement;
document.getElementById("themeBtn").addEventListener("click", () => {
  htmlEl.dataset.theme = htmlEl.dataset.theme === "dark" ? "light" : "dark";
});
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
async function loadStatus(forceRefresh) {
  const endpoint = forceRefresh ? "/api/status?refresh=1" : "/api/status";
  const res = await fetch(endpoint);
  const data = await res.json();
  const badge = document.getElementById("overallBadge");
  badge.textContent = data.verdict;
  badge.className = "pill " + (data.verdict === "PASS" ? "pass" : "block");
  document.getElementById("gatesCount").textContent = Object.keys(data.gates || {}).length + " Gates";
  document.getElementById("tokensSaved").textContent = Number(data.thermodynamics?.estimatedTokensSaved || 0).toLocaleString() + " tok";
  const cb = data.gates?.casebook || {};
  document.getElementById("tier0Budget").textContent = (cb.tier0Tokens || 0) + " / " + (cb.maxTier0Tokens || 900);

  const gateRows = document.getElementById("gateRows");
  gateRows.innerHTML = Object.entries(data.gates || {}).map(([name, g]) => {
    const cls = g.verdict === "PASS" ? "pass" : "block";
    return "<tr><td><code>" + esc(name) + "</code></td><td><span class='pill " + cls + "'>" + esc(g.verdict) + "</span></td><td>" + esc(JSON.stringify(g)) + "</td></tr>";
  }).join("");

  const ledgerRows = document.getElementById("ledgerRows");
  const items = (data.ledger?.entries || []).slice().reverse();
  ledgerRows.innerHTML = items.length
    ? items.map((e) => "<tr><td><code>" + esc(e.timestamp) + "</code></td><td>" + esc(e.verdict) + "</td><td>" + esc(e.summary) + "</td><td><code>" + esc(String(e.sha256 || "").slice(0, 12)) + "...</code></td></tr>").join("")
    : "<tr><td colspan='4'>No persisted envelopes yet.</td></tr>";
}
document.getElementById("refreshBtn").addEventListener("click", () => loadStatus(true));
loadStatus(false);
`;
}

/**
 * Create the local-only Cockpit HTTP server (strictly bound to 127.0.0.1 or ::1, with TTL scan cache).
 */
export function createCockpitServer({
  repoRoot = process.cwd(),
  host = "127.0.0.1",
  port = 4787,
  statusCacheTtlMs = 1500,
  minRefreshIntervalMs = 500,
} = {}) {
  const safeHost = assertLoopbackOnly(host);
  const resolvedRoot = path.resolve(repoRoot);
  const ledgerPath = path.join(resolvedRoot, ".agent-governor", "verdicts.jsonl");

  let cachedPayload = null;
  let lastScanEpochMs = 0;

  const getStatusPayload = (wantRefresh) => {
    const now = Date.now();
    const ttlExpired = now - lastScanEpochMs >= statusCacheTtlMs;
    const refreshAllowed = wantRefresh && now - lastScanEpochMs >= minRefreshIntervalMs;
    if (!cachedPayload || ttlExpired || refreshAllowed) {
      const check = runGovernorCheck({ repoRoot: resolvedRoot, persistLedger: false });
      const ledger = readVerdictLedger(ledgerPath, { limit: 25 });
      const contrastSelfCheck = verifyBuiltInContrastPalettes();
      cachedPayload = {
        ok: true,
        host: safeHost,
        telemetry: "disabled-local-only",
        ...check,
        contrastSelfCheck: { pass: contrastSelfCheck.pass, checkedCount: contrastSelfCheck.checkedCount },
        ledger,
      };
      lastScanEpochMs = now;
    }
    return cachedPayload;
  };

  const server = http.createServer((req, res) => {
    const rawHostHeader = String(req.headers.host || "");
    if (rawHostHeader && !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(rawHostHeader)) {
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "DNS_REBINDING_BLOCKED" }));
      return;
    }

    res.setHeader("Content-Security-Policy", STRICT_CSP);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");

    const url = new URL(req.url || "/", `http://127.0.0.1:${port || 80}`);
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderCockpitHtml());
      return;
    }

    if (req.method === "GET" && url.pathname === "/app.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(renderCockpitClientJs());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/status") {
      const payload = getStatusPayload(url.searchParams.get("refresh") === "1");
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(payload));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "not_found" }));
  });

  // Override server.listen across ALL Node net.Server overloads so non-loopback or wildcard binds are impossible
  const rawListen = server.listen.bind(server);
  server.listen = function guardedListen(...args) {
    if (args.length === 0) {
      return rawListen({ port, host: safeHost, ipv6Only: safeHost === "::1" });
    }
    const first = args[0];
    if (typeof first === "string") {
      throw new Error("NON_LOOPBACK_FORBIDDEN: IPC/pipe path listen is disabled on Cockpit server.");
    }
    if (first && typeof first === "object") {
      if ("path" in first || "fd" in first) {
        throw new Error("NON_LOOPBACK_FORBIDDEN: IPC path and raw fd listen options are disabled on Cockpit server.");
      }
      const targetHost = "host" in first && first.host !== undefined ? assertLoopbackOnly(first.host) : safeHost;
      const cb = typeof args[1] === "function" ? args[1] : undefined;
      const safeOpts = { ...first, host: targetHost };
      return cb ? rawListen(safeOpts, cb) : rawListen(safeOpts);
    }
    if (typeof first === "number") {
      if (typeof args[1] === "string") {
        const verifiedHost = assertLoopbackOnly(args[1]);
        return rawListen(first, verifiedHost, ...args.slice(2));
      }
      if (typeof args[1] === "function") {
        return rawListen(first, safeHost, args[1]);
      }
      if (typeof args[1] === "number") {
        return rawListen(first, safeHost, args[1], ...args.slice(2));
      }
      return rawListen(first, safeHost);
    }
    throw new Error("NON_LOOPBACK_FORBIDDEN: Unsupported server.listen signature.");
  };

  return { server, host: safeHost, port: Number(port) };
}
