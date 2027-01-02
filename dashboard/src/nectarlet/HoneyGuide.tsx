import { useMemo, useState } from "react";
import {
  ArrowUpRight, Check, Compass, Gift, History, Plus, Trash2, Users,
} from "lucide-react";
import { copy } from "../lib/copy";
import { getPerkClaimDay, type ClaimCycle, type PerkClaims } from "../lib/perks-claims.mjs";
import { readPerksClaims, writePerksClaims } from "../pages/perks/album-data.js";
import { useInsforgeAuth } from "../contexts/InsforgeAuthContext.jsx";
import { guideItemsOf, guideRowsOf, type GuideRow } from "./welfare/catalog";
// @ts-expect-error -- plain JSX component without a declaration file
import { ProviderIcon } from "../ui/dashboard/components/ProviderIcon.jsx";
import {
  LABEL_MAX, accountLabel, addAccount, readAccounts,
  removeAccount, renameAccount, writeAccounts, type WelfareAccount,
} from "./welfare/accounts";
import { batchRegister, claimDateOf, historyForDay, openRows, summary, type Receipt } from "./welfare/claim";
import { cycleCopy, stepCopy } from "./welfare/labels";
import "./honey-guide.css";
import "./welfare.css";
import "./pages.css";

const CYCLES: ClaimCycle[] = ["daily", "monthly", "once"];

