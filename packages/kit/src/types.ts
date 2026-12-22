/**
 * The shared seams of @satohub/kit. Every builder folder (policy, signers,
 * intent/receipts, actions) codes against these types; only the skeleton
 * owner edits this file.
 */
import type { PublicClient } from "viem";
import type {
  ActionDescriptor,
  ExecuteRequest,
  FeeDisclosure,
  OdaChain,
  PolicyNetwork,
  PreparedIntent,
  Receipt,
  Refusal,
  SatoPolicy,
  SimulationResult,
  UnsignedEvmTx,
  UnsignedPayload,
  UnsignedSolanaTx,
} from "./spec/index.js";
import type { KitModule } from "./modules.js";
import type { OutsideCatalog } from "./outside/catalog.js";
import type { StopCheck, StopState } from "./stop.js";
import type { StepEntry } from "./outcome/steps.js";
import type { ActionOutcome } from "./outcome/view.js";
import type { PaymentEntry, PaymentState } from "./x402/record.js";

/** Wall clock in epoch milliseconds. Injected so tests are deterministic. */
export type Clock = () => number;

/** The fetch the kit uses for every HTTP call. Injected so tests replay fixtures. */
export type KitFetch = typeof fetch;

/** Returns a viem PublicClient for a chain. In fork mode it points at an anvil URL. */
export type RpcProvider = (chain: OdaChain) => PublicClient;

/** The two Solana clusters an UnsignedSolanaTx may name. */
export type SolanaCluster = UnsignedSolanaTx["chain"];

/**
 * The minimal Solana JSON-RPC seam the kit uses (simulateTransaction,
 * sendTransaction, getGenesisHash). `request` returns the JSON-RPC `result`
 * and throws on a JSON-RPC `error`. Injected so tests use a fake; see
 * `solanaJsonRpc(url)` for the fetch-backed implementation.
 */
export interface SolanaRpc {
  request(method: string, params: readonly unknown[]): Promise<unknown>;
}

/** Returns the Solana RPC for a cluster. Optional on the kit; additive in Phase 2 wave 2. */
export type SolanaRpcProvider = (chain: SolanaCluster) => SolanaRpc;

/** A Solana transaction after signing: the signed wire bytes (base64) and its base58 signature. */
export type SignedSolanaTx = { transaction_base64: string; signature: string };

/** EIP-712 typed data as handed to a signer. */
export type TypedDataInput = {
  domain: Record<string, unknown>;
  types: Record<string, ReadonlyArray<{ name: string; type: string }>>;
  primaryType: string;
  message: Record<string, unknown>;
};

/** A policy expressed in a signer's own native format. This is where ENFORCEMENT lives. */
export type NativeSignerPolicy = {
  format: "cdp" | "ows" | "privy" | "turnkey" | "safe";
  document: unknown;
};

/** A group of networks that share one account format and one transaction format. */
export type SignerFamily = "evm" | "solana";

/** What a signer can be asked to do. */
export type SignerOperation = "send_transaction" | "sign_transaction" | "sign_typed_data";

/**
 * Who submits the result of an operation: the signer itself, the kit, or
 * someone else (the caller gets a signed payload and the kit never sends it).
 */
export type SignerSubmitter = "signer" | "kit" | "elsewhere";

/** What a signer states about one network family. A missing field reads as "not stated". */
export type SignerFamilyFacts = {
  /**
   * The account it signs for: a 0x address (evm) or a base58 public key
   * (solana). When stated, execute compares it with the account the intent was
   * prepared for, and refuses before anything is signed when they differ.
   */
  account?(chain?: OdaChain): Promise<string>;
  /** Every operation it supports here, with who submits the result. When stated, one not listed is refused. */
  operations?: Partial<Record<SignerOperation, SignerSubmitter>>;
  /**
   * EVM only. true = the account is the address of the key itself, so execute
   * checks that a typed-data signature is 64 or 65 bytes and recovers to it.
   * Leave it out for a contract account (ERC-1271, ERC-6492), whose signature
   * does not and can be longer: then any whole number of bytes is taken.
   */
  account_is_key?: boolean;
};

