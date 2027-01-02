import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import {
  Activity, Award, BarChart3, ChevronDown, ChevronLeft, ChevronRight, Cloud, Compass,
  Gauge, Globe, Hexagon, LayoutGrid, Moon, PawPrint, Puzzle, Settings as SettingsIcon,
  Sun, Trophy, History,
} from "lucide-react";
import { copy } from "../lib/copy";
import { useTheme } from "../hooks/useTheme.js";
import { useLocale } from "../hooks/useLocale.js";
import { useIpCheckNavPref } from "../hooks/use-ip-check-nav-pref.js";
import { isLocalOnlyDeployment } from "../lib/insforge-config";
import { isNativeWindowsApp } from "../lib/native-bridge.js";
import { localWorkbenchHost } from "./welfare/host";
import { getNavGroups } from "../ui/components/Sidebar.jsx";
import { NECTARLET_ALIASES, NECTARLET_GROUPS, nectarletPath } from "./pages";
import mark from "./mark.svg";
import "./shell.css";

// The Nectarlet frame: five grouped rail sections that mirror the approved
// prototype navigation, plus a compact strip on phones. Extra classic
// destinations (perks, self-host, …) stay reachable through the overflow menu so
// nothing that exists today becomes unreachable.
const ICONS = {
  home: Hexagon, usage: BarChart3, sessions: History, quota: Gauge,
  rank: Trophy, models: Globe, badges: Award,
  guide: Compass, ip: Globe, skills: Puzzle, status: Activity,
  pets: PawPrint, widgets: LayoutGrid, cloud: Cloud, settings: SettingsIcon,
};

export function NectarletShell({ children }) {
  const { resolvedTheme, setTheme } = useTheme();
  const { resolvedLocale } = useLocale();
  const { enabled: ipCheckVisible } = useIpCheckNavPref();
  const { pathname } = useLocation();
  const [moreOpen, setMoreOpen] = useState(false);
  // Desktop rail folds to icons; the choice survives reloads and page changes.
  const [railCollapsed, setRailCollapsed] = useState(() => {
    try { return localStorage.getItem("nectarlet-rail") === "collapsed"; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem("nectarlet-rail", railCollapsed ? "collapsed" : "open"); } catch { /* ignore */ }
  }, [railCollapsed]);
  const dark = resolvedTheme === "dark";
  const localOnly = isLocalOnlyDeployment();
  const current = (pathname || "/").replace(/\/+$/, "") || "/";

  // Pages reachable outside the 15-page frame keep their overflow entry.
  const extra = useMemo(() => {
    const known = new Set(Object.values(NECTARLET_ALIASES).concat(
      NECTARLET_GROUPS.flatMap((group) => group.items.map((item) => nectarletPath(item.slug)))),
    );
    const items = getNavGroups({ localOnly, ipCheckVisible, workbench: localWorkbenchHost() })
      .flatMap((group) => group.items);
    return items.filter((item, index) => !known.has(item.to) && items.findIndex((x) => x.to === item.to) === index);
  }, [localOnly, ipCheckVisible]);

  // Windows never had menu-bar widgets; keep the item off that surface.
  const groups = useMemo(() => NECTARLET_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => !(item.id === "widgets" && isNativeWindowsApp())),
  })).filter((group) => group.items.length > 0), []);

  const isActive = (item) => current === nectarletPath(item.slug) ||
    (Boolean(item.slug) && current === NECTARLET_ALIASES[item.slug]);

  const stripRef = useRef(null);
  useEffect(() => {
    const nav = stripRef.current;
    const active = nav?.querySelector('[aria-current="page"]');
    if (!nav || !active) return;
    const r = active.getBoundingClientRect(), nr = nav.getBoundingClientRect();
    if (r.left < nr.left || r.right > nr.right) {
      nav.scrollLeft += (r.left - nr.left) - (nr.width - r.width) / 2;
    }
  }, [current]);

  const link = (item, role, onClick) => {
    const Icon = ICONS[item.id] || Hexagon;
    return <Link key={item.id} to={nectarletPath(item.slug)} role={role}
      onClick={onClick} aria-current={isActive(item) ? "page" : undefined} title={copy(item.label)}>
      <Icon size={18} strokeWidth={1.7} aria-hidden="true" />
      <b>{copy(item.label)}</b>
    </Link>;
  };

  return (
    <div className="ns-shell" data-theme={dark ? "dark" : "light"} data-locale={resolvedLocale}
      data-rail={railCollapsed ? "collapsed" : "open"}>
      <a href="#app-main-content" className="ns-skip">{copy("a11y.skip_to_content")}</a>
      <header className="nl ns-top" data-theme={dark ? "dark" : "light"}>
        <div className="nl-wrap nl-bar">
          <Link to="/nectarlet" className="nl-brand" aria-label={copy("nectarlet.name")}>
            <img src={mark} alt="" />
            <strong>{copy("nectarlet.nav")}</strong>
          </Link>
          <nav ref={stripRef} className="ns-strip" aria-label={copy("nectarlet.navigation")}>
            {groups.flatMap((group) => group.items).map((item) => link(item))}
          </nav>
          <div className="nl-actions">
            <span className="nl-local"><i />{copy("nectarlet.local")}</span>
            {extra.length > 0 && <div className="ns-more">
              <button type="button" aria-expanded={moreOpen} aria-label={copy("nav.nav_label")}
                onClick={() => setMoreOpen((v) => !v)}>
                <ChevronDown size={15} />
              </button>
              {moreOpen && <div className="ns-more-menu" role="menu">
                {extra.map((item) => <Link key={item.id} to={item.to} role="menuitem"
                  aria-current={current === item.to ? "page" : undefined}
                  onClick={() => setMoreOpen(false)}>{item.label}</Link>)}
              </div>}
            </div>}
            <button type="button" className="nl-icon" aria-label={copy("nectarlet.theme")}
              onClick={() => setTheme(dark ? "light" : "dark")}>
              {dark ? <Sun size={18} /> : <Moon size={18} />}
            </button>
          </div>
        </div>
      </header>
      <div className="ns-body">
        <aside className="ns-side" aria-label={copy("nectarlet.navigation")}>
          {groups.map((group) => <div className="ns-group" key={group.id}>
            <span className="ns-group-label">{copy(group.label)}</span>
            {group.items.map((item) => link(item))}
          </div>)}
          <button type="button" className="ns-rail-toggle"
            aria-label={copy(railCollapsed ? "nectarlet.rail.expand" : "nectarlet.rail.collapse")}
            aria-expanded={!railCollapsed}
            onClick={() => setRailCollapsed((v) => !v)}>
            {railCollapsed ? <ChevronRight size={15} /> : <ChevronLeft size={15} />}
            <b>{copy(railCollapsed ? "nectarlet.rail.expand" : "nectarlet.rail.collapse")}</b>
          </button>
        </aside>
        <main className="ns-main" id="app-main-content" tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}
