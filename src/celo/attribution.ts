import { codeFromRepo, verifyTx } from "@celo/attribution-tags";
import type { CeloClient } from "./chain.js";
import type { Hex } from "../core/types.js";

/**
 * The code you send on every transaction is the one the hackathon ISSUED you. A code can be derived
 * from a GitHub owner/repo, so this checks that the repo you configured is the one the code came from.
 * A mismatch usually means the repo you are building in is not the repo you registered, and judges
 * will look at the registered one. By default that is a loud warning; set STRICT_ATTRIBUTION=1 to make
 * it stop the program.
 */
export function assertAttributionMatchesRepo(code: string, repo: string, strict = process.env.STRICT_ATTRIBUTION === "1"): void {
  const expected = codeFromRepo(repo);
  if (expected === code) return;
  const message =
    `ATTRIBUTION_CODE ${code} was not derived from GITHUB_REPO ${repo} (that repo gives ${expected}). ` +
    `Transactions will still carry the issued code ${code}. But check which repo or site you registered for this ` +
    `event: judges review that one, and it must be public and contain this code.`;
  if (strict) throw new Error(message);
  console.warn(`\nWARNING: ${message}\n`);
}

/** After your first transaction, confirm the tag really landed on chain. */
export async function txCarriesCode(client: CeloClient, hash: Hex, code: string): Promise<boolean> {
  const parsed = await verifyTx({ client, hash });
  return parsed?.codes.includes(code) ?? false;
}
