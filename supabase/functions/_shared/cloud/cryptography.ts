import { CloudRequestError } from "./contracts.ts";

const encoder = new TextEncoder();
export function bytes(value: string): Uint8Array<ArrayBuffer> { return encoder.encode(value); }
export function base64Bytes(value: string): Uint8Array<ArrayBuffer> {
  try { return Uint8Array.from(atob(value), c => c.charCodeAt(0)); }
  catch { throw new CloudRequestError("invalid_signature", 401); }
}
export function pemBytes(value: string): Uint8Array<ArrayBuffer> {
  return base64Bytes(value.replace(/-----[^-]+-----|\s/g, ""));
}
