const { createReadStream, writeFileSync } = require("node:fs");
const { stat } = require("node:fs/promises");
const { createHash, createPrivateKey, createPublicKey, sign } = require("node:crypto");

async function main() {
  const [, , version, installer, manifestPath] = process.argv;
  const publicKey = process.env.TT_WINDOWS_UPDATE_PUBLIC_KEY;
  const privateKey = process.env.TT_WINDOWS_UPDATE_PRIVATE_KEY;
  if (!publicKey || !privateKey) throw new Error("Both Windows update signing keys must be configured.");
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version || "") || !installer || !manifestPath) {
    throw new Error("Expected a stable version, installer path and output manifest path.");
  }
  const key = createPrivateKey({ key: Buffer.from(privateKey, "base64"), type: "pkcs8", format: "der" });
  const actualPublicKey = createPublicKey(key).export({ type: "spki", format: "der" });
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
      !actualPublicKey.equals(Buffer.from(publicKey, "base64"))) {
    throw new Error("The Windows update key must match the P-256 public key bundled with the app.");
  }

  const info = await stat(installer);
  if (!info.isFile() || info.size <= 0 || info.size > 256 * 1024 * 1024) throw new Error("Unexpected installer size.");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(installer)) hash.update(chunk);
  const payload = Buffer.from(JSON.stringify({ version, size: info.size, sha256: hash.digest("hex") }));
  const message = Buffer.concat([Buffer.from("TokenTrackerPlus/windows-update/v1\0"), payload]);
  const signature = sign("sha256", message, { key, dsaEncoding: "ieee-p1363" });
  writeFileSync(manifestPath, JSON.stringify({ payload: payload.toString("base64"), signature: signature.toString("base64") }) + "\n", { flag: "wx" });
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
