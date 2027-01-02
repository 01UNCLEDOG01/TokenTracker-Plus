import { useMemo, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { copy } from "../lib/copy";
import { useTheme } from "../hooks/useTheme.js";
import { useAchievements, useLocalAchievements } from "../hooks/use-achievements.js";
import { BADGE_CATALOG, badgeCopyKey } from "../ui/achievements/badge-catalog.js";
import { badgeProgress } from "../ui/achievements/achievement-format.js";
import "./pages.css";

// 蜂巢勋章 — Nectarlet's badge wall. Reuses the same achievement hook and real
// badge art as the classic page, presented as the prototype's honeycomb tiles
// (earned first, locked tail). The full wall with category filters and detail
// modals stays one click away.
export default function NativeBadgesPage() {
  const { resolvedTheme } = useTheme();
  const cloud = useAchievements();
  const local = useLocalAchievements();
  const [scope, setScope] = useState("cloud");
  const [showAll, setShowAll] = useState(false);
  const view = scope === "local" ? local : cloud;
  const dark = resolvedTheme === "dark";

  const { tiles, earned } = useMemo(() => {
    const byId = new Map((view.achievements || []).filter((a) => a && a.id).map((a) => [a.id, a]));
    const all = BADGE_CATALOG.map((entry, index) => {
      const record = byId.get(entry.id) || { id: entry.id, tier: 0 };
      const tier = record.tier || 0;
      return { entry, record, tier, index, earned: tier >= 1 };
    });
    const won = all.filter((t) => t.earned)
      .sort((a, b) => b.tier - a.tier || a.index - b.index);
    const locked = all.filter((t) => !t.earned);
    return { tiles: [...won, ...locked], earned: won.length };
  }, [view.achievements]);
  const visible = showAll ? tiles : tiles.slice(0, 12);
  const loading = view.status === "loading" && tiles.length === 0;

  return <div className="nl np" data-theme={dark ? "dark" : "light"}>
    <div className="nl-wrap nl-main">
      <header className="np-head">
        <div>
          <span className="nl-eyebrow">{copy("nectarlet.badges.eyebrow")}</span>
          <h1>{copy("nectarlet.badges.title")}</h1>
          <p className="np-lead">{copy("nectarlet.badges.lead")}</p>
        </div>
        <div className="np-head-actions">
          <div className="np-seg" role="group" aria-label={copy("achievements.page.scope_aria")}>
            {["cloud", "local"].map((key) => <button type="button" key={key} aria-pressed={scope === key}
              onClick={() => { setScope(key); setShowAll(false); }}>
              {copy(key === "local" ? "achievements.page.scope_local" : "achievements.page.scope_cloud")}</button>)}
          </div>
          <a className="np-pill" href="/achievements">{copy("nectarlet.badges.fullWall")}</a>
        </div>
      </header>

      <section className="np-panel">
        <div className="np-section-head">
          <div>
            <h2>{copy(scope === "local" ? "achievements.page.scope_local" : "achievements.page.scope_cloud") + " · " + copy("nectarlet.badges.wall")}</h2>
            <p className="np-note">{copy(scope === "local" ? "achievements.page.local_note" : "achievements.page.cloud_note")}</p>
          </div>
          <span className="np-tag">{copy("nectarlet.badges.earned", { earned, total: BADGE_CATALOG.length })}</span>
        </div>
        {loading
          ? <p className="np-loading"><LoaderCircle size={20} className="nl-spinning" />{copy("nectarlet.loading")}</p>
          : <div className="np-badge-grid">
            {visible.map(({ entry, record, tier, earned: has }) => {
              const progress = has ? 1 : badgeProgress(record);
              const name = copy(badgeCopyKey(entry.id, "name"));
              return <article className="np-badge-tile" key={entry.id} data-locked={has ? undefined : "true"}>
                <span className="np-badge-art" data-locked={has ? undefined : "true"}>
                  <img src={entry.art} alt="" loading="lazy" width={44} height={44} />
                </span>
                <h3>{name}</h3>
                <p>{copy(badgeCopyKey(entry.id, "desc"))}</p>
                <span className="np-badge-meta">
                  {has
                    ? copy(tier === 4 ? "achievements.tier.diamond" : tier === 3 ? "achievements.tier.gold"
                      : tier === 2 ? "achievements.tier.silver" : "achievements.tier.bronze")
                    : copy("achievements.modal.locked")}
                </span>
                <span className="np-badge-bar" aria-hidden="true"><i style={{ width: Math.round(progress * 100) + "%" }} /></span>
              </article>;
            })}
          </div>}
        {tiles.length > 12 && <button type="button" className="np-pill np-offer-more" aria-expanded={showAll}
          onClick={() => setShowAll(!showAll)}>
          {showAll ? copy("nectarlet.badges.less") : copy("nectarlet.badges.more")}
        </button>}
      </section>
    </div>
  </div>;
}
