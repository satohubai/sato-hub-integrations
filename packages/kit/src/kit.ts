// INTENT builder. prepare -> execute; execute takes only { intent_id }.
//
// prepare does the thinking (build, simulate, pre-flight, fee disclosure) and
// returns an opaque intent_id bound by HMAC to the exact parameters, payload
// and the facts the policy is judged on. execute takes that id and nothing
// else, so nothing can change between approval and signature.
//
// The policy here is a PRE-FLIGHT: it explains refusals before anything is
// signed. ENFORCEMENT lives in the signer (and its native policy, when it has
// one) — a kit refusal is not a substitute for a signer that enforces.
//
// The daily USD budget is RESERVED at execute: under the store's spend lock,
// execute reads the day's total, judges the kit's current policy, and consumes
// the intent. A send that reached the signer stays counted unless it is proven
// unsent. The total spans the processes sharing one store on one machine.
//
// A caller may give prepare a `request_id`: one id makes one intent, ever, and
// the same id with the same terms gives that intent and its state back.
//
// The owner's stop (`stop`, see stop.ts) is asked at prepare, just before the
// intent is consumed, just before the signer is called and before anything the
// kit itself sends. Reads and receipts never ask it.
//
// Secret: pass `secret` (or `intentSecret`), e.g. from loadOrCreateIntentSecret.
// Without one the kit uses a random per-process secret, and prepared intents
// then do not survive a restart.
//
// Chosen modules (`modules`) are held here, where an action runs: at lookup for
// read, prepare, describe and search, and again at execute for the action the
// intent names, so an intent prepared by a wider kit is refused too.
import { BASE_UNITS_RE, canonicalJson, isIntentId, isPolicyRuleId, parseExecuteRequest, receiptHashInput } from "./spec/index.js";
import type {
  FeeDisclosure,
  PolicyNetwork,
  Receipt,
  ReceiptStatus,
  Refusal,
  SimulationResult,
  UnsignedEvmTx,
  UnsignedPayload,
  UnsignedSolanaTx,
  UnsignedTypedData,
  UnsignedX402Payment,
} from "./spec/index.js";
import type {
  ActionContext,
  AnyAction,
  AnySigner,
  CreateKitOptions,
  EvaluatePreflight,
  ExecuteResult,
  IntentRecord,
  IntentStore,
  Kit,
  KitPreparedIntent,
  PrepareAction,
  PrepareBuild,
  PreflightFacts,
  PreparedRequest,
  PrepareOptions,
  ReceiptLog,
  RequestRecord,
  RequestState,
  Signer,
} from "./types.js";
import { sendSignedSolanaTx, simulateSolanaTx } from "./solana/index.js";
import { proposeToSafeTxService } from "./safe/index.js";
import { resolveSafeTxService, safeApiKeyFor } from "./safe/service.js";
import { OPT_IN_LIMIT } from "./policy/chain-network.js";
import { knownNetwork, networkName } from "./policy/fields.js";
import { evaluatePreflight } from "./policy/preflight.js";
import { bnbPayloadRefusal, chainMismatchRefusal, payloadNetwork, unknownKindReason } from "./policy/payload-network.js";
import { simulateTx } from "./actions/tx_simulate.js";
import { ActionRefusedError } from "./actions/_util.js";
import { SignerNotSentError, isProvenNotSent, withLastChecks } from "./signers/shared.js";
import type { LastChecks } from "./signers/shared.js";
import { assertNotStopped, stopState } from "./stop.js";
import { evmSigner, submitterOf, supportsText } from "./signers/family.js";
import {
  assertEvmAccount, assertReadableTransaction, assertSolanaAccount, assertTypedDataSigner,
  evmHash, lookupFields, rpcSignature, sentSignature, signedTransaction, typedDataSignature,
} from "./signers/match.js";
import { SentNotRecordedError, UncertainSendError, publicMessage, readableParts, redactText, storeMessage, withReadable } from "./send-errors.js";
import type { SendReference } from "./send-errors.js";
import { computeIntentId, newNonce, paramsDigest, randomIntentSecret, sha256Hex, verifyIntentId } from "./intent/hmac.js";
import { newCall, readSteps, sealStep, stepOf } from "./outcome/steps.js";
import type { ExecuteCall, StoppedBy } from "./outcome/steps.js";
import { outcomeOf } from "./outcome/view.js";
import type { ActionOutcome, OutcomeIntent, OutcomeParts } from "./outcome/view.js";
import { memoryIntentStore } from "./intent/store.js";
import { CHECK_FIRST, IdempotencyConflictError, checkedRequest, requestIdOf, termsDigest } from "./intent/request.js";
import { serialQueue } from "./intent/lock.js";
import { memoryReceiptLog } from "./receipts/log.js";
import { readAuthorization, tokenReads } from "./x402/chain.js";
import { MAX_WINDOW_S, newClaim, payableTerms, payerSignature, sameTerms, sendPaid, signBefore, typedData } from "./x402/pay.js";
import { hasRecord, paymentState, readPayment, releasesUsd, sealEvent } from "./x402/record.js";
import type { IntentStanding, PaidResource, PaymentEvent, PaymentState, StoredPayment } from "./x402/record.js";
import { readSide } from "./read-side.js";
import { ModuleNotEnabledError, hasGrant } from "./modules.js";
import { OutsideActionError, outsideErrorDetails } from "./outside/errors.js";
import { KIT_USER_AGENT } from "./version.js";

/** simulateTx(unsigned, ctx) as exported by actions/tx_simulate.ts. */
export type SimulateTx = (unsigned: UnsignedEvmTx, ctx: ActionContext) => Promise<SimulationResult>;

/** simulateSolanaTx(unsigned, ctx) as exported by solana/index.ts. Injectable like SimulateTx. */
export type SimulateSolanaTx = (unsigned: UnsignedSolanaTx, ctx: ActionContext) => Promise<SimulationResult>;

/**
 * Why a typed_data intent carries no simulation. Stated in the intent's
 * summary instead of a faked simulation result.
 */
export const TYPED_DATA_NO_SIMULATION_REASON =
  "Not simulated: signing typed data has no on-chain effect until the Safe's owners execute the transaction.";

/**
 * CreateKitOptions plus the names the build scope uses. `secret` is optional
 * here (random per process when absent); `intentSecret`, `intentStore` and
 * `receiptLog` are aliases for `secret`, `intents` and `receipts`.
 * `simulate` / `evaluate` are injection seams for tests and alternative engines.
 */
export type KitOptions = Omit<CreateKitOptions, "secret"> & {
  secret?: Uint8Array;
  intentSecret?: Uint8Array;
  intentStore?: IntentStore;
  receiptLog?: ReceiptLog;
  simulate?: SimulateTx;
  /** Injection seam for solana_tx simulation (default: simulateTransaction on `solanaRpc`). */
  simulateSolana?: SimulateSolanaTx;
  evaluate?: EvaluatePreflight;
};

function isPrepareAction(a: AnyAction): a is PrepareAction {
  return typeof (a as PrepareAction).build === "function";
}

/** The rules that only make sense for an EVM transaction (an x402 payment has nothing to simulate). */
const EVM_ONLY_RULES: ReadonlySet<Refusal["rule"]> = new Set(["simulation_required", "simulation_failed"]);

/** Stands in a request's terms for the network of a policy that names none. */
const NO_NETWORK = "unknown";

function refusal(rule: Refusal["rule"], limit: string, observed: string, message: string): Refusal {
  return { rule, limit, observed, message };
}

/**
 * One entry of the evaluator's list, read once into a plain copy of its four
 * fields. An entry that names no rule still counts as a refusal. The doors hand
 * a refusal to the model as it is, so its texts are cleaned like an error's, and
 * any other field, which nothing here cleans, is left out. The rule stays as
 * given: the kit and its readers go by it. A plain amount stays too: a long one
 * would pass for hex.
 */
function readRefusal(entry: unknown): Refusal {
  const [rule, limit, observed, message] = partsOf(entry, "rule", "limit", "observed", "message");
  if (typeof entry !== "object" || typeof rule !== "string") {
    return refusal("unknown_verdict", "allowed", "a refusal that names no rule",
      "The policy check listed a refusal that names no rule. The policy's unknown_verdict setting does not change that.");
  }
  const [most, seen] = [textOf(limit), textOf(observed)];
  const amounts = [most, seen].filter((v) => BASE_UNITS_RE.test(v));
  const clean = (v: string) => redactText(v, amounts);
  return refusal(rule as Refusal["rule"], clean(most), clean(seen), clean(textOf(message)));
}

/** A value that can be a promise, and is not awaited. Left alone, one that rejects ends the process, and Node prints its raw error. */
function leaveUnawaited(v: unknown): void {
  try {
    Promise.resolve(v).catch(() => {});
  } catch { /* it cannot even be looked at, so it is no promise that rejects */ }
}

/** The named fields of something a host's own function gave, each read once. One that throws when it is read counts as not given. */
function partsOf(given: unknown, ...names: string[]): unknown[] {
  const parts = names.map((name) => {
    try {
      return (given as Record<string, unknown> | null | undefined)?.[name];
    } catch {
      return undefined;
    }
  });
  parts.forEach(leaveUnawaited);
  return parts;
}

/** Such a value as a text. */
function textOf(v: unknown): string {
  if (v === undefined || v === null) return "not given";
  try {
    return String(v);
  } catch {
    return "a value that cannot be written as a text";
  }
}

/**
 * A simulator's result, read once into a plain copy of its six fields, or null
 * when it gave none. The intent, its receipt and the model get this copy. The
 * simulator can be the host's own and quote its RPC, so every text in it is
 * cleaned like an error's, and any other field is left out. A plain number (a
 * block, a gas amount) stays as it is. Only `ok: true` is a success.
 */
function readSimulation(given: unknown): SimulationResult | null {
  if (typeof given !== "object" || given === null) return null;
  const [ok, method, block, gas_estimate, error, as_of] = partsOf(given, "ok", "method", "block", "gas_estimate", "error", "as_of");
  const text = (v: unknown) => {
    if (v instanceof Error) return publicMessage(v);
    const t = textOf(v);
    return BASE_UNITS_RE.test(t) ? t : redactText(t);
  };
  const orNull = (v: unknown) => (v === undefined || v === null ? null : text(v));
  return { ok: ok === true, method: text(method), block: orNull(block), gas_estimate: orNull(gas_estimate), error: orNull(error), as_of: text(as_of) };
}

