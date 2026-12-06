import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TransientError } from "../src/core/errors.js";
import { decryptSecret, encryptSecret } from "../src/infra/crypto.js";
import { SqliteStore } from "../src/infra/sqliteStore.js";
import { StoreNotifier } from "../src/server/notifier.js";
import { TextileClient, TextileFirmProvider, TextilePreviewProvider, type TypedDataInput } from "../src/celo/textile.js";
import { CeloExecutor } from "../src/celo/executor.js";
import { TEXTILE_REACTOR, loadEnv } from "../src/celo/config.js";
import type { WalletCall } from "../src/celo/wallet.js";
import { assertAttributionMatchesRepo } from "../src/celo/attribution.js";
import { examplePolicy, tokens, OWNER, MUM, NOW } from "./fixtures.js";
import { FixedClock } from "./mocks.js";
import type { Action } from "../src/core/types.js";

const KEY = "ab".repeat(32);
const freshStore = () => new SqliteStore(join(mkdtempSync(join(tmpdir(), "minions-")), "t.db"));

describe("crypto", () => {
  it("round-trips and rejects tampering and bad keys", () => {
    const enc = encryptSecret("session-key", KEY);
    expect(decryptSecret(enc, KEY)).toBe("session-key");
    const bad = Buffer.from(enc, "base64"); bad[bad.length - 1] ^= 1;
    expect(() => decryptSecret(bad.toString("base64"), KEY)).toThrow();
    expect(() => encryptSecret("x", "short")).toThrow(/64 hex/);
  });
});

describe("SqliteStore", () => {
  it("persists policies, sessions, ledger, spend and cursors per owner", () => {
    const s = freshStore();
    const p = examplePolicy();
    s.savePolicy(p, NOW);
    expect(s.getPolicy(OWNER)?.caps.perDay).toBe(p.caps.perDay);
    s.saveSession(OWNER, OWNER, "enc", 123, NOW);
    expect(s.getSession(OWNER)?.expiry).toBe(123);
    expect(s.registerJob("j1", OWNER, NOW)).toBe(true);
    expect(s.state("j1")).toBeUndefined();
    s.append({ jobId: "j1", state: "DETECTED", at: 1, note: "x" });
    expect(() => s.append({ jobId: "j1", state: "CONFIRMED", at: 2 })).toThrow(/illegal/);
    s.append({ jobId: "j1", state: "PLANNED", at: 2, data: { a: 1 } });
    expect(s.entries("j1").map((e) => e.state)).toEqual(["DETECTED", "PLANNED"]);
    expect(() => s.append({ jobId: "nope", state: "DETECTED", at: 1 })).toThrow(/not registered/);
    s.recordSpend(OWNER, "j1", 5n, 10);
    expect(s.spentSince(OWNER, 0)).toBe(5n);
    expect(s.spentSince(MUM, 0)).toBe(0n);
    s.setCursor(OWNER, 99n);
    expect(s.getCursor(OWNER)).toBe(99n);
    s.saveExecution("k", "j1", "0xhash", 1);
    expect(s.getExecution("k")).toBe("0xhash");
    expect(s.activePolicies()).toHaveLength(1);
    s.setActive(OWNER, false);
    expect(s.activePolicies()).toHaveLength(0);
  });
  it("marks jobs interrupted by a restart", () => {
    const s = freshStore();
    s.registerJob("j", OWNER, 1);
    s.append({ jobId: "j", state: "DETECTED", at: 1 });
    s.append({ jobId: "j", state: "PLANNED", at: 2 });
    expect(s.recoverStaleJobs(3)).toBe(1);
    expect(s.state("j")).toBe("FAILED");
  });
});

describe("StoreNotifier (human in the loop through the dashboard)", () => {
  const plan = (id: string) => ({ jobId: id, status: "ready" as const, reasons: [], items: [], lane: "amber" as const, laneReasons: [], spend: 0n, createdAt: 0 });
  it("amber proceeds after the window, and a veto stops it", async () => {
    const s = freshStore();
    let t = 0;
    const n = new StoreNotifier(s, tokens, () => t, async (ms) => { t += ms; }, 1000);
    s.registerJob("a", OWNER, 0);
    expect(await n.announce(OWNER, plan("a"), 5000)).toBe("proceed");
    s.registerJob("b", OWNER, 0);
    const n2 = new StoreNotifier(s, tokens, () => t, async (ms) => { t += ms; s.decide("b", "vetoed"); }, 1000);
    expect(await n2.announce(OWNER, plan("b"), 5000)).toBe("vetoed");
  });
  it("red waits for approval and times out otherwise", async () => {
    const s = freshStore();
    let t = 0;
    const n = new StoreNotifier(s, tokens, () => t, async (ms) => { t += ms; s.decide("r", "approved"); }, 1000);
    expect(await n.requestApproval(OWNER, plan("r"), 60_000)).toBe("approved");
    const n2 = new StoreNotifier(s, tokens, () => t, async (ms) => { t += ms; }, 1000);
    expect(await n2.requestApproval(OWNER, plan("r2"), 3000)).toBe("timeout");
  });
});

