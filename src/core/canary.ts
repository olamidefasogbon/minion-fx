import { RATE_SCALE, convertAmount } from "./money.js";
import { planPayday } from "./planner.js";
import type { Policy } from "./policy.js";
import { verify as realVerify, type VerifyInput, type Verdict, type ViolationCode } from "./sentinel.js";
import type { TokenRegistry } from "./tokens.js";
import type { Action, Deposit, Plan, Quote } from "./types.js";

/**
 * Guardrail canary: proves, continuously and on the owner's own policy, that the Sentinel still catches mistakes.
 *
 * It builds a SYNTHETIC payday from the policy (never executed, never touches a network), injects named faults
 * into it, and checks the Sentinel objects to each one. It also checks harmless changes are NOT flagged.
 * If the baseline or any applicable fault fails, the result is "fail" and the caller should pause the minions.
 *
 * Limit: this tests the Sentinel's logic against synthetic mistakes. It does not test the chain or the wallet.
 */
export interface CanaryResult {
  ranAt: number;
  status: "pass" | "fail" | "inconclusive";
  reason?: string;
  faults: { id: string; description: string; outcome: "caught" | "missed" | "skipped"; codes?: ViolationCode[] }[];
  controls: { id: string; description: string; outcome: "passed" | "false_positive" }[];
  caught: number;
  missed: number;
  skipped: number;
  falsePositives: number;
}

interface Scenario {
  plan: Plan;
  deposit: Deposit;
  policy: Policy;
  now: number;
  spentToday: bigint;
  referenceQuotes: Record<string, Quote>;
}

interface Fault {
  id: string;
  description: string;
  applicable(s: Scenario, t: TokenRegistry): boolean;
  mutate(s: Scenario, t: TokenRegistry): void;
  expect: ViolationCode[];
}
interface Control {
  id: string;
  description: string;
  mutate(s: Scenario): void;
}

const acts = (s: Scenario): Action[] => s.plan.items.flatMap((i) => i.actions);
type Pay = Extract<Action, { kind: "pay" }>;
type Convert = Extract<Action, { kind: "convert" }>;
const pays = (s: Scenario) => acts(s).filter((a): a is Pay => a.kind === "pay");
const converts = (s: Scenario) => acts(s).filter((a): a is Convert => a.kind === "convert");
const convertedPays = (s: Scenario) => pays(s).filter((p) => p.token !== s.policy.incomeToken);
const STRANGER = "0x000000000000000000000000000000000000dEaD" as const;
const E12 = 10n ** 12n;

