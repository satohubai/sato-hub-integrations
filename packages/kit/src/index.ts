export * from "./spec/index.js";
export * from "./version.js";
export type * from "./types.js";
export * from "./policy/index.js";
export * from "./signers/index.js";
export * from "./intent/index.js";
export * from "./receipts/index.js";
export * from "./actions/index.js";
export { createKit } from "./kit.js";
export { UncertainSendError, SentNotRecordedError, sendErrorDetails } from "./send-errors.js";
export type { SendErrorDetails, SendReference } from "./send-errors.js";
export type { KitOptions, SimulateTx } from "./kit.js";
export type { ActionOutcome, OutcomeDecision, OutcomeReference, OutcomeStage } from "./outcome/view.js";
export type { StepEntry, StoppedBy } from "./outcome/steps.js";
export type { PaidResource, PaymentEntry, PaymentState, SellerClaim, YesNoUnknown } from "./x402/record.js";

// Named for discoverability (also reachable through the star exports above).
export { humanApprove, ApprovalRefusedError } from "./signers/index.js";
export { loadOrCreateIntentSecret, verifyIntentId } from "./intent/index.js";

// M1: the one tool surface, the shared config loader, and the doors built on them.
export * from "./surface/index.js";
export { ACTION_MODULES, KIT_MODULES, ModuleNotEnabledError, parseKitModules } from "./modules.js";
export type { KitModule } from "./modules.js";
export { chosenModules, loadKitFromEnv, modeFromEnv, rpcEnvName, KitConfigError, DEFAULT_FORK_RPC_URL, SATO_DIR, POLICY_FILE } from "./config/index.js";
export type { LoadKitOptions, LoadedKit } from "./config/index.js";

// Phase 2 wave 2: typed_data (Safe Transaction Service) and solana_tx payloads.
export { solanaJsonRpc, simulateSolanaTx, sendSignedSolanaTx, SolanaRpcError, SOLANA_MAINNET_GENESIS_HASH, SOLANA_DEVNET_GENESIS_HASH } from "./solana/index.js";
export { associatedTokenAddress, findProgramAddress, readTransaction, base58Encode, base58Decode } from "./solana/codec.js";
export { proposeToSafeTxService, safeProposalUrl, typedDataHash } from "./safe/index.js";
export { resolveSafeTxService, safeApiKeyFor, SAFE_API_KEY_ENV } from "./safe/service.js";
export { TYPED_DATA_NO_SIMULATION_REASON } from "./kit.js";
export type { SimulateSolanaTx } from "./kit.js";
