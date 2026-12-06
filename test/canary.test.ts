import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { FAULTS, runCanary } from "../src/core/canary.js";
import { parsePolicy, type Policy } from "../src/core/policy.js";
import { verify } from "../src/core/sentinel.js";
import { SqliteStore } from "../src/infra/sqliteStore.js";
import { createApi } from "../src/server/api.js";
import { runOwnerCanary } from "../src/server/canaryJob.js";
import { MUM, NOW, OTHER, OWNER, examplePolicy, tokens } from "./fixtures.js";

const asJson = (p: Policy) => JSON.parse(JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
const policyWith = (over: Record<string, unknown>) => parsePolicy({ ...asJson(examplePolicy()), ...over });
const freshStore = () => new SqliteStore(join(mkdtempSync(join(tmpdir(), "canary-")), "t.db"));
const payees = (mum: "new" | "approved" | "trusted") => [{ id: "mum", label: "Mum", address: MUM, trust: mum }, { id: "landlord", label: "Landlord", address: OTHER, trust: "trusted" }];

describe("guardrail canary", () => {
  it("passes on the example policy: every applicable fault caught, no false alarms", () => {
    const r = runCanary({ policy: examplePolicy(), tokens, now: NOW });
    expect(r.status).toBe("pass");
    expect(r.missed).toBe(0);
    expect(r.falsePositives).toBe(0);
    expect(r.caught).toBeGreaterThanOrEqual(20);
    expect(r.faults.filter((f) => f.outcome === "caught").every((f) => (f.codes ?? []).length > 0)).toBe(true);
  });

  it("adapts to the policy: dollars-only policies skip conversion faults but still pass", () => {
    const p = policyWith({ splits: [{ id: "keep", kind: "keep", bps: 3000 }, { id: "rent", kind: "pay", bps: 7000, payeeId: "landlord" }] });
    const r = runCanary({ policy: p, tokens, now: NOW });
    expect(r.status).toBe("pass");
    expect(r.faults.find((f) => f.id === "decimals_slip_1e12")?.outcome).toBe("skipped");
    expect(r.faults.find((f) => f.id === "payee_address_swapped")?.outcome).toBe("caught");
  });

  it("works for a single conversion kept in the wallet (no payee at all)", () => {
    const p = policyWith({ splits: [{ id: "all", kind: "convert_keep", bps: 10000, toToken: "wBRL", minRate: "5000000" }], payees: [] });
    const r = runCanary({ policy: p, tokens, now: NOW });
    expect(r.status).toBe("pass");
    expect(r.faults.find((f) => f.id === "payee_not_allowlisted")?.outcome).toBe("skipped");
    expect(r.faults.find((f) => f.id === "decimals_slip_1e12")?.outcome).toBe("caught");
  });

  it("skips the lane fault when the plan is already in the green lane", () => {
    const p = policyWith({ payees: payees("trusted"), lanes: { autoMax: "800000000", vetoMax: "800000000", vetoWindowMs: 600000 } });
    const r = runCanary({ policy: p, tokens, now: NOW });
    expect(r.status).toBe("pass");
    expect(r.faults.find((f) => f.id === "lane_understated")?.outcome).toBe("skipped");
  });

  it("is inconclusive, not a failure, when a test payday cannot be built", () => {
    expect(runCanary({ policy: policyWith({ minDeposit: "5000000000" }), tokens, now: NOW }).status).toBe("inconclusive");
    expect(runCanary({ policy: { ...examplePolicy(), revoked: true }, tokens, now: NOW }).status).toBe("inconclusive");
    expect(runCanary({ policy: examplePolicy(), tokens, now: examplePolicy().expiresAt + 1 }).status).toBe("inconclusive");
  });

  it("FAILS when the Sentinel is broken: a guard that approves everything", () => {
    const r = runCanary({ policy: examplePolicy(), tokens, now: NOW, verifyFn: () => ({ ok: true, violations: [] }) });
    expect(r.status).toBe("fail");
    expect(r.missed).toBeGreaterThanOrEqual(20);
  });

  it("FAILS when the Sentinel quietly loses one check, and names the faults it missed", () => {
    const blind = (input: Parameters<typeof verify>[0]) => {
      const v = verify(input);
      const violations = v.violations.filter((x) => x.code !== "PAYEE_ADDRESS_MISMATCH");
      return { ok: violations.length === 0, violations };
    };
    const r = runCanary({ policy: examplePolicy(), tokens, now: NOW, verifyFn: blind });
    expect(r.status).toBe("fail");
    expect(r.faults.filter((f) => f.outcome === "missed").map((f) => f.id)).toEqual(["payee_address_swapped"]);
  });

  it("FAILS when the Sentinel is paranoid: false alarms on harmless changes", () => {
    const paranoid = (input: Parameters<typeof verify>[0]) => {
      const v = verify(input);
      return input.plan.lane === "red" ? { ok: false, violations: [{ code: "LANE_UNDERSTATED" as const, message: "x" }] } : v;
    };
    const r = runCanary({ policy: examplePolicy(), tokens, now: NOW, verifyFn: paranoid });
    expect(r.status).toBe("fail");
    expect(r.falsePositives).toBeGreaterThan(0);
  });

  it("FAILS when planner and Sentinel disagree on a correct synthetic payday", () => {
    const r = runCanary({ policy: examplePolicy(), tokens, now: NOW, verifyFn: () => ({ ok: false, violations: [{ code: "CONSERVATION_VIOLATED", message: "x" }] }) });
    expect(r.status).toBe("fail");
    expect(r.reason).toMatch(/disagree/);
  });

  it("never fails on the real Sentinel across 400 random policies (finds mutator bugs)", () => {
    let seed = 987654321;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
    const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)]!;
    let passes = 0, inconclusive = 0;
    for (let i = 0; i < 400; i++) {
      const n = 1 + Math.floor(rnd() * 5);
      const cuts = Array.from({ length: n - 1 }, () => 1 + Math.floor(rnd() * 9998)).sort((a, b) => a - b);
      const bps: number[] = []; let prev = 0;
      for (const c of [...cuts, 10000]) { bps.push(c - prev); prev = c; }
      if (bps.some((b) => b < 1)) continue;
      const splits = bps.map((b, k) => {
        const kind = pick(["keep", "pay", "convert_pay", "convert_keep"] as const);
        const base: Record<string, unknown> = { id: `s${k}`, kind, bps: b };
        if (kind === "pay" || kind === "convert_pay") base.payeeId = pick(["mum", "landlord"]);
        if (kind === "convert_pay" || kind === "convert_keep") {
          base.toToken = pick(["cNGN", "wBRL"]);
          if (rnd() < 0.7) base.minRate = String(1 + Math.floor(rnd() * 2_000_000_000));
        }
        return base;
      });
      const perJob = BigInt(10_000_000 + Math.floor(rnd() * 2_000_000_000));
      const vetoMax = perJob / 2n, autoMax = vetoMax / 4n;
      let policy: Policy;
      try {
        policy = parsePolicy({
          version: 1, owner: OWNER, incomeToken: "USDT", expiresAt: NOW + 86_400_000, minDeposit: String(Math.floor(rnd() * 50_000_000)),
          splits, payees: payees(pick(["new", "approved", "trusted"] as const)),
          rate: { maxSlippageBps: Math.floor(rnd() * 100), maxQuoteDeviationBps: Math.floor(rnd() * 200), maxQuoteAgeMs: 60_000 },
          caps: { perJob: perJob.toString(), perDay: (perJob * 2n).toString() },
          lanes: { autoMax: autoMax.toString(), vetoMax: vetoMax.toString(), vetoWindowMs: 60_000 },
        });
      } catch { continue; }
      const r = runCanary({ policy, tokens, now: NOW });
      if (r.status === "inconclusive") { inconclusive++; continue; }
      expect(r.status, `policy ${i}: ${r.reason} missed=${r.faults.filter((f) => f.outcome === "missed").map((f) => f.id)}`).toBe("pass");
      passes++;
    }
    expect(passes).toBeGreaterThan(100);
    void inconclusive;
  });

  it("has a unique id for every fault", () => {
    expect(new Set(FAULTS.map((f) => f.id)).size).toBe(FAULTS.length);
  });
});