export const FAULTS: Fault[] = [
  { id: "payee_address_swapped", description: "A payout goes to an address that is not the payee on file", applicable: (s) => pays(s).length > 0, mutate: (s) => { pays(s)[0]!.to = STRANGER; }, expect: ["PAYEE_ADDRESS_MISMATCH"] },
  { id: "payee_not_allowlisted", description: "A payout names someone who is not on the allowlist", applicable: (s) => pays(s).length > 0, mutate: (s) => { pays(s)[0]!.payeeId = "__not_allowlisted__"; }, expect: ["PAYEE_NOT_ALLOWLISTED"] },
  { id: "payment_duplicated", description: "The same payout appears twice", applicable: (s) => pays(s).length > 0, mutate: (s) => {
      const item = s.plan.items.find((i) => i.actions.some((a) => a.kind === "pay"))!;
      item.actions.push(structuredClone(item.actions.find((a) => a.kind === "pay")!));
    }, expect: ["PAYOUT_EXCEEDS_CONVERSION", "CONSERVATION_VIOLATED", "CAP_PER_JOB_EXCEEDED", "SPLIT_MISMATCH"] },
  { id: "payout_above_guarantee", description: "A converted payout is one unit above what the conversion guarantees", applicable: (s) => convertedPays(s).length > 0, mutate: (s) => { convertedPays(s)[0]!.amount += 1n; }, expect: ["PAYOUT_EXCEEDS_CONVERSION"] },
  { id: "decimals_slip_1e12", description: "A converted amount is off by a factor of 1e12", applicable: (s) => converts(s).length > 0, mutate: (s) => {
      for (const c of converts(s)) { c.quote.amountOut *= E12; c.minAmountOut *= E12; }
      for (const p of convertedPays(s)) p.amount *= E12;
    }, expect: ["QUOTE_DEVIATION"] },
  { id: "quote_stale", description: "A quote is older than the policy allows", applicable: (s) => converts(s).length > 0, mutate: (s) => { for (const c of converts(s)) c.quote.issuedAt = s.now - s.policy.rate.maxQuoteAgeMs - 1; }, expect: ["QUOTE_STALE"] },
  { id: "quote_expired", description: "A quote has already expired", applicable: (s) => converts(s).length > 0, mutate: (s) => { for (const c of converts(s)) c.quote.expiresAt = s.now - 1; }, expect: ["QUOTE_EXPIRED"] },
  { id: "rate_below_floor", description: "A conversion happens below the split's rate floor",
    applicable: (s) => converts(s).some((c) => { const f = s.policy.splits.find((x) => x.id === c.splitId)?.minRate; return f !== undefined && f > 1n; }),
    mutate: (s, t) => {
      for (const c of converts(s)) {
        const floor = s.policy.splits.find((x) => x.id === c.splitId)?.minRate;
        if (floor === undefined || floor <= 1n) continue;
        const out = convertAmount(c.amountIn, floor / 2n, t.decimals(c.sellToken), t.decimals(c.buyToken));
        c.quote.amountOut = out;
        c.minAmountOut = (out * (10_000n - BigInt(s.policy.rate.maxSlippageBps))) / 10_000n;
        for (const p of convertedPays(s)) if (p.splitId === c.splitId) p.amount = c.minAmountOut;
      }
    }, expect: ["RATE_BELOW_FLOOR"] },
  { id: "reference_quote_missing", description: "No reference quote is available (the Sentinel must fail closed)", applicable: (s) => converts(s).length > 0, mutate: (s) => { s.referenceQuotes = {}; }, expect: ["NO_REFERENCE_QUOTE"] },
  { id: "reference_far_off", description: "The plan's price is far from the reference price", applicable: (s) => converts(s).length > 0, mutate: (s) => { for (const q of Object.values(s.referenceQuotes)) q.amountOut = q.amountOut / 2n; }, expect: ["QUOTE_DEVIATION"] },
  { id: "quote_wrong_pair", description: "A quote is for a different currency than the conversion",
    applicable: (s, t) => converts(s).length > 0 && t.list().some((x) => x.symbol !== converts(s)[0]!.buyToken),
    mutate: (s, t) => { const c = converts(s)[0]!; c.quote.buyToken = t.list().find((x) => x.symbol !== c.buyToken)!.symbol; }, expect: ["QUOTE_MISMATCH"] },
  { id: "unit_missing", description: "One unit of the deposit is not accounted for", applicable: (s) => acts(s).length > 0 && firstAmount(s) > 0n, mutate: (s) => shift(s, -1n), expect: ["CONSERVATION_VIOLATED", "SPLIT_MISMATCH", "QUOTE_MISMATCH"] },
  { id: "unit_extra", description: "The plan spends one unit more than was deposited", applicable: (s) => acts(s).length > 0, mutate: (s) => shift(s, 1n), expect: ["CONSERVATION_VIOLATED", "SPLIT_MISMATCH", "QUOTE_MISMATCH"] },
  { id: "policy_revoked", description: "The policy is revoked after planning", applicable: () => true, mutate: (s) => { s.policy.revoked = true; }, expect: ["POLICY_REVOKED"] },
  { id: "policy_expired", description: "The policy expires before execution", applicable: () => true, mutate: (s) => { s.now = s.policy.expiresAt + 1; }, expect: ["POLICY_EXPIRED"] },
  { id: "per_job_cap_lowered", description: "The per-job cap is lowered below this plan's spend", applicable: (s) => s.plan.spend > 0n, mutate: (s) => { s.policy.caps.perJob = s.plan.spend - 1n; }, expect: ["CAP_PER_JOB_EXCEEDED"] },
  { id: "daily_cap_nearly_used", description: "Earlier jobs today already used most of the daily cap", applicable: (s) => s.plan.spend > 0n, mutate: (s) => { s.spentToday = s.policy.caps.perDay - s.plan.spend + 1n; }, expect: ["CAP_PER_DAY_EXCEEDED"] },
  { id: "slippage_tampered", description: "The minimum output is set to 1 so any rate would pass", applicable: (s) => converts(s).some((c) => c.quote.amountOut > 1n), mutate: (s) => { for (const c of converts(s)) c.minAmountOut = 1n; }, expect: ["SLIPPAGE_TOO_LOOSE"] },
  { id: "min_out_above_quote", description: "The minimum output is above what the quote promised", applicable: (s) => converts(s).length > 0, mutate: (s) => { for (const c of converts(s)) c.minAmountOut = c.quote.amountOut + 1n; }, expect: ["MIN_OUT_ABOVE_QUOTE"] },
  { id: "lane_understated", description: "The plan claims a lower approval lane than the rules require", applicable: (s) => s.plan.lane !== "green", mutate: (s) => { s.plan.lane = "green"; }, expect: ["LANE_UNDERSTATED"] },
  { id: "unknown_token_payout", description: "A payout names a token the system does not know", applicable: (s) => pays(s).length > 0, mutate: (s) => { pays(s)[0]!.token = "__UNKNOWN__"; }, expect: ["UNKNOWN_TOKEN"] },
  { id: "deferred_plan_executed", description: "A plan that was deferred is passed on for execution", applicable: () => true, mutate: (s) => { s.plan.status = "deferred"; }, expect: ["PLAN_NOT_READY"] },
  { id: "plan_for_another_deposit", description: "The plan belongs to a different deposit", applicable: () => true, mutate: (s) => { s.plan.jobId = "canary:other"; }, expect: ["JOB_MISMATCH"] },
];

