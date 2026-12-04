"use strict";

const fs = require("node:fs/promises");
const { existsSync } = require("node:fs");
const { createHash } = require("node:crypto");
const Module = require("node:module");
const path = require("node:path");
const { root, privateFunctions } = require("./manifest.cjs");

const stampFile = ".source-stamp";
const runtimeFiles = privateFunctions.map((slug) => slug + ".runtime.cjs");

async function sourceFiles(directory) {
  const entries = await fs.readdir(path.join(root, directory), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const filename = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(filename));
    else files.push(filename);
  }
  return files;
}

async function computeSourceStamp() {
  const source = "dashboard/edge-patches";
  // The Docker image ships prebuilt handlers without their sources or esbuild.
  if (!existsSync(path.join(root, source))) return null;
  const files = [
    "scripts/self-host/runtime-bundles.cjs",
    "scripts/self-host/manifest.cjs",
    "scripts/self-host/build-functions.cjs",
    "package-lock.json",
    "dashboard/package-lock.json",
    // Include local imports such as cloud/access.ts as well as entry points.
    ...await sourceFiles(source),
  ].sort();
  const hash = createHash("sha256");
  for (const file of files) {
    const contents = await fs.readFile(path.join(root, file));
    hash.update(file + "\0" + contents.length + "\0");
    hash.update(contents);
  }
  return hash.digest("hex");
}

async function readStamp(directory) {
  try {
    return (await fs.readFile(path.join(directory, stampFile), "utf8")).trim() || null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function hasRuntimeBundles(directory) {
  return runtimeFiles.every((filename) => existsSync(path.join(directory, filename)));
}

async function loadRuntimeHandlers(staged, directory = staged) {
  const handlers = {};
  for (const slug of privateFunctions) {
    const code = await fs.readFile(path.join(staged, slug + ".runtime.cjs"), "utf8");
    const filename = path.join(directory, slug + ".js");
    const compiled = new Module(filename, module);
    compiled.filename = filename;
    compiled.paths = Module._nodeModulePaths(directory);
    compiled._compile(code, filename);
    const handler = compiled.exports.default || compiled.exports;
    if (typeof handler !== "function") throw new Error(slug + " has no default handler export");
    handlers[slug] = handler;
  }
  return handlers;
}

async function stageBundles(directory, stamp, files, prepare) {
  await fs.mkdir(directory, { recursive: true });
  const staging = await fs.mkdtemp(path.join(directory, ".handler-build-"));
  try {
    await prepare(staging);
    const handlers = await loadRuntimeHandlers(staging, directory);
    await fs.writeFile(path.join(staging, stampFile), stamp + "\n", "utf8");
    // An interrupted publish must not leave a stamp that blesses a mixed set.
    await fs.rm(path.join(directory, stampFile), { force: true });
    for (const filename of files) {
      await fs.rename(path.join(staging, filename), path.join(directory, filename));
    }
    await fs.rename(path.join(staging, stampFile), path.join(directory, stampFile));
    return handlers;
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

async function buildRuntimeBundles(directory, stamp = undefined) {
  stamp ??= await computeSourceStamp();
  if (!stamp) throw new Error("Cannot build handler bundles without dashboard/edge-patches");

  // The Docker image takes the prebuilt path and never loads build dependencies.
  const { build } = require("esbuild");
  const { buildFunctions } = require("./build-functions.cjs");
  const sdkPath = path.join(
    path.dirname(require.resolve("@insforge/sdk", { paths: [path.join(root, "dashboard")] })),
    "index.mjs",
  );
  const files = ["functions.json", ...privateFunctions.map((slug) => slug + ".js"), ...runtimeFiles];
  const handlers = await stageBundles(directory, stamp, files, async (staging) => {
    await buildFunctions(staging);
    for (const slug of privateFunctions) {
      const filename = slug + ".js";
      const output = await build({
        stdin: { contents: await fs.readFile(path.join(staging, filename), "utf8"), sourcefile: filename, resolveDir: root },
        absWorkingDir: root, bundle: true, write: false, format: "cjs",
        platform: "node", target: "node20", logLevel: "silent",
        alias: { "npm:@insforge/sdk": sdkPath, "npm:@insforge/sdk@1.4.5": sdkPath },
        plugins: [{
          name: "self-host-locked-imports",
          setup(builder) {
            builder.onResolve({ filter: /^npm:/ }, (args) => {
              const match = args.path.match(/^npm:((?:@[^/]+\/)?[^@/]+)@([^/]+)(\/.*)?$/);
              if (!match) throw new Error("Unpinned self-host dependency: " + args.path);
              if (match[1] === "@insforge/sdk") return { path: sdkPath };
              return { path: require.resolve(match[1] + (match[3] || ""), { paths: [path.join(root, "node_modules/urllib"), root] }) };
            });
          },
        }],
      });
      await fs.writeFile(path.join(staging, slug + ".runtime.cjs"), output.outputFiles[0].text, "utf8");
    }
    if (stamp !== await computeSourceStamp()) throw new Error("Handler sources changed during build; retry");
  });
  return { stamp, handlers };
}

async function loadHandlers(directory, prebuiltDirectory = process.env.TOKENTRACKER_LOCAL_BACKEND_BUNDLES) {
  const stamp = await computeSourceStamp();
  const cachedStamp = await readStamp(directory);
  const haveCache = cachedStamp && hasRuntimeBundles(directory);
  const shipped = prebuiltDirectory ? path.resolve(prebuiltDirectory) : null;
  const shippedStamp = shipped && hasRuntimeBundles(shipped) ? await readStamp(shipped) : null;

  // A packaged volume may hold an older image's bundles. In that case the
  // stamp shipped with this image takes precedence, including legacy stamps.
  if (haveCache && cachedStamp === (stamp || shippedStamp || cachedStamp)) {
    process.stdout.write("[local-backend] reusing cached handler bundles\n");
    return loadRuntimeHandlers(directory);
  }
  if (shippedStamp && (!stamp || shippedStamp === stamp)) {
    const handlers = await stageBundles(directory, shippedStamp, runtimeFiles, async (staging) => {
      for (const filename of runtimeFiles) {
        await fs.copyFile(path.join(shipped, filename), path.join(staging, filename));
      }
      if (shippedStamp !== await readStamp(shipped)) throw new Error("Prebuilt handler bundles changed during adoption; retry");
    });
    process.stdout.write("[local-backend] adopted prebuilt handler bundles from " + shipped + "\n");
    return handlers;
  }
  if (!stamp) {
    throw new Error(
      "handler bundles are missing and this deployment has no build sources "
      + "(dashboard/edge-patches). Ship a complete prebuilt/ directory or point "
      + "TOKENTRACKER_LOCAL_BACKEND_BUNDLES at one.",
    );
  }
  if (shippedStamp) process.stdout.write("[local-backend] prebuilt bundles are stale for these sources; rebuilding\n");
  return (await buildRuntimeBundles(directory, stamp)).handlers;
}

module.exports = { buildRuntimeBundles, loadHandlers };
