import { verifyTx } from "@celo/attribution-tags";
import { loadEnv } from "../celo/config.js";
import { makeCeloClient } from "../celo/chain.js";

/**
 * `npm run verify-tx -- <transaction hash>`: read-only. Shows who sent the transaction, which
 * attribution codes it carries, and whether yours is among them. Use it on your FIRST transaction.
 */
async function main() {
  const env = loadEnv();
  const hash = process.argv[2] as `0x${string}` | undefined;
  if (!hash?.startsWith("0x")) throw new Error("usage: npm run verify-tx -- <transaction hash>");
  const client = makeCeloClient(env.CELO_RPC_URL);
  const tx = await client.getTransaction({ hash });
  console.log("from:", tx.from);
  console.log("to:  ", tx.to);
  const parsed = await verifyTx({ client, hash });
  console.log("attribution codes on this transaction:", parsed?.codes.length ? parsed.codes.join(", ") : "(none)");
  console.log(parsed?.codes.includes(env.ATTRIBUTION_CODE) ? `OK: carries your code ${env.ATTRIBUTION_CODE}` : `MISSING: your code ${env.ATTRIBUTION_CODE} is not on this transaction`);
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