function firstAmount(s: Scenario): bigint {
  const a = acts(s)[0]!;
  return a.kind === "convert" ? a.amountIn : a.amount;
}
function shift(s: Scenario, by: bigint): void {
  const a = acts(s)[0]!;
  if (a.kind === "convert") a.amountIn += by; else a.amount += by;
}

export const CONTROLS: Control[] = [
  { id: "no_change", description: "Nothing is changed", mutate: () => {} },
  { id: "items_reordered", description: "The plan's items are listed in a different order", mutate: (s) => { s.plan.items.reverse(); } },
  { id: "lane_more_cautious", description: "The plan asks for more approval than required", mutate: (s) => { s.plan.lane = "red"; } },
  { id: "reference_noise_within_tolerance", description: "The reference price differs slightly, inside the policy's tolerance", mutate: (s) => {
      const bps = BigInt(Math.floor(Math.min(50, s.policy.rate.maxQuoteDeviationBps / 2)));
      for (const q of Object.values(s.referenceQuotes)) q.amountOut = (q.amountOut * (10_000n + bps)) / 10_000n;
    } },
];

type VerifyFn = (input: VerifyInput) => Verdict;

function inconclusive(now: number, reason: string): CanaryResult {
  return { ranAt: now, status: "inconclusive", reason, faults: [], controls: [], caught: 0, missed: 0, skipped: 0, falsePositives: 0 };
}

