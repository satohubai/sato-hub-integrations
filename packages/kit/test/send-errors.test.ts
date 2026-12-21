// Review findings 5 and 10: what an uncertain send says, and whose "not sent" counts.
// The key and the signed transaction below are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HttpRequestError } from "viem";
import { SignerNotSentError } from "../src/signers/index.js";
import type { Signer } from "../src/types.js";
import { SOL_SIG, STORE_KINDS, inTemp, spendKit, spentToday, stubSigner, thrown } from "./spend-fixtures.js";

const FAKE_KEY = "fakekey0123456789abcdef0123456789";
const RPC_URL = `https://base-mainnet.example.invalid/v2/${FAKE_KEY}`;
const RAW_TX = `0x02f8${"7a".repeat(120)}`;

async function uncertainFrom(cause: Error) {
  let out!: Error & { cause?: unknown };
  await inTemp(async (dir) => {
    const kit = spendKit(STORE_KINDS["file store"]!(dir), stubSigner([], { async sendTransaction() { throw cause; } }));
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    out = await thrown(kit.execute({ intent_id }));
  });
  assert.equal(out.name, "UncertainSendError");
  return out;
}

test("finding 5: an uncertain send does not repeat the RPC URL or the signed transaction (viem's HttpRequestError)", async () => {
  const cause = new HttpRequestError({ url: RPC_URL, status: 502, details: "bad gateway", body: { method: "eth_sendRawTransaction", params: [RAW_TX] } });
  assert.ok(cause.message.includes(FAKE_KEY) && cause.message.includes(RAW_TX), "the fixture must carry what is being redacted");
  const e = await uncertainFrom(cause);
  assert.ok(!e.message.includes(FAKE_KEY), e.message);
  assert.ok(!e.message.includes(RAW_TX), e.message);
  assert.ok(e.message.includes(cause.shortMessage), "viem's own short message is kept");
  assert.equal(e.cause, cause, "the full error stays on `cause`");
});

test("finding 10: 'not sent' is honoured only from the signer call, not from the Safe POST or an RPC send after signing", async () => {
  const claim = () => new SignerNotSentError("claims nothing was sent");
  const cases: Array<{ action: string; signer: Partial<Signer>; counted: number; o?: Parameters<typeof spendKit>[2] }> = [
    { action: "test.spend_evm_tx", signer: { async sendTransaction() { throw claim(); } }, counted: 0 },
    { action: "test.spend_safe", signer: {}, counted: 60, o: { fetch: (async () => { throw claim(); }) as typeof fetch } },
    {
      action: "test.spend_solana_tx", counted: 60,
      signer: { sendSolanaTransaction: undefined, async signSolanaTransaction() { return { transaction_base64: "AA==", signature: SOL_SIG }; } },
      o: { solanaRpc: () => ({ async request() { throw claim(); } }) },
    },
  ];
  for (const c of cases) {
    await inTemp(async (dir) => {
      const kit = spendKit(STORE_KINDS["file store"]!(dir), stubSigner([], c.signer), c.o);
      const { intent_id } = await kit.prepare(c.action, { n: 1 });
      const e = await thrown<{ send_state?: string }>(kit.execute({ intent_id }));
      assert.equal(e.send_state, c.counted ? "uncertain" : undefined, c.action);
      assert.equal(await spentToday(kit), c.counted, c.action);
    });
  }
});

test("finding 5: a plain error, and a shortMessage that itself holds a URL or long hex, are redacted too", async () => {
  const texts = [
    `POST ${RPC_URL} failed while sending ${RAW_TX}`,
    `wss://node.example.invalid/ws/${FAKE_KEY} closed`,
    `invalid project id 0123456789abcdef0123456789abcdef`,
  ];
  for (const text of texts) {
    for (const cause of [new Error(text), Object.assign(new Error("outer"), { shortMessage: text })]) {
      const e = await uncertainFrom(cause);
      for (const secret of [FAKE_KEY, RAW_TX, "0123456789abcdef0123456789abcdef"]) assert.ok(!e.message.includes(secret), e.message);
    }
  }
  const to = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
  assert.ok((await uncertainFrom(new Error(`nonce too low for ${to}`))).message.includes(`nonce too low for ${to}`), "an address is kept");
});