export function createKit(opts: KitOptions): Kit {
  const secret = opts.secret ?? opts.intentSecret ?? randomIntentSecret();
  const store = opts.intents ?? opts.intentStore ?? memoryIntentStore();
  const receipts = opts.receipts ?? opts.receiptLog ?? memoryReceiptLog();
  const clock = opts.clock ?? (() => Date.now());
  const evaluate = opts.evaluate ?? evaluatePreflight;
  const policy = opts.policy;
  const policyDigest = paramsDigest(policy);
  const { gate, lookup, read, describe, search } = readSide(opts.actions ?? [], opts.modules, opts.outside);
  // Where the chosen modules can prepare nothing, no action is handed the signer.
  const shown = gate && !hasGrant(gate.modules) ? undefined : opts.signer;

  const ctx: ActionContext = {
    fetch: opts.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args)),
    clock,
    rpc: opts.rpc,
    solanaRpc: opts.solanaRpc,
    signer: evmSigner(shown) ?? undefined,
    configuredSigner: shown,
    policy,
    userAgent: opts.userAgent ?? KIT_USER_AGENT,
    fixtures: opts.fixtures,
    safeTxService: resolveSafeTxService(opts.safeTxService),
  };

  const iso = (ms: number) => new Date(ms).toISOString();

  /** Intents this kit has consumed whose outcome is not known yet, with the USD each one holds (null = unknown). */
  const inFlight = new Map<string, number | null>();
  /** Sends whose outcome receipt could not be written: counted here on the UTC day they came back. */
  const unrecorded = new Map<string, { usd: number | null; day: string }>();

  const ownQueue = serialQueue();
  /**
   * Runs `fn` under the store's spend lock (shared by every kit on the store),
   * else this kit's own queue. `fn` ends before anything reaches the signer, so
   * an error from the lock itself means nothing was signed, and says so.
   */
  async function spendLock<T>(fn: () => Promise<T>): Promise<T> {
    let own: { error: unknown } | null = null;
    const run = async () => {
      try {
        return await fn();
      } catch (error) {
        own = { error };
        throw error;
      }
    };
    try {
      return await (store.withLock ? store.withLock(run) : ownQueue(run));
    } catch (e) {
      if (own) throw (own as { error: unknown }).error;
      throw new Error(`could not take the spend lock (${storeMessage(e)}). This call signed nothing.`, { cause: e });
    }
  }

  function chainOf(r: IntentRecord): string {
    return r.unsigned.kind === "x402_payment" ? r.unsigned.network : r.unsigned.chain;
  }

  function writeReceipt(
    r: IntentRecord,
    status: ReceiptStatus,
    tx_hash: string | null,
    approval: "human" | "policy" | "none",
    extra: { safe_tx_hash?: string; signature?: string; typed_data_signature?: string } = {},
  ): Promise<Receipt> {
    const i = r.intent;
    return receipts.append({
      ...extra,
      intent_id: i.intent_id,
      action: i.action,
      chain: chainOf(r),
      params_digest: r.params_digest,
      policy: i.policy,
      simulation: i.simulation,
      fee_disclosure: i.fee_disclosure,
      tx_hash,
      status,
      created_at: iso(clock()),
      mandate: { kind: "intent", intent_id: i.intent_id, action: i.action, policy_digest: policyDigest, expires_at: i.expires_at, approval },
    });
  }

  /**
   * USD executed in the current UTC day, from the receipt log. The frozen
   * sato.receipt/v1 has no USD field, so each intent's usd_value is kept as a
   * SIDECAR in the intent store (bound into params_digest at prepare) and read
   * back here by intent_id. An executed receipt today whose USD value is not
   * known makes the total unknown (null) — never a guessed zero.
   *
   * A `failed` receipt COUNTS: it is written only after the payload reached the
   * signer and the signer threw without proving nothing was sent, so the send
   * may have gone out (state uncertain). A send the kit or the signer proved
   * never went out is recorded `refused` and does not count.
   *
   * A send is STICKY: once an intent has an `executed` or `failed` receipt, no
   * other receipt for that intent (expired, refused, prepared), before or after
   * it, takes it out of its day.
   *
   * A RESERVED intent counts too: one execute has consumed (the reservation,
   * made under the spend lock) but whose outcome receipt is not written yet. It
   * is at the signer now, or its process stopped there, so its state is
   * uncertain. An intent THIS kit has at the signer counts on every day until
   * it comes back. One consumed by another process, or by one that stopped, is
   * known only from the store, and counts from its `prepared` day to its expiry
   * day. An `expired` receipt does not release it, unless the intent has a
   * request_id: that receipt is then written only by the one that consumed the
   * intent to retire it unsent (see retire).
   *
   * An x402 payment with a record of its own counts by that record: only
   * releasesUsd (x402/record.ts) lets it out. A `refused` or `expired` receipt
   * or a lost "taken" mark does not.
   *
   * The sidecar is read only when the stored record still matches the receipt's
   * params_digest, and only a finite USD value >= 0 is used; anything else makes
   * the total null. The receipt chain itself is not verified here.
   *
   * A send can come back WHILE this reads: outcome receipts are written outside
   * the spend lock. So what is at the signer is copied BEFORE the log is read. A
   * send this kit made is then in that copy, or its outcome was settled before
   * the read began and the read (or `unrecorded`) has it. One in the copy counts
   * even if it comes back proven not sent meanwhile: too much for one call,
   * never too little.
   */
  async function usdSpentToday(): Promise<number | null> {
    // An id leaves inFlight only after its outcome receipt is written or it is in `unrecorded`, which only grows.
    const known = new Map(inFlight);
    const log = await receipts.read();
    // The day once the receipts are in: one written after midnight during the read is on the new day.
    const day = iso(clock()).slice(0, 10);
    const dayOf = (at: string) => at.slice(0, 10);
    const byIntent = new Map<string, Receipt[]>();
    for (const r of log) {
      const seen = byIntent.get(r.intent_id);
      if (seen) seen.push(r);
      else byIntent.set(r.intent_id, [r]);
    }
    let total = 0;
    // What this kit knows first-hand, each id once: at the signer before or after the read, or sent today
    // without a receipt. Copies, so an id that moves during the awaits below is still judged one way.
    for (const [id, usd] of inFlight) known.set(id, usd);
    const lost = new Map(unrecorded);
    for (const [id, s] of lost) if (s.day === day) known.set(id, s.usd);
    for (const usd of known.values()) {
      if (usd === null) return null;
      total += usd;
    }
    for (const [id, rs] of byIntent) {
      if (known.has(id) || lost.has(id)) continue; // counted above, or on its own day
      const sends = rs.filter((r) => isSend(r));
      let counted: Receipt | undefined;
      let onRecord = false; // an x402 payment has a record of its own
      if (sends.length > 0) {
        counted = sends.find((r) => dayOf(r.created_at) === day);
      } else {
        const first = rs[0]!;
        const inWindow = dayOf(first.created_at) <= day && dayOf(first.mandate.expires_at) >= day;
        if (!inWindow) continue;
        const refused = rs.some((r) => r.status === "refused");
        // The record of an x402 payment comes before the receipts and the "taken" mark: it is kept apart, and says more.
        const kept = await paymentOnRecord(id);
        onRecord = kept !== null;
        if (kept !== null) {
          if (kept !== "unreadable" && releasesUsd(kept, refused)) continue;
          counted = first;
        } else if (!refused && store.consumed && (await store.consumed(id))) {
          counted = first; // only prepared and expired receipts: an execute consumed it without recording an outcome
        }
      }
      if (!counted) continue;
      const rec = await store.get(id);
      if (!rec || rec.params === undefined || paramsDigest(rec.params) !== counted.params_digest) return null;
      // An intent with a request_id that has an `expired` receipt was consumed by whoever wrote it, to retire it unsent.
      if (!isSend(counted) && !onRecord && (rec.params as BoundIntent).request && rs.some((r) => r.status === "expired")) continue;
      if (isSend(counted) && rec.unsigned.kind === "x402_payment" && (await ranOutUnused(id))) continue;
      const usd = boundUsd(rec);
      if (usd === null) return null;
      total += usd;
    }
    return total;
  }

  /**
   * Whether the record holds the kit's own proof that this x402 payment can never
   * settle: unused on a finalized block later than its end. The only thing that
   * takes a signed payment out of the total. A record that cannot be read proves
   * nothing, so the payment stays counted.
   */
  async function ranOutUnused(id: string): Promise<boolean> {
    try {
      return (await storedPayment(id)).unused !== null;
    } catch {
      return false;
    }
  }

  /** The payment record of an intent; null when it has none. One that cannot be read says nothing, so it counts unless the intent can be read and is no x402 payment. */
  async function paymentOnRecord(id: string): Promise<StoredPayment | "unreadable" | null> {
    try {
      const p = await storedPayment(id);
      return hasRecord(p) ? p : null;
    } catch {
      const record = await store.get(id).catch(() => null);
      const kind = record?.unsigned?.kind;
      return kind === undefined || kind === "x402_payment" ? "unreadable" : null;
    }
  }

  /**
   * The pre-flight verdict for one payload: the evaluator, then the kit's
   * constant rules. Used at prepare and again at execute against the CURRENT
   * policy, the bound facts and simulation, and the total read under the lock.
   */
  function judge(
    unsigned: UnsignedPayload,
    facts: BoundFacts,
    simulation: SimulationResult | null,
    simError: string | null,
    usd_spent_today: number | null,
    ttl_s: number,
  ): { ok: boolean; refusals: Refusal[] } {
    // evm_tx and solana_tx move funds when sent, so both must simulate and succeed.
    const mustSimulate = unsigned.kind === "evm_tx" || unsigned.kind === "solana_tx";
    // A copy: the evaluator can be the caller's own, and the rules below read the facts and the simulation again.
    const answer = evaluate(policy, structuredClone({ ...facts, usd_spent_today, simulation, ttl_s }));
    // The answer is read once, here: one that reads differently a second time must not get past the checks below.
    const { ok, refusals: given } = (answer ?? {}) as Partial<ReturnType<EvaluatePreflight>>;
    // The spread makes a gap in the list an entry too; a filter would skip it.
    const entries: unknown[] | null = Array.isArray(given) ? [...given] : null;
    for (const part of [answer, ok, given, ...(entries ?? [])]) leaveUnawaited(part);
    // Not a list of refusals (a promise, a Set): no verdict to act on, and a copy of it could come out empty.
    if (!entries) throw new TypeError("the policy check (`evaluate`) did not return { ok, refusals } with an array of refusals, and it cannot be async. Without that, nothing is allowed");
    const listed = entries.map(readRefusal);
    // Decided before the filter below: a refusal by those rules alone does have a reason.
    const noReason = ok !== true && listed.length === 0;
    // simulation_required applies to EVM transactions; an x402 payment is a signed
    // authorization with no transaction to simulate, so those rules do not apply.
    // typed_data likewise has no on-chain effect until the Safe's owners execute.
    const refusals = mustSimulate
      ? listed
      : listed.filter((x) => !EVM_ONLY_RULES.has(x.rule));
    if (noReason) {
      refusals.push(refusal("unknown_verdict", "allowed", "refused without a reason",
        "The policy check refused this and gave no reason. The policy's unknown_verdict setting does not change that."));
    }
    // require_simulation is constant: an EVM or Solana tx never leaves prepare
    // unsimulated, whatever the evaluator returned.
    if (mustSimulate) {
      if (!simulation && !refusals.some((r) => r.rule === "simulation_required")) {
        refusals.push(refusal("simulation_required", "simulated", "not simulated", `The transaction was not simulated${simError ? `: ${simError}` : ""}.`));
      } else if (simulation && !simulation.ok && !refusals.some((r) => r.rule === "simulation_failed")) {
        const why = redactText(simulation.error ?? "unknown"); // clean since readSimulation, but an older kit stored it as it came
        refusals.push(refusal("simulation_failed", "ok", why, `Simulation failed: ${why}.`));
      }
    }
    // BNB Chain is constant too, and read from the payload: the evaluator only sees the chain the action
    // reports. Not listed twice when the evaluator refused bnb itself, however the action spelled it.
    const bnb = bnbPayloadRefusal(policy, facts.chain, unsigned);
    if (bnb && !refusals.some((r) => r.rule === "chain_allowlist" && (r.observed.toLowerCase() === "bnb" || r.limit === OPT_IN_LIMIT))) refusals.push(readRefusal(bnb));
    // Constant for every other chain as well: the limits above were read under the chain the action reports.
    const mismatch = bnb ? null : chainMismatchRefusal(facts.chain, unsigned);
    if (mismatch) refusals.push(readRefusal(mismatch));
    return { ok: refusals.length === 0, refusals };
  }

  function refusalList(refusals: readonly Refusal[]): string {
    return refusals.map((x) => `${x.rule} (limit ${x.limit}, observed ${x.observed})`).join("; ");
  }

  /**
   * signTypedData, then the Safe Transaction Service POST when `submit` is set.
   * With a submit block: returns the safeTxHash. Without one: returns the
   * signature itself, so it lands on the receipt instead of being lost.
   * `go` marks the stage: `toSigner` just before the payload reaches the signer
   * (after the last checks), `returned` once the signer call has returned. What it
   * returned is checked after that mark, so a bad return is an uncertain send. The
   * signer gets its own copy of the payload, here and in every other call, made
   * before `toSigner`: `u` stays what the kit asked for, whatever the signer does
   * to its copy.
   */
  async function executeTypedData(
    u: UnsignedTypedData,
    signer: Signer,
    go: Dispatch,
  ): Promise<{ safe_tx_hash: string } | { typed_data_signature: string }> {
    await assertTypedDataSigner(signer, u);
    const theirs = structuredClone({ domain: u.domain, types: u.types, primaryType: u.primaryType, message: u.message });
    await go.toSigner(theirs);
    const returned: unknown = await signer.signTypedData(theirs);
    go.returned();
    const signature = await typedDataSignature(signer, u, returned);
    if (!u.submit) return { typed_data_signature: signature };
    await go.beforeSending();
    const safe_tx_hash = await proposeToSafeTxService(u, signature, {
      fetch: ctx.fetch, userAgent: ctx.userAgent, apiKey: safeApiKeyFor(ctx.safeTxService, u.submit.url),
    });
    return { safe_tx_hash };
  }

  /**
   * How a Solana transaction would go out: the signer sends it, or the signer
   * signs and the kit sends through its solanaRpc. null = neither. A signer that
   * states its signed transactions are for someone else to submit is not used to send.
   */
  function solanaRoute(signer: AnySigner): "send" | "sign" | null {
    if (submitterOf(signer, "solana", "send_transaction") !== null) return "send";
    const by = submitterOf(signer, "solana", "sign_transaction");
    return by !== null && by !== "elsewhere" && ctx.solanaRpc ? "sign" : null;
  }

  /** Sends by solanaRoute, after the account check. The kit sends only the message it asked to be signed. */
  async function executeSolana(id: string, u: UnsignedSolanaTx, signer: AnySigner, go: Dispatch): Promise<string> {
    const accountStated = await assertSolanaAccount(signer, u, id);
    const theirs = structuredClone(u);
    if (solanaRoute(signer) === "send") {
      await go.toSigner(theirs);
      const returned: unknown = await signer.sendSolanaTransaction!(theirs);
      go.returned();
      return sentSignature(accountStated, u, returned);
    }
    assertReadableTransaction(u, id);
    const rpc = ctx.solanaRpc!(u.chain); // before signing: a missing RPC then provably sent nothing
    await go.toSigner(theirs);
    const returned: unknown = await signer.signSolanaTransaction!(theirs);
    go.returned();
    const signed = signedTransaction(u, returned);
    await go.beforeSending();
    return rpcSignature(await sendSignedSolanaTx(rpc, signed), signed);
  }

  return {
    receipts,
    ...(gate ? { modules: gate.modules } : {}),
    ...(opts.outside ? { outside: opts.outside } : {}),
    ...(opts.stop !== undefined ? { stopState: () => stopState(opts.stop!) } : {}),

    read: (id, input) => read(id, input, ctx),

    async prepare(id: string, input: unknown, prepareOpts?: PrepareOptions): Promise<PreparedRequest> {
      const a = lookup(id);
      if (!isPrepareAction(a)) throw new Error(`action "${id}" has no prepare step; use read`);
      const holdTerms = (terms: unknown) => { const r = gate?.termsRefusal(id, terms); if (r) throw r; };
      holdTerms(input); // before any request, and before a replay
      const request_id = requestIdOf(prepareOpts);
      let request: BoundIntent["request"];
      let digestUnder: (policy_network: string) => string = () => "";
      if (request_id !== null) {
        assertKeepsRequests();
        const policy_network = knownNetwork(policy.network) ?? NO_NETWORK;
        const terms_digest = termsDigest({ action: id, policy_network, input }); // refuses what is not plain JSON
        const asked = structuredClone(input); // then build a copy, whatever the caller does to theirs meanwhile
        input = asked;
        digestUnder = (policy_network) => termsDigest({ action: id, policy_network, input: asked });
        request = { id: request_id, policy_network, terms_digest };
        // Before the build: a replay needs no quote and no RPC.
        const earlier = await requestRecord(request_id);
        if (earlier) return await replay(earlier, request, digestUnder);
      }
      const notStopped = () => assertNotStopped(opts.stop, (why) => `action "${id}" was not prepared: ${why}. Nothing was stored or signed.`);
      await notStopped();
      let built;
      try {
        built = await a.build(input, ctx);
      } catch (e) {
        // A build that found nothing it may build names its rules; keep them on the error. They can quote what a seller wrote.
        if (e instanceof ActionRefusedError) {
          const refusals = e.refusals.map(readRefusal);
          throw Object.assign(new Error(`action "${id}" refused before an intent was built: ${refusalList(refusals)}`), { refusals });
        }
        throw e;
      }
      holdTerms(built?.params); // what was built, with its defaults filled in
      // The kit's own copy: what is simulated, judged, bound and stored is one payload, whatever the action does to its object.
      let unsigned: UnsignedPayload | undefined;
      let unknownKind: string | null;
      try {
        unsigned = structuredClone(built?.unsigned);
        unknownKind = unknownKindReason(unsigned);
      } catch {
        unknownKind = unknownKindReason(built?.unsigned) ?? "its payload holds a value that is not plain data, so the kit cannot make its own copy of it";
      }
      if (unknownKind || !unsigned) throw new Error(`action "${id}" was refused at prepare: ${unknownKind}. Nothing was stored or signed`);

      // Simulate FIRST, then the pre-flight sees the result.
      let simulation: SimulationResult | null = null;
      let simError: string | null = null;
      const kind = unsigned.kind;
      if (unsigned.kind === "solana_tx") {
        try {
          simulation = readSimulation(await (opts.simulateSolana ?? simulateSolanaTx)(structuredClone(unsigned), ctx));
        } catch (e) {
          simError = publicMessage(e); // it goes into the refusal and the receipt, and can quote an RPC URL
        }
      } else if (unsigned.kind === "evm_tx") {
        const simulate: SimulateTx | undefined = opts.simulate ?? simulateTx;
        if (simulate) {
          try {
            simulation = readSimulation(await simulate(structuredClone(unsigned), ctx));
          } catch (e) {
            simError = publicMessage(e);
          }
        } else {
          simError = "no simulator available";
        }
      }

      const ttl_s = policy.intent_ttl_s;
      const facts = bindableFacts(built.facts);
      const verdict = judge(unsigned, facts, simulation, simError, await usdSpentToday(), ttl_s);
      // Without an end there is no intent to store the refusal in: a policy whose intent_ttl_s is missing.
      if (!verdict.ok && !Number.isFinite(ttl_s * 1000)) {
        throw Object.assign(new Error(`action "${id}" was refused at prepare: ${refusalList(verdict.refusals)}. Nothing was stored or signed`), { refusals: verdict.refusals });
      }
      const summary = kind === "typed_data" && !built.summary.includes(TYPED_DATA_NO_SIMULATION_REASON)
        ? `${built.summary} ${TYPED_DATA_NO_SIMULATION_REASON}`
        : built.summary;

      // Bind EVERYTHING execute relies on into params_digest, which the intent
      // id's HMAC covers: the params, the payload the signer gets, the facts and
      // simulation execute re-judges against the current policy, the TTL, and
      // what prepare showed (summary, verdict, fee disclosure). usd_value is the
      // receipt sidecar read by usdSpentToday(). Expiry comes from `expires_at`,
      // which the HMAC covers directly.
      const network = knownNetwork(policy.network); // left out when the policy names none: a door gives it to the model
      const bound: BoundIntent = {
        binding: INTENT_BINDING_VERSION,
        params: built.params,
        unsigned,
        usd_value: facts.usd_value,
        facts,
        simulation,
        ttl_s,
        summary,
        verdict,
        fee_disclosure: built.fee_disclosure,
        ...(network ? { policy_network: network } : {}),
        ...(request ? { request } : {}),
      };
      const params_digest = paramsDigest(bound);
      const expires_at_ms = clock() + ttl_s * 1000;
      const expires_at = iso(expires_at_ms);
      const nonce = newNonce();
      const intent_id = computeIntentId(secret, { action: id, params_digest, expires_at, nonce });

      const intent: KitPreparedIntent = {
        intent_id,
        action: id,
        expires_at,
        summary,
        policy: { ok: verdict.ok, refusals: [...verdict.refusals] },
        simulation,
        fee_disclosure: built.fee_disclosure,
        unsigned,
        ...(network ? { policy_network: network } : {}),
      };
      // expires_at_ms stays in the record for stores and readers built on 0.1.x; execute does not read it.
      const record: IntentRecord = { intent, params: bound, params_digest, unsigned, nonce, expires_at_ms };
      const status = verdict.ok ? "prepared" : "refused";
      await notStopped(); // again: the build and the simulation can take a while
      if (!request) {
        await store.put(record);
        await writeReceipt(record, status, null, "none");
        return intent;
      }
      // The claim comes LAST: a stop before it leaves an intent nobody was given
      // and that execute refuses, and the request_id can be tried again. Claimed
      // first, a stop would leave a request_id that points at nothing. Under the
      // lock, so two calls at one moment make one intent, not one and a leftover.
      const claim: RequestRecord = { request_id: request.id, intent_id, terms_digest: request.terms_digest };
      const { held, receipt } = await spendLock(async () => {
        const earlier = await requestRecord(claim.request_id);
        if (earlier) return { held: earlier, receipt: null };
        await notStopped(); // again: another process can hold the lock for a while
        await store.put(record);
        const receipt = await writeReceipt(record, status, null, "none");
        return { held: checkedRequest(claim.request_id, await store.claimRequest!(claim)), receipt };
      });
      if (held?.intent_id !== intent_id) return await replay(held, request, digestUnder);
      return { ...intent, request: { request_id: claim.request_id, replayed: false, state: status, receipt, durable: store.durable !== false } };
    },

    execute: (req) => withStep(async (call) => {
      const parsed = parseExecuteRequest(req);
      if (!parsed.ok) throw new Error(parsed.error);
      const id = parsed.request.intent_id;

      // A copy: a store can hand out its own live record, and what is checked below must be what is signed.
      const record = structuredClone(await store.get(id));
      if (!record) throw new Error(`unknown intent_id ${id}`);
      // Read before the MAC is checked, so it only ever picks the more careful wording.
      // A record too damaged to say counts as one made for a request_id.
      const stored = record.params as Partial<BoundIntent> | null | undefined;
      const forRequest = typeof stored !== "object" || stored === null || stored.request !== undefined;
      const integrityError = () => unusableError(id, `intent ${id} failed its integrity check (HMAC mismatch)`, forRequest);

      // Re-verify the MAC over what is stored. The HMAC covers action,
      // params_digest, expires_at and nonce; params_digest covers the bound
      // object, so a changed param, payload, fact, simulation or verdict fails here.
      if (!macHolds(record, id)) throw await integrityError();
      const bound = record.params as Partial<BoundIntent> | null;
      if (typeof bound !== "object" || bound === null || bound.binding !== INTENT_BINDING_VERSION) {
        throw await unusableError(
          id,
          `intent ${id} was prepared by an older kit (0.1.x) that does not bind the facts execute re-checks against the current policy`,
          forRequest,
        );
      }
      const b = bound as BoundIntent;
      // Every copy execute or a receipt reads must equal the bound one. An edit to
      // an unbound copy (say intent.policy.ok) is refused, never used.
      if (!matchesBinding(record, b)) throw await integrityError();

      // Expiry comes from the HMAC-bound expires_at, never the unbound expires_at_ms.
      const expiresMs = Date.parse(record.intent.expires_at);
      if (!Number.isFinite(expiresMs)) throw await integrityError();

      // RESERVE, atomically. Everything that decides whether this intent may
      // still run happens in ONE section under the spend lock, in this order:
      //   1. already taken (at the signer, or consumed before): say so, write nothing;
      //   2. made for a request_id: refused, writing nothing, when that id's record does not name it (first,
      //      because the refusals below offer a new request_id), or when a receipt says it was taken out of
      //      use unsent. Its "used" mark can be gone where a directory cannot be synced; the receipt is not;
      //   3. expired, or recorded as expired before: write the `expired` receipt if there is none;
      //   4. an action outside this kit's modules, or one its catalog of outside actions describes (the
      //      intent stays unused, and nothing is written), then
      //      what prepare refused, or this signer or store cannot do;
      //   5. the CURRENT policy against the bound facts and the day's total
      //      (reserved and uncertain sends included), and against the network the
      //      payload itself is for;
      //   6. the owner's stop: refused, writing nothing, and the intent stays unused. Last, so an intent that
      //      cannot run anyway gives its own reason. Then consume the intent.
      // The stop and the expiry are asked once more just before the signer (see dispatchReserved).
      // The consumed intent is the reservation: it counts until its outcome
      // receipt says otherwise.
      let reserved = false;
      const { once, signer } = await spendLock(async (): Promise<{ once: IntentRecord; signer: AnySigner }> => {
        // Executed, uncertain, declined, or still at the signer: the receipt (when there is one) says which.
        const alreadyUsed = () => new Error(`intent ${id} was already used; see its receipt${b.unsigned.kind === "x402_payment" ? ", and look the payment up by this intent_id. It is never signed again" : ""}`);
        const atSigner = inFlight.has(id); // before the read: it can come back during it
        const past = (await receipts.read()).filter((r) => r.intent_id === id);
        const expired = past.some((r) => r.status === "expired");
        const retired = expired && b.request !== undefined; // consumed by the one that wrote that receipt (see retire)
        if (atSigner || unrecorded.has(id) || past.some((r) => isSend(r)) || (!retired && store.consumed && (await store.consumed(id)))) throw alreadyUsed();
        if (b.request) {
          await assertRequestOwns(b.request, id);
          // The refusal prepare recorded is not this one: assertExecutable names its rules.
          if (b.verdict.ok && past.some((r) => r.status === "refused")) {
            throw new Error(`intent ${id} was taken out of use and its receipt says refused: nothing was sent, and it cannot run; prepare a new intent under a new request_id`);
          }
        }
        // Recorded as expired once is expired for good, also when the clock has moved back since.
        if (expired || clock() >= expiresMs) {
          if (!expired) {
            // A store without consumed() cannot say whether an execute took this intent and stopped, so ask it to
            // consume: null means it did. (An expired intent can never run, so consuming it here costs nothing.)
            if (b.request) {
              if (!(await retire(record, "expired"))) throw alreadyUsed();
            } else {
              if (!store.consumed && !(await store.consume(id))) throw alreadyUsed();
              await writeReceipt(record, "expired", null, "none");
            }
          }
          throw new Error(`intent ${id} expired at ${record.intent.expires_at}; prepare a new intent${b.request ? " under a new request_id" : ""}`);
        }
        // `call` is only for the record of this execute (see src/outcome/steps.ts). It decides nothing.
        call.id = id;
        const outside = notThisKits(record.intent.action, b.params); // both are bound by the HMAC
        if (outside) throw outside; // not this kit's intent to write about
        call.stopped_by = b.verdict.ok ? "setup" : null; // what prepare refused is on record already
        const signer = assertExecutable(record, b);
        call.stopped_by = null;
        const now = judge(b.unsigned, b.facts, b.simulation, null, await usdSpentToday(), b.ttl_s);
        call.stopped_by = "policy";
        call.policy = "refused";
        if (!now.ok) {
          throw Object.assign(new Error(`intent ${id} was refused by the current policy at execute: ${refusalList(now.refusals)}`), {
            refusals: [...now.refusals],
          });
        }
        // The network of the payload itself, not of the bound facts: an intent prepared before the facts
        // named the chain's network is caught here. Skipped for a signer that declares testOnly, because a
        // fork intent carries a mainnet chain name; the kit cannot check that declaration. A constant of
        // the kit, whatever `evaluate` returned. Never skipped for an x402 payment: it goes to the real
        // seller, whatever chain the signer is on.
        if (signer.testOnly !== true || b.unsigned.kind === "x402_payment") assertPolicyNetwork(id, b);
        call.policy = "allowed";
        call.stopped_by = "stop";
        await assertNotStopped(opts.stop, (why) => `intent ${id} was not signed: ${why}. Nothing was signed or sent, and the intent is still unused.`);
        call.stopped_by = null;
        const once = await store.consume(id);
        if (!once) throw alreadyUsed();
        inFlight.set(id, boundUsd(record));
        reserved = true;
        call.taken = true;
        return { once, signer };
      }).catch((e: unknown) => {
        // A lock that fails on release: this call sends nothing, so it is not at the signer.
        if (reserved) {
          inFlight.delete(id);
          call.result = "not_sent";
          call.stopped_by = "check";
        }
        throw e;
      });
      try {
        return await dispatchReserved(record, once, signer, call);
      } finally {
        inFlight.delete(id);
      }
    }),

    payment: (intent_id, paymentOpts) => lookAtPayment(intent_id, paymentOpts?.ask_again ?? false),

    outcome: (intent_id) => lookAtOutcome(intent_id),

    describe,
    search,
  };

  /** The refusal of a payload for a mainnet when the policy network is not mainnet, or null. */
  function policyNetworkRefusal(b: BoundIntent): Refusal | null {
    const { network } = policy; // read once: it can be a getter
    if (network === "mainnet" || payloadNetwork(b.unsigned) !== "mainnet") return null;
    const named = networkName(network);
    return readRefusal(refusal("network_mainnet_not_enabled", named, "mainnet",
      `The payload is for a mainnet, or does not name a test chain, and the policy network is ${named}.`));
  }

  /** Refuses such a payload at execute, before anything is signed. */
  function assertPolicyNetwork(id: string, b: BoundIntent): void {
    const barred = policyNetworkRefusal(b);
    if (!barred) return;
    const refusals = [{ ...barred, message: `${barred.message} Nothing was signed.` }];
    throw Object.assign(new Error(`intent ${id} was refused by the current policy at execute: ${refusalList(refusals)}`), { refusals });
  }

  /** The stored record of an x402 payment, with every line checked. Throws when it cannot be read. */
  async function storedPayment(id: string): Promise<StoredPayment> {
    return readPayment(secret, id, (await store.getPayment?.(id)) ?? null);
  }

  /**
   * What is known of a verified x402 intent's payment, from what is stored.
   * `over`: asked by the execute that pays it, once it sends nothing more.
   */
  async function paymentFacts(record: IntentRecord, p?: StoredPayment, note?: string, over = false, resource?: PaidResource | null): Promise<PaymentState> {
    const id = record.intent.intent_id;
    const { request } = record.params as BoundIntent;
    // "Taken" is read first: an execute that takes the intent during these reads then shows in the later ones.
    const paying = inFlight.has(id); // read before the awaits: one that comes back during them may not be in `p`
    const taken = paying || (store.consumed ? await store.consumed(id) : false);
    const stored = p ?? (await storedPayment(id));
    const past = (await receipts.read()).filter((r) => r.intent_id === id);
    const send = past.some((r) => isSend(r)) || unrecorded.has(id);
    const at = {
      consumed: taken || send,
      refused: !send && past.some((r) => r.status === "refused"),
      // Without a request_id, an `expired` receipt does not say that nobody took it (see usdSpentToday).
      expired: !send && (request !== undefined || !taken) && past.some((r) => r.status === "expired"),
      in_flight: !over && (paying || inFlight.has(id)),
    };
    return stateOf(record, stored, at, note, resource);
  }

  function stateOf(record: IntentRecord, p: StoredPayment, at: IntentStanding, note?: string, resource?: PaidResource | null): PaymentState {
    const id = record.intent.intent_id;
    const terms = (record.params as BoundIntent).params as { url?: unknown; payer?: unknown };
    const u = record.unsigned as UnsignedX402Payment;
    const state = paymentState(
      {
        intent_id: id, network: u.network, asset: u.asset, amount: u.amount, pay_to: u.pay_to,
        url: typeof terms.url === "string" ? terms.url : u.resource, payer: typeof terms.payer === "string" ? terms.payer : null,
      },
      p, at, note, resource,
    );
    return unrecorded.has(id) ? { ...state, counted: true } : state;
  }

  /**
   * The state right after a paid request, with what came back. The seller may
   * have been paid for it and the kit keeps no copy, so this never throws: when
   * the store or the receipts cannot be read, `p` in memory says enough.
   */
  async function factsAfterAsking(record: IntentRecord, p: StoredPayment, asked: { note?: string; resource: PaidResource | null }, over: boolean): Promise<PaymentState> {
    try {
      return await paymentFacts(record, p, asked.note, over, asked.resource);
    } catch {
      return stateOf(record, p, { consumed: true, refused: false, expired: false, in_flight: false }, asked.note, asked.resource);
    }
  }

  /**
   * Reads the chain for a stored payment and keeps what it proves, on `p` and in
   * the store. What proves nothing comes back as a note. Never throws.
   */
  async function readChain(id: string, p: StoredPayment): Promise<string | undefined> {
    const hashes = p.sends.flatMap((s) => s.answer?.seller_claim?.tx_hash ?? []);
    if (!p.claim || p.unused || (p.paid && (p.paid.tx_hash !== null || hashes.length === 0))) return undefined;
    const { paid, unused, note } = await readAuthorization({ rpc: ctx.rpc, policy_network: policy.network }, p.claim, hashes);
    const found = paid ?? unused;
    if (!found || (p.paid && !paid?.tx_hash)) return note;
    try {
      await store.addPayment!(id, sealEvent(secret, id, found));
    } catch (e) {
      if (!paid) return `read: it ran out unused, but that could not be recorded (${storeMessage(e)}), so its USD stays counted`;
    }
    if (paid) p.paid = paid;
    else p.unused = unused;
    return undefined;
  }

  /** Sends the stored authorization once, keeps the answer, and reads the chain after it. Signs nothing. */
  async function askSeller(id: string, p: StoredPayment, beforeSending: () => Promise<void>) {
    const save = async (e: PaymentEvent) => store.addPayment!(id, sealEvent(secret, id, e));
    const out = await sendPaid(p.claim!, p.signature!, p.sends.length + 1, { fetch: ctx.fetch, userAgent: ctx.userAgent }, save, beforeSending);
    // Not kept = "sent: unknown" later, which is still true. What came back must reach the caller.
    if (out.answer) await save(out.answer).catch(() => undefined);
    const { attempt } = out;
    p.sends.push({ attempt, held: false, answer: out.answer });
    return { ...out, note: await readChain(id, p) };
  }

  /**
   * Pays one x402 intent (src/x402/pay.ts has the wire formats). The order is the
   * guarantee: the terms are asked for again and must be the intent's; the one
   * authorization is on the disk before the signer sees it; the signature is on
   * the disk before it leaves; "sending" is on the disk before the request.
   * Whatever stops this in between, the record says how far it can have come.
   */
  async function executeX402(record: IntentRecord, signer: Signer, go: Dispatch): Promise<{ payment: PaymentState; what: string }> {
    const id = record.intent.intent_id;
    const terms = payableTerms(record.unsigned as UnsignedX402Payment, (record.params as BoundIntent).params);
    if ("why" in terms) throw new Error(terms.why); // refused by assertExecutable already
    const payer = await signer.address(terms.chain);
    if (terms.payer !== null && payer.toLowerCase() !== terms.payer.toLowerCase()) {
      throw new Error(`the intent was prepared to pay from ${terms.payer}, and the signer's account is now another one, so nothing was signed`);
    }
    const offer = await sameTerms(terms, { fetch: ctx.fetch, userAgent: ctx.userAgent });
    const reads = await tokenReads({ rpc: ctx.rpc, policy_network: policy.network }, terms.chain, terms.chain_id, terms.asset);
    const claim = await newClaim(terms, offer, payer, clock(), reads);
    const u = typedData(claim);
    await assertTypedDataSigner(signer, u);
    const theirs = structuredClone({ domain: u.domain, types: u.types, primaryType: u.primaryType, message: u.message });
    if (!(await store.claimPayment!(id, sealEvent(secret, id, claim)))) {
      go.returned(); // another authorization of this intent exists, and may be signed: this one's failure proves nothing about it
      throw new Error("a payment authorization for this intent is already on record, so no second one was made");
    }
    go.claimed();
    go.signBy(signBefore(claim));
    await go.toSigner(theirs);
    const returned: unknown = await signer.signTypedData(theirs);
    go.returned();
    const signature = await payerSignature(claim, await typedDataSignature(signer, u, returned));
    await store.addPayment!(id, sealEvent(secret, id, { type: "signature", signature }));
    if (clock() >= Number(claim.valid_before) * 1000) throw new Error("the signature came after the authorization's time was over, so it was not sent to the seller");
    const p: StoredPayment = { claim, signature, sends: [], unsent: null, paid: null, unused: null, damaged: false };
    const asked = await askSeller(id, p, go.beforeSending);
    return { payment: await factsAfterAsking(record, p, asked, true), what: asked.what };
  }

  /**
   * kit.payment(): what is known of an x402 payment, with a read of the chain,
   * and only when asked, one more request for the resource with the authorization
   * that already exists. There is no way from here to the signer.
   */
  async function lookAtPayment(id: string, ask: boolean | "if_settled"): Promise<PaymentState> {
    if (ask !== true && ask !== false && ask !== "if_settled") throw new Error('ask_again must be true, false or "if_settled"');
    const record = structuredClone(await store.get(id));
    if (!record) throw new Error(`unknown intent_id ${id}`);
    const bound = macHolds(record, id) ? (record.params as BoundIntent) : null;
    if (!bound || bound.binding !== INTENT_BINDING_VERSION || !matchesBinding(record, bound)) {
      throw await doubtfulError(id, `intent ${id} failed its integrity check (an edited file, or another intent secret)`);
    }
    if (record.unsigned.kind !== "x402_payment") throw new Error(`intent ${id} is not an x402 payment; its receipt says where it stands`);
    let p: StoredPayment;
    try {
      p = await storedPayment(id);
    } catch (e) {
      throw await doubtfulError(id, `the payment record of intent ${id} could not be read (${storeMessage(e)})`, e);
    }
    const before = await paymentFacts(record, p);
    if (before.signed === "no") {
      if (ask) throw new Error(`intent ${id} has no signed payment to ask again with. ${before.next}`);
      return before;
    }
    const note = await readChain(id, p);
    const state = await paymentFacts(record, p, note);
    if (!ask) return state;
    if (inFlight.has(id)) throw new Error(`intent ${id} is being paid right now; ask again once that has come back`);
    if (!p.claim || !p.signature || !p.sends.some((s) => !s.held)) {
      // A damaged record, or an execute that stopped or is still out: then one may have been sent.
      const none = state.sent === "no" ? "no payment that was sent to the seller" : "no payment on record that the kit can send again";
      throw new Error(`intent ${id} has ${none}, so there is nothing to ask again with. ${state.next}`);
    }
    if (p.unused) return { ...state, next: `Not asked again. ${state.next}` };
    if (ask === "if_settled" && !p.paid) return { ...state, next: `Not asked again: the chain does not show that this payment settled, and asking could settle it. ${state.next}` };
    // Every control but the day's total, in which this payment is counted already, and the approval, which it has.
    const refused = notThisKits(record.intent.action, bound.params);
    if (refused) throw notAskedAgain(id, refused, state.next);
    const barred = policyNetworkRefusal(bound);
    let refusals: Refusal[];
    try {
      refusals = barred ? [barred] : judge(bound.unsigned, bound.facts, bound.simulation, null, 0, bound.ttl_s).refusals;
    } catch (e) {
      // The evaluator threw or gave no list. A payment may be out, so its state goes with the error.
      const next = `Until the policy check gives an answer, the kit does not ask again. ${state.next}`;
      throw new Error(notAskedText(id, `the policy check gave no answer (${publicMessage(e)})`, next), { cause: e });
    }
    if (refusals.length > 0) {
      const next = `The policy is its owner's to change; while it stands, the kit does not ask again. ${state.next}`;
      throw Object.assign(new Error(notAskedText(id, `the current policy refuses it: ${refusalList(refusals)}`, next)), { refusals });
    }
    const onceEnded = `${state.next} The kit asks again only once the stop has ended.`;
    const asked = await askSeller(id, p, () => assertNotStopped(opts.stop, (why) => notAskedText(id, why, onceEnded), false));
    return factsAfterAsking(record, p, asked, false);
  }

  /**
   * The error for a stored intent execute cannot use at all (an older binding, a
   * changed secret, an edited record). It may have been SENT before that, so the
   * message says what is known of an earlier use, and suggests a new intent only
   * when none is recorded. It never decides anything: the intent is refused
   * either way.
   */
  async function unusableError(id: string, why: string, forRequest: boolean): Promise<Error> {
    if (forRequest) return doubtfulError(id, why); // "prepare a new intent" would need a new request_id
    const atSigner = inFlight.has(id); // before the read: it can come back during it
    let sent: Receipt | undefined;
    let used: boolean;
    try {
      sent = (await receipts.read()).filter((r) => r.intent_id === id && isSend(r)).pop();
      used = sent !== undefined || atSigner || unrecorded.has(id) || (store.consumed ? await store.consumed(id) : false);
    } catch (e) {
      return new Error(
        `${why}. This call sent nothing, but the records of an earlier send could not be read (${storeMessage(e)}): ` +
          "check the chain before preparing the same action again",
        { cause: e },
      );
    }
    if (!used) return new Error(`${why}. No earlier send of it is recorded and this call sent nothing; prepare a new intent`);
    const known = sent ? `its receipt says ${sent.status}${refOf(sent)}` : "it has no receipt of a send, and may have been sent";
    return withReadable(new Error(`${why}. It was already used: ${known}. Check that before preparing the same action again`), sent && sendRef(sent));
  }

  /** The stored record is the one prepare wrote: its id is the HMAC of its action, bound object, expiry and nonce. */
  function macHolds(record: IntentRecord, id: string): boolean {
    // A store can hand back a file that is JSON and no intent at all, such as {}.
    if (typeof record.intent !== "object" || record.intent === null || record.params === undefined || typeof record.nonce !== "string") return false;
    const digest = paramsDigest(record.params);
    const macOk = verifyIntentId(secret, id, { action: record.intent.action, params_digest: digest, expires_at: record.intent.expires_at, nonce: record.nonce });
    return digest === record.params_digest && macOk && record.intent.intent_id === id;
  }

  /** Refuses a request_id this store cannot keep, instead of accepting one it would forget. */
  function assertKeepsRequests(): void {
    if (!store.getRequest || !store.claimRequest || !store.consumed) {
      throw new Error(
        "this intent store cannot keep a request_id: it lacks getRequest, claimRequest or consumed (see IntentStore). Nothing was prepared. " +
          "Pass `intents` a store that has them (e.g. fileIntentStore(dir)), or leave request_id out",
      );
    }
    if (store.durable === false && opts.signer?.testOnly !== true) {
      throw new Error(
        "this intent store is kept in memory: it would forget the request_id when the process ends, and a retry could then send twice. Nothing " +
          "was prepared. Pass createKit a durable `intents` store (e.g. fileIntentStore(dir)). In memory, a request_id is accepted only with a " +
          "fork/testnet signer (`testOnly: true`)",
      );
    }
    if (store.durable !== false && !(opts.secret ?? opts.intentSecret)) {
      throw new Error(
        "a request_id needs createKit's `secret` with a durable intent store: without one the kit makes a new random secret in every process, and " +
          "after a restart it could not check the intent an earlier call made. Nothing was prepared. Pass the same secret every time " +
          "(e.g. await loadOrCreateIntentSecret(dir))",
      );
    }
  }

  /** The stored record of a request_id, or null when the store has none. Unreadable or damaged throws. */
  async function requestRecord(request_id: string): Promise<RequestRecord | null> {
    let rec: RequestRecord | null;
    try {
      rec = (await store.getRequest?.(request_id)) ?? null;
    } catch (e) {
      throw withReadable(
        new Error(
          `the stored record of request_id ${request_id} could not be read (${storeMessage(e)}), so an earlier send cannot be ruled out. ` +
            CHECK_FIRST,
          { cause: e },
        ),
        request_id,
      );
    }
    return checkedRequest(request_id, rec);
  }

  /**
   * An intent made for a request_id runs only while that request_id's record
   * names it. One left behind by a prepare that stopped before the claim, or
   * that lost it to another call, never does.
   */
  async function assertRequestOwns(request: NonNullable<BoundIntent["request"]>, id: string): Promise<void> {
    const rec = await requestRecord(request.id);
    if (rec?.intent_id === id && rec.terms_digest === request.terms_digest) return;
    const why = !rec ? "is missing" : rec.intent_id !== id ? `names intent ${rec.intent_id}` : "has other terms";
    throw withReadable(
      new Error(`intent ${id} was made for request_id ${request.id}, whose record ${why}, so an earlier send cannot be ruled out. ${CHECK_FIRST}`),
      request.id,
    );
  }

  /**
   * The answer to a request_id that already has an intent: that intent and
   * where it stands, or IdempotencyConflictError when the terms differ. Builds
   * and sends nothing. The stored intent is verified first, and the terms
   * compared are the ones under its HMAC, not the request record's copy.
   *
   * It runs under the spend lock, so no execute is between its own clock check
   * and its consume while the state is read. The one thing it changes: an
   * intent it reports as out of use (expired, or made under another policy
   * network) is first taken out of use (see retire).
   *
   * The policy's network is one of the terms, and the owner can move it between
   * two calls. When only that moved, an intent that was sent, or may have been,
   * still comes back: "use a new request_id" there would invite a second send.
   */
  async function replay(
    rec: RequestRecord | null,
    asked: NonNullable<BoundIntent["request"]>,
    digestUnder: (policy_network: string) => string,
  ): Promise<PreparedRequest> {
    const why = `request_id ${asked.id} was used before, and `;
    if (!rec) throw withReadable(new Error(`${why}its record is gone, so an earlier send cannot be ruled out. ${CHECK_FIRST}`), asked.id);
    const id = rec.intent_id;
    const doubt = async (what: string, cause?: unknown) => withReadable(await doubtfulError(id, `${why}${what}`, cause), asked.id);
    let record: IntentRecord | null;
    try {
      record = await store.get(id);
    } catch (e) {
      throw await doubt(`its intent ${id} could not be read (${storeMessage(e)})`, e);
    }
    if (!record) throw await doubt(`its intent ${id} is missing from the store`);
    const intact = record;
    const bound = macHolds(intact, id) ? (intact.params as BoundIntent) : null;
    if (!bound || bound.binding !== INTENT_BINDING_VERSION || !matchesBinding(intact, bound)) {
      throw await doubt(`its intent ${id} failed its integrity check (an edited file, or another intent secret)`);
    }
    if (bound.request?.id !== asked.id || bound.request.terms_digest !== rec.terms_digest) {
      throw await doubt(`its record does not match intent ${id}`);
    }
    const made = bound.request;
    return spendLock(async () => {
      let now = await withPayment(intact, await standing(intact, bound));
      if (made.terms_digest !== digestUnder(made.policy_network)) throw new IdempotencyConflictError(asked.id, id, now.state);
      if (made.policy_network !== asked.policy_network) {
        // Only `prepared` can still be sent. Taken by something else meanwhile: that is its state.
        if (now.state === "prepared") {
          now = (await retire(intact, "refused")) ? { state: "not_sent", receipt: null } : await standing(intact, bound);
          if (now.state === "prepared") now = { state: "uncertain", receipt: null }; // it would not be taken, and nothing says why
        }
        if (now.state === "refused" || now.state === "expired" || now.state === "not_sent") {
          throw new IdempotencyConflictError(asked.id, id, now.state, { was: knownNetwork(made.policy_network) ?? NO_NETWORK, is: asked.policy_network });
        }
      }
      // An older kit stored the text of a malformed policy network; a door gives the intent to the model.
      const { policy_network, ...rest } = intact.intent;
      return { ...(knownNetwork(policy_network) ? intact.intent : rest), request: { request_id: asked.id, replayed: true, ...now, durable: store.durable !== false } };
    });
  }

  /**
   * The error for a request_id whose intent this kit cannot read or verify.
   * Another process, another secret or a restored file may still send it, so
   * this never says that nothing was sent and never offers a new request_id.
   */
  async function doubtfulError(id: string, why: string, cause?: unknown): Promise<Error> {
    let known = "";
    let ref: string | undefined;
    let unread: unknown;
    try {
      const sent = (await receipts.read()).filter((r) => r.intent_id === id && isSend(r)).pop();
      if (sent) known = ` Its receipt says ${sent.status}${refOf(sent)}.`;
      ref = sent && sendRef(sent);
    } catch (e) {
      known = ` The receipts could not be read (${storeMessage(e)}).`;
      unread = e;
    }
    return withReadable(new Error(`${why}, so an earlier send cannot be ruled out.${known} ${CHECK_FIRST}`, { cause: cause ?? unread }), ref);
  }

  /**
   * Takes an unsent intent of a request_id out of use for good, then records
   * why. consume() is atomic on every store, one without withLock too: from
   * here on no execute and no proposeIntent gets the intent. If a power cut
   * loses that mark, the receipt still stops execute, and proposeIntent when it
   * is given `receipts`. So for an intent with a request_id an `expired`
   * receipt means "retired, never sent".
   * null = something else took it first. A stop between the two steps leaves it
   * consumed without a receipt, which reads `uncertain`.
   */
  async function retire(record: IntentRecord, status: "expired" | "refused"): Promise<Receipt | null> {
    const id = record.intent.intent_id;
    if (!(await store.consume(id))) return null;
    try {
      return await writeReceipt(record, status, null, "none");
    } catch (e) {
      throw await doubtfulError(id, `intent ${id} was taken out of use, but its receipt could not be written (${storeMessage(e)})`, e);
    }
  }

  /**
   * Where a verified intent stands; call it under the spend lock. Whether an
   * execute took it is read BEFORE the receipts: one that did and has no outcome
   * receipt is then still out, not just settled. On a store without withLock one
   * can take it during the read: that is caught after, and read again.
   */
  async function standing(record: IntentRecord, bound: BoundIntent): Promise<Standing> {
    const id = record.intent.intent_id;
    const atSigner = inFlight.has(id);
    const taken = atSigner || (await store.consumed!(id));
    const past = (await receipts.read()).filter((r) => r.intent_id === id);
    const last = (s: ReceiptStatus) => past.filter((r) => r.status === s).pop() ?? null;
    const executed = last("executed");
    if (executed) return { state: "executed", receipt: executed };
    const failed = last("failed");
    if (failed) return { state: "uncertain", receipt: failed };
    const refused = last("refused");
    if (!bound.verdict.ok) return { state: "refused", receipt: refused };
    if (refused) return { state: "not_sent", receipt: refused };
    if (unrecorded.has(id)) return { state: "uncertain", receipt: null };
    const expired = last("expired");
    if (expired) return { state: "expired", receipt: expired }; // written only by the one that took it (retire)
    if (taken) return { state: atSigner ? "in_flight" : "uncertain", receipt: null };
    if (inFlight.has(id) || (await store.consumed!(id))) return standing(record, bound); // once: a consumed intent stays consumed
    if (clock() >= Date.parse(record.intent.expires_at)) {
      const receipt = await retire(record, "expired");
      return receipt ? { state: "expired", receipt } : { state: "uncertain", receipt: null };
    }
    return { state: "prepared", receipt: last("prepared") };
  }

  /**
   * An x402 payment's own record says more than its receipt, which is written
   * once and stays. Only a proof moves the state: delivered or settled on chain
   * is `executed`, run out unused is `not_sent`. Reads no chain.
   */
  async function withPayment(record: IntentRecord, now: Standing): Promise<Standing> {
    if (record.unsigned.kind !== "x402_payment") return now;
    let payment: PaymentState;
    try {
      payment = await paymentFacts(record);
    } catch {
      return now; // the record cannot be read: what the receipts say stands
    }
    // A record of an authorization that nothing accounts for: the "taken" mark is lost, or a receipt is not about it.
    const unsent = now.state === "prepared" || now.state === "not_sent" || now.state === "expired";
    if (unsent && payment.counted) return { ...now, state: "uncertain", payment };
    if (now.state !== "uncertain") return { ...now, payment };
    const state = payment.settled === "yes" || payment.delivered === "yes" ? "executed" : payment.settled === "no" ? "not_sent" : now.state;
    return { ...now, state, payment };
  }

  /**
   * The checks that need no total: what prepare refused, and what this signer
   * and these stores can do. Runs BEFORE consuming, so an intent it refuses can
   * still run once the kit is set up for it. Returns the signer.
   */
  function assertExecutable(record: IntentRecord, b: BoundIntent): AnySigner {
    const id = record.intent.intent_id;
    // prepare's verdict is advisory: it never lets an intent through on its own
    // (the current policy is judged again after this), but a refusal it recorded stands.
    if (!b.verdict.ok) {
      // The refusals ride on the error so every door (CLI, MCP, adapters) can name rule, limit and observed.
      throw Object.assign(new Error(`intent ${id} was refused by the policy pre-flight: ${refusalList(b.verdict.refusals)}`), {
        refusals: [...b.verdict.refusals],
      });
    }
    const signer = opts.signer;
    if (!signer) throw new Error("no signer configured; execute needs a signer");
    const ukind = record.unsigned.kind;
    const unknownKind = unknownKindReason(record.unsigned);
    if (unknownKind) throw new Error(`intent ${id} was refused at execute: ${unknownKind}. Nothing was signed`);
    // The network family and the operation, before anything is reserved: the intent can still run with another signer.
    const supports = () => `It supports: ${supportsText(signer)}. Nothing was signed and the intent is still unused`;
    if (ukind === "evm_tx" && submitterOf(signer, "evm", "send_transaction") === null) {
      throw new Error(`intent ${id} is an evm_tx; signer "${signer.kind}" cannot send an EVM transaction. ${supports()}`);
    }
    if (record.unsigned.kind === "x402_payment") {
      const terms = payableTerms(record.unsigned, b.params);
      if ("why" in terms) throw new Error(`intent ${id} is an x402 payment that execute does not pay: ${terms.why}. Nothing was signed and the intent is still unused`);
      const lacks = !store.claimPayment || !store.addPayment || !store.getPayment || !store.consumed
        ? "an intent store that keeps the payment (claimPayment, addPayment, getPayment and consumed; see IntentStore), e.g. fileIntentStore(dir)"
        : store.durable !== false && !(opts.secret ?? opts.intentSecret)
          ? "createKit's `secret`, the same one every time (e.g. await loadOrCreateIntentSecret(dir)), or a later process could not check the payment's record"
          : null;
      if (lacks) throw new Error(`intent ${id} is an x402 payment, and paying one needs ${lacks}. Nothing was signed and the intent is still unused`);
    }
    if ((ukind === "typed_data" || ukind === "x402_payment") && (!evmSigner(signer) || submitterOf(signer, "evm", "sign_typed_data") === null)) {
      throw new Error(`intent ${id} is ${ukind === "typed_data" ? ukind : "an x402 payment"}; signer "${signer.kind}" cannot sign EVM typed data. ${supports()}`);
    }
    if (ukind === "solana_tx" && solanaRoute(signer) === null) {
      const signsForOthers = submitterOf(signer, "solana", "sign_transaction") === "elsewhere";
      throw new Error(
        `intent ${id} is a solana_tx; signer "${signer.kind}" lacks the optional sendSolanaTransaction capability ` +
          (signsForOthers ? "and states that what it signs is for its caller to submit" : "(or signSolanaTransaction together with a solanaRpc on the kit)") +
          `. ${supports()}`,
      );
    }
    // A signer that can move real funds needs a total that survives a restart.
    if (signer.testOnly !== true) {
      const volatile = [receipts.durable === false ? "receipt log" : null, store.durable === false ? "intent store" : null].filter((x) => x !== null);
      if (volatile.length > 0) {
        throw new Error(
          `execute refused: the ${volatile.join(" and ")} ${volatile.length > 1 ? "are" : "is"} kept in memory, so the daily USD total ` +
            "would read zero after a restart, and this signer can move real funds. Nothing was sent. Pass durable stores to createKit: " +
            "`receipts` (e.g. fileReceiptLog(path)) and `intents` (e.g. fileIntentStore(dir)). In-memory stores are allowed only with a " +
            "fork/testnet signer (`testOnly: true`).",
        );
      }
    }
    return signer;
  }

  /**
   * Hands a reserved intent to the signer and writes its outcome receipt. Signs
   * `record`, the copy whose integrity execute checked; the store must have
   * handed back that same record from consume().
   */
  async function dispatchReserved(record: IntentRecord, once: IntentRecord, signer: AnySigner, call: ExecuteCall): Promise<ExecuteResult> {
    const id = record.intent.intent_id;
    let late = false; // the last checks refused because a time was over
    const approval = signer.kind === "human-approve" ? "human" : "policy";
    const used = (r: IntentRecord) => canonicalJson({ intent: r.intent, params: r.params, params_digest: r.params_digest, unsigned: r.unsigned, nonce: r.nonce });
    /** Nothing was sent: record `refused` (releases the USD) and give back the error to throw. */
    const released = async (e: unknown, stopped_by: StoppedBy): Promise<unknown> => {
      Object.assign(call, { result: "not_sent", stopped_by, receipt: "not_written" } satisfies Partial<ExecuteCall>);
      try {
        await writeReceipt(record, "refused", null, approval);
        call.receipt = "written";
        // As it came when its message hides nothing, so its class and fields stay (ApprovalRefusedError).
        const message = publicMessage(e);
        return e instanceof Error && e.message === message ? e : new SignerNotSentError(message, { cause: e });
      } catch (receiptError) {
        return withReadable(
          new SignerNotSentError(
            `${publicMessage(e)} — nothing was sent, but the receipt could not be written (${storeMessage(receiptError)}), ` +
              `so intent ${id} may stay counted in the daily USD total.`,
            { cause: e },
          ),
          ...readableParts(receiptError),
        );
      }
    };
    if (used(once) !== used(record)) {
      throw await released(
        new Error(`intent ${id} failed its integrity check (the store returned a different record at consume); nothing was sent; prepare a new intent`),
        "check",
      );
    }
    const u = record.unsigned;
    // The stage turns "signer" just before the payload reaches the signer. From
    // then on a thrown error leaves the send's state uncertain: it may have been
    // broadcast, so it stays counted (`failed`). Two cases provably sent nothing
    // (`refused`): a failure before that point, and a "not sent" proof thrown by
    // the signer call itself. Once that call has returned, no later error (a
    // return that does not match the payload, the Safe POST, the RPC send) can
    // prove it. Nothing here ever resends, but a caller's own signer can: once
    // a send was about to start inside the call, a "not sent" proof covers only
    // the later try, not the earlier one, so it counts for nothing.
    let stage: SendStage = "before";
    let sendAsked = false;
    let signBy = Infinity; // an x402 payment only
    let claimed = false; // the same: this call made the authorization on record
    /**
     * Puts in the payment's record that this call sent nothing and is over. Only for the authorization
     * it made itself: another one's says nothing here. Not kept = "sent: unknown" later, which is still true.
     */
    const noteUnsent = async (signed: "no" | "unknown"): Promise<void> => {
      if (!claimed || sendAsked) return; // a request that was about to leave has its own lines
      try {
        await store.addPayment!(id, sealEvent(secret, id, { type: "unsent", signed }));
      } catch {
        // see above
      }
    };
    const under = (record.params as BoundIntent).request ? " under a new request_id" : "";
    const last: LastChecks = {
      async beforeSigning() {
        if (sendAsked) {
          const again = `intent ${id} was not signed again`;
          await assertNotStopped(opts.stop, (why) => `${again}: ${why}. What was signed before may have been sent`, false);
          if (!(clock() < Date.parse(record.intent.expires_at))) {
            throw Object.assign(new Error(`${again}: it expired at ${record.intent.expires_at}. What was signed before may have been sent`), { notSent: false });
          }
          if (!(clock() < signBy)) throw Object.assign(new Error(`${again}: the time the seller gives for the payment is over. What was signed before may have been sent`), { notSent: false });
          return;
        }
        await assertNotStopped(opts.stop, (why) => `intent ${id} was not signed: ${why}. Nothing was signed or sent. This intent is out of use; once the stop has ended, prepare a new one${under}.`);
        if (!(clock() < Date.parse(record.intent.expires_at))) {
          late = true;
          throw new SignerNotSentError(`intent ${id} expired at ${record.intent.expires_at}, before it was signed; nothing was signed or sent; prepare a new intent${under}`);
        }
        if (!(clock() < signBy)) {
          late = true;
          throw new SignerNotSentError(`intent ${id} was not signed: the time the seller gives for the payment is over (the kit allows ${MAX_WINDOW_S} seconds at most); nothing was signed or sent; prepare a new intent${under}`);
        }
      },
      // Only the stop: a signature made in time is not held back by the intent's expiry.
      beforeSending: async () => {
        sendAsked = true;
        await assertNotStopped(opts.stop, (why) => `the kit did not send what was signed: ${why}`, false);
        call.sending = tick();
      },
    };
    const go: Dispatch = {
      async toSigner(theirs) {
        await last.beforeSigning(); // the last step before the signer: nothing is awaited after it
        withLastChecks(theirs, last);
        stage = "signer";
        call.signer = tick();
      },
      returned() {
        stage = "after";
        if (call.signer !== null) call.returned = tick(); // null: another authorization was there already, and no signer was asked
      },
      beforeSending: last.beforeSending,
      claimed() { claimed = true; },
      signBy(ms) { signBy = ms; },
    };
    let ref: SendReference;
    let payment: PaymentState | undefined;
    try {
      if (u.kind === "typed_data") {
        ref = await executeTypedData(u, signer as Signer, go); // assertExecutable asked for the EVM family
      } else if (u.kind === "solana_tx") {
        ref = { signature: await executeSolana(id, u, signer, go) };
      } else if (u.kind === "evm_tx") {
        // Without the payments module, a bridge or swap for an account nobody can confirm is refused here, as a send that never began.
        const accounts = await assertEvmAccount(signer, u, id, () => gate?.unknownAccountRefusal(record.intent.action, id, `prepare a new one${under}`) ?? null);
        const theirs = structuredClone(u);
        await go.toSigner(theirs);
        const returned: unknown = await (signer as Signer).sendTransaction(theirs);
        go.returned();
        ref = { tx_hash: evmHash(returned, accounts) };
      } else {
        const paid = await executeX402(record, signer as Signer, go); // assertExecutable asked for the EVM family
        payment = paid.payment;
        // `executed` needs the resource, or the chain. The seller's word that it was paid is neither.
        if (payment.delivered !== "yes" && payment.settled !== "yes") throw new Error(`${paid.what}, and the chain does not show the payment as settled (${payment.chain.note})`);
        ref = payment.chain.settled_tx === null ? {} : { tx_hash: payment.chain.settled_tx };
      }
    } catch (e) {
      const reached = stage as SendStage;
      if (reached === "before" || (reached === "signer" && !sendAsked && isProvenNotSent(e))) {
        await noteUnsent("no");
        const name = e instanceof Error ? e.name : "";
        throw await released(e, name === "KitStoppedError" ? "stop" : late ? "expiry" : name === "ApprovalRefusedError" ? "approval" : reached === "signer" ? "signer" : "check");
      }
      Object.assign(call, { result: "uncertain", receipt: "not_written" } satisfies Partial<ExecuteCall>);
      await noteUnsent("unknown");
      if (u.kind === "x402_payment") payment ??= await paymentFacts(record, undefined, undefined, true).catch(() => undefined);
      call.saw = sawOf(payment);
      const more = { ...lookupFields(e), ...(payment ? { payment } : {}) };
      let failed: Receipt;
      try {
        failed = await writeReceipt(record, "failed", null, approval);
        call.receipt = "written";
      } catch (receiptError) {
        countUnrecorded(record);
        throw Object.assign(new UncertainSendError(id, e, null, receiptError), more);
      }
      // A signature that came back and did not match, for an operator to look up. A field: the message never quotes it.
      throw Object.assign(new UncertainSendError(id, e, failed), more);
    }
    Object.assign(call, { result: "done", saw: sawOf(payment), receipt: "written" } satisfies Partial<ExecuteCall>);
    try {
      const { tx_hash = null, ...extra } = ref;
      const receipt = await writeReceipt(record, "executed", tx_hash, approval, extra);
      return payment ? { ...receipt, payment } : receipt; // a copy: the log keeps the receipt without it
    } catch (receiptError) {
      countUnrecorded(record);
      // The public ids only: a typed-data signature is on the error, and nowhere in the record.
      const { tx_hash, signature, safe_tx_hash } = ref;
      Object.assign(call, { receipt: "not_written", refs: { tx_hash, signature, safe_tx_hash } } satisfies Partial<ExecuteCall>);
      throw Object.assign(new SentNotRecordedError(id, ref, receiptError), payment ? { payment } : {});
    }
  }

  /** Keeps a send whose outcome receipt could not be written in today's total, for as long as this kit lives. */
  function countUnrecorded(record: IntentRecord): void {
    unrecorded.set(record.intent.intent_id, { usd: boundUsd(record), day: iso(clock()).slice(0, 10) });
  }

  /** The refusal of a stored intent this kit may not run: its modules do not allow the action, or its catalog of outside actions describes it. */
  function notThisKits(action: string, params: unknown): ModuleNotEnabledError | OutsideActionError | null {
    const refused = gate?.executeRefusal(action, params);
    if (refused) return refused;
    // By the exact id: nobody typed this name, and an action that only reads like an entry is the developer's own.
    const described = opts.outside?.refusal(action);
    return described?.action === action ? described : null;
  }

  /** Why a payment was not asked for again. It may be with the seller already, so this speaks of this call only. */
  function notAskedText(id: string, why: string, next: string): string {
    return `the resource of intent ${id} was not asked for again: ${why}. Nothing was sent to the seller by this call. ${next}`;
  }

  /**
   * That refusal, with the same code, for a payment the seller may have been paid
   * with already. Its own text is made for `execute`: "nothing was signed" is not
   * true here, and "look for another action" would pay twice. `standing` is what
   * the payment's own state says can be done.
   */
  function notAskedAgain(id: string, refused: ModuleNotEnabledError | OutsideActionError, standing: string): Error {
    const text = (why: string, next: string) => notAskedText(id, why, next);
    const { action } = refused;
    // By shape: the catalog can come from another copy of this package. The modules are always this kit's own.
    if (outsideErrorDetails(refused)) {
      const next = `The owner can take the entry out of the catalog; until then the kit does not ask again. ${standing}`;
      return new OutsideActionError(action, { message: text(`the owner's catalog of outside actions describes "${action}"`, next), next });
    }
    const { module } = refused as ModuleNotEnabledError;
    const why = module ? `"${action}" needs the ${module} module, which is not on` : `the modules that are on do not allow "${action}"`;
    return new ModuleNotEnabledError(text(why, `Only the owner can change the modules, when the kit is started; until then the kit does not ask again. ${standing}`), action, module);
  }

  /** The time for the record of an execute; NaN when the clock cannot say, and then no line is written. */
  function tick(): number {
    try {
      return clock();
    } catch {
      return NaN;
    }
  }

  /**
   * Runs one execute and then keeps what nothing else does about it (see
   * src/outcome/steps.ts). Its result or its error is settled before that and
   * goes back unchanged, whatever becomes of the line.
   */
  async function withStep<T>(run: (call: ExecuteCall) => Promise<T>): Promise<T> {
    const call = newCall(tick());
    let error: unknown;
    try {
      return await run(call);
    } catch (e) {
      error = e;
      throw e;
    } finally {
      await keepStep(call, error);
    }
  }

  /** Never throws, and waits STEP_WAIT_MS at most: the send is over, and its caller must get the result. */
  async function keepStep(call: ExecuteCall, error: unknown): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!store.addStep || call.id === null) return;
      const refusals = (error as { refusals?: unknown } | null | undefined)?.refusals;
      const rules = (Array.isArray(refusals) ? refusals : []).map((r: { rule?: unknown } | null) => r?.rule).filter(isPolicyRuleId);
      const step = stepOf(call, tick(), rules);
      if (!step) return;
      const kept = store.addStep(call.id, sealStep(secret, call.id, step));
      await Promise.race([kept, new Promise<void>((done) => { timer = setTimeout(done, STEP_WAIT_MS); })]);
    } catch {
      // Not kept: the outcome then says that this is not known, which is true.
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * What is stored about one intent, put together (see src/outcome/view.ts).
   * Reads only: no chain, no signer, no write. Whatever cannot be read is handed
   * over as unknown, never left out in silence.
   */
  async function lookAtOutcome(id: string): Promise<ActionOutcome> {
    if (!isIntentId(id)) throw new Error("not an intent_id");
    if (gate && !hasGrant(gate.modules)) {
      throw new Error("this kit's modules prepare and send nothing, so it has no outcome to show. Turn on the module that prepared the intent to look at it");
    }
    // "Taken" is read first: an execute that takes the intent during these reads then shows in the later ones.
    const before = inFlight.has(id);
    const taken = before || (store.consumed ? await store.consumed(id).catch(() => null) : null);
    const steps = store.getSteps
      ? await store.getSteps(id).then((lines) => (lines === null ? "none" as const : readSteps(secret, id, lines))).catch(() => null)
      : "none";
    const log = await receipts.read().catch(() => null);
    let record: IntentRecord | null = null;
    try {
      const found = structuredClone(await store.get(id));
      record = found && macHolds(found, id) ? found : null;
      if (!found && log !== null && steps === "none" && !log.some((r) => r?.intent_id === id)) throw new UnknownIntentError(id);
    } catch (e) {
      if (e instanceof UnknownIntentError) throw e;
    }
    const intent = record && intentOf(record);
    const bound = record?.params as BoundIntent | undefined;
    const payment = record && bound?.binding === INTENT_BINDING_VERSION && record.unsigned.kind === "x402_payment"
      ? await paymentFacts({ ...record, unsigned: bound.unsigned }).catch(() => null)
      : null;
    return outcomeOf({
      intent_id: id, intent, ...receiptsOf(log, id, record?.params_digest), steps, taken,
      at_signer: before || inFlight.has(id), unrecorded: unrecorded.has(id), payment,
    });
  }
}

