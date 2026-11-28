import { encodeFunctionData, erc20Abi } from "viem";
import type { Action, Address, Hex } from "../core/types.js";
import type { Clock, ExecutionContext, Executor } from "../core/ports.js";
import type { TokenRegistry } from "../core/tokens.js";
import type { SqliteStore } from "../infra/sqliteStore.js";
import { TEXTILE_REACTOR } from "./config.js";
import type { CeloClient } from "./chain.js";
import { readAllowance } from "./chain.js";
import type { TextileClient } from "./textile.js";
import type { WalletPort } from "./wallet.js";

/**
 * Turns plan actions into transactions for one owner. Safety rules enforced here:
 *  - idempotent: a key that already has a tx hash returns it and sends nothing
 *  - approvals go only to Textile's reactor (the address is pinned in config)
 *  - a firm quote is never broadcast after it expires
 *  - the approval confirms before the swap is sent
 */
export class CeloExecutor implements Executor {
  constructor(
    private readonly deps: {
      wallet: WalletPort;
      tokens: TokenRegistry;
      chain: CeloClient;
      textile: TextileClient;
      store: SqliteStore;
      clock: Clock;
      onPause: (reason: string) => Promise<void>;
    },
  ) {}

  async pause(reason: string): Promise<void> {
    await this.deps.onPause(reason);
  }

  async execute(action: Action, ctx: ExecutionContext): Promise<{ txHash: string }> {
    const { store, clock } = this.deps;
    const done = store.getExecution(ctx.idempotencyKey);
    if (done) return { txHash: done };

    let txHash: Hex;
    if (action.kind === "pay") txHash = await this.pay(action);
    else if (action.kind === "convert") txHash = await this.convert(action);
    else throw new Error("hold actions are not executed");

    store.saveExecution(ctx.idempotencyKey, ctx.jobId, txHash, clock.now());
    return { txHash };
  }

  private async pay(action: Extract<Action, { kind: "pay" }>): Promise<Hex> {
    const token = this.deps.tokens.get(action.token);
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [action.to, action.amount] });
    return (await this.deps.wallet.sendCalls([{ to: token.address, data }])).txHash;
  }

  private async convert(action: Extract<Action, { kind: "convert" }>): Promise<Hex> {
    const { wallet, tokens, chain, textile, clock } = this.deps;
    const m = action.quote.meta as
      | { rfqId: string; claimToken: string; takerPays: string; reactor: Address; swap: { to: Address; data: Hex; value: string }; approval?: { to: Address; data: Hex; value: string } }
      | undefined;
    if (!m?.rfqId || !m.swap) throw new Error("convert needs a firm quote; got an indicative one");
    if (m.reactor.toLowerCase() !== TEXTILE_REACTOR.toLowerCase()) throw new Error(`refusing to approve unknown reactor ${m.reactor}`);
    if (m.swap.to.toLowerCase() !== TEXTILE_REACTOR.toLowerCase()) throw new Error(`refusing to call unknown swap target ${m.swap.to}`);

    const sell = tokens.get(action.sellToken);
    const required = BigInt(m.takerPays);
    const allowance = await readAllowance(chain, sell.address, wallet.address, TEXTILE_REACTOR);
    if (allowance < required) {
      // USDT-style tokens reject approve(nonzero -> nonzero): reset first. The approval must confirm before the swap.
      if (allowance > 0n) {
        await wallet.sendCalls([{ to: sell.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [TEXTILE_REACTOR, 0n] }) }]);
      }
      await wallet.sendCalls([{ to: sell.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [TEXTILE_REACTOR, required] }) }]);
    }

    if (clock.now() >= action.quote.expiresAt) throw new Error("firm quote expired during approval; re-plan");
    const { txHash } = await wallet.sendCalls([{ to: m.swap.to, data: m.swap.data, value: BigInt(m.swap.value) }]);
    // Reporting is a courtesy: Textile reconciles fills on chain. Never fail the job over it.
    await textile.submit(m.rfqId, m.claimToken, txHash).catch(() => undefined);
    return txHash;
  }
}