function fakeFetch(handler: (url: string, init: RequestInit) => { status: number; body: unknown }): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    const r = handler(String(url), init);
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
}

describe("Textile client", () => {
  const usdt = tokens.get("USDT"), cngn = tokens.get("cNGN");
  it("previews and turns it into a Quote", async () => {
    let sent: Record<string, unknown> = {};
    const f = fakeFetch((url, init) => { sent = JSON.parse(String(init.body)); return { status: 200, body: { data: { status: "preview", buyAmount: "1500000000" } } }; });
    const client = new TextileClient({ baseUrl: "https://x/v2", chainId: 42220, fetchImpl: f });
    const q = await new TextilePreviewProvider(client, tokens, new FixedClock(NOW)).getQuote({ sellToken: "USDT", buyToken: "cNGN", amountIn: 1_000_000n });
    expect(q.amountOut).toBe(1_500_000_000n);
    expect(sent).toMatchObject({ chainId: 42220, sellToken: usdt.address, buyToken: cngn.address, sellAmount: "1000000" });
  });
  it("no_quote becomes an error the planner can defer on", async () => {
    const f = fakeFetch(() => ({ status: 200, body: { data: { status: "no_quote", reason: "no_makers_online" } } }));
    const client = new TextileClient({ baseUrl: "https://x/v2", chainId: 42220, fetchImpl: f });
    await expect(new TextilePreviewProvider(client, tokens, new FixedClock(NOW)).getQuote({ sellToken: "USDT", buyToken: "cNGN", amountIn: 1n })).rejects.toThrow(/no_makers_online/);
  });
  it("keyed request sends a bearer token and no proof; carries claim token and calldata in meta", async () => {
    let headers: Record<string, string> = {}, body: Record<string, unknown> = {};
    const f = fakeFetch((_u, init) => { headers = init.headers as Record<string, string>; body = JSON.parse(String(init.body)); return { status: 200, body: { data: { status: "quoted", rfqId: "rfq_1", claimToken: "rfqc_1", quote: { sellAmount: "1000000", buyAmount: "1500000000", takerPays: "999990", expiresAt: new Date(NOW + 30_000).toISOString(), reactor: TEXTILE_REACTOR }, transactions: { approval: { to: usdt.address, data: "0x01", value: "0", chainId: 42220 }, swap: { to: TEXTILE_REACTOR, data: "0x02", value: "0", chainId: 42220 } } } } }; });
    const client = new TextileClient({ baseUrl: "https://x/v2", chainId: 42220, apiKey: "tx_live_abc.def", fetchImpl: f });
    const q = await new TextileFirmProvider(client, tokens, new FixedClock(NOW), OWNER).getQuote({ sellToken: "USDT", buyToken: "cNGN", amountIn: 1_000_000n });
    expect(headers.authorization).toBe("Bearer tx_live_abc.def");
    expect(body.takerProof).toBeUndefined();
    expect(body.taker).toBe(OWNER);
    expect(q.amountIn).toBe(1_000_000n);
    expect(q.meta).toMatchObject({ rfqId: "rfq_1", claimToken: "rfqc_1", takerPays: "999990" });
  });
  it("keyless request signs TakerControl only after a proof_of_control_required 401", async () => {
    const calls: Record<string, unknown>[] = [];
    const f = fakeFetch((_u, init) => {
      const b = JSON.parse(String(init.body)); calls.push(b);
      if (!b.takerProof) return { status: 401, body: { error: { details: { reason: "proof_of_control_required" } } } };
      return { status: 200, body: { data: { status: "no_quote", reason: "no_valid_quote" } } };
    });
    let typed: TypedDataInput | undefined;
    const client = new TextileClient({ baseUrl: "https://x/v2", chainId: 42220, fetchImpl: f, signTypedData: async (t) => { typed = t; return "0xsig"; } });
    const r = await client.request({ sellToken: usdt.address, buyToken: cngn.address, sellAmount: 1n, taker: OWNER });
    expect(r.status).toBe("no_quote");
    expect(calls).toHaveLength(2);
    expect(typed?.domain).toEqual({ name: "Textile Taker Control", version: "1", chainId: 42220 });
    expect(typed?.primaryType).toBe("TakerControl");
    expect((calls[1]!.takerProof as { signature: string }).signature).toBe("0xsig");
  });
});

