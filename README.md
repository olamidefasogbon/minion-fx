# minion-fx

**Leashed financial worker agents for people paid in dollars, on Celo mainnet.**

A freelancer is paid in USD₮. Every payday the same chores repeat: keep some dollars, send naira home, hold some reais, pay the landlord. Minions does those chores for them, inside limits the owner sets.

The design answer to *"how do you let software touch a salary?"* is a separation of powers:

| Role | Job | Can it move money? |
|---|---|---|
| **Planner** | Proposes a payday plan (a pure function) | No |
| **Sentinel** | Rebuilds the plan independently and can only **veto** (fails closed) | No |
| **Altana smart wallet** | Enforces what the chain can enforce: scoped session key, daily spend caps, expiry, one-transaction revocation | Only within the granted session |
| **Human owner** | Approves only when it matters: green runs alone, amber announces with a veto window, red waits for approval | Holds the admin key |

Built for the Loops House **Agents Open for Business** hackathon (Stablecoin Corridors and Altana tracks).

- Attribution tag: `celo_6843c3986c7d`
- Repository: https://github.com/olamidefasogbon/minion-fx

---

## Contents

1. [Project status](#project-status)
2. [Features](#features)
3. [How a payday flows](#how-a-payday-flows)
4. [The guardrail canary](#the-guardrail-canary)
5. [Installation](#installation)
6. [Run it for real (Celo mainnet)](#run-it-for-real-celo-mainnet)
7. [Configuration reference](#configuration-reference)
8. [Project layout](#project-layout)
9. [Security notes](#security-notes)
10. [Known limits](#known-limits)
11. [Roadmap](#roadmap)
12. [License](#license)

---

## Project status

This is a hackathon build, written during the Agents Open for Business event. **It has not yet completed a live, tagged payday on Celo mainnet.** The table separates what is tested from what has run against real services.

| Part | Status |
|---|---|
| Policy, planner, Sentinel, orchestrator, ledger, SQLite store, HTTP API, dashboard, guardrail canary | Implemented and tested (96 tests, mocked I/O) |
| Fault-injection evals | 25 injected faults, all caught (`npm run evals`) |
| Token decimals read from the chain | **Verified live** on Celo mainnet (`npm run check`, 6 Dec 2026) |
| Textile RFQ previews | **Verified live** in the same run (for example 5 USD₮ previewed at about 7,313 cNGN). Corridors with no quote at the time: USD₮ to wMXN and wCOP |
| Textile firm quotes, submit, status, cancel | Implemented against Textile's published v2 docs and tested against a fake HTTP server. **Not yet run live** |
| Altana session wallet and permission builder | Type-checked against `@altananetwork/sdk` 1.2.0. The live setup run reached Altana's relay and stopped at its fee check because the smart wallet was unfunded. **Session grant not yet completed on mainnet** |
| Celo deposit watcher | Implemented. **Not yet run against mainnet** |
| Tagged mainnet transaction, Textile conversion, ERC-8004 identity | **Not yet done** |
| Telegram notifications, browser passkey wallet setup | Not built. Setup is a CLI run by the owner |

The dashboard demo (`npm run ui:sim`) runs on **simulated data** and is labelled as such.

## Features

- **Any token pair Textile lists.** A policy names an income token and any number of splits, each converting into any registered token (cNGN, wBRL, wARS, wMXN, wCOP, IDRX, or one you add). Decimals are read from the chain at startup, never assumed.
- **Many owners at once.** Everything is keyed by wallet address. There is no sign-up and no account system.
- **Policy-driven.** Payees, splits, caps, rate floors and approval lanes all live in the owner's policy file.
- **Independent verification.** The Sentinel re-derives every plan from the policy and checks it against reference prices, before and after firm quotes.
- **General failure handling.** Deferral, idempotency and fail-closed behaviour. The fault catalogue lives in `evals/`, not in product code.
- **Receipts.** Every job ends in a ledger entry with the confirmed transaction hashes.
- **Self-testing guardrails.** See [the guardrail canary](#the-guardrail-canary).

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

## The guardrail canary

Safety layers rot silently: a refactor, a config change or a new token can stop a guard catching things, and nobody notices until real money is involved. The canary tests the Sentinel continuously, on the owner's own rules.

- On startup and every hour (`CANARY_INTERVAL_MS`), it builds a synthetic payday from each owner's policy.
- It injects about 23 kinds of mistake (wrong payee, decimals slip, stale quote, rate below floor, duplicated payment, tampered slippage, and more) and checks the Sentinel blocks each one.
- It also applies harmless changes that the Sentinel must **not** flag.
- If anything is missed, **that owner's minions pause themselves**. The dashboard shows the latest result and a **Run now** button.

It proves the Sentinel's logic still works on the current rules. It does not prove the wallet's on-chain limits or the Textile integration. Details in [`docs/CANARY.md`](docs/CANARY.md).

---

## Installation

### Prerequisites

- **Node.js 22.13 or newer** (uses the built-in `node:sqlite`; tested on 22.23). Older 22.x needs `--experimental-sqlite`.
- **Git**
- Nothing else for the local simulation. Running on mainnet additionally needs a Celo RPC URL and a funded Altana smart wallet (see below).

### 1. Clone and install

```bash
git clone https://github.com/olamidefasogbon/minion-fx.git
cd minion-fx
npm install
```

### 2. Run the tests and evals

```bash
npm test          # 96 tests
npm run evals     # 25 injected faults; writes docs/EVAL_RESULTS.md
npm run typecheck
```

### 3. Try the dashboard on simulated data

```bash
npm run ui:sim
```

Open http://localhost:8790 and sign in with the API token the command prints. It starts two waiting jobs (an amber one you can veto, a red one that needs approval) and shows the guardrail self-test card. No network, keys or money are involved.

---

## Run it for real (Celo mainnet)

> **Start with tiny amounts.** The first live run is where untested assumptions will show up. See [Project status](#project-status) for what has and has not run live.

### 1. Enroll and configure

Enroll in the Loops House event and copy your issued attribution tag (`celo_xxxxxxxxxxxx`). Then:

```bash
cp .env.example .env          # Windows PowerShell: Copy-Item .env.example .env
```

Generate the two secrets (works on every platform) and paste them into `.env`:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # SESSION_ENC_KEY
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"   # API_TOKEN
```

Also set `CELO_RPC_URL` (the public `https://forno.celo.org` works), `ATTRIBUTION_CODE` and `GITHUB_REPO`. See the [configuration reference](#configuration-reference).

### 2. Preflight (read-only)

```bash
npm run check
```

Confirms the chain id (42220), reads the real decimals of every token, and requests Textile previews for each corridor. Fix anything odd before continuing.

### 3. Write your policy

```bash
cp examples/policy.json policy.json     # Windows: Copy-Item examples\policy.json policy.json
```

Edit `policy.json`: real payee addresses (42 characters, `0x` plus 40 hex digits), splits, caps, rate floors and lanes. `policy.json` is git-ignored. Leave `owner` as a placeholder for now.

### 4. Create the owner wallet and grant the agent a session

Setup is run by the **owner**, never by the server. It needs the owner's admin key. Enter it with a hidden prompt so it is not echoed or stored in shell history.

**PowerShell**

```powershell
$env:ADMIN_PRIVATE_KEY = [Net.NetworkCredential]::new('', (Read-Host "Admin key" -AsSecureString)).Password
npm run setup -- --policy policy.json --caps cNGN=5000000000,wBRL=1000000000000000000000 --days 14
Remove-Item Env:ADMIN_PRIVATE_KEY
```

**bash**

```bash
read -rs -p "Admin key: " ADMIN_PRIVATE_KEY && export ADMIN_PRIVATE_KEY
npm run setup -- --policy policy.json --caps cNGN=5000000000,wBRL=1000000000000000000000 --days 14
unset ADMIN_PRIVATE_KEY
```

1. The first run prints your **smart wallet address**. Put it in `policy.json` as `owner`.
2. **Fund the wallet.** Altana's relay needs a fee token in the wallet. This build accepts **CELO or USD₮**. Send a small test amount first and confirm it arrives on celoscan.io. Also send some USD₮ if you want to run a payday.
3. Run setup again. It creates the session and posts it to the running server.

Caps are per day, in each token's base units (cNGN has 6 decimals, so `5000000000` is 5,000 cNGN; the wFIAT tokens have 18). Start low. Use `--out bundle.json` instead of a running server if you prefer to import the bundle later; it contains the agent's session key, so protect it.

### 5. Start the server

```bash
npm start
```

Open http://localhost:8787 (or your `PORT`), enter your `API_TOKEN` and the wallet address. Start the server **before** running setup if you want setup to post the session to it.

### 6. First payday

Send 1 to 5 USD₮ from another wallet to the smart wallet. Watch the dashboard: the job should plan, pass the Sentinel, wait in its lane, re-price, execute and produce a receipt.

### 7. Verify the evidence

```bash
npm run verify-tx -- 0x<transaction hash>
```

Shows who sent the transaction, which attribution codes it carries, and whether yours is among them. Then:

- Look up the wallet on [8004scan.io](https://8004scan.io) for its ERC-8004 identity. If it does not exist, register it from the agent wallet.
- Confirm a conversion settled on Textile (status `filled`) and a payout reached a recipient outside your team.
- Try an over-cap spend and a call outside the allowlist with the session key. Both should revert.

### 8. Revoke

The owner can revoke the session on-chain at any time with the admin signer (`client.revokeSession`). Do this after a demo.

---

## Configuration reference

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `CELO_RPC_URL` | yes | | Celo mainnet RPC |
| `ATTRIBUTION_CODE` | yes | | Tag issued at enrollment, attached to every transaction |
| `GITHUB_REPO` | yes | | `owner/repo` registered for the event. A mismatch with the tag prints a warning |
| `STRICT_ATTRIBUTION` | no | off | Set to `1` to make a mismatch stop the program |
| `API_TOKEN` | yes | | Operator token for the dashboard and API (16+ characters) |
| `SESSION_ENC_KEY` | yes | | 32-byte hex key that encrypts agent session keys at rest |
| `TEXTILE_API_BASE` | no | `https://api.textilecredit.com/v2` | Textile RFQ API |
| `TEXTILE_API_KEY` | no | | Issued by Textile on request. Without it, firm quotes use the keyless wallet-signature proof |
| `DB_PATH` | no | `./minions.db` | SQLite database |
| `PORT` | no | `8787` | Server port |
| `POLL_INTERVAL_MS` | no | `15000` | Deposit watcher interval |
| `CONFIRMATIONS` | no | `2` | Block confirmations before acting |
| `START_BLOCK` | no | | Block to start watching from |
| `CANARY_INTERVAL_MS` | no | `3600000` | Guardrail canary interval (one hour) |
| `TOKENS_JSON` | no | | Extra tokens, e.g. `[{"symbol":"USDC","address":"0x..."}]` (decimals read from chain) |
| `AGENT_NAME`, `AGENT_DESCRIPTION`, `AGENT_ENDPOINT` | no | | Agent metadata |
| `ADMIN_PRIVATE_KEY` | setup only | | Owner's admin key. Never put it on the server or in a file |

## Project layout

```
src/core/     types, money, tokens, policy, planner, sentinel, canary, states, ports, orchestrator
src/infra/    SQLite store (policies, encrypted sessions, ledger, approvals, cursors), AES-GCM, in-memory ledger
src/celo/     config, chain reader, Textile RFQ client, Altana wallet, executor, attribution
src/server/   HTTP API, runner, canary job, dashboard notifier, entrypoint
src/cli/      setup (owner side), check (preflight), verifytx
web/          dashboard (single page, no build step)
test/ evals/  tests, fixtures, fault catalogue
dev/          simulation harness (npm run ui:sim)
docs/         runbook, canary, evals, hackathon notes, eval results
examples/     sample policy
```

## Security notes

- The **admin key never touches the server.** Only the owner running `npm run setup` holds it. Enter it with a hidden prompt and clear it afterwards.
- The agent's **session key is encrypted at rest** (AES-GCM, `SESSION_ENC_KEY`).
- **Never commit** `.env`, `policy.json`, `bundle.json` or the SQLite database (`minions.db`). They hold secrets or encrypted session material. Check `git status` before every commit.
- The session is scoped on-chain: allowed contracts and functions, per-token daily spend caps, an expiry, and one-transaction revocation by the owner.

## Known limits

- **Payee allowlist is software-enforced on Celo.** An Altana call permission can name a contract and function, but not the recipient. The Sentinel enforces payees; the chain enforces contracts, functions, per-token daily caps and expiry.
- **Pause is software.** The server cannot revoke the session on-chain because it never holds the admin key. When the Sentinel blocks a job, the server stops acting and tells the owner, who can revoke on-chain.
- **No blind retries.** If the wallet reports a pending status, the job stops for a human rather than risk a double send. Partial multi-step jobs end `FAILED` with the confirmed hashes recorded; there is no auto-unwind.
- **Reference prices come from the same venue** (a separate preview call). They catch stale or corrupted quotes, not a venue-wide error.
- **Keyless Textile proof with a smart wallet is unverified.** Textile says smart accounts verify via ERC-1271, but whether Altana's session signature satisfies it is untested. A Textile API key avoids the question.
- **Session permission `signature` strings** follow the SDK's types; confirm the accepted format on the first live grant.
- **Single-operator API.** Writes need the operator's `API_TOKEN`.

## Roadmap

1. Complete the first tagged mainnet payday and publish the transaction hashes.
2. Register the ERC-8004 identity for the agent wallet.
3. Enforce payees on-chain, not only in the Sentinel.
4. Self-serve wallet-signature login to replace the operator token.
5. Telegram notifications and a browser passkey setup flow.

## License

MIT