/** How long an execute that is over waits for its line in the record. */
const STEP_WAIT_MS = 1_000;

class UnknownIntentError extends Error {
  constructor(id: string) {
    super(`unknown intent_id ${id}`);
  }
}

/** "settled" only with the transaction: an authorization that shows as used can also have been cancelled. */
const sawOf = (p: PaymentState | undefined): ExecuteCall["saw"] =>
  [...(p?.settled === "yes" && p.chain.settled_tx !== null ? ["settled" as const] : []), ...(p?.delivered === "yes" ? ["delivered" as const] : [])];

/** What a verified record's HMAC covers. Its unbound copies are not used, so an edit to one shows nowhere. */
function intentOf(record: IntentRecord): OutcomeIntent {
  const b = record.params as Partial<BoundIntent>;
  const venue = (b.facts as { venue?: unknown } | undefined)?.venue;
  const old = { action: record.intent.action, expires_at: record.intent.expires_at, unsigned: b.unsigned!, params: b.params, usd_value: boundUsd(record) };
  if (b.binding !== INTENT_BINDING_VERSION) return { ...old, request_id: null, venue: null, network: null };
  return {
    ...old, request_id: b.request?.id ?? null, venue: typeof venue === "string" ? venue : null, network: knownNetwork(b.policy_network),
    summary: b.summary, verdict: b.verdict, simulation: b.simulation ?? null, fee_disclosure: b.fee_disclosure ?? null,
  };
}

