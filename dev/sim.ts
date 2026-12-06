import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { processDeposit, type Deps } from "../src/core/orchestrator.js";
import { systemClock } from "../src/core/ports.js";
import { SqliteStore } from "../src/infra/sqliteStore.js";
import { createApi } from "../src/server/api.js";
import { StoreNotifier } from "../src/server/notifier.js";
import { runOwnerCanary } from "../src/server/canaryJob.js";
import { MUM, OTHER, OWNER, REF_RATES, RATES, exampleDeposit, examplePolicy, tokens } from "../test/fixtures.js";
import { MockExecutor, MockQuotes } from "../test/mocks.js";

/**
 * `npm run ui:sim`: a LOCAL SIMULATION so you can click through the dashboard without money.
 * It runs the real planner, Sentinel, orchestrator, SQLite store, notifier and API against fake prices
 * and a fake wallet. It is a separate command from `npm start` and the dashboard says "Simulation".
 * It never touches a network or a real wallet.
 */
const now = Date.now();
const store = new SqliteStore(join(mkdtempSync(join(tmpdir(), "minions-sim-")), "sim.db"));
const notifier = new StoreNotifier(store, tokens, () => Date.now());
const apiToken = randomBytes(12).toString("hex");

const payees = (mum: "new" | "approved" | "trusted") => [
  { id: "mum", label: "Mum", address: MUM, trust: mum },
  { id: "landlord", label: "Landlord", address: OTHER, trust: "trusted" },
];
const shown = examplePolicy(now, { lanes: { autoMax: "100000000", vetoMax: "800000000", vetoWindowMs: 120_000 } });
const greenPolicy = examplePolicy(now, { payees: payees("trusted"), lanes: { autoMax: "800000000", vetoMax: "800000000", vetoWindowMs: 120_000 } });
const redPolicy = examplePolicy(now, { payees: payees("new"), lanes: { autoMax: "100000000", vetoMax: "800000000", vetoWindowMs: 120_000 } });

store.savePolicy(shown, now);
store.saveSession(OWNER, OWNER, "simulated", Math.floor(now / 1000) + 14 * 86_400, now);

console.log("canary:", runOwnerCanary(store, tokens, shown, now).status);

const deps = (rates = RATES): Deps => ({
  clock: systemClock, tokens, notifier, ledger: store, executor: new MockExecutor(), retry: { attempts: 1, backoffMs: 0 },
  quotes: new MockQuotes(systemClock, rates, "sim-plan"), reference: new MockQuotes(systemClock, REF_RATES, "sim-ref"), firm: new MockQuotes(systemClock, rates, "sim-firm"),
});
const dep = (id: string, usdt: number) => exampleDeposit(BigInt(usdt) * 1_000_000n, now, `0xsim${id}:0`);
const start = (id: string) => store.registerJob(`0xsim${id}:0`, OWNER, Date.now());

async function main() {
  start("green"); console.log("green  ->", (await processDeposit(deps(), greenPolicy, dep("green", 40))).state);
  start("deferred"); console.log("below floor ->", (await processDeposit(deps({ ...RATES, cNGN: 1_300_000_000n }), shown, dep("deferred", 25))).state);
  start("amber"); void processDeposit(deps(), shown, dep("amber", 20)).then((o) => console.log("amber job finished:", o.state));
  start("red"); void processDeposit(deps(), redPolicy, dep("red", 30)).then((o) => console.log("red job finished:", o.state));

  const port = Number(process.env.SIM_PORT ?? 8790);
  createApi({
    store, tokens, apiToken, sessionEncKey: "cd".repeat(32), now: () => Date.now(), simulated: true,
    indexHtmlPath: resolve(import.meta.dirname, "../web/index.html"), invalidate: () => {},
  }).listen(port, () => {
    console.log(`\nSIMULATION running. Open http://localhost:${port}`);
    console.log(`  API token:      ${apiToken}`);
    console.log(`  Owner address:  ${OWNER}`);
    console.log("Two jobs are waiting for you: an amber one (you can stop it, or it runs in 2 minutes) and a red one (needs your approval).\n");
  });
}
main();
