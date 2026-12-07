import React, { useEffect, useState } from "react";
import { Database, FlaskConical, Gauge, Globe, Monitor, Palette, UserRound } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { LimitsSettingsPanel } from "../components/LimitsSettingsPanel.jsx";
import { AccountSection } from "../components/settings/AccountSection.jsx";
import { LocalProfileSection } from "../components/settings/LocalProfileSection.jsx";
import { LocalDataSection } from "../components/settings/LocalDataSection.jsx";
import { isLocalOnlyDeployment } from "../lib/insforge-config";
import { getLocalApiAuthHeaders } from "../lib/local-api-auth";
import { useAccountProfileSettings } from "../components/settings/useAccountProfileSettings.js";
import { AppearanceSection } from "../components/settings/AppearanceSection.jsx";
import { LabsSection } from "../components/settings/LabsSection.jsx";
import {
  SectionCard,
  SegmentedControl,
  SettingsRow,
  SETTINGS_INPUT_CLASS,
  ToggleSwitch,
} from "../components/settings/Controls.jsx";
import { MenuBarSection, NativeAppFooter } from "../components/settings/MenuBarSection.jsx";
import { NetworkSection } from "../components/settings/NetworkSection.jsx";
import { LIMIT_DISPLAY_MODES, useLimitsDisplayPrefs } from "../hooks/use-limits-display-prefs.js";
import { useNativeSettings } from "../hooks/use-native-settings.js";
import { useProxySettings } from "../hooks/use-proxy-settings.js";
import { cn } from "../lib/cn";
import { copy } from "../lib/copy";
import { isNativeWindowsApp } from "../lib/native-bridge.js";

const SETTINGS_SECTION_IDS = {
  APPEARANCE: "appearance",
  NATIVE_APP: "native-app",
  NETWORK: "network",
  ACCOUNT: "account",
  LOCAL_DATA: "local-data",
  LIMITS: "limits",
  LABS: "labs",
};

const SETTINGS_GROUP_IDS = {
  PERSONAL: "personal",
  APP: "app",
  DEVELOPER: "developer",
};

function LimitsDisplayModeControl({ prefs }) {
  return (
    <SegmentedControl
      options={[
        { value: LIMIT_DISPLAY_MODES.USED, label: copy("limits.settings.display_mode_used") },
        { value: LIMIT_DISPLAY_MODES.REMAINING, label: copy("limits.settings.display_mode_remaining") },
      ]}
      value={prefs.displayMode}
      onChange={prefs.setDisplayMode}
    />
  );
}

