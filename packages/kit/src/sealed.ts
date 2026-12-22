// One stored line with an HMAC under the kit's intent secret, so a line that was
// edited, cut or moved to another intent is seen and never used. `label` keeps
// the lines of one kind of record from passing as another's.
import { createHmac, timingSafeEqual } from "node:crypto";
import { canonicalJson } from "./spec/index.js";

/** One stored line. The store keeps it as it is and checks nothing. */
export type SealedEntry = { event: Record<string, unknown>; mac: string };

function mac(secret: Uint8Array, label: string, intent_id: string, event: unknown): Buffer {
  return createHmac("sha256", secret).update(`${label}\n${intent_id}\n${canonicalJson(event)}`, "utf8").digest();
}

export function seal(secret: Uint8Array, label: string, intent_id: string, event: object): SealedEntry {
  const plain = JSON.parse(canonicalJson(event)) as Record<string, unknown>;
  return { event: plain, mac: mac(secret, label, intent_id, plain).toString("hex") };
}

export function sealHolds(secret: Uint8Array, label: string, intent_id: string, entry: SealedEntry): boolean {
  try {
    const got = Buffer.from(String(entry.mac), "hex");
    const want = mac(secret, label, intent_id, entry.event);
    return got.length === want.length && timingSafeEqual(got, want);
  } catch {
    return false;
  }
}
