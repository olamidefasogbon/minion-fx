# Hackathon notes (Loops House: Agents Open for Business)

Source: the event page and FAQ as of 25 Nov 2026. Re-read the track pages before submitting. A project that misses a track's requirement is not scored in that track.

## Are bots allowed? Web app or Telegram?
The rules do not restrict the interface. The FAQ says any framework works and what matters is what happens onchain and whether a real person uses it. There is an official Telegram group, and nothing forbids a Telegram front end.

The decision here is a **web dashboard**, for these reasons:
- the Altana track is about a person who **keeps custody** and grants a scoped session. The owner's admin signer (passkey or key) cannot live inside a Telegram bot without making it custodial;
- approvals, receipts and a policy view read better on a page judges can open;
- fewer moving parts to fail: one server, one page.
A Telegram notifier can be added behind the existing `Notifier` port later. It is a convenience channel, not a requirement.

## Tracks this build targets
- **Stablecoin Corridors (Textile FX):** at least one tagged Textile conversion on Celo mainnet in a listed corridor, used in the product flow; payments in a local stablecoin reaching a recipient outside the team; ERC-8004 identity. Arbitrage, self-trading and acting as a maker do not count.
- **Altana Smart Agentic Wallets:** a non-custodial Altana wallet, a session key with a spend cap, an allowlist of callable contracts and an expiry, revocable in one transaction.
- Optional: **Self Agent ID** (recommended for every entry); Agent Vault does not fit.

Scoring for Corridors and Altana: quality of execution, clear value proposition, initial traction with tagged onchain activity, and a named user with a real job done (25% each).

## Rules that bite
- Public repo at registration that still resolves at judging; code written from 20 Nov.
- Attribution tag on every transaction you want counted. It cannot be added later. The code is derived from the GitHub owner/repo.
- Independent users are wallets outside your team not funded by you. New Celo users count; say in the submission who they are and how you reached them.
- Sponsored gas is not a builder contribution.
- Deadline: Mon 7 Dec, 09:00 GMT.

## Submission package
README, architecture diagram, evals report (`docs/EVAL_RESULTS.md`), a 2 to 3 minute demo with real transaction hashes, the on-chain red-team log (reverted overspend and off-allowlist attempts), the named user and users log.
