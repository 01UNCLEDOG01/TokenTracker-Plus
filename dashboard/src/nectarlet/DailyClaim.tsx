import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Clock, Gift, LoaderCircle, RotateCw, X } from "lucide-react";
import { copy } from "../lib/copy";
import { localCheckin, localWorkbenchHost, type ClaimDevice, type ClaimResult } from "./checkin";
import "./claim.css";

function labels() {
  return {
    claimed: copy("nectarlet.claim.new"), already: copy("nectarlet.claim.already"),
    captcha: copy("nectarlet.claim.captcha"), action_required: copy("nectarlet.claim.verify"),
    "own-app": copy("nectarlet.claim.app"), pending: copy("nectarlet.claim.pending"),
    ineligible: copy("nectarlet.claim.ineligible"), inactive: copy("nectarlet.claim.inactive"),
    unconfirmed: copy("nectarlet.claim.unconfirmed"), failed: copy("nectarlet.claim.failed"),
  };
}

export function DailyClaim({ device = localCheckin, inline = false, demo = false }: {
  device?: ClaimDevice; inline?: boolean; demo?: boolean;
}) {
  const [mode, setMode] = useState<"checking" | "ready" | "missing" | "running" | "busy" | "unknown">("checking");
  const [wait, setWait] = useState(0);
  const [rows, setRows] = useState(() => null as ClaimResult[] | null);
  const locked = useRef(false);
  const active = demo ? device !== localCheckin : localWorkbenchHost();

  useEffect(() => {
    if (!active) return;
    let here = true;
    device.check().then((result) => {
      if (!here) return;
      setMode(!result.available ? "missing" : result.active ? "busy" : "ready");
      setWait(result.wait);
    }).catch(() => { if (here) setMode("missing"); });
    return () => { here = false; };
  }, [active, device]);

  useEffect(() => {
    if (wait <= 0) return;
    const timer = window.setTimeout(() => setWait(0), wait * 1000);
    return () => window.clearTimeout(timer);
  }, [wait]);

  async function run() {
    if (locked.current || wait || mode === "running" || mode === "checking" || mode === "missing") return;
    locked.current = true;
    setMode("running");
    setRows(null);
    try {
      const receipt = await device.claim();
      setRows(receipt.results);
      setWait(receipt.wait);
      setMode("ready");
    } catch (e) {
      setMode(e instanceof Error && e.message === "busy" ? "busy" : "unknown");
      setWait(60);
    } finally {
      locked.current = false;
    }
  }

  if (!active) return null;
  const progress = mode === "running" || mode === "checking";
  const received = rows?.filter((r) => r.status === "claimed").length || 0;
  const previous = rows?.filter((r) => r.status === "already").length || 0;
  const names = { workbuddy: "WorkBuddy", trae_cn: "TRAE CN", minimax_code: "MiniMax Code",
    qoder: "Qoder", plugin: copy("nectarlet.claim.plugin") };
  const states = labels();
  const hasReceipt = !inline && Boolean(rows?.length);
  const ActionIcon = progress ? LoaderCircle : wait ? Clock : rows ? RotateCw : Gift;
  return <section className={"nl-claim" + (inline ? " nl-claim-inline" : "")} data-receipt={hasReceipt} aria-label={copy("nectarlet.claim.title")}>
    <div className="nl-claim-copy">
      <div className="nl-claim-label"><Gift size={19} strokeWidth={1.8} />
        <h2>{copy("nectarlet.claim.title")}</h2><span>{copy("nectarlet.magpie")}</span>
        {hasReceipt && <button type="button" className="nl-claim-close" onClick={() => setRows(null)}
          aria-label={copy("nectarlet.close")}><X size={16} /></button>}
      </div>
      {!hasReceipt && <p>{mode === "missing" ? copy("nectarlet.claim.missing") : copy("nectarlet.claim.scope")}</p>}
    </div>
    {mode !== "missing" && !hasReceipt && <button type="button" className="nl-claim-button" onClick={run} disabled={progress || wait > 0}>
      <ActionIcon size={16} className={progress ? "nl-spinning" : ""} />
      {mode === "running" ? copy("nectarlet.claim.running") : mode === "checking" ? copy("nectarlet.claim.checking")
        : wait ? copy("nectarlet.claim.wait") : demo ? copy("nectarlet.claim.demo") : copy("nectarlet.claim.run")}
    </button>}
    <div className="nl-claim-response" role="status" aria-live="polite">
      {mode === "unknown" && <p>{copy("nectarlet.claim.error")}</p>}
      {mode === "busy" && <p>{copy("nectarlet.claim.busy")}</p>}
      {rows && <p>{rows.length === 0 ? copy("nectarlet.claim.empty") :
        copy("nectarlet.claim.summary", { received, previous, other: rows.length - received - previous })}</p>}
    </div>
    {rows && Boolean(rows.length) && <details className="nl-receipt" open>
      <summary>{copy("nectarlet.claim.results", { count: rows.length })}</summary>
      <ol>{rows.map((row, i) => <li key={i}>
        <span><i>{i + 1}</i>{names[row.source]}</span>
        <strong data-result={row.status}>{states[row.status]}{row.status === "claimed" && row.credit != null
          ? copy("nectarlet.claim.credit", { credit: row.credit }) : ""}</strong>
      </li>)}</ol>
      {inline && <small>{copy("nectarlet.claim.note")}</small>}
    </details>}
    {!inline && !demo && <a href="/perks" className="nl-claim-link">{copy("nectarlet.claim.guide")} <ArrowUpRight size={14} /></a>}
    {!inline && demo && !hasReceipt && <small className="nl-claim-link">{copy("nectarlet.claim.demoNote")}</small>}
  </section>;
}
