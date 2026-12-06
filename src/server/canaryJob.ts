import { runCanary, type CanaryResult } from "../core/canary.js";
import type { Verdict, VerifyInput } from "../core/sentinel.js";
import type { Policy } from "../core/policy.js";
import type { TokenRegistry } from "../core/tokens.js";
import type { SqliteStore } from "../infra/sqliteStore.js";

/**
 * Runs the guardrail canary for one owner, saves the result, and, if the Sentinel failed its own test,
 * pauses that owner's minions and says why. An inconclusive result (policy too tight to build a test
 * payday) never pauses anything: it is reported, not treated as a failure.
 */
export function runOwnerCanary(store: SqliteStore, tokens: TokenRegistry, policy: Policy, now: number, verifyFn?: (input: VerifyInput) => Verdict): CanaryResult {
  const result = runCanary({ policy, tokens, now, verifyFn });
  store.saveCanary(policy.owner, result, now);
  if (result.status === "fail") {
    store.setActive(policy.owner, false);
    store.addMessage(policy.owner, `GUARDRAIL SELF-TEST FAILED: ${result.reason ?? "the Sentinel missed a mistake"}. The minions are paused until you investigate.`, now);
  }
  return result;
}
