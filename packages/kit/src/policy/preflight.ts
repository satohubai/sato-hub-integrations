/**
 * POLICY builder — the sato.policy/v1 pre-flight.
 *
 * This evaluator runs in the agent's own process. It EXPLAINS refusals before
 * anything is signed; it does not enforce them. Enforcement lives in the
 * signer (and its native policy, see ./compile/cdp.ts).
 *
 * Semantics (spec/policy.ts): strict on unknown, permissive on empty. An empty
 * allowlist means any, except that an empty allow_chains does not include a
 * chain in OPT_IN_CHAINS. A fact the action did not supply (no contract, no
 * recipient, no venue, no slippage) means the rule does not apply to this
 * action. A value the policy needs but could not be read is never treated as
 * zero: `unknown_verdict` decides, default refuse.
 *
 * A policy that did not come through parsePolicyFile can miss a field or hold
 * something else in it. That is never read as "no limit": it is refused under
 * `unknown_verdict`, whatever that setting is, and the refusal names the field.
 *
 * Venue neutrality (scope §0.3): the venue is read by exactly one rule,
 * venue_allowlist. No other rule looks at it.
 *
 * Pure: same policy + facts -> same result. Refusals are sorted by rule id.
 */
import { allowlistPermits, BASE_UNITS_RE, CHAIN_QUALIFIED_RE } from "../spec/index.js";
import type { PolicyRuleId, Refusal } from "../spec/index.js";
import type { EvaluatePreflight, PreflightFacts, PreflightResult } from "../types.js";
import { OPT_IN_CHAINS, OPT_IN_LIMIT, optInMessage } from "./chain-network.js";

const UNKNOWN = "unknown";

function str(v: unknown): string {
  if (v === undefined || v === null) return UNKNOWN;
  if (typeof v === "number" && !Number.isFinite(v)) return UNKNOWN;
  const s = String(v);
  return s.length === 0 ? UNKNOWN : s;
}

function refusal(rule: PolicyRuleId, limit: unknown, observed: unknown, message: string): Refusal {
  return { rule, limit: str(limit), observed: str(observed), message };
}

function listLimit(list: readonly string[]): string {
  return list.length === 0 ? "any" : list.join(",");
}

