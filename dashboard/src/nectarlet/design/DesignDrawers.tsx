
import { money, smallTokens, totalsOf, type Slice, type Fund, type Session } from "./adapter";
import { MARK } from "./DesignShell";

const FUND_LABEL: Record<Fund, string> = {
  free: "免费", subscription: "订阅", api: "按量 API", self: "自建", unknown: "待归属",
};
const FUNDS: Fund[] = ["free", "subscription", "api", "self", "unknown"];
const fmt = (n: number) => n.toLocaleString("en-US");

function Modal({ title, subtitle, onClose, children, footer, wide }: {
  title: string; subtitle?: string; onClose: () => void;
  children: any; footer?: any; wide?: boolean;
}) {
  return <div id="over" role="presentation" onClick={onClose}>
    <div className={"dialog" + (wide ? " wide" : "")} role="dialog" aria-modal="true" aria-label={title}
      onClick={(e) => e.stopPropagation()}>
      <div className="dialogTop"><div><h2>{title}</h2>{subtitle && <div className="hint">{subtitle}</div>}</div>
        <button type="button" className="tool" onClick={onClose} aria-label="关闭">✕</button></div>
      <div className="dialogBody">{children}</div>
      <div className="dialogFoot">{footer}</div>
    </div>
  </div>;
}
function Evidence({ slice, basis }: { slice: Slice; basis: string }) {
  return <div className="evidence">
    <div className="keyval"><span>数据范围</span><strong>仅本机</strong></div>
    <div className="keyval"><span>统计时间</span><strong>12月30日 · 本机时区</strong></div>
    <div className="keyval"><span>依据</span><strong>{basis}</strong></div>
    <div className="keyval"><span>最后更新</span><strong>{slice.context.localDate} {slice.context.asOf}</strong></div>
  </div>;
}
function bands(t: ReturnType<typeof totalsOf>) {
  const vals = FUNDS.map((f) => t.split[f].value || 0);
  const total = vals.reduce((a, b) => a + b, 0) || 1;
  const colors = ["#f9b926", "#8880d7", "#39a58d", "#5497ce", "#939599"];
  return <div className="track" style={{ height: 10 }}>
    {vals.map((v, i) => v > 0 ? <span key={i} style={{ width: v / total * 100 + "%", background: colors[i] }} /> : null)}
  </div>;
}

// P094 价值溯源 / P095 免费用量 / 未定价
export function TraceDrawer({ slice, focus, onClose, onOpen }: {
  slice: Slice; focus: string; onClose: () => void; onOpen?: (view: string, key?: string) => void;
}) {
  const t = totalsOf(slice.sessions);
  const isFree = focus === "free";
  const isMissing = focus === "missing";
  const rows = isFree ? slice.sessions.filter((s) => s.fund === "free")
    : isMissing ? slice.sessions.filter((s) => s.value == null) : slice.sessions;
  const g = totalsOf(rows);
  const title = isFree ? "免费使用参考价值" : isMissing ? "未定价用量" : "算力参考价值";
  const big = isFree ? money(t.split.free.value)
    : isMissing ? fmt(g.tokens) + " Token" : money(t.value);
  const desc = isFree ? "只计算已确认来自免费权益的调用。未用积分不计入。"
    : isMissing ? "已保留 Token。没有价格依据，不补零也不算免费。"
    : "按会话计费项与当时的参考单价逐笔计算，再按费用归属合计。";
  const bySource = slice.sources.map((m) => ({ m, t: totalsOf(rows.filter((s) => s.source === m.id)) }))
    .filter((x) => x.t.count > 0);
  return <Modal title={title} subtitle="模拟记录 · 可逐笔查看" onClose={onClose} wide={!isFree}
    footer={<><button type="button" className="btn" onClick={onClose}>完成</button></>}>
    <div className="markBox"><div className="bigNumber">{big}</div><div className="hint">{desc}</div></div>
    {!isFree && <div className="mt">
      <div className="blockhead">分项相加</div>
      {bands(t)}
      <div className="mt8">
        {FUNDS.map((f) => <button type="button" className="info" key={f}
          onClick={() => onOpen?.("trace", f)}>
          <span>{FUND_LABEL[f]}</span>
          <span className="grow"><small>{smallTokens(t.split[f].tokens)} Token</small></span>
          <b>{money(t.split[f].value)}</b>
        </button>)}
        <div className="keyval major"><span>已计价合计</span><strong>{money(t.value)}</strong></div>
      </div>
    </div>}
    {isFree && <div className="mt">
      <div className="blockhead">追溯到来源 <small>{g.count} 个会话</small></div>
      {bySource.map(({ m, t: st }) => <button type="button" className="info" key={m.id}
        onClick={() => onOpen?.("source", m.id)}>
        <img width={20} height={20} src={MARK} alt="" />
        <span className="grow"><b>{m.name}</b><small>{fmt(st.tokens)} Token · {st.count} 个会话</small></span>
        <b>{money(st.value)}</b>
      </button>)}
    </div>}
    {(g.unpriced > 0) && <div className="cue warm mt">{fmt(g.unpriced)} Token 尚无参考单价。</div>}
    <Evidence slice={slice} basis="模拟用量与价格表 R12" />
  </Modal>;
}