describe("CeloExecutor", () => {
  const mk = (allowance: bigint, expiresAt = NOW + 30_000) => {
    const sent: WalletCall[][] = [];
    const store = freshStore();
    const submitted: string[] = [];
    const chain = { readContract: async () => allowance } as never;
    const textile = { submit: async (_id: string, _c: string, tx: string) => { submitted.push(tx); } } as never;
    const wallet = { address: OWNER, sendCalls: async (calls: WalletCall[]) => { sent.push(calls); return { txHash: `0xtx${sent.length}` as `0x${string}` }; } };
    const ex = new CeloExecutor({ wallet, tokens, chain, textile, store, clock: new FixedClock(NOW), onPause: async () => {} });
    const convert = (reactor = TEXTILE_REACTOR, swapTo = TEXTILE_REACTOR): Action => ({
      kind: "convert", sellToken: "USDT", buyToken: "cNGN", amountIn: 1_000_000n, minAmountOut: 1n,
      quote: { id: "rfq_1", sellToken: "USDT", buyToken: "cNGN", amountIn: 1_000_000n, amountOut: 1n, issuedAt: NOW, expiresAt, source: "firm", meta: { rfqId: "rfq_1", claimToken: "c", takerPays: "999990", reactor, swap: { to: swapTo, data: "0x02", value: "0" } } },
      splitId: "s",
    });
    return { ex, sent, submitted, convert };
  };
  it("approves then swaps, in separate confirmed steps, and reports the hash", async () => {
    const { ex, sent, submitted, convert } = mk(0n);
    const r = await ex.execute(convert(), { jobId: "j", idempotencyKey: "j:0" });
    expect(sent).toHaveLength(2);
    expect(sent[0]![0]!.to).toBe(tokens.get("USDT").address); // approve
    expect(sent[1]![0]!.to).toBe(TEXTILE_REACTOR); // swap
    expect(submitted).toEqual([r.txHash]);
  });
  it("skips the approval when the allowance already covers it", async () => {
    const { ex, sent, convert } = mk(10n ** 12n);
    await ex.execute(convert(), { jobId: "j", idempotencyKey: "j:0" });
    expect(sent).toHaveLength(1);
  });
  it("resets a non-zero but short allowance first (USDT behaviour)", async () => {
    const { ex, sent, convert } = mk(5n);
    await ex.execute(convert(), { jobId: "j", idempotencyKey: "j:0" });
    expect(sent).toHaveLength(3);
  });
  it("is idempotent across calls", async () => {
    const { ex, sent, convert } = mk(10n ** 12n);
    const a = await ex.execute(convert(), { jobId: "j", idempotencyKey: "j:0" });
    const b = await ex.execute(convert(), { jobId: "j", idempotencyKey: "j:0" });
    expect(b.txHash).toBe(a.txHash);
    expect(sent).toHaveLength(1);
  });
  it("refuses an unknown reactor, an unknown swap target, and an expired quote", async () => {
    const { ex, convert } = mk(0n);
    const evil = "0x5555555555555555555555555555555555555555" as const;
    await expect(ex.execute(convert(evil), { jobId: "j", idempotencyKey: "a" })).rejects.toThrow(/unknown reactor/);
    await expect(ex.execute(convert(TEXTILE_REACTOR, evil), { jobId: "j", idempotencyKey: "b" })).rejects.toThrow(/unknown swap target/);
    const expired = mk(10n ** 12n, NOW - 1);
    await expect(expired.ex.execute(expired.convert(), { jobId: "j", idempotencyKey: "c" })).rejects.toThrow(/expired/);
  });
  it("pays with an ERC-20 transfer of the right token", async () => {
    const { ex, sent } = mk(0n);
    await ex.execute({ kind: "pay", token: "cNGN", amount: 7n, payeeId: "mum", to: MUM, splitId: "s" }, { jobId: "j", idempotencyKey: "p" });
    expect(sent[0]![0]!.to).toBe(tokens.get("cNGN").address);
  });
  it("TransientError is exported for adapters", () => {
    expect(new TransientError("x").name).toBe("TransientError");
  });
});

describe("config and attribution", () => {
  const good = { CELO_RPC_URL: "https://rpc.example", ATTRIBUTION_CODE: "celo_7b3c251337be", GITHUB_REPO: "gigahierz/trading-bot-updown", API_TOKEN: "x".repeat(20), SESSION_ENC_KEY: KEY };
  it("loads a valid environment and rejects bad ones", () => {
    expect(loadEnv(good).PORT).toBe(8787);
    expect(() => loadEnv({ ...good, API_TOKEN: "short" })).toThrow(/API_TOKEN/);
    expect(() => loadEnv({ ...good, SESSION_ENC_KEY: "zz" })).toThrow(/SESSION_ENC_KEY/);
  });
  it("checks the attribution code against the repo: warns by default, stops when strict", () => {
    expect(() => assertAttributionMatchesRepo("celo_7b3c251337be", "gigahierz/trading-bot-updown", true)).not.toThrow();
    expect(() => assertAttributionMatchesRepo("celo_000000000000", "gigahierz/trading-bot-updown", true)).toThrow(/was not derived from/);
    expect(() => assertAttributionMatchesRepo("celo_000000000000", "gigahierz/trading-bot-updown", false)).not.toThrow();
  });
});