export function HoneyGuide() {
  const auth = useInsforgeAuth();
  const owner: string | null = auth?.signedIn ? (auth?.user?.id || null) : null;
  const today = getPerkClaimDay();
  const rows = useMemo(() => guideRowsOf(), []);
  const items = useMemo(() => guideItemsOf(), []);
  const [claims, setClaims] = useState<PerkClaims>(() => readPerksClaims(owner) || {});
  const [accounts, setAccounts] = useState<WelfareAccount[]>(() => readAccounts(owner));
  const [cycle, setCycle] = useState<ClaimCycle>("daily");
  const [openSheet, setOpenSheet] = useState(false);
  const [attested, setAttested] = useState(false);
  const [receipts, setReceipts] = useState<Receipt[] | null>(null);
  const [form, setForm] = useState({ platform: items[0]?.platform || "", label: "" });
  const [problem, setProblem] = useState("");
  const [editing, setEditing] = useState<{ id: string; label: string } | null>(null);
  const [offerCycle, setOfferCycle] = useState<"all" | ClaimCycle>("all");
  const [showAllOffers, setShowAllOffers] = useState(false);
  const offerItems = useMemo(
    () => offerCycle === "all" ? items : items.filter((item) => item.cycles.includes(offerCycle)),
    [items, offerCycle]);
  const visibleOffers = showAllOffers ? offerItems : offerItems.slice(0, 9);

  const all = summary(rows, claims, today);
  const cycleRows = rows.filter((row) => row.cycle === cycle);
  const pending = openRows(cycleRows, claims, today);
  const cycleCount = summary(cycleRows, claims, today);
  const history = historyForDay({ rows, claims, accounts, day: today, limit: 12 });

  const saveClaims = (next: PerkClaims) => {
    setClaims(next);
    writePerksClaims(next, owner);
  };
  const saveAccounts = (next: WelfareAccount[]) => {
    setAccounts(writeAccounts(owner, next));
  };

  function register() {
    if (!attested || !pending.length) return;
    const result = batchRegister({ rows: pending, claims, day: today, accounts, owner });
    saveClaims(result.claims);
    setReceipts(result.receipts);
    setAttested(false);
    setOpenSheet(false);
  }

  function submitAccount() {
    const result = addAccount(accounts, form, items.map((item) => item.platform));
    if (result.error === "limit") { setProblem(copy("nectarlet.honey.accountLimit", { count: 5 })); return; }
    if (result.error) { setProblem(copy("nectarlet.honey.accountProblem", { max: LABEL_MAX })); return; }
    setProblem("");
    setForm({ ...form, label: "" });
    saveAccounts(result.list);
  }

  function confirmRename() {
    if (!editing) return;
    const result = renameAccount(accounts, editing.id, editing.label);
    if (result.error) { setProblem(copy("nectarlet.honey.accountProblem", { max: LABEL_MAX })); return; }
    setProblem("");
    setEditing(null);
    saveAccounts(result.list);
  }

  const nameOf = (platform: string) => items.find((item) => item.platform === platform)?.name || platform;

  return <div className="nl-honey">
    <header className="nl-honey-head">
      <div>
        <span className="nl-honey-eyebrow"><Compass size={14} />{copy("nectarlet.guide.eyebrow")}</span>
        <h1>{copy("nectarlet.honey.title")}</h1>
        <p>{copy("nectarlet.honey.lead")}</p>
      </div>
      <dl className="nl-honey-stats">
        <div><dt>{copy("nectarlet.honey.todayOpen")}</dt><dd>{copy("nectarlet.honey.openCount", { count: summary(rows.filter((row) => row.cycle === "daily"), claims, today).open })}</dd></div>
        <div><dt>{copy("nectarlet.honey.totalDone")}</dt><dd>{copy("nectarlet.honey.doneCount", { count: all.done })}</dd></div>
      </dl>
    </header>

    <section className="nl-honey-claim" aria-label={copy("nectarlet.honey.claim")}>
      <h2 className="nl-honey-claimTitle"><Gift size={17} />{copy("nectarlet.honey.quick")}</h2>
      <div className="nl-honey-tabs" role="tablist" aria-label={copy("nectarlet.honey.title")}>
        {CYCLES.map((id) => <button key={id} type="button" role="tab" aria-selected={cycle === id}
          onClick={() => { setCycle(id); setReceipts(null); setAttested(false); }}>
          {cycleCopy(id)}<small>{summary(rows.filter((row) => row.cycle === id), claims, today).open}</small>
        </button>)}
      </div>
      <div className="nl-honey-claimBody">
        <p className="nl-honey-hint">{copy("nectarlet.honey.claimHint")}</p>
        <button type="button" className="nl-honey-primary" aria-expanded={openSheet}
          onClick={() => { setOpenSheet(!openSheet); setReceipts(null); }}>
          <Gift size={16} />{openSheet ? copy("nectarlet.honey.collapse") : copy("nectarlet.honey.claim")}
        </button>
        <span className="nl-honey-count">{copy("nectarlet.honey.open", { count: cycleCount.open })}</span>
      </div>
      {openSheet && <div className="nl-honey-sheet">
        {pending.length === 0
          ? <p className="nl-honey-none">{copy("nectarlet.honey.nothing")}</p>
          : <ol className="nl-honey-list">{pending.map((row) => <li key={row.key}>
            <span><b>{row.name}</b><i>{cycleCopy(row.cycle)} · {stepCopy(row.cycle)}</i></span>
            <em>{accountLabel(accounts, row.platform) || copy("nectarlet.honey.accountNone")}</em>
            <a href={row.claimUrl} target="_blank" rel="noreferrer noopener">
              {copy("nectarlet.honey.visit")} <ArrowUpRight size={13} /></a>
          </li>)}</ol>}
        {pending.length > 6 && <p className="nl-honey-scroll">{copy("nectarlet.honey.scrollHint", { count: pending.length })}</p>}
        {pending.length > 0 && <>
          <label className="nl-honey-attest">
            <input type="checkbox" checked={attested} onChange={(event) => setAttested(event.target.checked)} />
            <span>{copy("nectarlet.honey.attest")}</span>
          </label>
          <button type="button" className="nl-honey-primary" disabled={!attested} onClick={register}>
            <Check size={16} />{copy("nectarlet.honey.register", { count: pending.length })}
          </button>
        </>}
      </div>}
      {receipts?.length ? <div className="nl-honey-receipt" role="status" aria-live="polite">
        <h3>{copy("nectarlet.honey.receipt")}</h3>
        <p>{copy("nectarlet.honey.registered", {
          claimed: receipts.filter((row) => row.status === "claimed").length,
          already: receipts.filter((row) => row.status === "already").length,
        })}</p>
        <ol>{receipts.map((row) => <li key={row.key}>
          <span>{row.name}<i>{row.account || copy("nectarlet.honey.accountNone")}</i></span>
          <strong data-result={row.status}>
            {row.status === "claimed"
              ? copy("nectarlet.honey.statusClaimed")
              : copy("nectarlet.honey.statusAlready")}
          </strong>
        </li>)}</ol>
      </div> : null}
    </section>

    <div className="nl-honey-grid">
      <section className="nl-honey-book" aria-label={copy("nectarlet.honey.accountTitle")}>
        <h2><Users size={17} />{copy("nectarlet.honey.accountTitle")}
          <span className="nl-honey-badge">{copy("nectarlet.honey.accounts", { count: accounts.length })}</span></h2>
        <p>{copy("nectarlet.honey.accountHint")}</p>
        {accounts.length === 0
          ? <p className="nl-honey-none">{copy("nectarlet.honey.accountEmpty")}</p>
          : <ul>{accounts.map((account) => <li key={account.id}>
            <span><b>{editing?.id === account.id
              ? <input value={editing.label} maxLength={LABEL_MAX} aria-label={copy("nectarlet.honey.accountLabel")}
                onChange={(event) => setEditing({ ...editing, label: event.target.value })} />
              : account.label}</b><i>{nameOf(account.platform)}</i></span>
            {editing?.id === account.id
              ? <span className="nl-honey-rowActions">
                <button type="button" onClick={confirmRename}>{copy("nectarlet.honey.accountSave")}</button>
                <button type="button" onClick={() => setEditing(null)}>{copy("nectarlet.honey.collapse")}</button>
              </span>
              : <span className="nl-honey-rowActions">
                <button type="button" onClick={() => setEditing({ id: account.id, label: account.label })}>
                  {copy("nectarlet.honey.accountRename")}</button>
                <button type="button" onClick={() => saveAccounts(removeAccount(accounts, account.id))}>
                  <Trash2 size={13} />{copy("nectarlet.honey.accountRemove")}</button>
              </span>}
          </li>)}</ul>}
        <div className="nl-honey-form">
          <label>
            <span>{copy("nectarlet.honey.accountPlatform")}</span>
            <select value={form.platform} onChange={(event) => setForm({ ...form, platform: event.target.value })}>
              {items.map((item) => <option key={item.id} value={item.platform}>{item.name}</option>)}
            </select>
          </label>
          <label>
            <span>{copy("nectarlet.honey.accountLabel")}</span>
            <input value={form.label} maxLength={LABEL_MAX} onChange={(event) => setForm({ ...form, label: event.target.value })}
              placeholder={copy("nectarlet.honey.accountPlaceholder")} />
          </label>
          <button type="button" className="nl-honey-primary" onClick={submitAccount}>
            <Plus size={15} />{copy("nectarlet.honey.accountAdd")}
          </button>
        </div>
        {problem && <p className="nl-honey-problem" role="alert">{problem}</p>}
      </section>

      <section className="nl-honey-history" aria-label={copy("nectarlet.honey.history")}>
        <h2><History size={17} />{copy("nectarlet.honey.history")}</h2>
        {history.length === 0
          ? <p className="nl-honey-none">{copy("nectarlet.honey.historyEmpty")}</p>
          : <ol>{history.map((row) => <li key={row.key + row.date}>
            <span><b>{row.name}</b><i>{row.date} · {cycleCopy(row.cycle)}</i></span>
            <em>{row.account || copy("nectarlet.honey.accountNone")}</em>
            <strong>{copy("nectarlet.honey.historyCount", { count: row.count })}</strong>
          </li>)}</ol>}
      </section>
    </div>

    <section className="np-section" aria-label={copy("nectarlet.honey.offers")}>
      <div className="np-section-head">
        <div>
          <span className="nl-eyebrow">{copy("nectarlet.honey.offersEyebrow")}</span>
          <h2>{copy("nectarlet.honey.offers")}</h2>
        </div>
        <div className="np-seg" role="group" aria-label={copy("nectarlet.honey.offers")}>
          <button type="button" aria-pressed={offerCycle === "all"}
            onClick={() => { setOfferCycle("all"); setShowAllOffers(false); }}>{copy("nectarlet.honey.filterAll")}</button>
          {CYCLES.map((id) => <button type="button" key={id} aria-pressed={offerCycle === id}
            onClick={() => { setOfferCycle(id); setShowAllOffers(false); }}>{cycleCopy(id)}</button>)}
        </div>
      </div>
      {offerItems.length === 0
        ? <p className="np-empty">{copy("nectarlet.honey.offersEmpty")}</p>
        : <div className="np-offer-grid">
          {visibleOffers.map((item) => {
            const itemRows = rows.filter((row) => row.itemId === item.id);
            const last = itemRows.map((row) => claimDateOf(row, claims, today)).filter(Boolean).sort().pop();
            return <article className="np-offer" key={item.id}>
              <div className="np-offer-top">
                <span className="np-offer-logo"><ProviderIcon provider={item.platform} size={24} /></span>
                <h3>{item.name}</h3>
                {item.cycles.includes("daily") && <span className="np-tag">{cycleCopy("daily")}</span>}
              </div>
              <div className="np-offer-cycles">
                {item.cycles.map((id) => <i key={id}>{cycleCopy(id)}</i>)}
              </div>
              <p>{item.badge || item.tips}</p>
              <small>{last
                ? copy("nectarlet.honey.lastClaimed", { date: last })
                : copy("nectarlet.honey.neverClaimed")}</small>
              <a className="np-offer-link" href={item.claimUrl} target="_blank" rel="noreferrer noopener">
                {copy("nectarlet.honey.visit")}<ArrowUpRight size={13} /></a>
            </article>;
          })}
        </div>}
      {offerItems.length > 9 && <button type="button" className="np-pill np-offer-more"
        aria-expanded={showAllOffers}
        onClick={() => setShowAllOffers(!showAllOffers)}>
        {showAllOffers ? copy("nectarlet.honey.showLess")
          : copy("nectarlet.honey.showAll", { count: offerItems.length })}
      </button>}
    </section>
  </div>;
}

export default HoneyGuide;
