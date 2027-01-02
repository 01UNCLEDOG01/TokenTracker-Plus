// Nectarlet's own information architecture: 15 first-class pages in five
// groups, following the approved prototype navigation (docs/design/
// Nectarlet-Final.html). The shell and the router both read this file so a page
// cannot exist in one place and be missing in the other.
//
// Slugs are the URL segment under /nectarlet; the home page has an empty slug and
// therefore lives at /nectarlet itself. Every page is a real page with real data —
// each entry maps onto an existing feature, not a mock.
export const NECTARLET_GROUPS = [
  {
    id: "hive",
    label: "nectarlet.group.hive",
    items: [
      { id: "home", slug: "", label: "nectarlet.page.home" },
      { id: "usage", slug: "usage", label: "nectarlet.page.usage" },
      { id: "sessions", slug: "sessions", label: "nectarlet.page.sessions" },
      { id: "quota", slug: "quota", label: "nectarlet.page.quota" },
    ],
  },
  {
    id: "swarm",
    label: "nectarlet.group.swarm",
    items: [
      { id: "rank", slug: "rank", label: "nectarlet.page.rank" },
      { id: "models", slug: "models", label: "nectarlet.page.models" },
      { id: "badges", slug: "badges", label: "nectarlet.page.badges" },
    ],
  },
  {
    id: "tools",
    label: "nectarlet.group.tools",
    items: [
      { id: "guide", slug: "guide", label: "nectarlet.page.guide" },
      { id: "ip", slug: "ip", label: "nectarlet.page.ip" },
      { id: "skills", slug: "skills", label: "nectarlet.page.skills" },
      { id: "status", slug: "status", label: "nectarlet.page.status" },
    ],
  },
  {
    id: "life",
    label: "nectarlet.group.life",
    items: [
      { id: "pets", slug: "pets", label: "nectarlet.page.pets" },
      { id: "widgets", slug: "widgets", label: "nectarlet.page.widgets" },
    ],
  },
  {
    id: "account",
    label: "nectarlet.group.account",
    items: [
      { id: "cloud", slug: "cloud", label: "nectarlet.page.cloud" },
      { id: "settings", slug: "settings", label: "nectarlet.page.settings" },
    ],
  },
];

export const NECTARLET_ITEMS = NECTARLET_GROUPS.flatMap((group) => group.items);

export const NECTARLET_SLUGS = NECTARLET_ITEMS.filter((item) => item.slug).map((item) => item.slug);

export function nectarletPath(slug: string): string {
  return slug ? `/nectarlet/${slug}` : "/nectarlet";
}

// Classic routes that predate the 15-page frame. They keep working as deep
// links; the shell routes them to the same page components.
export const NECTARLET_ALIASES: Record<string, string> = {
  usage: "/dashboard",
  sessions: "/sessions",
  quota: "/limits",
  rank: "/leaderboard",
  models: "/global-models",
  badges: "/achievements",
  guide: "/nectarlet/guide",
  ip: "/ip-check",
  skills: "/skills",
  status: "/service-status",
  pets: "/pet-settings",
  widgets: "/widgets",
  cloud: "/cloud",
  settings: "/settings",
};
