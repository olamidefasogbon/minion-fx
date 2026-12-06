# minion-fx

Leashed financial worker agents for people paid in dollars, on **Celo mainnet**.

A freelancer is paid in USD₮. Each payday the same chores repeat: keep some dollars, send naira home, hold some reais, pay the landlord. Minions does those chores within limits the owner sets, and the design answer to "how do you let software touch a salary?" is a separation of powers:

- the **Planner** proposes (a pure function)
- the **Sentinel** can only veto (independent code, reference prices, fails closed)
- the **Altana smart wallet** enforces what the chain can enforce: scoped session key, daily spend caps, expiry, one-transaction revocation
- a **human** is in the loop only when it matters: green runs by itself, amber announces with a veto window, red waits for approval

Built for the Loops House *Agents Open for Business* hackathon (Stablecoin Corridors and Altana tracks). The sibling repo `minion-fx-leash` is a separate project for the Aevum Builder Challenge.

## What is general, nothing demo-specific

- Any token pair Textile lists. A policy names an income token and any number of splits, each converting into any registered token (cNGN, wBRL, wARS, wMXN, wCOP, IDRX, or one you add). Decimals are **read from the chain** at startup, never assumed.
- Many owners at once. Everything is keyed by wallet address. There is no sign-up and no account system.
- Any payees, splits, caps and lanes. All of it lives in the owner's policy.
- No special-cased failures. Failure handling is general (deferral, retries, idempotency, fail-closed), and the fault catalogue lives in `evals/`, not in product code.

## The guardrail canary

The agent continuously tests its own safety layer. On startup and every hour it builds a synthetic payday from each owner's rules, injects about 23 kinds of mistake into it, and checks the Sentinel blocks every one without false alarms. If the Sentinel ever misses one, **the minions pause themselves**. The dashboard shows the latest result. It proves the Sentinel's logic still works on your current rules; it does not prove the wallet or chain limits. See `docs/CANARY.md`.

## How a payday flows

```mermaid
flowchart TD
    D[USDT arrives in the owner wallet] --> W[Watcher]
    W --> P[Planner on indicative Textile prices]
    P --> S1[Sentinel check against reference prices]
    S1 -->|violations| STOP[Blocked, minion paused, owner told]
    S1 --> L{Lane}
    L -->|green| F
    L -->|amber: veto window| F
    L -->|red: approval| F
    F[Fetch firm Textile quotes] --> P2[Re-plan on firm prices]
    P2 --> S2[Sentinel check again]
    S2 --> E[Executor: approve, swap, pay via Altana session key]
    E --> R[Receipt in the ledger]
```

Prices are checked twice because a human wait can take minutes and a firm quote lives for about a minute. If the firm price drifts past tolerance after the owner looked, the job is deferred for a fresh look instead of executing.

## Quick start

```bash
npm install
npm test            # 96 tests
npm run evals       # 25 injected faults, planner/Sentinel agreement; writes docs/EVAL_RESULTS.md
npm run ui:sim      # local SIMULATION of the dashboard on fake data: http://localhost:8790 (prints a token)
```

Needs Node 22.13 or newer (uses the built-in `node:sqlite`, which is unflagged from 22.13; tested on 22.23). Older 22.x needs `--experimental-sqlite`.

To run it for real, follow `docs/RUNBOOK.md`: enroll, set the attribution code, `npm run check`, create the wallet and grant a session with `npm run setup`, then `npm start` and open the dashboard.

## Status: read this before relying on anything

| Part | Status |
|---|---|
| Policy, planner, Sentinel, orchestrator, ledger, SQLite store, HTTP API, dashboard, guardrail canary | Written and tested (96 tests, mocks) |
| Textile RFQ client (preview, firm request, submit, status, cancel, keyed and keyless auth) | Written against Textile's published v2 docs, tested against a fake HTTP server, **never run against the live API** |
| Altana session wallet and permission builder | Written and **type-checked against the real `@altananetwork/sdk` 1.2.0**, **never run against the live relay** |
| Celo deposit watcher, token decimals from chain | Written, **never run against mainnet** |
| Attribution code check against the repo, tag verification | Uses the official `@celo/attribution-tags` package |
| Telegram bot | Not built (see `docs/HACKATHON.md` for why) |
| Browser passkey wallet setup | Not built; setup is a CLI run by the owner |

Run `docs/RUNBOOK.md` with tiny amounts first. The first live run is where untested assumptions will show up.

## Known limits (honest list)

- **Payee allowlist is software-enforced on Celo.** An Altana call permission can name a contract and function but not the recipient. The Sentinel enforces payees; the chain enforces contracts, functions, per-token daily spend caps and expiry. (The sibling repo `minion-fx-leash` enforces payees on-chain.)
- **Pause is software.** The server cannot revoke the session on chain because it never holds the owner's admin key. When the Sentinel blocks a job the server stops acting and tells the owner; the owner revokes on chain if they suspect a problem.
- **No blind retries.** If the wallet reports a pending status, a retry could double-send, so the job stops for a human. Partial multi-step jobs end `FAILED` with the confirmed hashes recorded; there is no auto-unwind.
- **Reference prices come from the same venue** (a separate preview call), so they catch stale or corrupted quotes but not a venue-wide error.
- **Keyless Textile proof with a smart wallet is unverified.** Textile says smart accounts verify via ERC-1271, but whether Altana's session signature satisfies it is untested. An API key avoids the question and is the recommended path.
- **Session permission `signature` strings** (e.g. `transfer(address,uint256)`) follow the SDK's types; confirm the accepted format on the first grant.
- **Single-operator API.** Writes need the operator's `API_TOKEN`. Self-serve wallet-signature login is the next step.

## Layout

```
src/core/     types, money, tokens, policy, planner, sentinel, states, ports, orchestrator
src/infra/    SQLite store (policies, encrypted sessions, ledger, approvals, cursors), AES-GCM, in-memory ledger
src/celo/     config, chain reader, Textile RFQ client, Altana wallet, executor, attribution
src/server/   HTTP API, runner, dashboard notifier, entrypoint
src/cli/      setup (owner side), check (preflight)
web/          dashboard (single page, no build step)
test/ evals/  tests, fixtures, fault catalogue
docs/         runbook, architecture, hackathon notes, eval results
examples/     sample policy
```

## License

MIT
