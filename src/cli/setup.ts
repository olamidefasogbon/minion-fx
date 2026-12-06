import { readFileSync, writeFileSync } from "node:fs";
import { createClient, CELO, signerFromPrivateKey } from "@altananetwork/sdk";
import { assertAttributionMatchesRepo } from "../celo/attribution.js";
import { configuredTokens, loadEnv } from "../celo/config.js";
import { makeCeloClient, resolveTokens } from "../celo/chain.js";
import { grantAgentSession, makeAltanaClient, permissionsFor } from "../celo/altana.js";
import { assertTokensKnown, parsePolicy } from "../core/policy.js";

/**
 * OWNER-SIDE setup. Run by the person who holds the wallet's admin key (never the server).
 *
 *   ADMIN_PRIVATE_KEY=0x... npm run setup -- --policy policy.json --caps cNGN=5000000000 \
 *       --server http://localhost:8787 --days 30
 *
 * 1. creates the Altana smart wallet for that key (or reuses it)
 * 2. grants the agent a scoped, expiring session built from the policy
 * 3. sends the policy and the session bundle to the server (or writes it to --out)
 *
 * The policy file's "owner" must be the smart wallet address. Run once with owner set to
 * the zero address placeholder to print the wallet address, then fill it in.
 */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const env = loadEnv();
  assertAttributionMatchesRepo(env.ATTRIBUTION_CODE, env.GITHUB_REPO);
  const adminKey = process.env.ADMIN_PRIVATE_KEY as `0x${string}` | undefined;
  if (!adminKey) throw new Error("set ADMIN_PRIVATE_KEY (the owner's admin key)");
  const policyPath = arg("policy");
  if (!policyPath) throw new Error("--policy <file> is required");

  const chain = makeCeloClient(env.CELO_RPC_URL);
  const tokens = await resolveTokens(chain, configuredTokens(env));
  const altana = makeAltanaClient({ attributionCode: env.ATTRIBUTION_CODE, agentName: env.AGENT_NAME, agentDescription: env.AGENT_DESCRIPTION, agentEndpoint: env.AGENT_ENDPOINT });

  const signer = signerFromPrivateKey(adminKey);
  const wallet = await createClient({ chains: [CELO], appCode: env.ATTRIBUTION_CODE }).createWallet({ signer });
  console.log(`Smart wallet address: ${wallet.address}`);

  const raw = JSON.parse(readFileSync(policyPath, "utf8"));
  if (String(raw.owner).toLowerCase() !== wallet.address.toLowerCase()) {
    console.log("policy.owner does not match the wallet address above. Fill it in and run again. Fund the wallet before the first action.");
    return;
  }
  const policy = parsePolicy(raw);
  assertTokensKnown(policy, tokens);

  const caps: Record<string, bigint> = {};
  for (const pair of (arg("caps") ?? "").split(",").filter(Boolean)) {
    const [sym, amount] = pair.split("=");
    if (!sym || !amount) throw new Error(`bad --caps entry: ${pair}`);
    caps[sym] = BigInt(amount);
  }
  const days = Number(arg("days") ?? "30");
  // The session pays Altana relay fees too. Let it pay in the income token (already capped by the policy) or in CELO,
// with a small daily cap on CELO (0.1 CELO) so a stolen key cannot drain gas money.
  const NATIVE_CELO = "0x0000000000000000000000000000000000000000" as const;
  const bundle = await grantAgentSession(altana, { adminSigner: signer, wallet, permissions: permissionsFor(policy, tokens, caps), expirySeconds: days * 86_400, feeTokens: [tokens.get(policy.incomeToken).address, NATIVE_CELO], feeSpendLimit: 10n ** 17n });
  console.log(`Session granted, expires ${new Date(bundle.expiry * 1000).toISOString()}`);

  const payload = { policy: JSON.parse(JSON.stringify(policy, (_k, v) => (typeof v === "bigint" ? v.toString() : v))), serialized: bundle.serialized, sessionKey: bundle.sessionKey, wallet: bundle.wallet, expiry: bundle.expiry };
  const out = arg("out");
  if (out) {
    writeFileSync(out, JSON.stringify(payload), { mode: 0o600 });
    console.log(`Bundle written to ${out}. It contains the agent's session key: protect it.`);
    return;
  }
  const server = arg("server") ?? `http://localhost:${env.PORT}`;
  const res = await fetch(`${server}/api/owners`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env.API_TOKEN}` }, body: JSON.stringify(payload) });
  console.log(res.ok ? "Server accepted the policy and session." : `Server refused: ${await res.text()}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
