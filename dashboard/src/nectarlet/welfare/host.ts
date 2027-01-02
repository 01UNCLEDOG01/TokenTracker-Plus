// Nectarlet welfare — workspace locality.
//
// Welfare runs entirely on the owner's machine: claims are recorded in the local
// ledger and accounts never leave it. `localWorkbenchHost()` is the single gate
// that says "the page is served by the local workbench", so a hosted dashboard
// never shows a claim form that could not write anything.

export function localWorkbenchHost(): boolean {
  return typeof window !== "undefined" && window.location.protocol === "http:" &&
    ["127.0.0.1", "localhost"].includes(window.location.hostname);
}
