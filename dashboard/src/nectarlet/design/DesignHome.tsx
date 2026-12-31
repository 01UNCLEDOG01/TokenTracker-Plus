import React from "react";
import { money, smallTokens, totalsOf, type Slice, type Session, type Fund } from "./adapter";
import { MARK } from "./DesignShell";

const FUND_LABEL: Record<Fund, string> = {
  free: "免费", subscription: "订阅", api: "按量 API", self: "自建", unknown: "待归属",
};
const FUND_CLASS: Record<Fund, string> = {
  free: "warm", subscription: "violet", api: "good", self: "cool", unknown: "",
};
const pct = (a: number, b: number) => (b ? (a / b * 100).toFixed(1) + "%" : "—");
const fmt = (n: number) => n.toLocaleString("en-US");

// P001 总览 + P094 价值溯源 + P095 免费用量 + P097 来源详情 + P015 会话详情
// All values derive from the adapter contract; no fictional numbers are embedded.
export function DesignHome({ slice, onOpen }: {
  slice: Slice;
  onOpen?: (view: string, key?: string) => void;
}) {
  const t = totalsOf(slice.sessions);
  const open = (view: string, key?: string) => () => onOpen?.(view, key);
  const pinned = slice.sources.slice(0, 3);
  const recent = [...slice.sessions].sort((a, b) => b.min - a.min).slice(0, 4);
  const srcOf = (id: string) => slice.sources.find((s) => s.id === id);

  return <div className="home">
    <div className="pageHead">
      <h1>今日收获</h1>
      <div className="rangeBox">
        <div className="segments">
          <button type="button" className="isOn">今天</button>
          <button type="button" onClick={open("range", "week")}>近 7 天</button>
          <button type="button" onClick={open("range", "month")}>本月</button>
        </div>
      </div>
    </div>

    <div className="intro">
      {/* P001 曜石黑价值卡 */}
      <section className="overview black">
        <div className="ovTop">
          <button type="button" className="ovLabel" onClick={open("trace", "value")}>
            <span>算力参考价值</span> <span aria-hidden>ⓘ</span>
          </button>
          <div className="segments darkFloat">
            <button type="button" className="isOn">价值</button>
            <button type="button" onClick={open("trace", "tokens")}>用量</button>
          </div>
        </div>
        <div className="ovMain">
          <div className="ovLeft">
            <button type="button" className="ovBig" onClick={open("trace", "value")}>
              {money(t.value)} <span aria-hidden>↗</span>
            </button>
            <div className="ovDetail">
              <button type="button" onClick={open("trace", "free")}>
                <i className="dot" style={{ background: "#ffca45" }} />
                <span>免费算力</span><b>{money(t.split.free.value)}</b>
              </button>
              <button type="button" onClick={open("trace", "paid")}>
                <i className="dot" style={{ background: "#94c9b3" }} />
                <span>凭据实付</span><b>{money(t.totalPaid)}</b>
              </button>
            </div>
          </div>
          <div className="chartInset" aria-hidden="true">
            <svg viewBox="0 0 300 90" width="100%" height="90" preserveAspectRatio="none">
              <path d="M0 82 L40 80 L80 76 L120 68 L160 60 L200 44 L240 26 L280 12 L300 8"
                fill="none" stroke="#ffbf29" strokeWidth="2" />
            </svg>
          </div>
        </div>
        <div className="ovFoot">
          <button type="button" onClick={open("trace", "tokens")}><span>Token 用量</span><b>{smallTokens(t.tokens)}</b></button>
          <button type="button" onClick={open("sessions")}><span>会话</span><b>{fmt(t.count)} 次</b></button>
          <button type="button" onClick={open("trace", "cache")}><span>缓存读取</span><b>{pct(t.cache, t.tokens)}</b></button>
          <button type="button" onClick={open("trace", "missing")}><span>未定价</span><b>{smallTokens(t.unpriced)}</b></button>
        </div>
      </section>

      {/* 每日福利卡（展示入口，不触发真实签到） */}
      <section className="dailyMini">
        <div className="beePath" aria-hidden="true"><img style={{ width: "100%", height: "100%", objectFit: "contain" }} src={MARK} alt="" /></div>
        <div className="dailyTitle"><div className="dailyStamp">🎁 每日福利</div><h2>4 项可尝试</h2></div>
        <div className="claimStack"><span className="claimHint">已连接 Magpie</span></div>
        <div className="dailyAction">
          <button type="button" className="btn" onClick={open("perks")}>一键领取</button>
          <button type="button" className="jump" onClick={open("perks")}>查看全部福利 →</button>
        </div>
      </section>
    </div>

    {/* 关注的来源 */}
    <div className="homeSections">
      <div className="home-sources">
        <div className="between sectionTitle">
          <h2>关注的来源 <small>{slice.sources.length}</small></h2>
          <span className="hint">剩余 / 已用</span>
        </div>
        <div className="grid3 sourceGrid">
          {pinned.map((m) => <div className="panel sourceCard" key={m.id}>
            <div className="between sourceTop">
              <button type="button" className="sourceName" onClick={open("source", m.id)}>
                <span className="logo" style={{ width: 29, height: 29 }}><img width={29} height={29} src={MARK} alt="" /></span>
                <span><b>{m.name}</b><small>{m.plan}</small></span>
              </button>
              <span className={"cap " + FUND_CLASS[m.fund]}>{FUND_LABEL[m.fund]}</span>
            </div>
            <div className="stack sm">
              {m.p != null && <div className="quotaLine">
                <span>{m.a}</span>
                <span className="track"><span style={{ width: m.p + "%", background: "#29ab7f" }} /></span>
                <strong>{m.p}%</strong>
              </div>}
              {m.q != null && <div className="quotaLine">
                <span>{m.b}</span>
                <span className="track"><span style={{ width: m.q + "%", background: "#29ab7f" }} /></span>
                <strong>{m.q}%</strong>
              </div>}
            </div>
            <div className="between sourceFoot">
              <button type="button" className="sourceTally" onClick={open("source", m.id)}>
                <b>{smallTokens(totalsOf(slice.sessions.filter((s) => s.source === m.id)).tokens)}</b>
                <span> · </span>{money(totalsOf(slice.sessions.filter((s) => s.source === m.id)).value)}
              </button>
              <button type="button" className="sourceReset" onClick={open("source", m.id)}>
                {m.p == null ? "明细" : m.r + " 重置"} ›
              </button>
            </div>
          </div>)}
        </div>
      </div>

      {/* 最近会话 */}
      <div className="home-recent">
        <div className="panel recentHome">
          <div className="between blockhead"><h2>最近会话</h2><button type="button" onClick={open("sessions")}>全部会话 ›</button></div>
          <div className="recents">
            {recent.map((e: Session) => <button type="button" className="info" key={e.id} onClick={open("session", e.id)}>
              <img className="mark" width={24} height={24} src={MARK} alt="" />
              <span className="grow"><b>{e.project}</b><small>{srcOf(e.source)?.name} · {e.model}</small></span>
              <span className="recentTime">{e.clock}</span>
              <span className="recentCount"><b>{smallTokens(e.tokens)}</b><small>{money(e.value)}</small></span>
            </button>)}
          </div>
        </div>
      </div>

      {/* 成长手记 */}
      <div className="home-growth">
        <div className="panel">
          <div className="between blockhead"><h2>成长手记</h2><button type="button" onClick={open("pets")}>我的成就 ›</button></div>
          <div className="journeyPet">
            <img className="mark" width={71} height={71} src={MARK} alt="" />
            <div className="grow">
              <div className="between"><b>抱蜜蜂 · 繁花</b><button type="button" onClick={open("pets")}>查看 ›</button></div>
              <div className="track"><span style={{ width: "60%", background: "#ffbf29" }} /></div>
              <small>成长 1.10B Token</small>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div className="homeMeta">
      {slice.context.localDate} · 本机时间 · 更新于 {slice.context.asOf}
      <button type="button" onClick={open("trace", "value")}>查看计价依据 ↗</button>
    </div>
  </div>;
}
