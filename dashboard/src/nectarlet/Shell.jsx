import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ChevronDown, Moon, Sun } from "lucide-react";
import { copy } from "../lib/copy";
import { useTheme } from "../hooks/useTheme.js";
import { isLocalOnlyDeployment } from "../lib/insforge-config";
import mark from "./mark.svg";
import "./shell.css";

// The Nectarlet workbench is the single application frame. Classic pages run
// inside this top bar instead of the legacy TT-Plus left sidebar.
const PRIMARY = [
  ["/nectarlet", "nectarlet.nav"],
  ["/dashboard", "nav.usage"],
  ["/sessions", "nav.sessions"],
  ["/limits", "nav.limits"],
  ["/perks", "nav.perks"],
  ["/achievements", "nav.achievements"],
  ["/pet-settings", "nav.pet"],
];

const MORE = [
  ["/leaderboard", "nav.leaderboard"],
  ["/global-models", "nav.global_models"],
  ["/skills", "nav.skills"],
  ["/widgets", "nav.widgets"],
  ["/service-status", "nav.service_status"],
  ["/settings", "nav.settings"],
];

export function NectarletShell({ children }) {
  const { resolvedTheme, setTheme } = useTheme();
  const { pathname } = useLocation();
  const [moreOpen, setMoreOpen] = useState(false);
  const dark = resolvedTheme === "dark";
  const localOnly = isLocalOnlyDeployment();
  const current = (pathname || "/").replace(/\/+$/, "") || "/";

  return (
    <div className="ns-shell" data-theme={dark ? "dark" : "light"}>
      <a href="#app-main-content" className="ns-skip">{copy("a11y.skip_to_content")}</a>
      <header className="nl ns-top">
        <div className="nl-wrap nl-bar">
          <Link to="/nectarlet" className="nl-brand" aria-label={copy("nectarlet.name")}>
            <img src={mark} alt="" />
            <strong>{copy("nectarlet.nav")}</strong>
          </Link>
          <nav aria-label={copy("nectarlet.navigation")}>
            {PRIMARY.map(([href, key]) => (
              <Link key={href} to={href} aria-current={current === href ? "page" : undefined}>
                {copy(key)}
              </Link>
            ))}
          </nav>
          <div className="nl-actions">
            <span className="nl-local"><i />{localOnly ? copy("nectarlet.local") : copy("nectarlet.name")}</span>
            <div className="ns-more">
              <button type="button" aria-expanded={moreOpen} aria-label={copy("nav.nav_label")}
                onClick={() => setMoreOpen((v) => !v)}>
                <ChevronDown size={15} />
              </button>
              {moreOpen && (
                <div className="ns-more-menu" role="menu">
                  {MORE.map(([href, key]) => (
                    <Link key={href} to={href} role="menuitem" onClick={() => setMoreOpen(false)}
                      aria-current={current === href ? "page" : undefined}>{copy(key)}</Link>
                  ))}
                </div>
              )}
            </div>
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