// TeleAgent anonymizes its gateway modelID to `routed-model`, so priced rows
// need the owner to name the SKU the gateway actually serves. This card reads
// and writes that one-field mapping through the local API; an empty value
// keeps the honest "unpriced" state.
async function postRoutedModelPricing(model) {
  // Writes are local mutations: the loopback server rejects them without the
  // per-run token, exactly like every other settings write.
  const response = await fetch("/functions/tokentracker-routed-model-pricing", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await getLocalApiAuthHeaders()) },
    body: JSON.stringify({ model }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function RoutedModelPricingSection() {
  const [draft, setDraft] = useState("");
  const [savedModel, setSavedModel] = useState(null);
  const [busy, setBusy] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let active = true;
    fetch("/functions/tokentracker-routed-model-pricing")
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((body) => {
        if (!active) return;
        const model = body?.model || null;
        setSavedModel(model);
        // Seed the input with the stored mapping: an empty field would invite
        // the user to "save" and silently wipe the override.
        setDraft(model || "");
      })
      .catch(() => { if (active) setLoadFailed(true); });
    return () => { active = false; };
  }, []);

  const save = async (event) => {
    event.preventDefault();
    setBusy(true);
    try {
      const body = await postRoutedModelPricing(draft.trim());
      const model = body?.model || null;
      setSavedModel(model);
      setDraft(model || "");
    } catch {
      setLoadFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SectionCard title={copy("settings.routedModel.title")}>
      <form onSubmit={save}>
        <SettingsRow
          label={copy("settings.routedModel.model_label")}
          hint={copy("settings.routedModel.hint")}
          control={
            <input
              type="text"
              value={draft}
              placeholder={copy("settings.routedModel.placeholder")}
              onChange={(event) => setDraft(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              className={SETTINGS_INPUT_CLASS}
              aria-label={copy("settings.routedModel.model_label")}
            />
          }
        />
        <div className="flex items-center justify-between gap-3">
          <button
            type="submit"
            disabled={busy}
            className="rounded-lg bg-primary px-4 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {copy("settings.routedModel.save")}
          </button>
          <span className="text-xs text-muted-foreground">
            {loadFailed
              ? copy("settings.routedModel.load_failed")
              : savedModel
                ? copy("settings.routedModel.saved_with", { model: savedModel })
                : copy("settings.routedModel.saved_empty")}
          </span>
        </div>
      </form>
    </SectionCard>
  );
}

export function SettingsPage() {
  const localOnly = isLocalOnlyDeployment();
  const accountSettings = useAccountProfileSettings();
  const limitsPrefs = useLimitsDisplayPrefs();
  const {
    available: nativeSettingsAvailable,
    settings: nativeSettings,
    setSetting: setNativeSetting,
  } = useNativeSettings();
  const proxySettings = useProxySettings();
  const { available: proxySettingsAvailable } = proxySettings;
  const toastOnReset = nativeSettings?.toastOnReset !== false;
  const confettiOnReset = nativeSettings?.confettiOnReset !== false;
  const windowsNativeSettings =
    isNativeWindowsApp() || nativeSettings?.platform === "windows";
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedSection = searchParams.get("section");
  const requestedSectionAvailable =
    Object.values(SETTINGS_SECTION_IDS).includes(requestedSection) &&
    (requestedSection !== SETTINGS_SECTION_IDS.NATIVE_APP || nativeSettingsAvailable) &&
    (requestedSection !== SETTINGS_SECTION_IDS.NETWORK || proxySettingsAvailable);
  const activeSection = requestedSectionAvailable
    ? requestedSection
    : SETTINGS_SECTION_IDS.APPEARANCE;

  const selectSection = (section) => {
    const next = new URLSearchParams(searchParams);
    if (section === SETTINGS_SECTION_IDS.APPEARANCE) {
      next.delete("section");
    } else {
      next.set("section", section);
    }
    setSearchParams(next, { replace: true });
  };

  const sections = [
    {
      id: SETTINGS_SECTION_IDS.APPEARANCE,
      label: copy("settings.section.appearance"),
      description: copy("settings.section.appearance.description"),
      group: SETTINGS_GROUP_IDS.PERSONAL,
      Icon: Palette,
      content: <AppearanceSection />,
    },
    ...(nativeSettingsAvailable
      ? [{
          id: SETTINGS_SECTION_IDS.NATIVE_APP,
          label: copy("settings.section.menubar"),
          description: copy("settings.section.menubar.description"),
          group: SETTINGS_GROUP_IDS.APP,
          Icon: Monitor,
          content: <MenuBarSection />,
        }]
      : []),
    ...(proxySettingsAvailable
      ? [{
          id: SETTINGS_SECTION_IDS.NETWORK,
          label: copy("settings.section.network"),
          description: copy("settings.section.network.description"),
          group: SETTINGS_GROUP_IDS.APP,
          Icon: Globe,
          content: <NetworkSection proxySettings={proxySettings} />,
        }]
      : []),
    {
      id: SETTINGS_SECTION_IDS.ACCOUNT,
      label: copy("settings.section.account"),
      description: copy(localOnly
        ? "settings.section.account.localDescription"
        : "settings.section.account.description"),
      group: SETTINGS_GROUP_IDS.PERSONAL,
      Icon: UserRound,
      content: localOnly
        ? <LocalProfileSection />
        : <AccountSection settings={accountSettings} />,
    },
    ...(localOnly ? [{
      id: SETTINGS_SECTION_IDS.LOCAL_DATA,
      label: copy("settings.section.localData"),
      description: copy("settings.section.localData.description"),
      group: SETTINGS_GROUP_IDS.PERSONAL,
      Icon: Database,
      content: <LocalDataSection />,
    }] : []),
    {
      id: SETTINGS_SECTION_IDS.LIMITS,
      label: copy("settings.section.limits"),
      description: copy("settings.section.limits.description"),
      group: SETTINGS_GROUP_IDS.APP,
      Icon: Gauge,
      content: (
        <div className="space-y-4">
          <SectionCard title={copy("settings.section.limits")}>
            <SettingsRow
              label={copy("limits.settings.display_mode_label")}
              control={<LimitsDisplayModeControl prefs={limitsPrefs} />}
            />
            {!windowsNativeSettings ? (
              <>
                <SettingsRow
                  label={copy("settings.menubar.toastOnReset")}
                  hint={copy("settings.menubar.toastOnResetHint")}
                  control={
                    <ToggleSwitch
                      checked={toastOnReset}
                      disabled={!nativeSettingsAvailable}
                      onChange={() => setNativeSetting("toastOnReset", !toastOnReset)}
                      ariaLabel={copy("settings.menubar.toastOnReset")}
                    />
                  }
                />
                <SettingsRow
                  label={copy("settings.menubar.confettiOnReset")}
                  hint={copy("settings.menubar.confettiOnResetHint")}
                  control={
                    <ToggleSwitch
                      checked={confettiOnReset}
                      disabled={!nativeSettingsAvailable}
                      onChange={() => setNativeSetting("confettiOnReset", !confettiOnReset)}
                      ariaLabel={copy("settings.menubar.confettiOnReset")}
                    />
                  }
                />
              </>
            ) : null}
          </SectionCard>
          <SectionCard title={copy("settings.limits.providers")}>
            <LimitsSettingsPanel prefs={limitsPrefs} />
          </SectionCard>
          <RoutedModelPricingSection />
        </div>
      ),
    },
    {
      id: SETTINGS_SECTION_IDS.LABS,
      label: copy("settings.section.labs"),
      description: copy("settings.section.labs.description"),
      group: SETTINGS_GROUP_IDS.DEVELOPER,
      Icon: FlaskConical,
      content: <LabsSection />,
    },
  ];

  const sectionGroups = [
    {
      id: SETTINGS_GROUP_IDS.PERSONAL,
      label: copy("settings.nav.group.personal"),
    },
    {
      id: SETTINGS_GROUP_IDS.APP,
      label: copy("settings.nav.group.app"),
    },
    {
      id: SETTINGS_GROUP_IDS.DEVELOPER,
      label: copy("settings.nav.group.developer"),
    },
  ]
    .map((group) => ({
      ...group,
      sections: sections.filter((section) => section.group === group.id),
    }))
    .filter((group) => {
      return group.sections.length > 0;
    });



  return (
    <div className={cn("flex flex-1 flex-col font-oai text-oai-black antialiased dark:text-oai-white")}>
      <main className="flex-1 pb-12 pt-8 sm:pb-16 sm:pt-10">
        <div className="mx-auto w-full max-w-5xl px-4 sm:px-6">
          <div className="mb-7 max-w-2xl">
            <h1 className="text-3xl font-semibold tracking-tight text-oai-black dark:text-white sm:text-4xl">
              {copy("settings.page.title")}
            </h1>
            <p className="mt-2 text-sm leading-6 text-oai-gray-500 dark:text-oai-gray-400 sm:text-base">
              {copy("settings.page.subtitle")}
            </p>
          </div>

          <div className="tt-settings-sections grid min-w-0 gap-6 md:grid-cols-[11rem_minmax(0,1fr)] md:gap-8">
            <aside className="min-w-0 rounded-xl border border-oai-gray-200 bg-oai-gray-50/70 p-2 dark:border-oai-gray-800 dark:bg-oai-gray-900/60 md:border-0 md:bg-transparent md:p-0 md:dark:bg-transparent">
              <nav
                aria-label={copy("settings.page.title")}
                className="flex gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:sticky md:top-6 md:flex-col md:gap-4 md:overflow-visible"
              >
                {sectionGroups.map(({ id: groupId, label: groupLabel, sections: groupSections }) => (
                  <div key={groupId} className="flex shrink-0 gap-1 md:block">
                    <div className="hidden px-3 pb-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-oai-gray-400 dark:text-oai-gray-500 md:block">
                      {groupLabel}
                    </div>
                    <div className="flex gap-1 md:flex-col">
                      {groupSections.map(({ id, label, Icon }) => {
                        const active = activeSection === id;
                        return (
                          <button
                            key={id}
                            id={`settings-nav-${id}`}
                            type="button"
                            aria-current={active ? "page" : undefined}
                            aria-controls={`settings-panel-${id}`}
                            onClick={() => selectSection(id)}
                            className={cn(
                              "inline-flex min-h-10 min-w-max shrink-0 items-center gap-1.5 rounded-md px-2 py-2 text-left text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-oai-brand-500 md:w-full md:min-w-0 md:gap-2 md:px-3",
                              active
                                ? "bg-oai-gray-100 text-oai-black dark:bg-oai-gray-800 dark:text-white"
                                : "text-oai-gray-500 hover:bg-oai-gray-50 hover:text-oai-gray-900 dark:text-oai-gray-400 dark:hover:bg-oai-gray-900 dark:hover:text-oai-gray-200",
                            )}
                          >
                            <Icon
                              className={cn(
                                "h-4 w-4 shrink-0",
                                active ? "text-oai-black dark:text-white" : "text-oai-gray-400 dark:text-oai-gray-500",
                              )}
                              aria-hidden
                            />
                            <span className="truncate">{label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </nav>
            </aside>

            <div className="min-w-0">
              {sections.map(({ id, label, content }) => (
                <section
                  key={id}
                  id={`settings-panel-${id}`}
                  aria-labelledby={`settings-nav-${id}`}
                  aria-label={label}
                  data-settings-panel={id}
                  hidden={activeSection !== id}
                >
                  {content}
                </section>
              ))}

              <NativeAppFooter />
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
