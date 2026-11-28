import { codeFromRepo, verifyTx } from "@celo/attribution-tags";
import type { CeloClient } from "./chain.js";
import type { Hex } from "../core/types.js";

/**
 * The hackathon derives your attribution code from your GitHub owner/repo. A code that
 * does not match the repo credits nobody and nothing on chain tells you. Check at startup.
 */
export function assertAttributionMatchesRepo(code: string, repo: string): void {
  const expected = codeFromRepo(repo);
  if (expected !== code) {
    throw new Error(`ATTRIBUTION_CODE ${code} does not match GITHUB_REPO ${repo} (expected ${expected}). Use the code issued at enrollment for this exact repo.`);
  }
}

/** After your first transaction, confirm the tag really landed on chain. */
export async function txCarriesCode(client: CeloClient, hash: Hex, code: string): Promise<boolean> {
  const parsed = await verifyTx({ client, hash });
  return parsed?.codes.includes(code) ?? false;
}
