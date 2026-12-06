# Guardrail canary

Safety layers rot silently. A guard can stop catching things after a refactor, a config change or a new token, and nobody notices until it fails with real money. The canary tests the Sentinel continuously, on the owner's own rules.

## What it does
1. Builds a **synthetic payday** from the owner's policy: a made-up deposit, made-up quotes that respect the policy's rate floors, planned by the real Planner.
2. Checks the real Sentinel **accepts** that correct plan (if not, the Planner and Sentinel disagree: a failure).
3. Injects about 23 named faults, one at a time, such as a wrong payee address, a payee not on the allowlist, a duplicated payment, a decimals slip, a stale or expired quote, a rate below the floor, a missing reference quote, a lowered cap, a tampered slippage limit or an understated approval lane. The Sentinel must raise at least one expected violation for each.
4. Applies 4 harmless changes (reordered items, a more cautious lane, small price noise) that the Sentinel must **not** flag.
5. Saves the result. If anything is missed, or a harmless change is flagged, the status is **fail** and that owner's minions are **paused**, with a message saying why.

Faults that do not apply to a policy are skipped (a dollars-only policy has no conversion faults). If a test payday cannot be built (for example the per-job cap is below the minimum deposit), the result is **inconclusive**: it is reported but never pauses anything.

## When it runs
On server start, then every `CANARY_INTERVAL_MS` (default one hour), and on demand with the **Run now** button or `POST /api/owners/<wallet>/canary`.

## What it proves, and what it does not
It proves the Sentinel's logic still catches these synthetic mistakes on the current policy, and that it does not cry wolf on harmless changes. It does **not** prove the wallet's on-chain limits, the Textile integration, or that a mistake outside the fault list would be caught. It is a regression alarm for the guardrail, not a formal guarantee.

## How it is tested
`test/canary.test.ts` includes: a broken Sentinel that approves everything (must fail), a Sentinel that silently loses one check (must fail and name the missed fault), a paranoid Sentinel (must fail on false alarms), planner/Sentinel disagreement (must fail), inconclusive cases (must not pause), pausing behaviour in the store, the HTTP API, and 400 randomly generated policies against the real Sentinel (must never fail).

## Adding a fault
Add an entry to `FAULTS` in `src/core/canary.ts`: an id, a description, when it applies, how to mutate the synthetic plan, and which violation codes count as "caught".
