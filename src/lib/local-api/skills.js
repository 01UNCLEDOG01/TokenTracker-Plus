"use strict";

async function handleSkillQuery({ url, res, json, skills, ensurePricingLoaded, computeRowCost }) {
  const mode = url.searchParams.get("mode") || "installed";
  if (mode === "installed") {
    json(res, { targets: skills.targetList(), skills: skills.listInstalledSkills() });
    return true;
  }
  if (mode === "repos") {
    json(res, { repos: skills.listRepos() });
    return true;
  }
  if (mode === "discover") {
    const force = url.searchParams.get("force") === "1";
    json(res, await skills.discoverSkills({ force }));
    return true;
  }
  if (mode === "search") {
    const data = await skills.searchSkillsSh(
      url.searchParams.get("q") || "",
      Number(url.searchParams.get("limit") || 20),
      Number(url.searchParams.get("offset") || 0),
    );
    json(res, data);
    return true;
  }
  if (mode === "popular") {
    const force = url.searchParams.get("force") === "1";
    json(res, await skills.fetchPopularSkillsSh({ force }));
    return true;
  }
  if (mode === "updates") {
    const force = url.searchParams.get("force") === "1";
    json(res, await skills.checkUpdates({ force }));
    return true;
  }
  if (mode === "activity") {
    const limit = Number(url.searchParams.get("limit") || 50);
    json(res, { activity: skills.readActivity(limit) });
    return true;
  }
  if (mode === "skill_usage") {
    const force = url.searchParams.get("force") === "1";
    const usage = await require("../skill-usage").scanSkillUsage({ force });
    await ensurePricingLoaded();
    // Join raw per-skill aggregates against installed skills so we can
    // separate user-installed skills (where "dead weight" = unused) from
    // Claude Code built-in tools (bash/agent/…), which dominate the logs
    // and are NOT uninstallable. Cost is priced per-model (source=claude).
    const installed = skills.listInstalledSkills();
    const skillDirectoryLeaf = (value) =>
      String(value || "").replace(/\\/g, "/").split("/").filter(Boolean).pop()?.trim().toLowerCase() || "";
    const leafCounts = new Map();
    for (const s of installed) {
      const leaf = skillDirectoryLeaf(s.directory);
      if (leaf) leafCounts.set(leaf, (leafCounts.get(leaf) || 0) + 1);
    }
    const installedByDirectory = new Map();
    const installedByLeaf = new Map();
    const nameCounts = new Map();
    const installedByName = new Map();
    for (const s of installed) {
      const dir = String(s.directory || "").trim().toLowerCase();
      if (dir) installedByDirectory.set(dir, s);
      const leaf = skillDirectoryLeaf(s.directory);
      if (leaf && leafCounts.get(leaf) === 1) installedByLeaf.set(leaf, s);
      const name = String(s.name || "").trim().toLowerCase();
      if (name) {
        nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
        if (!installedByName.has(name)) installedByName.set(name, s);
      }
    }
    const findInstalledSkill = (value) => {
      const norm = String(value || "").trim().toLowerCase();
      if (!norm) return null;
      if (installedByDirectory.has(norm)) return installedByDirectory.get(norm);
      if (installedByLeaf.has(norm)) return installedByLeaf.get(norm);
      if (nameCounts.get(norm) === 1) return installedByName.get(norm);
      if (leafCounts.get(norm) > 1) return null;
      return null;
    };
    const usedSkillIds = new Set();
    const priced = usage.skills.map((entry) => {
      let cost = 0;
      for (const [model, tokens] of Object.entries(entry.models || {})) {
        cost += computeRowCost({ ...tokens, model, source: "claude" });
      }
      const match = findInstalledSkill(entry.skill);
      if (match?.id) usedSkillIds.add(match.id);
      return {
        skill: entry.skill,
        invocations: entry.invocations,
        lastUsedAt: entry.lastUsedAt,
        tokens: entry.tokens,
        cost,
        installed: Boolean(match),
        skillId: match?.id || null,
        directory: match?.directory || null,
      };
    });
    // Installed skills with zero invocations = dead-weight candidates.
    const unusedInstalled = installed
      .filter((s) => !s.readOnly && !usedSkillIds.has(s.id))
      .map((s) => ({ skillId: s.id, directory: s.directory, name: s.name }));
    json(res, {
      generatedAt: usage.generatedAt,
      scannedFiles: usage.scannedFiles,
      totalInvocations: usage.totalInvocations,
      cached: usage.cached,
      skills: priced,
      unusedInstalled,
    });
    return true;
  }
  json(res, { error: "Unknown skills mode" }, 400);
  return true;
}

module.exports = { handleSkillQuery };