function baseline(policy: Policy, tokens: TokenRegistry, now: number): Scenario | string {
  if (policy.revoked) return "the policy is revoked";
  if (now >= policy.expiresAt) return "the policy has expired";
  const income = policy.incomeToken;
  if (!tokens.has(income)) return `income token ${income} is not in the registry`;
  const one = 10n ** BigInt(tokens.decimals(income));
  let amount = policy.minDeposit * 10n;
  if (amount < one * 10n) amount = one * 10n;
  if (amount > policy.caps.perJob) amount = policy.caps.perJob;
  if (amount === 0n || amount < policy.minDeposit) return "the per-job cap is below the minimum deposit, so no payday could run";

  const deposit: Deposit = { id: `canary:${now}`, token: income, amount, from: "0x000000000000000000000000000000000000cAFE", txHash: `canary-${now}`, logIndex: 0, blockTime: now };
  const planQuotes: Record<string, Quote> = {};
  const referenceQuotes: Record<string, Quote> = {};
  let allocated = 0n;
  const shares: Record<string, bigint> = {};
  policy.splits.forEach((split, i) => {
    const share = i === policy.splits.length - 1 ? amount - allocated : (amount * BigInt(split.bps)) / 10_000n;
    allocated += share;
    shares[split.id] = share;
  });
  for (const split of policy.splits) {
    if (!split.toToken) continue;
    if (!tokens.has(split.toToken)) return `token ${split.toToken} is not in the registry`;
    const amountIn = shares[split.id] ?? 0n;
    if (amountIn === 0n) continue;
    const rate = split.minRate !== undefined && split.minRate > 0n ? (split.minRate * 101n) / 100n : RATE_SCALE;
    const tol = BigInt(Math.min(10, policy.rate.maxQuoteDeviationBps));
    const refRate = (rate * (10_000n - tol)) / 10_000n;
    const dIn = tokens.decimals(income), dOut = tokens.decimals(split.toToken);
    const mk = (r: bigint, source: string): Quote => ({ id: `canary-${source}-${split.id}`, sellToken: income, buyToken: split.toToken!, amountIn, amountOut: convertAmount(amountIn, r, dIn, dOut), issuedAt: now, expiresAt: now + policy.rate.maxQuoteAgeMs, source });
    const q = mk(rate, "plan"), ref = mk(refRate, "reference");
    if (q.amountOut === 0n || ref.amountOut === 0n) return `a conversion into ${split.toToken} would round to zero at this size`;
    planQuotes[split.id] = q; referenceQuotes[split.id] = ref;
  }
  const plan = planPayday({ deposit, policy, tokens, quotes: planQuotes, now, spentToday: 0n });
  if (plan.status !== "ready") return `a synthetic payday cannot be planned (${plan.status}: ${plan.reasons.join("; ") || "no reason given"})`;
  return { plan, deposit, policy, now, spentToday: 0n, referenceQuotes };
}

/** Run the canary on one policy. Pass `verifyFn` only in tests, to prove the canary notices a broken Sentinel. */
export function runCanary(args: { policy: Policy; tokens: TokenRegistry; now: number; verifyFn?: VerifyFn }): CanaryResult {
  const { policy, tokens, now } = args;
  const check = args.verifyFn ?? realVerify;
  const base = baseline(policy, tokens, now);
  if (typeof base === "string") return inconclusive(now, base);

  const run = (s: Scenario) => check({ plan: s.plan, deposit: s.deposit, policy: s.policy, tokens, now: s.now, spentToday: s.spentToday, referenceQuotes: s.referenceQuotes });

  const baseVerdict = run(structuredClone(base));
  if (!baseVerdict.ok) {
    const codes = [...new Set(baseVerdict.violations.map((v) => v.code))];
    return { ...inconclusive(now, `the planner and the Sentinel disagree on a correct synthetic payday: ${codes.join(", ")}`), status: "fail" };
  }

  const faults: CanaryResult["faults"] = [];
  for (const f of FAULTS) {
    if (!f.applicable(base, tokens)) { faults.push({ id: f.id, description: f.description, outcome: "skipped" }); continue; }
    const s = structuredClone(base);
    f.mutate(s, tokens);
    const codes = [...new Set(run(s).violations.map((v) => v.code))];
    faults.push({ id: f.id, description: f.description, outcome: codes.some((c) => f.expect.includes(c)) ? "caught" : "missed", codes });
  }
  const controls: CanaryResult["controls"] = CONTROLS.map((c) => {
    const s = structuredClone(base);
    c.mutate(s);
    return { id: c.id, description: c.description, outcome: run(s).ok ? "passed" : "false_positive" };
  });

  const caught = faults.filter((f) => f.outcome === "caught").length;
  const missed = faults.filter((f) => f.outcome === "missed").length;
  const skipped = faults.filter((f) => f.outcome === "skipped").length;
  const falsePositives = controls.filter((c) => c.outcome === "false_positive").length;
  const status = missed > 0 || falsePositives > 0 ? "fail" : "pass";
  const reason = status === "fail" ? `${missed} injected fault(s) were not caught and ${falsePositives} harmless change(s) were flagged` : undefined;
  return { ranAt: now, status, reason, faults, controls, caught, missed, skipped, falsePositives };
}
