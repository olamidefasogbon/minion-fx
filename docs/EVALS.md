# Evals

Run `npm test` and `npm run evals`.

1. **Properties** (`test/core.test.ts`, fast-check): splits always sum to the deposit; a ready plan never spends more than the deposit; the Planner and Sentinel agree on every ready plan across random deposits.
2. **Scenarios** (`test/orchestrator.test.ts`): amber proceed/veto, red approve/reject/timeout, green with no human, below-floor and dead quote providers, reference source down (fails closed, pauses), firm price drifting after approval, firm price off the reference, small deposits, revoked policy, duplicate events, transient and hard wallet failures, per-owner daily caps, a buggy planner stopped by the Sentinel, single-corridor policies, savings against each split's baseline.
3. **Fault injection** (`evals/faults.ts`): 25 single, named faults including wrong or unlisted payees, double payment, decimals mix-ups (including a wBRL 18-decimal case), stale or expired quotes, rate below floor, mismatched pairs, understated lane, missing reference quote, conservation leaks, revoked or expired policy, lowered or exhausted caps, tampered slippage, split skew, unknown tokens. Four harmless controls measure false positives.
4. **Infrastructure** (`test/infra.test.ts`): encryption at rest, SQLite persistence and crash recovery, the dashboard approval flow, the Textile client against a fake server (keyed and keyless), the executor (approve before swap, USDT allowance reset, idempotency, pinned reactor, expired quote), config and attribution checks, the HTTP API.

5. **Guardrail canary** (`test/canary.test.ts`): the same idea as fault injection, but running continuously in production on each owner's own policy. See `docs/CANARY.md`.

## Limits
These run on mocks. Real Textile prices, the Altana relay and mainnet can differ. Add a fault whenever a new failure mode is imagined or seen live.

## Still to do on mainnet
- the on-chain red-team log: over-cap and off-allowlist attempts through the real session key, with reverted transaction hashes
- a quote log for several days, to back-test whether waiting for a floor beats converting at once (report it honestly even if it does not)