/**
 * This intent's receipts whose own hash holds, and whether the log is broken
 * anywhere after its first one. A break before that one takes nothing of this
 * intent away: were its preparation cut, its first receipt would not be one.
 */
function receiptsOf(log: Receipt[] | null, id: string, params_digest: string | undefined): Pick<OutcomeParts, "receipts" | "receipts_broken"> {
  if (log === null) return { receipts: null, receipts_broken: true };
  const holds = (r: Receipt | null) => {
    try {
      return r !== null && r.hash === `sha256:${sha256Hex(receiptHashInput(r))}`;
    } catch {
      return false;
    }
  };
  const first = log.findIndex((r) => r?.intent_id === id);
  const follows = (r: Receipt, before: Receipt | undefined) => before != null && r.seq === before.seq + 1 && r.prev_hash === before.hash;
  const broken = first >= 0 && log.some((r, i) => i >= first && (
    !holds(r) || (i > first && !follows(r, log[i - 1]))
    || (r.intent_id === id && params_digest !== undefined && r.params_digest !== params_digest)));
  return { receipts: log.filter((r) => r?.intent_id === id && holds(r) && (params_digest === undefined || r.params_digest === params_digest)), receipts_broken: broken };
}

/** Where a send stands: not at the signer yet, inside the signer call, or past it with a signature in hand. */
type SendStage = "before" | "signer" | "after";

