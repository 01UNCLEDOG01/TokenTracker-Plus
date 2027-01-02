import { useMemo, useState } from "react";
import { ArrowUpRight, Check, Gift } from "lucide-react";
import { copy } from "../lib/copy";
import { getPerkClaimDay, type PerkClaims } from "../lib/perks-claims.mjs";
import { readPerksClaims, writePerksClaims } from "../pages/perks/album-data.js";
import { guideRowsOf, type GuideRow } from "./welfare/catalog";
import { readAccounts, type WelfareAccount } from "./welfare/accounts";
import { batchRegister, breakdown, claimDateOf, type Receipt } from "./welfare/claim";
import { cycleCopy } from "./welfare/labels";
import "./claim.css";
import "./welfare.css";

// 总览页的每日福利卡：拾蜜自己的机制。
//
// 它只读取本地领取账本，不登录任何平台、不调用外部程序。按钮先把「今日可领」
// 摊开成逐条清单，勾选确认后一次性登记，回执逐条列出平台与账户归属。
export function QuickClaim({
  rows, claims, day, accounts, owner = null, inline = false, onChange, titleKey = "nectarlet.honey.quick",
}: {
  rows?: GuideRow[];
  claims?: PerkClaims;
  day?: string;
  accounts?: WelfareAccount[];
  owner?: string | null;
  inline?: boolean;
  onChange?: (next: PerkClaims) => void;
  titleKey?: string;
}) {
  const today = day || getPerkClaimDay();
  const catalogue = useMemo(() => rows || guideRowsOf().filter((row) => row.cycle === "daily"),
    [rows]);
  const [ledger, setLedger] = useState<PerkClaims>(() => claims || readPerksClaims(owner) || {});
  const book = accounts || readAccounts(owner);
  const [open, setOpen] = useState(false);
  const [attested, setAttested] = useState(false);
  const [receipts, setReceipts] = useState<Receipt[] | null>(null);
  const counts = breakdown(catalogue, ledger, today);

  function register() {
    if (!attested) return;
    const result = batchRegister({ rows: catalogue, claims: ledger, day: today, accounts: book, owner });
    setLedger(result.claims);
    writePerksClaims(result.claims, owner);
    onChange?.(result.claims);
    setReceipts(result.receipts);
    setOpen(false);
    setAttested(false);
  }

  const Status = receipts?.length
    ? <div className="nl-receipt" role="status" aria-live="polite">
      <strong>{copy("nectarlet.honey.registered", {
        claimed: receipts.filter((row) => row.status === "claimed").length,
        already: receipts.filter((row) => row.status === "already").length,
      })}</strong>
      <ol>{receipts.map((row) => <li key={row.key}>
        <span>{row.name}<i>{row.account || copy("nectarlet.honey.accountNone")}</i></span>
        <strong data-result={row.status}>
          {row.status === "claimed"
            ? copy("nectarlet.honey.statusClaimed")
            : copy("nectarlet.honey.statusAlready")}
        </strong>
      </li>)}</ol>
    </div>
    : null;

  return <section className={"nl-claim nl-honey-quick" + (inline ? " nl-claim-inline" : "")}
    data-open={open} aria-label={copy("nectarlet.honey.quick")}>
    <div className="nl-claim-copy">
      <div className="nl-claim-label"><Gift size={19} strokeWidth={1.8} />
        <h2>{copy(titleKey)}</h2>
        <span>{copy("nectarlet.honey.quickLead", { count: counts.open })}</span>
      </div>
      <div className="nl-honey-split">
        <span data-kind="auto"><b>{counts.auto}</b>{copy("nectarlet.honey.splitAuto")}</span>
        <span data-kind="manual"><b>{counts.manual}</b>{copy("nectarlet.honey.splitManual")}</span>
        <span data-kind="done"><b>{counts.done}</b>{copy("nectarlet.honey.splitDone")}</span>
        <em>{copy("nectarlet.honey.splitAutoNote")}</em>
      </div>
    </div>
    <div className="nl-honey-actions">
      <button type="button" className="nl-claim-button" onClick={() => { setOpen(!open); setReceipts(null); }}>
        <Gift size={16} />{open ? copy("nectarlet.honey.collapse") : copy("nectarlet.honey.claim")}
      </button>
      <a className="nl-claim-link" href="/nectarlet/guide">{copy("nectarlet.honey.quickGuide")} <ArrowUpRight size={14} /></a>
    </div>
    {open && <div className="nl-honey-sheet">
      <p className="nl-honey-hint">{copy("nectarlet.honey.claimHint")}</p>
      {counts.open === 0
        ? <p className="nl-honey-none">{copy("nectarlet.honey.nothing")}</p>
        : <ol className="nl-honey-list">{catalogue.map((row) => <li key={row.key} data-cycle={row.cycle}
          data-claimed={Boolean(claimDateOf(row, ledger, today))}>
          <span><b>{row.name}</b><i>{cycleCopy(row.cycle)}</i></span>
          <a href={row.claimUrl} target="_blank" rel="noreferrer noopener">
            {copy("nectarlet.honey.visit")} <ArrowUpRight size={13} /></a>
          {claimDateOf(row, ledger, today) && <Check size={14} />}
        </li>)}</ol>}
      {catalogue.length > 6 && <p className="nl-honey-scroll">{copy("nectarlet.honey.scrollHint", { count: catalogue.length })}</p>}
      {counts.open > 0 && <>
        <label className="nl-honey-attest">
          <input type="checkbox" checked={attested} onChange={(event) => setAttested(event.target.checked)} />
          <span>{copy("nectarlet.honey.attest")}</span>
        </label>
        <button type="button" className="nl-claim-button" disabled={!attested} onClick={register}>
          <Check size={16} />{copy("nectarlet.honey.register", { count: counts.open })}
        </button>
      </>}
    </div>}
    {Status}
  </section>;
}
