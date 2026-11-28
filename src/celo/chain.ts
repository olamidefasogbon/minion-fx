import { createPublicClient, erc20Abi, http, parseAbiItem } from "viem";
import { celo } from "viem/chains";
import { TokenRegistry, type TokenInfo } from "../core/tokens.js";
import type { Address, Deposit } from "../core/types.js";

export function makeCeloClient(rpcUrl: string) {
  return createPublicClient({ chain: celo, transport: http(rpcUrl) });
}
export type CeloClient = ReturnType<typeof makeCeloClient>;

/** Reads `decimals()` for every configured token from the chain. Nothing about decimals is hardcoded. */
export async function resolveTokens(client: CeloClient, configured: { symbol: string; address: Address }[]): Promise<TokenRegistry> {
  const infos: TokenInfo[] = [];
  for (const t of configured) {
    const decimals = await client.readContract({ address: t.address, abi: erc20Abi, functionName: "decimals" });
    infos.push({ symbol: t.symbol, address: t.address, decimals: Number(decimals) });
  }
  return new TokenRegistry(infos);
}

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

/**
 * Transfers of `token` into `owner` between two blocks. Callers should pass a toBlock a few
 * confirmations behind head and persist a cursor. Idempotency comes from Deposit.id.
 */
export async function fetchDeposits(
  client: CeloClient,
  args: { token: TokenInfo; owner: Address; fromBlock: bigint; toBlock: bigint },
): Promise<Deposit[]> {
  if (args.toBlock < args.fromBlock) return [];
  const logs = await client.getLogs({ address: args.token.address, event: TRANSFER, args: { to: args.owner }, fromBlock: args.fromBlock, toBlock: args.toBlock });
  const deposits: Deposit[] = [];
  const blockTimes = new Map<bigint, number>();
  for (const log of logs) {
    if (log.transactionHash === null || log.logIndex === null || log.blockNumber === null) continue;
    const value = log.args.value;
    const from = log.args.from;
    if (value === undefined || from === undefined) continue;
    // Ignore transfers the wallet made to itself.
    if (from.toLowerCase() === args.owner.toLowerCase()) continue;
    let ts = blockTimes.get(log.blockNumber);
    if (ts === undefined) {
      const block = await client.getBlock({ blockNumber: log.blockNumber });
      ts = Number(block.timestamp) * 1000;
      blockTimes.set(log.blockNumber, ts);
    }
    deposits.push({ id: `${log.transactionHash}:${log.logIndex}`, token: args.token.symbol, amount: value, from: from as Address, txHash: log.transactionHash, logIndex: log.logIndex, blockTime: ts });
  }
  return deposits;
}

export async function readAllowance(client: CeloClient, token: Address, owner: Address, spender: Address): Promise<bigint> {
  return client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
}
