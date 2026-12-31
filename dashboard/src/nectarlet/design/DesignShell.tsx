import { useState } from "react";
import "./shell-extra.css";
import "./tokens.css";
import "./base.css";
import "./harvest.css";
import "./usage.css";
import "./experience.css";
import "./more.css";

// Shared Nectarlet design shell (P001 family). Styles and DOM class names come
// verbatim from Nectarlet-UI-20261230/design. Data is supplied by the adapter
// contract, never by the design's fictional demo generator.
export type DesignNav = { id: string; title: string; badge?: number; icon?: string };

export const MAIN_NAV: DesignNav[] = [
  { id: "home", title: "总览" },
  { id: "usage", title: "用量分析" },
  { id: "limits", title: "额度" },
  { id: "sessions", title: "会话" },
  { id: "cost", title: "价值与支出" },
  { id: "perks", title: "福利中心", badge: 4 },
  { id: "achieve", title: "成就" },
  { id: "pets", title: "桌宠与花田" },
  { id: "widgets", title: "小组件" },
  { id: "leader", title: "排行榜" },
  { id: "more", title: "更多工具" },
];
export const PHONE_NAV: DesignNav[] = [
  { id: "home", title: "总览", icon: "▦" }, { id: "limits", title: "额度", icon: "◔" },
  { id: "perks", title: "福利", icon: "🎁" }, { id: "pets", title: "桌宠", icon: "🐝" },
  { id: "more", title: "更多", icon: "▦" },
];
export const MARK = "/nectarlet-mark.svg";

export function DesignShell({ page = "home", title = "总览", theme = "light",
  onNav, onTheme, headerRight, children }: {
  page?: string; title?: string; theme?: "light" | "dark";
  onNav?: (id: string) => void; onTheme?: () => void;
  headerRight?: any; children: any;
}) {
  const [compact, setCompact] = useState(false);
  const navLink = (n: DesignNav) => (
    <a key={n.id} className={"navLink" + (page === n.id ? " here" : "")}
      href={"#" + n.id} aria-current={page === n.id ? "page" : undefined}
      onClick={(e) => { e.preventDefault(); onNav?.(n.id); }}>
      <span>{n.title}</span>{n.badge ? <small>{n.badge}</small> : null}
    </a>
  );
  return <div className={"nd-shell app" + (compact ? " mini" : "")} data-theme={theme} data-page={page}>
    <aside className="sidebar">
      <div className="railBrand">
        <a href="#home" aria-label="拾蜜 Nectarlet" onClick={(e) => { e.preventDefault(); onNav?.("home"); }}>
          <span className="brand"><img className="mark" width={26} height={26} src={MARK} alt="" /><strong>Nectarlet</strong></span>
        </a>
        <button type="button" className="railCollapse" onClick={() => setCompact(!compact)} aria-label="收起侧栏">⇤</button>
      </div>
      <nav aria-label="主导航">
        <div className="navGroup">{MAIN_NAV.slice(0, 5).map(navLink)}</div>
        <div className="navGroup"><div className="label">收获与陪伴</div>{MAIN_NAV.slice(5, 9).map(navLink)}</div>
        <div className="navGroup">{MAIN_NAV.slice(9).map(navLink)}</div>
      </nav>
      <div className="railBottom">
        <div className="railPet"><img className="mark" width={42} height={42} src={MARK} alt="" />
          <div className="grow"><b>抱蜜蜂</b><small>繁花 · 1.10B</small></div>
        </div>
      </div>
    </aside>
    <div className="workspace">
      <header className="topbar">
        <div className="topInner">
          <div className="topLeft">
            <button type="button" className="tool mobileShow" aria-label="打开导航" title="打开导航">☰</button>
            <span className="mobileBrand"><img width={25} height={25} src={MARK} alt="" />Nectarlet</span>
            <span className="crumb">拾蜜 <span className="ic">›</span> <b>{title}</b></span>
            <span className="mock">模拟数据</span>
          </div>
          <div className="topTools">
            {headerRight}
            <label className="search notPhone" style={{ width: 200 }} aria-label="搜索">
              <span>🔍 搜索</span><kbd>Ctrl K</kbd>
            </label>
            <span className="scope notPhone">本机 ⌄</span>
            <button type="button" className="tool notPhone" aria-label="刷新" title="刷新">↻</button>
            <button type="button" className="tool notPhone" aria-label="切换配色" title="切换配色" onClick={onTheme}>{theme === "dark" ? "☀" : "☾"}</button>
            <button type="button" className="tool mobileShow" aria-label="切换配色" title="切换配色" onClick={onTheme}>{theme === "dark" ? "☀" : "☾"}</button>
            <span className="avatar">拾</span>
          </div>
        </div>
      </header>
      <main id="app-main-content" tabIndex={-1}>{children}</main>
    </div>
    <nav className="phoneNav" aria-label="手机导航">
      {PHONE_NAV.map((n) => <a key={n.id} className={page === n.id ? "current" : ""}
        href={"#" + n.id} onClick={(e) => { e.preventDefault(); onNav?.(n.id); }}>
        <span aria-hidden="true" style={{ fontSize: 17 }}>{n.icon}</span><span>{n.title}</span>
      </a>)}
    </nav>
  </div>;
}
