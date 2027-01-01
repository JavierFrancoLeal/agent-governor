#!/usr/bin/env node
// Human-operated setup/rotation helper for the local governance trust root.
import readline from "node:readline";
import { ensureOverrideKeyPair, ensureReceiptKeyPair, signPolicy } from "../src/brain/receipt-integrity.mjs";
import { resolveOperatorPolicyPath } from "../src/brain/policy.mjs";

const args = new Set(process.argv.slice(2));
if (!args.has("--sign-policy") && !args.has("--init-keys")) {
  console.log("Usage: node tools/sign-policy-and-receipt-keys.mjs --init-keys [--sign-policy]");
  process.exit(1);
}
if (args.has("--init-keys")) {
  const keys = ensureReceiptKeyPair();
  const overrideKeys = ensureOverrideKeyPair();
  console.log(
    JSON.stringify(
      {
        trustDir: keys.trustDir,
        receiptPublicKeySha256: keys.publicFingerprint,
        overridePublicKeySha256: overrideKeys.publicFingerprint,
      },
      null,
      2
    )
  );
}
if (args.has("--sign-policy")) {
  if (!process.stdin.isTTY) {
    console.error("Refusing to sign policy without an interactive human terminal.");
    process.exit(2);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) =>
    rl.question("Sign the current Agent Governor policy bytes? Type SIGN: ", resolve)
  );
  rl.close();
  if (answer !== "SIGN") {
    console.error("Policy not signed.");
    process.exit(2);
  }
  const result = signPolicy(resolveOperatorPolicyPath());
  console.log(JSON.stringify({ policyPath: result.policyPath, signaturePath: result.signaturePath, policySha256: result.policy_sha256 }, null, 2));
}
