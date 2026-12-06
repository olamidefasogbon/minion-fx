import {
  CELO,
  createClient,
  deserializeSession,
  serializeSession,
  signerFromPrivateKey,
  type Client,
  type Session,
  type SerializedSession,
  type SessionPermissions,
  type SpendPermission,
  type Signer,
} from "@altananetwork/sdk";
import { generatePrivateKey } from "viem/accounts";
import type { Policy } from "../core/policy.js";
import type { TokenRegistry } from "../core/tokens.js";
import type { Address, Hex } from "../core/types.js";
import type { WalletCall, WalletPort } from "./wallet.js";
import { TEXTILE_REACTOR } from "./config.js";
import type { TypedDataInput } from "./textile.js";

export function makeAltanaClient(opts: { attributionCode: string; agentName: string; agentDescription: string; agentEndpoint?: string }): Client {
  return createClient({
    chains: [CELO],
    // Every transaction sent with execute carries an ERC-8021 tag: "altana,<your code>".
    appCode: opts.attributionCode,
    // Altana registers an ERC-8004 identity for a new wallet after its first action.
    agentIdentity: { name: opts.agentName, description: opts.agentDescription, ...(opts.agentEndpoint ? { endpoint: opts.agentEndpoint } : {}) },
  });
}

/**
 * Least-privilege permissions for a session, built from the owner's policy:
 *  - calls: only the tokens the policy touches, only the functions needed, plus Textile's reactor
 *  - spend: a per-day cap on the income token (the policy's daily cap) and on each target token
 * The chain enforces this and the owner can revoke it with one transaction.
 *
 * KNOWN LIMIT: a call permission can name a contract and function but not the recipient, so the
 * payee allowlist is enforced by the Sentinel (software), not by the account. The spend caps are
 * what bound the damage if the agent's key were stolen.
 */
export function permissionsFor(policy: Policy, tokens: TokenRegistry, targetDailyCaps: Record<string, bigint>): SessionPermissions {
  const transfer = "transfer(address,uint256)";
  const approve = "approve(address,uint256)";
  const targets = [...new Set(policy.splits.map((s) => s.toToken).filter((t): t is string => !!t))];
  const income = tokens.get(policy.incomeToken);

  const calls: SessionPermissions["calls"] = [
    { to: income.address, signature: transfer },
    { to: income.address, signature: approve },
    ...targets.map((t) => ({ to: tokens.get(t).address, signature: transfer })),
    { to: TEXTILE_REACTOR },
  ];
  const spend: SpendPermission[] = [{ token: income.address, limit: policy.caps.perDay, period: "day" }];
  for (const t of targets) {
    const cap = targetDailyCaps[t];
    if (cap === undefined) throw new Error(`set a daily cap for ${t} (base units) when granting the session`);
    spend.push({ token: tokens.get(t).address, limit: cap, period: "day" });
  }
  return { calls, spend };
}

export interface GrantBundle {
  /** Public half of the session, safe to store. */
  serialized: SerializedSession;
  /** The agent's session private key. The server stores it encrypted. */
  sessionKey: Hex;
  wallet: Address;
  expiry: number;
}

/**
 * Run by the OWNER side (the person holding the wallet's admin signer): grant the agent a scoped
 * session. The agent's session key is generated here and handed to the server in a bundle.
 */
export async function grantAgentSession(
  client: Client,
  args: {
    adminSigner: Signer;
    wallet: { address: Address };
    permissions: SessionPermissions;
    expirySeconds: number;
    /** Tokens the session may pay relay fees in. Each gets a daily spend cap, or the session cannot pay fees in it. */
    feeTokens?: Address[];
    /** Daily cap, in smallest units, for each fee token that does not already have a spend cap. */
    feeSpendLimit?: bigint;
  },
): Promise<GrantBundle> {
  const sessionKey = generatePrivateKey();
  const expiry = Math.floor(Date.now() / 1000) + args.expirySeconds;
  const granted = await client.grantSession({ wallet: args.wallet, signer: args.adminSigner, permissions: args.permissions, expiry, sessionSigner: signerFromPrivateKey(sessionKey), ...(args.feeTokens ? { feeToken: args.feeTokens } : {}), ...(args.feeSpendLimit !== undefined ? { feeSpendLimit: args.feeSpendLimit } : {}) });
  if (granted.status !== "granted") throw new Error(`grant failed: ${JSON.stringify(granted.legs.map((l) => ({ chain: l.chainId, kind: l.kind, status: l.status, reason: l.reason })))}`);
  return { serialized: serializeSession(granted), sessionKey, wallet: args.wallet.address, expiry };
}

/** The server-side wallet: acts only through the granted session. It never holds the owner's admin key. */
export class AltanaSessionWallet implements WalletPort {
  readonly address: Address;
  private readonly session: Session;

  constructor(private readonly client: Client, bundle: { serialized: SerializedSession; sessionKey: Hex }) {
    this.session = deserializeSession(bundle.serialized, signerFromPrivateKey(bundle.sessionKey));
    this.address = this.session.walletAddress;
  }

  get expiry(): number {
    return this.session.expiry;
  }

  async sendCalls(calls: WalletCall[]): Promise<{ txHash: Hex }> {
    const res = await this.client.execute({ session: this.session, calls: calls.map((c) => ({ to: c.to, value: c.value ?? 0n, data: c.data ?? "0x" })) });
    if (res.status === "CONFIRMED" && res.transactionHash) return { txHash: res.transactionHash };
    // PENDING can still land later, so it is NOT safe to retry. Report it as a hard stop for a human.
    throw new Error(`wallet call ${res.callsId} ended ${res.status}${res.transactionHash ? ` (tx ${res.transactionHash})` : ""}`);
  }

  async signTypedData(typedData: TypedDataInput): Promise<Hex> {
    return this.client.signOrderTypedData({ session: this.session, typedData: typedData as never });
  }
}
