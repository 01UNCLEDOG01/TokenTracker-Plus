// Shared source identity helpers (logo + display name) for every Nectarlet
// surface: the home comb, the native ledger/quota pages and the trace drawer.
// Logos come from the repository's real provider assets (ProviderIcon).
import { ProviderIcon } from "../ui/dashboard/components/ProviderIcon.jsx";
import { SESSION_SOURCE_LABELS } from "../lib/session-source-labels";

export function SourceLogo({ source }) {
  return <ProviderIcon provider={source} size={26} />;
}

export function sourceName(id) {
  if (Object.hasOwn(SESSION_SOURCE_LABELS, id)) return SESSION_SOURCE_LABELS[id];
  const other = {
    cursor: "Cursor", gemini: "Gemini", lmstudio: "LM Studio", "pi-copilot": "Pi · Copilot",
    "opencode-go": "OpenCode Go", "kimi-cli": "Kimi CLI",
  };
  return Object.hasOwn(other, id) ? other[id] : id;
}