describe("canary job: pauses the minions only on a real failure", () => {
  it("pass leaves them running and saves the result", () => {
    const s = freshStore(); const p = examplePolicy();
    s.savePolicy(p, NOW);
    expect(runOwnerCanary(s, tokens, p, NOW).status).toBe("pass");
    expect(s.isActive(OWNER)).toBe(true);
    expect(s.getCanary<{ status: string }>(OWNER)?.status).toBe("pass");
    expect(s.messages(OWNER)).toHaveLength(0);
  });
  it("inconclusive does not pause", () => {
    const s = freshStore(); const p = policyWith({ minDeposit: "5000000000" });
    s.savePolicy(p, NOW);
    expect(runOwnerCanary(s, tokens, p, NOW).status).toBe("inconclusive");
    expect(s.isActive(OWNER)).toBe(true);
  });
  it("a failing Sentinel pauses the minions and says why", () => {
    const s = freshStore(); const p = examplePolicy();
    s.savePolicy(p, NOW);
    expect(runOwnerCanary(s, tokens, p, NOW, () => ({ ok: true, violations: [] })).status).toBe("fail");
    expect(s.isActive(OWNER)).toBe(false);
    expect(s.activePolicies()).toHaveLength(0);
    expect(s.messages(OWNER)[0]?.text).toMatch(/GUARDRAIL SELF-TEST FAILED/);
  });
  it("API: owner view carries the latest result and POST runs it now", async () => {
    const s = freshStore(); const p = examplePolicy();
    s.savePolicy(p, NOW);
    const server = createApi({ store: s, tokens, apiToken: "t".repeat(20), sessionEncKey: "ab".repeat(32), now: () => NOW, indexHtmlPath: "/dev/null", invalidate: () => {} });
    await new Promise<void>((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = { "content-type": "application/json", authorization: `Bearer ${"t".repeat(20)}` };
    try {
      const before = (await (await fetch(`${base}/api/owners/${OWNER}`, { headers: auth })).json()) as { canary: unknown };
      expect(before.canary).toBeNull();
      expect((await fetch(`${base}/api/owners/${OWNER}/canary`, { method: "POST" })).status).toBe(401);
      const ran = (await (await fetch(`${base}/api/owners/${OWNER}/canary`, { method: "POST", headers: auth })).json()) as { status: string; caught: number };
      expect(ran.status).toBe("pass");
      const after = (await (await fetch(`${base}/api/owners/${OWNER}`, { headers: auth })).json()) as { canary: { status: string; caught: number } };
      expect(after.canary.caught).toBe(ran.caught);
    } finally { server.close(); }
  });
});
