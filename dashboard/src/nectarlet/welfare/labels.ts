// Cycle wording shared by the shortcut and the guide, so both spell a cycle the
// same way. Keys are literals here; the components never build key strings.

import { copy } from "../../lib/copy";
import type { ClaimCycle } from "./catalog";

const CYCLE_KEYS: Record<ClaimCycle, string> = {
  daily: "nectarlet.honey.daily",
  monthly: "nectarlet.honey.monthly",
  once: "nectarlet.honey.once",
};

const STEP_KEYS: Record<ClaimCycle, string> = {
  daily: "nectarlet.honey.stepDaily",
  monthly: "nectarlet.honey.stepMonthly",
  once: "nectarlet.honey.stepOnce",
};

export function cycleCopy(cycle: ClaimCycle): string {
  return copy(CYCLE_KEYS[cycle]);
}

export function stepCopy(cycle: ClaimCycle): string {
  return copy(STEP_KEYS[cycle]);
}
