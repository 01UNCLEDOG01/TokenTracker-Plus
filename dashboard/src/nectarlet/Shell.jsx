import { useState } from "react";
import { useEffect, useRef } from "react";
import { Link, useLocation } from "react-router-dom";
import { ChevronDown, Moon, Sun } from "lucide-react";
import { copy } from "../lib/copy";
import { useTheme } from "../hooks/useTheme.js";
import { useLocale } from "../hooks/useLocale.js";
import { useIpCheckNavPref } from "../hooks/use-ip-check-nav-pref.js";
import { isLocalOnlyDeployment } from "../lib/insforge-config";
import { isNativeWindowsApp } from "../lib/native-bridge.js";
import { localWorkbenchHost } from "./welfare/host";
import { getNavGroups } from "../ui/components/Sidebar.jsx";
import mark from "./mark.svg";
import "./shell.css";

// The Nectarlet workbench is the single application frame. Navigation is
// derived from the same getNavGroups registry as the legacy sidebar so no
// conditional entry (cloud, pinned IP check, local-only workbench, Windows
// widgets) is lost. Primary groups show inline; the account group and any
// overflow live in a compact "More" menu.
const INLINE_GROUPS = new Set(["general", "tools"]);

export function NectarletShell({ children }) {
  const { resolvedTheme, setTheme } = useTheme();
  const { resolvedLocale } = useLocale();
  const { enabled: ipCheckVisible } = useIpCheckNavPref();
  const { pathname } = useLocation();
  const [moreOpen, setMoreOpen] = useState(false);
  const dark = resolvedTheme === "dark";
  const localOnly = isLocalOnlyDeployment();
  const current = (pathname || "/").replace(/\/+$/, "") || "/";

  const groups = getNavGroups({
    localOnly,
    ipCheckVisible,
    workbench: localWorkbenchHost(),
  });
  const inline = groups.filter((g) => INLINE_GROUPS.has(g.id)).flatMap((g) => g.items)
    .filter((item) => !(item.to === "/widgets" && isNativeWindowsApp()));
  const more = groups.filter((g) => !INLINE_GROUPS.has(g.id)).flatMap((g) => g.items);
  const isLocal = typeof window !== "undefined" &&
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");

  // On initial load and route change, bring the active nav item into view in the
  // horizontally-scrollable small-screen bar without disturbing manual scrolling.
  const navRef = useRef(null);
  useEffect(() => {
    const nav = navRef.current;
    const active = nav?.querySelector('[aria-current="page"]');
    if (!nav || !active) return;
    const r = active.getBoundingClientRect(), nr = nav.getBoundingClientRect();
    if (r.left < nr.left || r.right > nr.right) {
      nav.scrollLeft += (r.left - nr.left) - (nr.width - r.width) / 2;
    }
  }, [current]);

  // getNavGroups already returns translated labels via copy(); rendering the
  // label directly avoids looking up an already-translated string as a key.
  const link = (item, role, onClick) => (
    <Link key={item.id} to={item.to} role={role} onClick={onClick}
      aria-current={current === item.to ? "page" : undefined}>
      {item.label}
    </Link>
  );

  return (
    <div className="ns-shell" data-theme={dark ? "dark" : "light"} data-locale={resolvedLocale}>
      <a href="#app-main-content" className="ns-skip">{copy("a11y.skip_to_content")}</a>
      <header className="nl ns-top">
        <div className="nl-wrap nl-bar">
          <Link to={isLocal ? "/nectarlet" : "/dashboard"} className="nl-brand" aria-label={copy("nectarlet.name")}>
            <img src={mark} alt="" />
            <strong>{copy("nectarlet.nav")}</strong>
          </Link>
          <nav ref={navRef} aria-label={copy("nectarlet.navigation")}>
            {inline.map((item) => link(item))}
          </nav>
          <div className="nl-actions">
            <span className="nl-local"><i />{isLocal ? copy("nectarlet.local") : copy("nectarlet.name")}</span>
            {more.length > 0 && <div className="ns-more">
              <button type="button" aria-expanded={moreOpen} aria-label={copy("nav.nav_label")}
                onClick={() => setMoreOpen((v) => !v)}>
                <ChevronDown size={15} />
              </button>
              {moreOpen && <div className="ns-more-menu" role="menu">
                {more.map((item) => link(item, "menuitem", () => setMoreOpen(false)))}
              </div>}
            </div>}
            <button type="button" className="nl-icon" aria-label={copy("nectarlet.theme")}
              onClick={() => setTheme(dark ? "light" : "dark")}>
              {dark ? <Sun size={18} /> : <Moon size={18} />}
            </button>
          </div>
        </div>
      </header>
      <main className="ns-main" id="app-main-content" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
