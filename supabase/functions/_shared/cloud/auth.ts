import { CloudRequestError, object, uuid } from "./contracts.ts";
import { verifySupabaseUserId } from "../insforge-compat.ts";

export async function billingUserId(
  authorization: string | null,
  _secrets: { jwtSecret?: string; jwtPublicKey?: string } = {},
): Promise<string> {
  const userId = await verifySupabaseUserId(authorization);
  if (!userId) throw new CloudRequestError("sign_in_required", 401);
  return uuid(userId);
}