/** One control enforced OUTSIDE the process the agent runs in. */
export type SignerControl = {
  /** What is enforced, in plain words. */
  control: string;
  /** Who enforces it. */
  by: string;
  /** if_configured = only when the owner has set it up there. The kit cannot see whether it is. */
  applies: "always" | "if_configured";
};

/**
 * What a signer states about itself. SELF-DECLARED, like `testOnly`: the kit
 * uses it to refuse what the signer says it cannot do, and never as proof of a
 * control. Every field is optional, and a missing one reads as "not stated".
 */
export type SignerDescription = {
  /** Every network family it serves. When stated, a payload for another family is refused. */
  families?: { evm?: SignerFamilyFacts; solana?: SignerFamilyFacts };
  /** Controls enforced outside this process. An empty list says there are none. */
  enforces?: readonly SignerControl[];
  /** Checks this adapter makes in the agent's own process. Code that holds the key can go around them. */
  checks?: readonly string[];
  /** Whether each action is put to a person first. */
  approval?: "each_action" | "none";
};

/**
 * Holds (or reaches) the key. The kit's policy is a pre-flight that explains
 * refusals; the signer (and its native policy, when present) is what enforces.
 *
 * This is the EVM signer, as in 0.1.1, with optional Solana methods. A signer
 * with no EVM account is a `SolanaSigner`; createKit takes either (`AnySigner`).
 */
export interface Signer {
  kind: "viem-local" | "ows" | "cdp" | "human-approve" | "solana-local";
  address(chain: OdaChain): Promise<`0x${string}`>;
  sendTransaction(tx: UnsignedEvmTx): Promise<{ tx_hash: `0x${string}` }>;
  signTypedData(td: TypedDataInput): Promise<`0x${string}`>;
  /**
   * OPTIONAL (Phase 2 wave 2). Signs a serialized unsigned Solana transaction
   * and returns it signed, without sending it. A signer without this (and
   * without sendSolanaTransaction) cannot execute a solana_tx intent.
   */
  signSolanaTransaction?(tx: UnsignedSolanaTx): Promise<SignedSolanaTx>;
  /** OPTIONAL (Phase 2 wave 2). Signs and sends a Solana transaction; returns its base58 signature. */
  sendSolanaTransaction?(tx: UnsignedSolanaTx): Promise<{ signature: string }>;
  nativePolicy?: NativeSignerPolicy;
  /**
   * OPTIONAL (additive). True only for a signer meant for forks, testnets or
   * devnet that refuses everything else: transactions for any other chain, and
   * typed data not bound to one of its chain ids. Such a signer may run with the
   * in-memory intent store and receipt log; any other signer needs durable ones,
   * or execute refuses (the daily USD total would otherwise read zero after a
   * restart). Absent = can move real funds.
   *
   * SELF-DECLARED: the kit cannot check it. Under a `fork` or `testnet` policy
   * execute refuses a payload for a mainnet (`network_mainnet_not_enabled`),
   * except when the signer sets this, so a signer that sets it and still signs
   * for a mainnet removes that refusal.
   */
  testOnly?: boolean;
  /** OPTIONAL (additive). What this signer states about itself; see `describeSigner`. Absent = nothing stated. */
  signerDescription?: SignerDescription;
}

/**
 * A signer for Solana only. It has no EVM methods: code that needs an EVM
 * account asks `evmSigner(signer)`, which is null for this one.
 */
export interface SolanaSigner {
  kind: Signer["kind"];
  address?: undefined;
  sendTransaction?: undefined;
  signTypedData?: undefined;
  /** Signs a serialized unsigned Solana transaction and returns it signed, without sending it. */
  signSolanaTransaction?(tx: UnsignedSolanaTx): Promise<SignedSolanaTx>;
  /** Signs and sends a Solana transaction; returns its base58 signature. */
  sendSolanaTransaction?(tx: UnsignedSolanaTx): Promise<{ signature: string }>;
  nativePolicy?: NativeSignerPolicy;
  /** As on `Signer`. */
  testOnly?: boolean;
  signerDescription?: SignerDescription;
}

