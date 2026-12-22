// Policy values that hold more than a walk over their entries shows. Every place
// that reads a policy has to refuse them by name: what it cannot list, it cannot apply.
import { runInNewContext } from "node:vm";

type Made = [what: string, make: () => unknown, observed: string];

const CAP = { "base-sepolia:ETH": "1000" };
const LISTED = { "base-sepolia:USDC": "5000000" };
const bare = (o: object) => Object.assign(Object.create(null) as object, o);

/** For max_per_trade. Each holds a cap of 1000 on base-sepolia:ETH that `Object.keys` does not give, or could hold one. */
export const HIDDEN_CAPS: Made[] = [
  ["an inherited cap beside one of its own", () => Object.assign(Object.create(CAP) as object, LISTED), "not a plain object"],
  ["defaults given as __proto__", () => ({ __proto__: CAP, ...LISTED }), "not a plain object"],
  ["a Map", () => new Map(Object.entries(CAP)), "not a plain object"],
  ["a Map with an own key", () => Object.assign(new Map(Object.entries(CAP)), LISTED), "not a plain object"],
  ["nothing of its own, and caps on a prototype without one", () => Object.create(bare(CAP)), "not a plain object"],
  ["a cap of its own, and caps on a prototype without one", () => Object.assign(Object.create(bare(CAP)) as object, LISTED), "not a plain object"],
  ["a class with a getter", () => new (class { get "base-sepolia:ETH"() { return "1000"; } })(), "not a plain object"],
  ["an object of another realm", () => runInNewContext("({ 'base-sepolia:ETH': '1000' })"), "not a plain object"],
  ["a key that is not enumerable", () => Object.defineProperty({}, "base-sepolia:ETH", { value: "1000" }), "an object with a hidden key"],
  ["a key that is not enumerable beside one that is", () => Object.defineProperty({ ...LISTED }, "base-sepolia:ETH", { value: "1000" }), "an object with a hidden key"],
  ["a getter that is not enumerable", () => Object.defineProperty({}, "base-sepolia:ETH", { get: () => "1000" }), "an object with a hidden key"],
  ["a symbol as a key", () => ({ ...LISTED, [Symbol("base-sepolia:ETH")]: "1000" }), "an object with a symbol as a key"],
];

/** For the allow_* lists. Each has no entries, which reads as "any", or could be read in two ways. */
export const HIDDEN_LISTS: Made[] = [
  ["entries under names", () => Object.assign([], { base: true }), "a list with something beside its entries"],
  ["a name that is not enumerable", () => Object.defineProperty([], "base", { value: true }), "a list with something beside its entries"],
  ["a symbol", () => Object.assign([], { [Symbol("base")]: true }), "a list with something beside its entries"],
  ["entries it inherits", () => Object.setPrototypeOf([], ["base"]), "not a plain list"],
  ["a class of its own", () => new (class extends Array { get base() { return true; } })(), "not a plain list"],
  ["a way of its own to look for an entry", () => Object.assign(["ethereum"], { some: () => true }), "a list with something beside its entries"],
  ["a list of another realm", () => runInNewContext("[]"), "not a plain list"],
];
