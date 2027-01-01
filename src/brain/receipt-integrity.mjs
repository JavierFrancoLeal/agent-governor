// Ed25519 integrity for Agent Governor audit receipts and policy snapshots.
// The private key is held in the governor trust directory and is never part
// of an audit receipt. The DSH governance plugin pins the public-key
// fingerprint in its own configuration and verifies before counting a vote.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";

const SIGNATURE_FIELDS = ["signature", "signature_alg", "signature_key_fingerprint"];

function canonicalize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(",")}}`;
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function keyPaths(home = "") {
  const root = path.resolve(
    home || process.env.AGENT_GOVERNOR_HOME || path.join(os.homedir(), ".agent-governor")
  );
  const trustDir = path.join(root, "trust");
  return {
    root,
    trustDir,
    privateKeyPath: path.join(trustDir, "receipt-signing-key.pem"),
    publicKeyPath: path.join(trustDir, "receipt-signing-pub.pem"),
    policyPath: path.join(root, "policy.json"),
    policySignaturePath: path.join(root, "policy.json.sig"),
  };
}

function overrideKeyPaths(home = "") {
  const root = keyPaths(home).root;
  const trustDir = path.join(root, "trust");
  return {
    root,
    trustDir,
    privateKeyPath: path.join(trustDir, "override-signing-key.pem"),
    publicKeyPath: path.join(trustDir, "override-signing-pub.pem"),
  };
}

function publicFingerprint(publicKeyPem) {
  return createHash("sha256").update(publicKeyPem, "utf8").digest("hex");
}

function writeKeyFileAtomic(filePath, data) {
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  fs.writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, filePath);
}

function publicPemForPrivate(privatePem) {
  return createPublicKey(createPrivateKey(privatePem)).export({ type: "spki", format: "pem" });
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function ownerIsDead(owner, { allowMissingHost = true } = {}) {
  if (!owner || typeof owner !== "object") return false;
  if (owner.host && owner.host !== os.hostname()) return false;
  if (!allowMissingHost && !owner.host) return false;
  const pid = owner.pid;
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

/**
 * Acquire an exclusive mkdir lock with safe stale-owner recovery, Node-only.
 *
 * A suspected stale lock is never deleted by path directly. The reclaimer atomically renames
 * it to a quarantine sibling, re-inspects the moved owner, deletes it only if still dead and
 * otherwise restores it. While any quarantine sibling exists, acquirers do not publish a new
 * lock (and a fresh acquirer rolls back and retries if a quarantine appears), so a reclaimer
 * can never remove or race with a live owner that acquired the path in the meantime.
 */
export function acquireDirLock(lockDir, { timeoutMs = 5000, label = "LOCK" } = {}) {
  const parent = path.dirname(lockDir);
  const base = path.basename(lockDir);
  const quarantinePrefix = `${base}.quarantine.`;
  const ownerPath = path.join(lockDir, "owner.json");
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  const quarantinePaths = () => {
    try {
      return fs
        .readdirSync(parent)
        .filter((name) => name.startsWith(quarantinePrefix))
        .map((name) => path.join(parent, name));
    } catch {
      return [];
    }
  };
  const ownTokenMatches = (dir) => {
    try {
      const owner = JSON.parse(fs.readFileSync(path.join(dir, "owner.json"), "utf8"));
      return owner?.token === token;
    } catch {
      return false;
    }
  };
  const release = () => {
    if (ownTokenMatches(lockDir)) {
      try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
    }
    for (const q of quarantinePaths()) {
      if (ownTokenMatches(q)) {
        try { fs.rmSync(q, { recursive: true, force: true }); } catch {}
      }
    }
  };
  const recoverOldQuarantine = (qPath) => {
    let st;
    try { st = fs.statSync(qPath); } catch { return; }
    if (Date.now() - st.mtimeMs <= 30000) return;
    let stale = true;
    try {
      const owner = JSON.parse(fs.readFileSync(path.join(qPath, "owner.json"), "utf8"));
      stale = ownerIsDead(owner);
    } catch (error) {
      stale = error?.code === "ENOENT";
    }
    try {
      if (stale) fs.rmSync(qPath, { recursive: true, force: true });
      else if (!fs.existsSync(lockDir)) fs.renameSync(qPath, lockDir);
    } catch {}
  };
  while (Date.now() < deadline) {
    const existingQuarantines = quarantinePaths();
    if (existingQuarantines.length > 0) {
      for (const q of existingQuarantines) recoverOldQuarantine(q);
      sleepSync(10);
      continue;
    }
    try {
      fs.mkdirSync(lockDir);
      let createdIno = null;
      try { createdIno = fs.statSync(lockDir).ino; } catch {}
      const removeOwnCreatedDir = () => {
        try {
          const st = fs.lstatSync(lockDir);
          if (st.isDirectory() && (createdIno === null || st.ino === createdIno)) {
            fs.rmSync(lockDir, { recursive: true, force: true });
          }
        } catch {}
      };
      try {
        fs.writeFileSync(
          ownerPath,
          JSON.stringify({ pid: process.pid, host: os.hostname(), token, at: Date.now() }),
          { mode: 0o600, flag: "wx" }
        );
      } catch (error) {
        removeOwnCreatedDir();
        throw error;
      }
      // If a reclaimer quarantined a lock while we were acquiring, yield so it can be restored.
      if (quarantinePaths().length > 0) {
        release();
        sleepSync(10);
        continue;
      }
      return release;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      // Suspect stale only when the recorded owner is provably dead on this host, or an
      // owner-less lock is old. The actual decision is re-made on the quarantined directory.
      let suspectStale = false;
      try {
        const st = fs.lstatSync(lockDir);
        if (st.isDirectory() && !st.isSymbolicLink()) {
          try {
            suspectStale = ownerIsDead(JSON.parse(fs.readFileSync(ownerPath, "utf8")));
          } catch (readError) {
            suspectStale = readError?.code === "ENOENT" && Date.now() - st.mtimeMs > 30000;
          }
        }
      } catch {}
      if (suspectStale) {
        const quarantine = path.join(parent, `${base}.quarantine.${process.pid}.${randomUUID()}`);
        let moved = false;
        try {
          fs.renameSync(lockDir, quarantine);
          moved = true;
        } catch {}
        if (moved) {
          let movedStale = false;
          try {
            movedStale = ownerIsDead(JSON.parse(fs.readFileSync(path.join(quarantine, "owner.json"), "utf8")));
          } catch (readError) {
            if (readError?.code === "ENOENT") {
              try {
                movedStale = Date.now() - fs.statSync(quarantine).mtimeMs > 30000;
              } catch {
                movedStale = false;
              }
            }
          }
          if (movedStale) {
            try { fs.rmSync(quarantine, { recursive: true, force: true }); } catch {}
          } else {
            // A live owner acquired between our check and rename: restore it untouched.
            try {
              if (!fs.existsSync(lockDir)) fs.renameSync(quarantine, lockDir);
            } catch {}
          }
        }
      }
      sleepSync(10);
    }
  }
  throw new Error(`${label}_TIMEOUT`);
}

/**
 * Ensure a consistent signing key pair exists. A partial or mismatched pair (for example after
 * an interrupted or ENOSPC first run) is recovered instead of throwing EEXIST forever.
 */
function ensureKeyPairFiles(paths) {
  fs.mkdirSync(paths.trustDir, { recursive: true, mode: 0o700 });
  const release = acquireDirLock(path.join(paths.trustDir, ".keypair-init.lock"), { label: "KEYPAIR_INIT_LOCK" });
  try {
    return ensureKeyPairFilesLocked(paths);
  } finally {
    release();
  }
}

function ensureKeyPairFilesLocked(paths) {
  const hasPrivate = fs.existsSync(paths.privateKeyPath);
  const hasPublic = fs.existsSync(paths.publicKeyPath);
  if (hasPrivate) {
    // Never rotate an existing private key because the public file is missing, stale or
    // mismatched: re-derive and repair only the public key, preserving the trust identity.
    let privatePem = null;
    try {
      privatePem = fs.readFileSync(paths.privateKeyPath, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (privatePem !== null) {
      let publicPem = null;
      try {
        publicPem = publicPemForPrivate(privatePem);
      } catch {
        publicPem = null; // unparseable private key: only then regenerate below
      }
      if (publicPem) {
      let currentPublic = null;
      if (hasPublic) {
          try {
            currentPublic = fs.readFileSync(paths.publicKeyPath, "utf8");
          } catch (error) {
            if (error?.code !== "ENOENT") throw error;
          }
      }
      if (!currentPublic || currentPublic.trim() !== publicPem.trim()) {
        writeKeyFileAtomic(paths.publicKeyPath, publicPem);
      }
      return publicPem;
      }
    }
  }
  const pair = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  writeKeyFileAtomic(paths.privateKeyPath, pair.privateKey);
  writeKeyFileAtomic(paths.publicKeyPath, pair.publicKey);
  return pair.publicKey;
}

/** Create the signing key pair once; consistent existing files are never overwritten. */
export function ensureReceiptKeyPair(home = "") {
  const paths = keyPaths(home);
  const hadPrivateKey = fs.existsSync(paths.privateKeyPath);
  const publicKeyPem = ensureKeyPairFiles(paths);
  // One-time migration: when establishing a brand-new receipt trust identity for an existing
  // install, sign the current operator policy bytes now. Once the key pair exists, a missing
  // signature sidecar fails closed instead of silently disabling policy verification.
  if (!hadPrivateKey && fs.existsSync(paths.policyPath)) {
    try {
      signPolicy(paths.policyPath, { home });
    } catch {}
  }
  return {
    ...paths,
    publicKeyPem,
    publicFingerprint: publicFingerprint(publicKeyPem),
  };
}

export function readReceiptPrivateKey(home = "") {
  const paths = keyPaths(home);
  if (!fs.existsSync(paths.privateKeyPath)) {
    throw new Error("RECEIPT_SIGNING_KEY_MISSING: run the agent-governor signing-key setup");
  }
  return fs.readFileSync(paths.privateKeyPath, "utf8");
}

export function readReceiptPublicKey(home = "") {
  const paths = keyPaths(home);
  if (!fs.existsSync(paths.publicKeyPath)) {
    throw new Error("RECEIPT_VERIFY_KEY_MISSING: public receipt-signing key is absent");
  }
  const publicKeyPem = fs.readFileSync(paths.publicKeyPath, "utf8");
  return { publicKeyPem, publicFingerprint: publicFingerprint(publicKeyPem) };
}

export function ensureOverrideKeyPair(home = "") {
  const paths = overrideKeyPaths(home);
  const publicKeyPem = ensureKeyPairFiles(paths);
  return { ...paths, publicKeyPem, publicFingerprint: publicFingerprint(publicKeyPem) };
}

export function readOverridePrivateKey(home = "") {
  const paths = overrideKeyPaths(home);
  if (!fs.existsSync(paths.privateKeyPath)) {
    throw new Error("OVERRIDE_SIGNING_KEY_MISSING: run the human override key setup");
  }
  return fs.readFileSync(paths.privateKeyPath, "utf8");
}

export function readOverridePublicKey(home = "") {
  const paths = overrideKeyPaths(home);
  if (!fs.existsSync(paths.publicKeyPath)) {
    throw new Error("OVERRIDE_VERIFY_KEY_MISSING: public override-signing key is absent");
  }
  const publicKeyPem = fs.readFileSync(paths.publicKeyPath, "utf8");
  return { publicKeyPem, publicFingerprint: publicFingerprint(publicKeyPem) };
}

export function signOverride(record, { home = "" } = {}) {
  if (!record || typeof record !== "object") throw new Error("Override must be an object");
  const privateKey = createPrivateKey(readOverridePrivateKey(home));
  const publicKeyPem = readOverridePublicKey(home).publicKeyPem;
  const signature = sign(null, receiptSigningPayload(record), privateKey).toString("base64");
  return {
    ...record,
    signature,
    signature_alg: "ed25519",
    signature_key_fingerprint: publicFingerprint(publicKeyPem),
  };
}

export function verifyOverrideSignature(record, { publicKeyPem, expectedFingerprint = "", home = "" } = {}) {
  try {
    if (!record || typeof record !== "object" || typeof record.signature !== "string") {
      return { ok: false, reason: "missing-signature" };
    }
    if (record.signature_alg !== "ed25519") return { ok: false, reason: "unsupported-signature-alg" };
    const publicKey = publicKeyPem || readOverridePublicKey(home).publicKeyPem;
    const fingerprint = publicFingerprint(publicKey);
    if (expectedFingerprint && fingerprint !== expectedFingerprint) {
      return { ok: false, reason: "pinned-override-key-fingerprint-mismatch" };
    }
    if (record.signature_key_fingerprint && record.signature_key_fingerprint !== fingerprint) {
      return { ok: false, reason: "override-key-fingerprint-mismatch" };
    }
    const ok = verify(null, receiptSigningPayload(record), createPublicKey(publicKey), Buffer.from(record.signature, "base64"));
    return ok ? { ok: true, fingerprint } : { ok: false, reason: "override-signature-invalid" };
  } catch (error) {
    return { ok: false, reason: `override-verify-error:${error?.message || error}` };
  }
}

export function receiptSigningPayload(receipt) {
  const body = { ...receipt };
  for (const field of SIGNATURE_FIELDS) delete body[field];
  return Buffer.from(canonicalize(body), "utf8");
}

export function signReceipt(receipt, { home = "" } = {}) {
  if (!receipt || typeof receipt !== "object") throw new Error("Receipt must be an object");
  const privateKey = createPrivateKey(readReceiptPrivateKey(home));
  const publicKeyPem = readReceiptPublicKey(home).publicKeyPem;
  const signature = sign(null, receiptSigningPayload(receipt), privateKey).toString("base64");
  return {
    ...receipt,
    signature,
    signature_alg: "ed25519",
    signature_key_fingerprint: publicFingerprint(publicKeyPem),
  };
}

export function verifyReceiptSignature(receipt, { publicKeyPem, expectedFingerprint = "", home = "" } = {}) {
  try {
    if (!receipt || typeof receipt !== "object" || typeof receipt.signature !== "string") {
      return { ok: false, reason: "missing-signature" };
    }
    if (receipt.signature_alg !== "ed25519") return { ok: false, reason: "unsupported-signature-alg" };
    const publicKey = publicKeyPem || readReceiptPublicKey(home).publicKeyPem;
    const fingerprint = publicFingerprint(publicKey);
    if (expectedFingerprint && fingerprint !== expectedFingerprint) {
      return { ok: false, reason: "pinned-key-fingerprint-mismatch" };
    }
    if (receipt.signature_key_fingerprint && receipt.signature_key_fingerprint !== fingerprint) {
      return { ok: false, reason: "receipt-key-fingerprint-mismatch" };
    }
    const ok = verify(null, receiptSigningPayload(receipt), createPublicKey(publicKey), Buffer.from(receipt.signature, "base64"));
    return ok ? { ok: true, fingerprint } : { ok: false, reason: "signature-invalid" };
  } catch (error) {
    return { ok: false, reason: `signature-verify-error:${error?.message || error}` };
  }
}

/** Sign the exact policy bytes so any rewrite invalidates the approval. */
export function signPolicy(policyPath = "", { home = "" } = {}) {
  const paths = keyPaths(home);
  const target = policyPath || paths.policyPath;
  if (!fs.existsSync(target)) throw new Error(`POLICY_NOT_FOUND: ${target}`);
  const bytes = fs.readFileSync(target);
  const privateKey = createPrivateKey(readReceiptPrivateKey(home));
  const publicKeyPem = readReceiptPublicKey(home).publicKeyPem;
  const record = {
    alg: "ed25519",
    policy_sha256: sha256Hex(bytes),
    signature: sign(null, bytes, privateKey).toString("base64"),
    key_fingerprint: publicFingerprint(publicKeyPem),
  };
  const signaturePath = target === paths.policyPath ? paths.policySignaturePath : `${target}.sig`;
  fs.writeFileSync(signaturePath, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  return { policyPath: target, signaturePath, ...record };
}

export function verifyPolicyBytes(
  bytes,
  { home = "", publicKeyPem = "", expectedFingerprint = "", policyPath = "" } = {}
) {
  const paths = keyPaths(home);
  const target = policyPath || paths.policyPath;
  const signaturePath = target === paths.policyPath ? paths.policySignaturePath : `${target}.sig`;
  try {
    if (!fs.existsSync(signaturePath)) return { ok: false, reason: "policy-signature-missing" };
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes));
    const record = JSON.parse(fs.readFileSync(signaturePath, "utf8"));
    if (!record || record.alg !== "ed25519" || record.policy_sha256 !== sha256Hex(buffer)) {
      return { ok: false, reason: "policy-digest-mismatch" };
    }
    const key = publicKeyPem || readReceiptPublicKey(home).publicKeyPem;
    const fingerprint = publicFingerprint(key);
    if (expectedFingerprint && fingerprint !== expectedFingerprint) {
      return { ok: false, reason: "pinned-key-fingerprint-mismatch" };
    }
    if (record.key_fingerprint && record.key_fingerprint !== fingerprint) {
      return { ok: false, reason: "policy-key-fingerprint-mismatch" };
    }
    const ok = verify(null, buffer, createPublicKey(key), Buffer.from(record.signature, "base64"));
    return ok ? { ok: true, fingerprint } : { ok: false, reason: "policy-signature-invalid" };
  } catch (error) {
    return { ok: false, reason: `policy-verify-error:${error?.message || error}` };
  }
}

export function verifyPolicy(policyPath = "", { home = "", publicKeyPem = "", expectedFingerprint = "" } = {}) {
  const paths = keyPaths(home);
  const target = policyPath || paths.policyPath;
  try {
    if (!fs.existsSync(target)) return { ok: false, reason: "policy-missing" };
    return verifyPolicyBytes(fs.readFileSync(target), {
      home,
      publicKeyPem,
      expectedFingerprint,
      policyPath: target,
    });
  } catch (error) {
    return { ok: false, reason: `policy-verify-error:${error?.message || error}` };
  }
}