/** What createKit takes: an EVM signer (with or without Solana methods), or a Solana-only one. */
export type AnySigner = Signer | SolanaSigner;

/** The facts an action hands the pre-flight evaluator. */
export type PreflightFacts = {
  /** ODA id of the action. */
  action: string;
  chain: OdaChain;
  network: PolicyNetwork;
  /** Token symbol or address, as policy lists name it. */
  token?: string;
  /** Base units as a decimal string. */
  token_amount_base_units?: string;
  /** USD value of this trade; null = price unknown (rule unknown_price). */
  usd_value: number | null;
  /** USD already spent in the current UTC day; null = unknown. */
  usd_spent_today: number | null;
  contract?: string;
  recipient?: string;
  /** Address granted (or losing) an allowance or operator approval. Informational: no rule reads it. */
  spender?: string;
  venue?: string;
  slippage_bps?: number;
  /** null = not simulated (rule simulation_required). */
  simulation: SimulationResult | null;
  /** Requested intent lifetime in seconds. */
  ttl_s: number;
};

export type PreflightResult = { ok: boolean; refusals: Refusal[] };

/**
 * Pure: same policy + facts -> same result. Implemented in src/policy/preflight.ts.
 * Not async. An answer without `ok: true` and with no refusals is a refusal: the
 * kit lists it under `unknown_verdict`, and does the same with an entry that
 * names no rule. For an x402 payment and typed data the kit sets
 * `simulation_required` and `simulation_failed` aside, so there `ok: false` with
 * only those is allowed. To refuse one, list a refusal under another rule.
 *
 * `policy` is the live object given to `createKit`, not a copy: do not change
 * it. A change stays, and every later check goes by it. `facts` is a copy.
 *
 * The kit keeps `rule`, `limit`, `observed` and `message` of a refusal and no
 * other field. URLs and keys are taken out of the last three.
 */
export type EvaluatePreflight = (policy: SatoPolicy, facts: PreflightFacts) => PreflightResult;

/**
 * What prepare returns: the spec's PreparedIntent plus the network of the
 * policy it was prepared under. The network is also inside params_digest, so
 * the intent id's HMAC covers it. Absent on an intent saved before the kit
 * recorded it, and when the policy's network was missing or malformed; a reader
 * treats absent as "not mainnet".
 */
export type KitPreparedIntent = PreparedIntent & { policy_network?: PolicyNetwork };

/** What the intent store keeps per prepared intent. `intent_id` is the secret-bound HMAC id. */
export type IntentRecord = {
  intent: KitPreparedIntent;
  /** The action's params, exactly as digested into params_digest. */
  params: unknown;
  params_digest: string;
  unsigned: UnsignedPayload;
  nonce: string;
  /** Epoch ms. */
  expires_at_ms: number;
};

/** What the intent store keeps per request_id: which intent it made, and the digest of its terms. */
export type RequestRecord = { request_id: string; intent_id: string; terms_digest: string };

export type PrepareOptions = {
  /**
   * The caller's own id for this one request (a UUID, an order number). The
   * same id with the same terms gives back the intent made the first time and
   * its state, and never makes a second one; with changed terms prepare throws
   * IdempotencyConflictError. Store the id before calling prepare, and send it
   * again after a crash or an unclear answer. Refused with a durable store when
   * createKit got no `secret`.
   */
  request_id?: string;
};

/**
 * Where a request stands, as far as this kit's own `execute` goes. Only
 * `prepared` can still be executed. The kit cannot see an intent that went out
 * another way (another wallet, or a proposal made without `intents`): if you
 * sent it like that, do not retry on `prepared` or `expired`.
 *   prepared   this kit's execute has not sent it, and still can;
 *   refused    the policy refused it at prepare: this kit never sends it;
 *   expired    it ran out before this kit's execute sent it, and now it never will;
 *   in_flight  this kit object has it at the signer now;
 *   uncertain  it may have been sent, is at another process's signer, or was handed to Sato OS:
 *              check the chain. Not final: it turns executed or not_sent if that outcome is recorded;
 *   executed   the signer returned a hash or signature, which `receipt` has. Not proof of a result on
 *              chain: a transaction can still fail, typed data was only signed, a Safe transaction
 *              only proposed. An x402 payment: the resource was delivered, or the chain shows it
 *              paid; `payment` says which;
 *   not_sent   nothing was sent and this kit never will: a person declined, a check failed before
 *              signing, or the kit retired it because the policy's network changed. An x402 payment
 *              also when the chain shows that its authorization ran out unused.
 */
