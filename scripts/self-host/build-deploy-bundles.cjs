#!/usr/bin/env node
"use strict";

// Prebuild and validate the Node runtime bundles for a source-less host.
// Usage: node scripts/self-host/build-deploy-bundles.cjs <outDir>
const path = require("node:path");
const { privateFunctions } = require("./manifest.cjs");
const { buildRuntimeBundles } = require("./runtime-bundles.cjs");

const out = path.resolve(process.argv[2] || "/tmp/tt-deploy-bundles");
buildRuntimeBundles(out).then(({ stamp, handlers }) => {
  console.log(`stamp ${stamp.slice(0, 12)}…; ${Object.keys(handlers).length}/${privateFunctions.length} runtime bundles load OK; out=${out}`);
}).catch((error) => {
  console.error("ERR", error.message);
  process.exitCode = 1;
});
