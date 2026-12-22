// The `payment` meta tool, shared by every door: where an x402 payment stands.
import type { Kit } from "../types.js";
import type { PaymentState } from "../x402/record.js";

/** The four facts of a payment, for a one-line result. No text of the seller's. */
export function paymentWords(p: PaymentState): string {
  return `payment signed ${p.signed}, sent ${p.sent}, settled ${p.settled}, delivered ${p.delivered}`;
}

/**
 * A call of the tool. It signs nothing new. With `ask_again` it sends the same
 * authorization to the seller again, only when the chain shows that the payment
 * settled. That can rest on a block that is not final yet, or on a wrong answer
 * of the RPC: then the seller could still settle it, once, for the same amount
 * and to the same payee.
 */
export function lookAtPayment(kit: Pick<Kit, "payment">, args: Record<string, unknown>): Promise<PaymentState> {
  return kit.payment(args.intent_id as string, args.ask_again === true ? { ask_again: "if_settled" } : {});
}