// P097 来源详情
export function SourceDrawer({ slice, sourceId, onClose, onOpen }: {
  slice: Slice; sourceId: string; onClose: () => void; onOpen?: (view: string, key?: string) => void;
}) {
  const m = slice.sources.find((s) => s.id === sourceId) || slice.sources[0];
  const items = slice.sessions.filter((s) => s.source === m.id);
  const t = totalsOf(items);
  return <Modal title={m.name} subtitle={"今天 · " + m.plan} onClose={onClose}
    footer={<><button type="button" className="btn dark" onClick={() => onOpen?.("sessions")}>查看会话</button></>}>
    <div className="between"><span className="cap warm">{FUND_LABEL[m.fund]}</span><span className="hint">剩余 / 已用</span></div>
    <div className="stack sm mt">
      {m.p != null && <div className="quotaLine"><span>{m.a}</span>
        <span className="track"><span style={{ width: m.p + "%", background: "#29ab7f" }} /></span><strong>{m.p}%</strong></div>}
      {m.q != null && <div className="quotaLine"><span>{m.b}</span>
        <span className="track"><span style={{ width: m.q + "%", background: "#29ab7f" }} /></span><strong>{m.q}%</strong></div>}
    </div>
    <div className="markBox mt">
      <div className="values slim" style={{ display: "flex", gap: 24 }}>
        <div><span>Token</span><strong>{smallTokens(t.tokens)}</strong></div>
        <div><span>参考价值</span><strong>{money(t.value)}</strong></div>
        <div><span>会话</span><strong>{t.count} 次</strong></div>
      </div>
    </div>
    <div className="mt"><div className="blockhead">按模型查看</div>
      <button type="button" className="info" onClick={() => onOpen?.("sessions")}>
        <span><b>{m.model}</b><small>{fmt(t.tokens)} Token</small></span>
        <b>{money(t.value)}</b>
      </button>
    </div>
    <button type="button" className="info mt" onClick={onClose}>连接与账户 <small>{m.plan}</small></button>
  </Modal>;
}

// P015 单会话详情
export function SessionDrawer({ slice, sessionId, onClose, onOpen }: {
  slice: Slice; sessionId: string; onClose: () => void; onOpen?: (view: string, key?: string) => void;
}) {
  const e = slice.sessions.find((s) => s.id === sessionId);
  if (!e) return <Modal title="会话不存在" onClose={onClose} footer={<button type="button" className="btn dark" onClick={onClose}>返回</button>}>
    <div className="cue warm">该会话不在当前筛选范围内，请返回会话列表。</div></Modal>;
  const m = slice.sources.find((s) => s.id === e.source);
  const parts = [["普通输入", e.input], ["缓存读取", e.cache], ["缓存写入", e.write], ["输出", e.output]]
    .filter(([, v]) => (v as number) > 0) as [string, number][];
  return <Modal title={e.project} subtitle={`${e.day} ${e.clock} · ${e.id}`} onClose={onClose} wide
    footer={<><button type="button" className="btn" onClick={() => onOpen?.("source", e.source)}>查看来源 ↗</button>
      <button type="button" className="btn dark" onClick={onClose}>返回</button></>}>
    <div className="between"><span className="cap warm">{FUND_LABEL[e.fund]}</span><span className="cap">{e.speed}</span></div>
    <div className="markBox mt"><div className="values slim" style={{ display: "flex", gap: 24 }}>
      <div><span>Token</span><strong>{fmt(e.tokens)}</strong></div>
      <div><span>参考价值</span><strong>{money(e.value)}</strong></div>
    </div></div>
    <div className="mt">
      <div className="keyval"><span>模型</span><strong>{e.model}</strong></div>
      <div className="keyval"><span>记录设备</span><strong>{e.device}</strong></div>
      <div className="keyval"><span>持续时间</span><strong>{e.duration} 分钟</strong></div>
      <div className="keyval"><span>请求</span><strong>{e.req} 次</strong></div>
    </div>
    <div className="mt"><div className="blockhead">Token 构成</div>
      {parts.map(([label, v]) => <div className="keyval" key={label}><span>{label}</span><strong>{fmt(v)}</strong></div>)}
      <div className="keyval"><span>推理（已含在输出）</span><strong>{fmt(e.reasoning)}</strong></div>
    </div>
    <div className="mt"><div className="blockhead">计价明细</div>
      {e.value == null ? <div className="cue warm">缺少可用的模型价格，未计入参考价值。</div>
        : <div className="keyval major"><span>参考价值合计</span><strong>{money(e.value)}</strong></div>}
    </div>
    <div className="cue mt">只显示用量、模型和时间等统计字段。这里不保存对话内容。</div>
  </Modal>;
}
