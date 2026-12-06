import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
import { assertAttributionMatchesRepo } from "../celo/attribution.js";
import { CELO_CHAIN_ID, configuredTokens, loadEnv } from "../celo/config.js";
import { fetchDeposits, makeCeloClient, resolveTokens } from "../celo/chain.js";
import { AltanaSessionWallet, makeAltanaClient } from "../celo/altana.js";
import { CeloExecutor } from "../celo/executor.js";
import { TextileClient, TextileFirmProvider, TextilePreviewProvider } from "../celo/textile.js";
import { systemClock } from "../core/ports.js";
import { decryptSecret } from "../infra/crypto.js";
import { SqliteStore } from "../infra/sqliteStore.js";
import { createApi } from "./api.js";
import { StoreNotifier } from "./notifier.js";
import { Runner } from "./runner.js";
import { runOwnerCanary } from "./canaryJob.js";

async function main() {
  const env = loadEnv();
  assertAttributionMatchesRepo(env.ATTRIBUTION_CODE, env.GITHUB_REPO);

  const chain = makeCeloClient(env.CELO_RPC_URL);
  const tokens = await resolveTokens(chain, configuredTokens(env)); // decimals come from the chain
  console.log("tokens:", tokens.list().map((t) => `${t.symbol}(${t.decimals})`).join(" "));

  const store = new SqliteStore(env.DB_PATH);
  const recovered = store.recoverStaleJobs(Date.now());
  if (recovered > 0) console.log(`marked ${recovered} interrupted job(s) for review`);

  const altana = makeAltanaClient({ attributionCode: env.ATTRIBUTION_CODE, agentName: env.AGENT_NAME, agentDescription: env.AGENT_DESCRIPTION, agentEndpoint: env.AGENT_ENDPOINT });
  const notifier = new StoreNotifier(store, tokens, () => Date.now());

  const wiring = new Map<string, unknown>();
  const forOwner = (policy: import("../core/policy.js").Policy) => {
    const key = policy.owner.toLowerCase();
    const cached = wiring.get(key);
    if (cached) return cached as never;
    const sess = store.getSession(key);
    if (!sess) return undefined;
    if (sess.expiry * 1000 <= Date.now()) return undefined; // expired on chain too
    const bundle = JSON.parse(decryptSecret(sess.encrypted, env.SESSION_ENC_KEY));
    const wallet = new AltanaSessionWallet(altana, bundle);
    const textile = new TextileClient({ baseUrl: env.TEXTILE_API_BASE, chainId: CELO_CHAIN_ID, apiKey: env.TEXTILE_API_KEY, signTypedData: (t) => wallet.signTypedData(t) });
    const preview = new TextilePreviewProvider(textile, tokens, systemClock);
    const w = {
      quotes: preview,
      reference: new TextilePreviewProvider(textile, tokens, systemClock, 60_000, "textile-preview-ref"),
      firm: new TextileFirmProvider(textile, tokens, systemClock, wallet.address),
      executor: new CeloExecutor({
        wallet, tokens, chain, textile, store, clock: systemClock,
        onPause: async (reason) => { store.setActive(key, false); store.addMessage(key, `PAUSED: ${reason}. Revoke the session on chain if you suspect a problem.`, Date.now()); wiring.delete(key); },
      }),
    };
    wiring.set(key, w);
    return w;
  };

  const runner = new Runner({
    store, tokens, clock: systemClock, notifier, forOwner: forOwner as never,
    latestBlock: () => chain.getBlockNumber(),
    deposits: ({ policy, fromBlock, toBlock }) => fetchDeposits(chain, { token: tokens.get(policy.incomeToken), owner: policy.owner as `0x${string}`, fromBlock, toBlock }),
    confirmations: env.CONFIRMATIONS,
    startBlock: env.START_BLOCK ? BigInt(env.START_BLOCK) : undefined,
    log: (m) => console.log(new Date().toISOString(), m),
  });

  const here = dirname(fileURLToPath(import.meta.url));
  const server = createApi({ store, tokens, apiToken: env.API_TOKEN, sessionEncKey: env.SESSION_ENC_KEY, now: () => Date.now(), indexHtmlPath: resolve(here, "../../web/index.html"), explorerUrl: "https://celoscan.io", invalidate: (o) => wiring.delete(o.toLowerCase()) });
  server.listen(env.PORT, () => console.log(`dashboard and API on :${env.PORT}`));

  // Guardrail canary: prove the Sentinel still catches mistakes, on startup and then on a schedule.
  const canaryAll = () => { for (const p of store.activePolicies()) { const r = runOwnerCanary(store, tokens, p, Date.now()); console.log(new Date().toISOString(), `canary ${p.owner}: ${r.status}${r.reason ? " (" + r.reason + ")" : ""}`); } };
  canaryAll();
  setInterval(canaryAll, env.CANARY_INTERVAL_MS);

  const loop = () => runner.tick().catch((e) => console.error("tick failed:", e)).finally(() => setTimeout(loop, env.POLL_INTERVAL_MS));
  loop();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
