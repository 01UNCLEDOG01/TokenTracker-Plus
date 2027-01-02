import { Link } from "react-router-dom";
import {
  Activity, Award, BarChart3, Cloud, Compass, Gauge, Globe, Hexagon, History,
  LayoutGrid, PawPrint, Puzzle, Settings as SettingsIcon, Trophy,
} from "lucide-react";
import { copy } from "../lib/copy";
import { NECTARLET_GROUPS, nectarletPath } from "./pages";
import "./home-quick.css";

// 蜂巢快捷入口: the fifteen-page frame is reachable from the hive itself, in the
// same group order as the rail. Home is the page you are already on, so it is
// left out; every other entry is a real route, not a preview.
const ICONS: Record<string, typeof Hexagon> = {
  usage: BarChart3, sessions: History, quota: Gauge,
  rank: Trophy, models: Globe, badges: Award,
  guide: Compass, ip: Globe, skills: Puzzle, status: Activity,
  pets: PawPrint, widgets: LayoutGrid, cloud: Cloud, settings: SettingsIcon, home: Hexagon,
};

export function HomeQuick() {
  return <section className="nl-quick" aria-label={copy("nectarlet.homeQuick")}>
    <h2>{copy("nectarlet.homeQuick")}</h2>
    <div className="nl-quick-grid">
      {NECTARLET_GROUPS.map((group) => <div className="nl-quick-group" key={group.id}>
        <span>{copy(group.label)}</span>
        <ul>
          {group.items.filter((item) => item.id !== "home").map((item) => {
            const Icon = ICONS[item.id] ?? Hexagon;
            return <li key={item.id}>
              <Link to={nectarletPath(item.slug)}>
                <Icon size={17} strokeWidth={1.7} aria-hidden="true" />
                <b>{copy(item.label)}</b>
              </Link>
            </li>;
          })}
        </ul>
      </div>)}
    </div>
  </section>;
}

export default HomeQuick;
