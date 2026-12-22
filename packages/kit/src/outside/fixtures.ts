// Compares a result someone already has with what a descriptor's fixture says it
// should be. Both are data. It never calls the author's code, so a match says
// only that these two values are equal, not where the result came from.
import { canonicalJson } from "../spec/index.js";
import { validateOutsideAction } from "./descriptor.js";
import { cleanText, plainCopy, quoted } from "./plain.js";

export type FixtureCheck = { ok: true; fixture: string } | { ok: false; fixture: string; reasons: string[] };

const MAX_REASONS = 20;

/** Every fixture of the descriptor against `results`, by fixture name. A result that is missing, or for no fixture, is a mismatch. */
export function checkFixtures(descriptor: unknown, results: Readonly<Record<string, unknown>>): { ok: boolean; checks: FixtureCheck[] } {
  const v = validateOutsideAction(descriptor);
  if (!v.ok) return { ok: false, checks: [{ ok: false, fixture: "", reasons: ["the descriptor is refused, so its fixtures were not compared", ...v.errors] }] };
  const copy = plainCopy(results);
  if (!copy.ok || typeof copy.value !== "object" || copy.value === null || Array.isArray(copy.value)) {
    return { ok: false, checks: [{ ok: false, fixture: "", reasons: [copy.ok ? "results must be an object: fixture name to result" : `results: ${copy.reason}`] }] };
  }
  const given = copy.value as Record<string, unknown>;
  const checks: FixtureCheck[] = v.value.fixtures.map(({ name, expected }) => {
    if (!Object.hasOwn(given, name)) return { ok: false, fixture: name, reasons: ["no result was supplied for it"] };
    const reasons: string[] = [];
    differences(expected, given[name], "$", reasons);
    return reasons.length === 0 ? { ok: true, fixture: name } : { ok: false, fixture: name, reasons };
  });
  for (const name of Object.keys(given)) {
    if (!v.value.fixtures.some((f) => f.name === name)) checks.push({ ok: false, fixture: cleanText(name, 60), reasons: ["the descriptor has no fixture of this name"] });
  }
  return { ok: checks.every((c) => c.ok), checks };
}

const kindOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "list" : typeof v);
const show = (v: unknown) => (typeof v === "string" ? quoted(v) : typeof v === "object" && v !== null ? `a ${kindOf(v)}` : String(v));

/** Both are plainCopy values, so every property read here is a stored one. */
function differences(want: unknown, got: unknown, at: string, out: string[]): void {
  if (out.length >= MAX_REASONS || canonicalJson(want) === canonicalJson(got)) return;
  if (kindOf(want) !== kindOf(got) || typeof want !== "object" || want === null) {
    out.push(`${at}: expected ${show(want)}, got ${show(got)}`);
    return;
  }
  const a = want as Record<string, unknown>;
  const b = got as Record<string, unknown>;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const where = Array.isArray(want) ? `${at}[${k}]` : `${at}.${cleanText(k, 40)}`;
    if (out.length >= MAX_REASONS) return;
    if (!Object.hasOwn(b, k)) out.push(`${where}: missing`);
    else if (!Object.hasOwn(a, k)) out.push(`${where}: not expected`);
    else differences(a[k], b[k], where, out);
  }
}