/** One dispatch: the only way from "before" to "signer" runs the last checks. */
type Dispatch = {
  /** Asks the last checks, puts them beside the signer's copy and marks "signer". */
  toSigner(theirs: object): Promise<void>;
  /** Marks "after". */
  returned(): void;
  /** Before the kit itself sends what was signed. */
  beforeSending(): Promise<void>;
  /** An x402 payment only: the authorization on record is this call's own. */
  claimed(): void;
  /** From this time on (epoch ms) the last checks before signing refuse. */
  signBy(ms: number): void;
};

/** Where an intent of a request_id stands. */
type Standing = Pick<RequestState, "state" | "receipt" | "payment">;

/**
 * Version of the object bound into params_digest. 0.1.x bound only
 * { params, unsigned, usd_value } and had no `binding` key; execute refuses
 * such an intent with "prepare a new intent".
 */
const INTENT_BINDING_VERSION = 2;

/** The facts execute re-judges: an action's facts without the day's total, which the kit reads itself. */
type BoundFacts = Omit<PreflightFacts, "simulation" | "ttl_s" | "usd_spent_today">;

/** What prepare binds into params_digest (and so into the intent id's HMAC). */
type BoundIntent = {
  binding: typeof INTENT_BINDING_VERSION;
  params: unknown;
  unsigned: UnsignedPayload;
  /** The receipt sidecar read by usdSpentToday(); equals facts.usd_value. */
  usd_value: number | null;
  facts: BoundFacts;
  simulation: SimulationResult | null;
  ttl_s: number;
  summary: string;
  /** prepare's verdict. Advisory at execute: a refusal stands, an ok is judged again. */
  verdict: { ok: boolean; refusals: Refusal[] };
  fee_disclosure: FeeDisclosure | null;
  /** The policy network at prepare. Absent when the policy named none, and on an intent saved before it was recorded; execute never decides on it. */
  policy_network?: PolicyNetwork;
  /** Only when prepare was given a request_id: the id, the policy network then, and the digest of the terms asked for. */
  request?: { id: string; policy_network: string; terms_digest: string };
};

