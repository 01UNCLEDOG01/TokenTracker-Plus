import React from "react";
import { createRoot } from "react-dom/client";
import { DesignWorkbench } from "./DesignWorkbench";
import { fromFirstSlice } from "./adapter";

// Test-only harness: loads the synthetic first-slice at runtime from an
// injected global (supplied by the test probe). It is excluded from production
// builds via TOKENTRACKER_DESIGN_TEST and never embeds fictional data.
declare global { interface Window { __DESIGN_SLICE__?: any } }

const params = new URLSearchParams(location.search);
const slice = fromFirstSlice(window.__DESIGN_SLICE__);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const view = params.get("view") || "";
const key = params.get("key") || "";

createRoot(document.getElementById("root")!).render(
  <DesignWorkbench slice={slice} theme={theme} initialView={view} initialKey={key} />,
);
