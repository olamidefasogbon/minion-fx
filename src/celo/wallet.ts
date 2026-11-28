import type { Address, Hex } from "../core/types.js";
import type { TypedDataInput } from "./textile.js";

export interface WalletCall {
  to: Address;
  data?: Hex;
  value?: bigint;
}

/** What the executor needs from a wallet. Implemented by the Altana session wallet. */
export interface WalletPort {
  readonly address: Address;
  /** Sends the calls as one operation and resolves with the confirmed transaction hash. */
  sendCalls(calls: WalletCall[]): Promise<{ txHash: Hex }>;
  signTypedData?(typedData: TypedDataInput): Promise<Hex>;
}
