import { describe, expect, it } from "vitest";
import { NECTARLET_ALIASES, NECTARLET_GROUPS, NECTARLET_ITEMS, NECTARLET_SLUGS, nectarletPath } from "./pages";

// The 15-page frame is a product promise (docs/design/Nectarlet-Final.html): if a
// page is dropped or duplicated here, the rail, the home shortcuts and the router
// would silently disagree. These checks keep the three surfaces on one list.
describe("Nectarlet information architecture", () => {
  it("offers exactly the fifteen pages from the approved prototype", () => {
    expect(NECTARLET_ITEMS.map((item) => item.id)).toEqual([
      "home", "usage", "sessions", "quota",
      "rank", "models", "badges",
      "guide", "ip", "skills", "status",
      "pets", "widgets",
      "cloud", "settings",
    ]);
  });

  it("groups them in five sections without a page appearing twice", () => {
    expect(NECTARLET_GROUPS.map((group) => group.id)).toEqual(["hive", "swarm", "tools", "life", "account"]);
    const slugs = NECTARLET_ITEMS.map((item) => item.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(NECTARLET_GROUPS.every((group) => group.items.length > 0)).toBe(true);
  });

  it("keeps home at the frame root and every other page under its own slug", () => {
    expect(nectarletPath("")).toBe("/nectarlet");
    expect(nectarletPath("usage")).toBe("/nectarlet/usage");
    expect(NECTARLET_SLUGS).toHaveLength(14);
    expect(NECTARLET_SLUGS).not.toContain("");
  });

  it("maps every page to a classic route that keeps working as a deep link", () => {
    for (const item of NECTARLET_ITEMS) {
      if (!item.slug) continue;
      expect(NECTARLET_ALIASES[item.slug], `missing alias for ${item.slug}`).toMatch(/^\//);
    }
  });
});
