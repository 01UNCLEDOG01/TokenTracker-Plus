// Signs a Windows release installer with the maintainer's local private key file.
//
// The private signing key never goes to GitHub: CI only embeds the public key
// (repo variable TT_WINDOWS_UPDATE_PUBLIC_KEY) into the app, and the signed
// windows-update.json manifest is produced locally after the draft release is
// built, then attached to the same draft before publishing.
//
// Usage:
//   node scripts/sign-windows-update-local.cjs <version> <installer> <manifestOut>
//
// Key file: TT_WINDOWS_UPDATE_PRIVATE_KEY_FILE, default
// ~/.tokentracker/windows-update-signing-key.pem (PKCS#8 PEM, ECDSA P-256).
// If TT_WINDOWS_UPDATE_PUBLIC_KEY is set, it must match the key file.
const { readFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
const { createPrivateKey, createPublicKey } = require("node:crypto");

function main() {
  const [, , version, installer, manifestPath] = process.argv;
  if (!version || !installer || !manifestPath) {
    throw new Error("Usage: node scripts/sign-windows-update-local.cjs <version> <installer> <manifestOut>");
  }
  const keyFile =
    process.env.TT_WINDOWS_UPDATE_PRIVATE_KEY_FILE ||
    join(homedir(), ".tokentracker", "windows-update-signing-key.pem");
  const privateKey = createPrivateKey(readFileSync(keyFile, "utf8"));
  if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("The update signing key must be an ECDSA P-256 private key.");
  }
  const publicKey = createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64");
  const expectedPublicKey = process.env.TT_WINDOWS_UPDATE_PUBLIC_KEY;
  if (expectedPublicKey && expectedPublicKey !== publicKey) {
    throw new Error("The local signing key does not match TT_WINDOWS_UPDATE_PUBLIC_KEY.");
  }
  const result = spawnSync(
    process.execPath,
    [join(__dirname, "sign-windows-update.cjs"), version, installer, manifestPath],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        TT_WINDOWS_UPDATE_PUBLIC_KEY: publicKey,
        TT_WINDOWS_UPDATE_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
      },
    },
  );
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