/**
 * The action's facts as bound: without usd_spent_today (the kit reads it), and
 * with any non-finite number turned into null, which the pre-flight reads the
 * same way (unknown) and which canonicalJson can write.
 */
function bindableFacts(facts: PrepareBuild["facts"]): BoundFacts {
  const { usd_spent_today: _kitReadsIt, ...rest } = facts;
  void _kitReadsIt;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rest)) out[k] = typeof v === "number" && !Number.isFinite(v) ? null : v;
  return out as BoundFacts;
}

/** The hash or signature a receipt names a send by. A typed-data signature stays in the receipt. */
function sendRef(r: Receipt): string | undefined {
  return r.tx_hash ?? r.signature ?? r.safe_tx_hash ?? undefined;
}

/** " (hash or signature)" of a receipt, or "". */
function refOf(r: Receipt): string {
  const ref = sendRef(r);
  return ref ? ` (${ref})` : "";
}

/** A receipt that says the payload reached the signer: `executed`, or `failed` (uncertain, counted). */
function isSend(r: Receipt): boolean {
  return r.status === "executed" || r.status === "failed";
}

/** The USD value bound into a stored intent, or null when it is not a finite number >= 0. */
function boundUsd(record: IntentRecord): number | null {
  const usd = (record.params as { usd_value?: unknown } | null)?.usd_value;
  return typeof usd === "number" && Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/** Every copy in the record that execute or a receipt reads equals its bound counterpart. */
function matchesBinding(record: IntentRecord, b: BoundIntent): boolean {
  const same = (x: unknown, y: unknown) => canonicalJson(x ?? null) === canonicalJson(y ?? null);
  const i = record.intent;
  return same(record.unsigned, b.unsigned)
    && same(i.unsigned, b.unsigned)
    && i.summary === b.summary
    && same(i.policy, b.verdict)
    && same(i.simulation, b.simulation)
    && same(i.fee_disclosure, b.fee_disclosure)
    && same(i.policy_network, b.policy_network);
}

