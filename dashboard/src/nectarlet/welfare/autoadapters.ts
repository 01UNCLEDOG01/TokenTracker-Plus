// Platforms that can be claimed automatically by Nectarlet's own adapter
// registry. Kept at zero until a platform exposes a documented, compliant
// check-in interface the product is allowed to call; manual registrations are
// never counted here. The live registry (when non-empty) replaces this list
// through the welfare bridge snapshot.
export const AUTO_CLAIM_ADAPTERS: readonly string[] = [];