export type RequestStatus = "prepared" | "refused" | "expired" | "in_flight" | "uncertain" | "executed" | "not_sent";

export type RequestState = {
  request_id: string;
  /** True when an earlier prepare made this intent; false when this call did. */
  replayed: boolean;
  state: RequestStatus;
  /** The receipt behind `state`, or null when there is none (yet). */
  receipt: Receipt | null;
  /** false = the store is in memory: the request_id is forgotten when the process ends. */
  durable: boolean;
  /** An x402 payment only: what the kit has recorded of it. The chain is not read here; kit.payment() reads it. */
  payment?: PaymentState;
};

/** execute's result. `payment` is there for an x402 payment only, and is not part of the receipt or its hash. */
export type ExecuteResult = Receipt & { payment?: PaymentState };

export type PaymentOptions = {
  /**
   * Ask the seller for the resource again, with the SAME stored authorization.
   * Nothing new is signed, and the amount and the payee cannot change. `true`: also
   * when the payment is not known to have settled, and the seller may then settle
   * it (once at most: it is one authorization). "if_settled": only when the chain
   * shows that it settled. That can rest on a block that is not final yet, or on a
   * wrong answer of the RPC; the seller could then still settle it, once.
   */
  ask_again?: boolean | "if_settled";
};

/** prepare's result. `request` is present only when the caller gave a request_id. */
export type PreparedRequest = KitPreparedIntent & { request?: RequestState };

export interface IntentStore {
  put(record: IntentRecord): Promise<void>;
  get(intent_id: string): Promise<IntentRecord | null>;
  /** Atomic once: returns the record the first time, null on every later call. */
  consume(intent_id: string): Promise<IntentRecord | null>;
  /**
   * OPTIONAL (additive). True once consume() has taken this intent. The kit
   * counts a consumed intent with no outcome receipt yet (at the signer, or its
   * process stopped there) toward the daily USD total, from the UTC day it was
   * prepared to the UTC day it expires. Without it, only intents
   * this kit object has in flight are counted that way.
   */
  consumed?(intent_id: string): Promise<boolean>;
  /**
   * OPTIONAL (additive). Runs `fn` while holding this store's spend lock,
   * exclusive across every kit that shares the store (fileIntentStore: across
   * processes on one machine sharing the directory). The kit reads the day's
   * total, judges the current policy and consumes the intent inside it.
   * Without it, each kit object serialises only its own executes: two kits on
   * the store, even in one process, can both reserve the same budget. What a
   * repeated request_id answers rests on consume() alone, so `expired` and
   * `not_sent` hold without it; `prepared` can be out of date by the time it is
   * read, and execute then refuses the intent.
   */
  withLock?<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * OPTIONAL (additive). The record kept for a request_id, or null ONLY when
   * there is none. A record that is there and cannot be read must throw: null
   * lets prepare make a new intent, and so a second send. `prepare` refuses a
   * request_id on a store without getRequest, claimRequest and consumed.
   */
  getRequest?(request_id: string): Promise<RequestRecord | null>;
  /**
   * OPTIONAL (additive). Atomic create-once, across every kit on the store:
   * keeps `record` if its request_id has none yet, and returns the record that
   * holds the request_id afterwards (this one, or the earlier one). Never
   * replaces or removes one.
   */
  claimRequest?(record: RequestRecord): Promise<RequestRecord>;
  /**
   * OPTIONAL (additive). Atomic create-once: starts the record of an x402
   * payment for this intent and returns true, or returns false when there is one.
   * On the disk before it returns, because the signer is asked right after.
   * `execute` refuses an x402 payment on a store without claimPayment,
   * addPayment, getPayment and consumed.
   */
  claimPayment?(intent_id: string, first: PaymentEntry): Promise<boolean>;
  /** OPTIONAL (additive). Adds an entry at the end, on the disk before it returns. The record holds a signed payment: keep it as private as a key. */
  addPayment?(intent_id: string, entry: PaymentEntry): Promise<void>;
  /**
   * OPTIONAL (additive). Every entry in order, or null ONLY when there is no
   * record. One that is there and cannot be read must throw; a damaged entry
   * comes back as one whose `mac` does not hold.
   */
  getPayment?(intent_id: string): Promise<PaymentEntry[] | null>;
  /**
   * OPTIONAL (additive). Adds one line about an execute that ended, for
   * kit.outcome(). Asked after the send and its receipt; the kit waits a moment
   * for it at most, and an error or a slow answer changes nothing. No total and
   * no approval reads these lines.
   */
  addStep?(intent_id: string, entry: StepEntry): Promise<void>;
  /** OPTIONAL (additive). As getPayment, for those lines: null ONLY when there are none. */
  getSteps?(intent_id: string): Promise<StepEntry[] | null>;
  /** OPTIONAL (additive). false = lost on restart (memoryIntentStore). Absent = treated as durable. */
  durable?: boolean;
}