function isUsd(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/** What stands in a policy field, in words. The value itself only when it is a number: a text can be anything. */
function whatIs(v: unknown): string {
  if (v === undefined) return "missing";
  if (v === null || typeof v === "number") return String(v);
  if (Array.isArray(v)) return "a list";
  return typeof v === "object" ? "an object" : typeof v === "string" ? "a text" : `a ${typeof v}`;
}

/** The refusal for a policy field that is missing or malformed. `wants` finishes the sentence "the field must be ...". */
function malformed(field: string, wants: string, observed: string): Refusal {
  return refusal("unknown_verdict", `${field} must be ${wants}`, observed,
    `The policy's ${field} is ${observed}. It must be ${wants}. The policy's unknown_verdict setting does not change that.`);
}

const TOKEN_CAPS = 'an object with "<chain>:<token>" keys';

/** What is wrong with max_per_trade as a whole, or null. Only its own keys are looked up, so an object that keeps its entries elsewhere (a Map) names no cap. */
function tokenCapsFault(caps: unknown): string | null {
  if (typeof caps !== "object" || caps === null || Array.isArray(caps)) return whatIs(caps);
  const keys = Object.keys(caps);
  const proto = Object.getPrototypeOf(caps) as object | null;
  if (keys.length === 0 && proto !== null && Object.getPrototypeOf(proto) !== null) return whatIs(caps);
  // A key in another form never matches a trade, so its cap would never apply. Keys are compared without case.
  const bad = keys.find((k) => !CHAIN_QUALIFIED_RE.test(k.toLowerCase()));
  return bad === undefined ? null : bad.slice(0, 80);
}

export const evaluatePreflight: EvaluatePreflight = (policy, facts: PreflightFacts): PreflightResult => {
  const out: Refusal[] = [];
  // Each field is read once, here: the policy is the host's live object, and a field can be a getter.
  const {
    unknown_verdict, network, allow_chains, allow_tokens, allow_contracts, allow_recipients, allow_venues,
    max_usd_per_trade, max_usd_per_day, max_slippage_bps, max_per_trade, intent_ttl_s,
  } = policy;
  const refuseUnknown = unknown_verdict !== "allow";
  /** The cap, or null for none. One that is neither is refused, and is then not compared with anything. */
  const cap = (field: string, v: unknown): number | null => {
    if (v === null || isUsd(v)) return v;
    out.push(malformed(field, "null or a number of 0 or more", whatIs(v)));
    return null;
  };
  const isList = (field: string, v: unknown): v is readonly string[] => {
    if (Array.isArray(v)) return true;
    out.push(malformed(field, "a list", whatIs(v)));
    return false;
  };

  // network
  if (facts.network === "mainnet" && network !== "mainnet") {
    out.push(refusal("network_mainnet_not_enabled", network, facts.network,
      `The intent targets mainnet and the policy's network is ${network}.`));
  }

  // allowlists
  const chain = String(facts.chain).toLowerCase();
  if (isList("allow_chains", allow_chains)) {
    if (allow_chains.length === 0 && OPT_IN_CHAINS.has(chain)) {
      out.push(refusal("chain_allowlist", OPT_IN_LIMIT, facts.chain, optInMessage(chain)));
    } else if (!allowlistPermits(allow_chains, facts.chain)) {
      out.push(refusal("chain_allowlist", listLimit(allow_chains), facts.chain,
        `Chain ${facts.chain} is not in allow_chains.`));
    }
  }
  if (isList("allow_tokens", allow_tokens) && facts.token !== undefined) {
    const v = `${facts.chain}:${facts.token}`;
    if (!allowlistPermits(allow_tokens, v)) {
      out.push(refusal("token_allowlist", listLimit(allow_tokens), v, `Token ${v} is not in allow_tokens.`));
    }
  }
  if (facts.contract !== undefined && isList("allow_contracts", allow_contracts)) {
    const v = `${facts.chain}:${facts.contract}`;
    if (!allowlistPermits(allow_contracts, v)) {
      out.push(refusal("contract_allowlist", listLimit(allow_contracts), v, `Contract ${v} is not in allow_contracts.`));
    }
  }
  if (facts.recipient !== undefined && isList("allow_recipients", allow_recipients)) {
    const v = `${facts.chain}:${facts.recipient}`;
    if (!allowlistPermits(allow_recipients, v)) {
      out.push(refusal("recipient_allowlist", listLimit(allow_recipients), v, `Recipient ${v} is not in allow_recipients.`));
    }
  }
  if (facts.venue !== undefined && isList("allow_venues", allow_venues) && !allowlistPermits(allow_venues, facts.venue)) {
    out.push(refusal("venue_allowlist", listLimit(allow_venues), facts.venue, `Venue ${facts.venue} is not in allow_venues.`));
  }

  // USD caps
  const priceKnown = isUsd(facts.usd_value);
  const tradeCap = cap("max_usd_per_trade", max_usd_per_trade);
  const dayCap = cap("max_usd_per_day", max_usd_per_day);
  if (tradeCap !== null) {
    if (!priceKnown) {
      if (refuseUnknown) out.push(refusal("unknown_price", tradeCap, UNKNOWN,
        `max_usd_per_trade is ${tradeCap} and no price was available to read the trade's USD value.`));
    } else if ((facts.usd_value as number) > tradeCap) {
      out.push(refusal("max_usd_per_trade", tradeCap, facts.usd_value,
        `The trade's USD value ${facts.usd_value} is over max_usd_per_trade ${tradeCap}.`));
    }
  }
  if (dayCap !== null) {
    if (!priceKnown) {
      // one unknown_price refusal names every cap it blocks
      if (refuseUnknown && tradeCap === null) out.push(refusal("unknown_price", dayCap, UNKNOWN,
        `max_usd_per_day is ${dayCap} and no price was available to read the trade's USD value.`));
    } else if (!isUsd(facts.usd_spent_today)) {
      if (refuseUnknown) out.push(refusal("unknown_verdict", dayCap, UNKNOWN,
        `max_usd_per_day is ${dayCap} and the USD already spent today could not be read.`));
    } else {
      const total = (facts.usd_spent_today as number) + (facts.usd_value as number);
      if (total > dayCap) {
        out.push(refusal("max_usd_per_day", dayCap, total,
          `The day's USD total including this trade, ${total}, is over max_usd_per_day ${dayCap}.`));
      }
    }
  }

  // base-unit cap
  if (facts.token !== undefined) {
    const key = `${facts.chain}:${facts.token}`;
    const fault = tokenCapsFault(max_per_trade);
    if (fault !== null) out.push(malformed("max_per_trade", TOKEN_CAPS, fault));
    const name = fault === null ? Object.keys(max_per_trade).sort().find((k) => k.toLowerCase() === key.toLowerCase()) : undefined;
    if (name !== undefined) {
      const written: unknown = max_per_trade[name];
      const most = String(written);
      const amt = facts.token_amount_base_units;
      if (!BASE_UNITS_RE.test(most)) {
        out.push(malformed(`max_per_trade for ${key}`, "base units as a decimal text", whatIs(written)));
      } else if (amt === undefined || !BASE_UNITS_RE.test(amt)) {
        if (refuseUnknown) out.push(refusal("unknown_verdict", most, UNKNOWN,
          `max_per_trade for ${key} is ${most} and the trade's base-unit amount could not be read.`));
      } else if (BigInt(amt) > BigInt(most)) {
        out.push(refusal("max_per_trade", most, amt, `The trade's amount ${amt} of ${key} is over its max_per_trade ${most}.`));
      }
    }
  }

  // slippage
  const slippageCap = cap("max_slippage_bps", max_slippage_bps);
  if (slippageCap !== null && facts.slippage_bps !== undefined) {
    const s = facts.slippage_bps;
    if (typeof s !== "number" || !Number.isFinite(s)) {
      if (refuseUnknown) out.push(refusal("unknown_verdict", slippageCap, UNKNOWN,
        `max_slippage_bps is ${slippageCap} and the requested slippage could not be read.`));
    } else if (s > slippageCap) {
      out.push(refusal("max_slippage_bps", slippageCap, s,
        `The requested slippage ${s} bps is over max_slippage_bps ${slippageCap}.`));
    }
  }

  // ttl
  const ttl = facts.ttl_s;
  if (typeof intent_ttl_s !== "number" || !Number.isFinite(intent_ttl_s)) {
    out.push(malformed("intent_ttl_s", "a number of seconds", whatIs(intent_ttl_s)));
  } else if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0 || ttl > intent_ttl_s) {
    out.push(refusal("intent_ttl", intent_ttl_s, ttl,
      `The requested intent lifetime ${str(ttl)} s is not within 1..${intent_ttl_s} s.`));
  }

  // simulation (require_simulation is a constant true)
  if (facts.simulation === null || facts.simulation === undefined) {
    out.push(refusal("simulation_required", "required", "none", "No simulation result is attached to the intent."));
  } else if (facts.simulation.ok !== true) {
    out.push(refusal("simulation_failed", "ok", facts.simulation.error ?? "failed",
      `The simulation (${str(facts.simulation.method)}) did not succeed: ${facts.simulation.error ?? "no reason given"}.`));
  }

  out.sort((a, b) => (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : a.message < b.message ? -1 : a.message > b.message ? 1 : 0));
  return { ok: out.length === 0, refusals: out };
};
