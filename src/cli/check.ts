import { assertAttributionMatchesRepo } from "../celo/attribution.js";
import { CELO_CHAIN_ID, configuredTokens, loadEnv } from "../celo/config.js";
import { makeCeloClient, resolveTokens } from "../celo/chain.js";
import { TextileClient } from "../celo/textile.js";
import { formatUnits } from "../core/money.js";

/** `npm run check`: preflight before spending anything. Reads only; sends no transaction. */
async function main() {
  const env = loadEnv();
  assertAttributionMatchesRepo(env.ATTRIBUTION_CODE, env.GITHUB_REPO);

  const chain = makeCeloClient(env.CELO_RPC_URL);
  console.log("chain id:", await chain.getChainId(), `(expected ${CELO_CHAIN_ID})`);
  const tokens = await resolveTokens(chain, configuredTokens(env));
  for (const t of tokens.list()) console.log(`  ${t.symbol.padEnd(5)} ${t.address} decimals=${t.decimals}`);

  const textile = new TextileClient({ baseUrl: env.TEXTILE_API_BASE, chainId: CELO_CHAIN_ID, apiKey: env.TEXTILE_API_KEY });
  const usdt = tokens.get("USDT");
  for (const t of tokens.list().filter((x) => x.symbol !== "USDT")) {
    try {
      const amount = 5n * 10n ** BigInt(usdt.decimals); // 5 USDT, indicative only
      const p = await textile.preview({ sellToken: usdt.address, buyToken: t.address, sellAmount: amount });
      console.log(`  preview 5 USDT -> ${t.symbol}: ${p.status}${p.buyAmount ? " " + formatUnits(BigInt(p.buyAmount), t.decimals, 4) : p.reason ? " (" + p.reason + ")" : ""}`);
    } catch (e) {
      console.log(`  preview ${t.symbol}: ${e instanceof Error ? e.message : e}`);
    }
  }
  console.log(env.TEXTILE_API_KEY ? "Textile: API key set (no wallet signature needed)" : "Textile: no API key (that is fine). Firm quotes will use Textile's keyless wallet-signature proof, which has not been tested with an Altana smart wallet yet. Keys are issued by the Textile team on request.");
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