/** Receipt fields the log fills itself: schema, seq, prev_hash, hash. */
export type ReceiptDraft = Omit<Receipt, "schema" | "seq" | "prev_hash" | "hash">;

export interface ReceiptLog {
  append(draft: ReceiptDraft): Promise<Receipt>;
  read(): Promise<Receipt[]>;
  /** broken_at = seq of the first broken link, or null when the chain holds. */
  verify(): Promise<{ ok: boolean; broken_at: number | null }>;
  /** OPTIONAL (additive). false = lost on restart (memoryReceiptLog). Absent = treated as durable. */
  durable?: boolean;
}

/** Recorded responses for offline runs, keyed by the action's own fixture names. */
export type FixtureSource = {
  get(key: string): unknown | undefined;
};

export type ActionContext = {
  fetch: KitFetch;
  clock: Clock;
  rpc: RpcProvider;
  /** OPTIONAL (Phase 2 wave 2): Solana JSON-RPC, used to simulate and send solana_tx payloads. */
  solanaRpc?: SolanaRpcProvider;
  /** The configured signer when it has an EVM account, else absent (see `configuredSigner`). */
  signer?: Signer;
  /** OPTIONAL (additive). The configured signer whatever its family, so a refusal can name it. */
  configuredSigner?: AnySigner;
  policy: SatoPolicy;
  userAgent: string;
  fixtures?: FixtureSource;
  /** OPTIONAL (Phase 2 wave 3): resolved Safe Transaction Service settings (see safe/service.ts). */
  safeTxService?: { apiKey?: string; baseUrl: Partial<Record<string, string>> };
};

/**
 * Safe Transaction Service gateway settings. Nothing here is read from the
 * environment unless the caller opts in with `apiKeyFromEnv`.
 */
export type SafeTxServiceOptions = {
  /** API key for Safe's gateway, sent as `Authorization: Bearer <key>`. Never logged or put in a receipt. */
  apiKey?: string;
  /** When true and `apiKey` is unset, read the key from SAFE_API_KEY. Default false. */
  apiKeyFromEnv?: boolean;
  /** Gateway base URL per chain, replacing `https://api.safe.global/tx-service/<shortName>`. */
  baseUrl?: Partial<Record<string, string>>;
};

/**
 * `module` on an action of your own says which module it belongs to. It counts
 * only when a set of modules was chosen: an action that states none is then
 * refused. A built-in action has its modules from ACTION_MODULES.
 */
export type ReadAction<I = unknown, O = unknown> = {
  descriptor: ActionDescriptor;
  module?: KitModule;
  run(input: I, ctx: ActionContext): Promise<O>;
};

export type PrepareBuild = {
  params: unknown;
  unsigned: UnsignedPayload;
  facts: Omit<PreflightFacts, "simulation" | "ttl_s">;
  summary: string;
  fee_disclosure: FeeDisclosure | null;
};

