import React, { useState } from "react";
import { DesignShell } from "./DesignShell";
import { DesignHome } from "./DesignHome";
import { TraceDrawer, SourceDrawer, SessionDrawer } from "./DesignDrawers";
import type { Slice } from "./adapter";

// First-batch design views (P001/P094/P095/P097/P015). Data is injected via the
// adapter contract; the synthetic first-slice is supplied only by tests.
export function DesignWorkbench({ slice, theme: initialTheme = "light",
  initialView = "", initialKey = "" }: {
  slice: Slice; theme?: "light" | "dark"; initialView?: string; initialKey?: string;
}) {
  const [theme, setTheme] = useState<"light" | "dark">(initialTheme);
  const [view, setView] = useState(initialView);
  const [key, setKey] = useState(initialKey);
  const [page, setPage] = useState("home");

  const open = (v: string, k = "") => { setView(v); setKey(k); };
  const close = () => { setView(""); setKey(""); };

  return <DesignShell page={page} title={page === "sessions" ? "会话" : "总览"}
    theme={theme} onTheme={() => setTheme(theme === "dark" ? "light" : "dark")}
    onNav={(id) => { setPage(id); close(); }}>
    <DesignHome slice={slice} onOpen={(v, k) => {
      if (v === "sessions" || v === "perks" || v === "pets") { setPage(v === "sessions" ? "sessions" : v); close(); }
      else open(v, k);
    }} />
    {view === "trace" && <TraceDrawer slice={slice} focus={key} onClose={close} onOpen={open} />}
    {(view === "source" || view === "group") && <SourceDrawer slice={slice} sourceId={key} onClose={close} onOpen={open} />}
    {view === "session" && <SessionDrawer slice={slice} sessionId={key} onClose={close} onOpen={open} />}
  </DesignShell>;
}
