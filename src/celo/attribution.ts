import { codeFromRepo, verifyTx } from "@celo/attribution-tags";
import type { CeloClient } from "./chain.js";
import type { Hex } from "../core/types.js";

export function assertAttributionMatchesRepo(code: string, repo: string, strict = process.env.STRICT_ATTRIBUTION === "1"): void {
  const expected = codeFromRepo(repo);
  if (expected === code) return;
  const message =
    `ATTRIBUTION_CODE ${code} was not derived from GITHUB_REPO ${repo} (that repo gives ${expected}). ` +
    `Transactions will still carry the issued code ${code}.`;
  if (strict) throw new Error(message);
  console.warn(`\nWARNING: ${message}\n`);
}

export async function txCarriesCode(client: CeloClient, hash: Hex, code: string): Promise<boolean> {
  const parsed = await verifyTx({ client, hash });
  return parsed?.codes.includes(code) ?? false;
}