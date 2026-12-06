# Runbook: first live run

Do this with tiny amounts. Nothing in this repo has touched mainnet yet.

## 0. Before you write more code
1. Create the public GitHub repo. **The repo's owner/name is permanent for this entry**: the hackathon derives your attribution code from it. Do not rename or move it after enrolling.
2. Enroll at Loops House. Copy the issued attribution code (looks like `celo_xxxxxxxxxxxx`).
3. Join the builders' Telegram group, claim the CELO and USD₮ faucets (they are for the agent wallet, not for your users).

## 1. Configure
```bash
cp .env.example .env
openssl rand -hex 32     # SESSION_ENC_KEY
openssl rand -hex 24     # API_TOKEN
```
Fill `CELO_RPC_URL`, `ATTRIBUTION_CODE`, `GITHUB_REPO` (exact owner/repo). `TEXTILE_API_KEY` is optional: Textile issues keys on request (not self-serve), and without one firm quotes use Textile's keyless wallet-signature proof. That proof with an Altana smart wallet is untested, so on your first payday watch the trail for a `no firm quote` or signature error and, if it appears, ask Textile (or the builders' group) for a key.

## 2. Preflight (read-only)
```bash
npm run check
```
Confirms the code matches the repo (`codeFromRepo`), the chain id, **the real decimals of every token**, and that Textile previews work for each corridor. Fix anything odd before continuing.

## 3. Create the owner wallet and grant the agent a session
Edit `examples/policy.json`: set real payee addresses, caps, floors. Then:
```bash
ADMIN_PRIVATE_KEY=0x... npm run setup -- --policy examples/policy.json --caps cNGN=5000000000,wBRL=1000000000000000000000 --days 14 --out bundle.json
```
The first run prints your smart wallet address. Put it in `policy.owner`, fund the wallet (a little CELO or a stablecoin for relay fees, plus test USD₮), run again.
The admin key stays with you. The bundle contains only the agent's session key.

Caps are per-day, in each token's base units. Start low.

## 4. Start the server
```bash
npm start
```
Open `http://localhost:8787`, enter `API_TOKEN` and the wallet address. Import the bundle: re-run setup without `--out` (it posts to the server), or POST `bundle.json` to `/api/owners` with your token.

## 5. First payday
Send 1 to 5 USD₮ from another wallet to the smart wallet. Watch the dashboard: the job should plan, pass the Sentinel, wait in its lane, re-price, execute, and receipt.

## 6. Verify the evidence
- Confirm the transaction carries your tag: use `txCarriesCode` from `src/celo/attribution.ts` or `verifyTx` from `@celo/attribution-tags`.
- Look up the wallet on 8004scan: Altana registers an ERC-8004 identity after the wallet's first action. Confirm it exists; if not, register it from the owner side.
- Confirm a conversion in a listed corridor settled on Textile (status `filled`) and a payout reached a recipient outside your team.
- Prove the leash: try an over-cap spend and a call outside the allowlist with the session key; both should revert. Save the transaction hashes for the submission.

## 7. Revoke
The owner can revoke the session on chain at any time with the admin signer (`client.revokeSession`). Do this after the demo.