import { createApi } from "../src/server/api.js";
import type { AddressInfo } from "node:net";

describe("HTTP API", () => {
  it("requires the token, imports an owner, and records human decisions", async () => {
    const store = freshStore();
    const server = createApi({ store, tokens, apiToken: "t".repeat(20), sessionEncKey: KEY, now: () => NOW, indexHtmlPath: "/dev/null", invalidate: () => {} });
    await new Promise<void>((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = { "content-type": "application/json", authorization: `Bearer ${"t".repeat(20)}` };
    try {
      const health = (await (await fetch(`${base}/api/health`)).json()) as { tokens: { symbol: string; decimals: number }[]; explorer: string | null };
      expect(health.tokens.find((t) => t.symbol === "wBRL")?.decimals).toBe(18);
      expect(health.explorer).toBeNull();
      expect((await fetch(`${base}/api/owners/${OWNER}`)).status).toBe(401);
      const policy = JSON.parse(JSON.stringify(examplePolicy(), (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
      const bad = await fetch(`${base}/api/owners`, { method: "POST", headers: auth, body: JSON.stringify({ policy: { ...policy, incomeToken: "NOPE" }, serialized: {}, sessionKey: "0x1", wallet: OWNER, expiry: 1 }) });
      expect(bad.status).toBe(400);
      const wrongWallet = await fetch(`${base}/api/owners`, { method: "POST", headers: auth, body: JSON.stringify({ policy, serialized: {}, sessionKey: "0x1", wallet: MUM, expiry: 1 }) });
      expect(wrongWallet.status).toBe(400);
      const ok = await fetch(`${base}/api/owners`, { method: "POST", headers: auth, body: JSON.stringify({ policy, serialized: { a: 1 }, sessionKey: "0xabc", wallet: OWNER, expiry: 9999999999 }) });
      expect(ok.status).toBe(200);
      const stored = store.getSession(OWNER)!;
      expect(stored.encrypted).not.toContain("0xabc"); // the session key is encrypted at rest
      expect(decryptSecret(stored.encrypted, KEY)).toContain("0xabc");
      const view = (await (await fetch(`${base}/api/owners/${OWNER}`, { headers: auth })).json()) as { policy: { incomeToken: string } };
      expect(view.policy.incomeToken).toBe("USDT");
      store.registerJob("done1", OWNER, NOW);
      store.append({ jobId: "done1", state: "DETECTED", at: 1, data: { amount: "20000000", token: "USDT" } });
      store.append({ jobId: "done1", state: "PLANNED", at: 2 });
      store.append({ jobId: "done1", state: "VERIFIED", at: 3 });
      store.append({ jobId: "done1", state: "SUBMITTED", at: 4 });
      store.append({ jobId: "done1", state: "CONFIRMED", at: 5 });
      store.append({ jobId: "done1", state: "RECEIPTED", at: 6, data: { receipt: { spend: "16000000", savingsVsBaseline: { cNGN: "5000000" } } } });
      const withSummary = (await (await fetch(`${base}/api/owners/${OWNER}`, { headers: auth })).json()) as { active: boolean; summary: { completed: number; spent: string; deposited: string; saved: Record<string, string> }; jobs: { amount: string | null }[] };
      expect(withSummary.active).toBe(true);
      expect(withSummary.summary).toMatchObject({ completed: 1, spent: "16000000", deposited: "20000000", saved: { cNGN: "5000000" } });
      expect(withSummary.jobs[0]?.amount).toBe("20000000");
      store.registerJob("jobx", OWNER, NOW);
      store.createApproval({ jobId: "jobx", owner: OWNER, lane: "red", summary: "s", createdAt: NOW, deadline: NOW + 1000 });
      const bogus = await fetch(`${base}/api/jobs/jobx/decision`, { method: "POST", headers: auth, body: JSON.stringify({ decision: "maybe" }) });
      expect(bogus.status).toBe(400);
      const d1 = await fetch(`${base}/api/jobs/jobx/decision`, { method: "POST", headers: auth, body: JSON.stringify({ decision: "approved" }) });
      expect(d1.status).toBe(200);
      const d2 = await fetch(`${base}/api/jobs/jobx/decision`, { method: "POST", headers: auth, body: JSON.stringify({ decision: "rejected" }) });
      expect(d2.status).toBe(409); // the first decision stands
    } finally {
      server.close();
    }
  });
});