export type PrepareAction<I = unknown> = {
  descriptor: ActionDescriptor;
  /** See ReadAction. */
  module?: KitModule;
  build(input: I, ctx: ActionContext): Promise<PrepareBuild>;
};

export type AnyAction = ReadAction<any, any> | PrepareAction<any>;

export type CreateKitOptions = {
  /**
   * Kept as the live object, not copied: each check reads it anew, so a change
   * made later counts from the next check. Every field must be there. The kit's
   * own check refuses one it reads that is missing or malformed; null is how a cap
   * says "none". `parsePolicyFile` fills in the defaults.
   */
  policy: SatoPolicy;
  /** HMAC secret binding intent ids. */
  secret: Uint8Array;
  signer?: AnySigner;
  rpc: RpcProvider;
  /** OPTIONAL (Phase 2 wave 2): Solana JSON-RPC for solana_tx simulation and sending. */
  solanaRpc?: SolanaRpcProvider;
  fetch?: KitFetch;
  clock?: Clock;
  actions?: readonly AnyAction[];
  intents?: IntentStore;
  receipts?: ReceiptLog;
  fixtures?: FixtureSource;
  userAgent?: string;
  /** OPTIONAL (Phase 2 wave 3): Safe Transaction Service API key and per-chain gateway base URLs. */
  safeTxService?: SafeTxServiceOptions;
  /**
   * OPTIONAL: the modules this kit may use (KIT_MODULES); research is always
   * added. Left out, nothing is held back. Chosen, an action of any other module
   * is not found, read, prepared or executed, an intent prepared earlier by a
   * wider kit included. Fixed for the life of the kit.
   */
  modules?: readonly KitModule[];
  /**
   * OPTIONAL (additive): the owner's stop, usually `fileStop(".sato")`. Asked
   * before an intent is made, before it is reserved, as the last step before the
   * signer is called, and before the kit sends what was signed. Anything but
   * `{ stopped: false }`, an error included, stops the kit. Left out, this kit
   * has no stop and does not see one that `sato-kit stop` set: createKit is not
   * told a project folder. `loadKitFromEnv` and the CLI always pass it.
   */
  stop?: StopCheck;
  /** OPTIONAL (additive): outside actions the owner's descriptors describe. The kit refuses each by name; none can be called. */
  outside?: OutsideCatalog;
};

export type Kit = {
  /** The outside actions this kit was told of, to list and describe. Absent when none were given. */
  readonly outside?: OutsideCatalog;
  /** The chosen modules, research included. Absent when none were chosen. */
  readonly modules?: readonly KitModule[];
  /** Whether the owner's stop is on, asked now. Never throws. Absent on a kit without `stop`. */
  readonly stopState?: () => Promise<StopState>;
  read<O = unknown>(id: string, input: unknown): Promise<O>;
  prepare(id: string, input: unknown, opts?: PrepareOptions): Promise<PreparedRequest>;
  execute(req: ExecuteRequest): Promise<ExecuteResult>;
  /**
   * Where an executed x402 payment stands: signed, sent, settled and delivered,
   * each on its own. Reads the stored record, and the chain when the kit has an
   * `rpc` and the policy network is not fork. It never signs; with `ask_again` it
   * sends the authorization that was already signed to the seller again. What the
   * chain shows is written to the stored record: a payment that is shown to have
   * run out unused leaves the daily USD total.
   */
  payment(intent_id: string, opts?: PaymentOptions): Promise<PaymentState>;
  /**
   * What happened to one intent: what was asked, the route, the policy's
   * decisions (rule names only), the simulation, and whether it was signed, sent,
   * confirmed and delivered, each on its own, with its references and what is not
   * known. Made from what is stored: it reads no chain, changes nothing and needs
   * no approval. It never has a signature, a key or an RPC address in it.
   */
  outcome(intent_id: string): Promise<ActionOutcome>;
  describe(id: string): ActionDescriptor;
  search(q: string): ActionDescriptor[];
  receipts: ReceiptLog;
};
