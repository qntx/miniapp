import type { MiniAppClient } from "../client/index.ts";
import type {
  RequestInvoiceArgs,
  SignedNostrEvent,
  UnsignedNostrEvent,
  WeblnInfo,
} from "../protocol/index.ts";

/** NIP-07 (`window.nostr`, without deprecated NIP-04) and WebLN (`window.webln`) providers. */
export type MiniAppGlobals = {
  readonly nostr: {
    readonly getPublicKey: () => Promise<string>;
    readonly signEvent: (event: UnsignedNostrEvent) => Promise<SignedNostrEvent>;
    readonly nip44: {
      readonly encrypt: (pubkey: string, plaintext: string) => Promise<string>;
      readonly decrypt: (pubkey: string, ciphertext: string) => Promise<string>;
    };
  };
  readonly webln: {
    readonly enable: () => Promise<void>;
    readonly getInfo: () => Promise<WeblnInfo>;
    readonly sendPayment: (paymentRequest: string) => Promise<{ readonly preimage: string }>;
    readonly makeInvoice: (
      args: RequestInvoiceArgs,
    ) => Promise<{ readonly paymentRequest: string }>;
  };
};

type GlobalTarget = typeof globalThis | { nostr?: unknown; webln?: unknown };

const owners = new WeakMap<GlobalTarget, MiniAppGlobals>();

function buildProviders(client: MiniAppClient): MiniAppGlobals {
  return {
    nostr: {
      getPublicKey: async () => client.request<string>("nostr", "getPublicKey"),
      signEvent: async (event: UnsignedNostrEvent) =>
        client.request<SignedNostrEvent>("nostr", "signEvent", event),
      nip44: {
        encrypt: async (pubkey: string, plaintext: string) =>
          client.request<string>("nostr", "nip44.encrypt", [pubkey, plaintext]),
        decrypt: async (pubkey: string, ciphertext: string) =>
          client.request<string>("nostr", "nip44.decrypt", [pubkey, ciphertext]),
      },
    },
    webln: {
      enable: async (): Promise<void> => {
        // oxlint-disable-next-line typescript/no-restricted-types -- WebLN enable wire result allows null
        await client.request<boolean | null>("webln", "enable");
      },
      getInfo: async () => client.request<WeblnInfo>("webln", "getInfo"),
      sendPayment: async (paymentRequest: string) =>
        client.request<{ readonly preimage: string }>("webln", "sendPayment", paymentRequest),
      makeInvoice: async (args: RequestInvoiceArgs) =>
        client.request<{ readonly paymentRequest: string }>("webln", "makeInvoice", args),
    },
  };
}

/** Install `nostr` (NIP-44 only, no NIP-04) and `webln` globals once per target object. */
export function installMiniAppGlobals(
  client: MiniAppClient,
  target: GlobalTarget = globalThis,
): () => void {
  if (owners.has(target)) {
    throw new TypeError("Miniapp providers already installed");
  }
  const values = buildProviders(client);
  const keys = ["nostr", "webln"] as const;
  const previous = keys.map((key) => [key, Object.getOwnPropertyDescriptor(target, key)] as const);
  for (const [key, descriptor] of previous) {
    if (
      descriptor === undefined ? !Object.isExtensible(target) : descriptor.configurable !== true
    ) {
      throw new TypeError(`Cannot replace ${key}`);
    }
  }
  for (const key of keys) {
    Object.defineProperty(target, key, { configurable: true, value: values[key] });
  }
  owners.set(target, values);
  return () => {
    if (owners.get(target) !== values) {
      return;
    }
    owners.delete(target);
    for (const [key, descriptor] of previous) {
      if (descriptor === undefined) {
        Reflect.deleteProperty(target, key);
      } else {
        Object.defineProperty(target, key, descriptor);
      }
    }
  };
}
