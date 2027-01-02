// The pet garden ships as a standalone page in dashboard/public, so its growth,
// archive and trial-mode rules cannot be imported and unit-tested directly.
// These assertions pin the contract that dashboard/src/lib/pet-growth.js
// documents, so a page edit that silently breaks it fails here instead of on a
// user's machine.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { GROWTH_SIZES, GROWTH_STEPS, BEE_STAGES } from "./pet-growth";

// The suite runs from dashboard/; fall back to the repo root for a direct call.
const pagePath = ["public/pets-garden.html", "dashboard/public/pets-garden.html"]
  .map((p) => resolve(process.cwd(), p))
  .find((p) => existsSync(p));
const page = readFileSync(pagePath, "utf8");
const flat = page.replace(/\s+/g, "");

describe("pet garden page contract", () => {
  it("keeps the growth steps and sizes in sync with pet-growth.js", () => {
    const numeric = (label) => page
      .match(new RegExp(`${label}=\\[([^\\]]+)\\]`))[1].split(",").map(Number);
    expect(numeric("const steps")).toEqual(GROWTH_STEPS);
    expect(numeric("sizes")).toEqual(GROWTH_SIZES);
    for (const stage of BEE_STAGES) expect(page).toContain(`'${stage}'`);
  });

  it("archives under one stable product key and migrates the URL-keyed prototype", () => {
    expect(page).toContain("STORE_DB='nectarlet.pets.v1'");
    expect(page).toContain("LEGACY_PREFIX='Nectarlet-pets-preview-v1-'");
    expect(page).toContain("migrateLegacy");
    expect(page).not.toContain("indexedDB.open('Nectarlet-pets-preview-v1-'");
  });

  it("reconciles the ledger total against a stored high-water mark", () => {
    expect(flat).toContain("state.highWater=Math.max(state.highWater||0,real)");
    expect(flat).toContain("Math.max(state.shared||0,state.highWater||0,0)");
    expect(flat).toContain("Math.max(props(p).solo||0,props(p).hw||0,0)");
    expect(page).toContain("阶段按解锁记录保留");
    expect(flat).toContain("awaitpersist();");
  });

  it("attributes solo growth to the pet that actually led", () => {
    // A stint is settled against the ledger total at switch time; a pet that
    // never led must not inherit the whole all-time total.
    expect(flat).toContain("if(id!==state.selected)settleSolo(state.selected)");
    expect(flat).toContain("state.selected=id;startSolo(id)");
    expect(flat).toContain("v.solo=Math.max(0,(v.solo||0)+Math.max(0,(state.shared||0)-(v.base||0)))");
    expect(flat).toContain("if(!Number.isFinite(v.base)){v.base=Math.max(0,state.shared||0);return}");
    // The ledger sync seeds the active pet's baseline with the total it just read.
    expect(flat).toContain("startSolo(state.selected);awaitpersist()");
    // Trials never bank into a pet's solo tally.
    const addTokens = page.slice(page.indexOf("function addTokens"), page.indexOf("function simulate"));
    expect(addTokens).not.toContain("solo");
  });

  it("counts decoration sources from the real ledger, never from trial boosts", () => {
    const addTokens = page.slice(page.indexOf("function addTokens"), page.indexOf("function simulate"));
    expect(addTokens).not.toContain("kinds");
    // The only writer is the ledger's own item list, unioned into the archive.
    expect(flat).toContain("tokentracker-nectarlet?from=");
    expect(flat).toContain("for(constitemof(awaitres.json())?.items||[])if(item&&item.source)seen.add(item.source)");
    expect(flat).toContain("state.kinds=[...seen]");
    expect(flat).toContain("orbit:(state.kinds||[]).length>=4");
  });

  it("keeps trial boosts out of the archive and out of earned decorations", () => {
    const addTokens = page.slice(page.indexOf("function addTokens"), page.indexOf("function simulate"));
    expect(addTokens).not.toContain("state.kinds.push");
    expect(addTokens).toContain("demoBoost+=num");
    expect(page).toContain("试玩");
    // A decoration unlocked only by a trial boost must not survive a reload.
    expect(flat).toContain("if(!earned(props().flair))props().flair='auto'");
  });
});
