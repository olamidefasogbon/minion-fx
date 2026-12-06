import { z } from "zod";
import type { Address } from "../core/types.js";

export const CELO_CHAIN_ID = 42220;

/**
 * Token addresses on Celo mainnet, from the hackathon page and Textile's address book.
 * Only symbol and address are listed here. DECIMALS ARE READ FROM THE CHAIN at startup
 * (see resolveTokens), never assumed. Extend with TOKENS_JSON in the environment.
 */
export const DEFAULT_TOKENS: { symbol: string; address: Address }[] = [
  { symbol: "USDT", address: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e" },
  { symbol: "cNGN", address: "0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f" },
  { symbol: "IDRX", address: "0x18Bc5bcC660cf2B9cE3cd51a404aFe1a0cBD3C22" },
  { symbol: "wARS", address: "0x0DC4F92879B7670e5f4e4e6e3c801D229129D90D" },
  { symbol: "wBRL", address: "0xD76f5Faf6888e24D9F04Bf92a0c8B921FE4390e0" },
  { symbol: "wMXN", address: "0x337E7456B420bD3481e7FA61fA9850343d610d34" },
  { symbol: "wCOP", address: "0x8a1D45e102e886510e891d2Ec656a708991e2D76" },
];

/** Textile's LimitOrderReactor on Celo. The executor refuses to approve any other spender. */
export const TEXTILE_REACTOR: Address = "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3";

const EnvSchema = z.object({
  CELO_RPC_URL: z.string().url(),
  /** The attribution code issued at hackathon enrollment (looks like celo_xxxxxxxxxxxx). */
  ATTRIBUTION_CODE: z.string().regex(/^[a-z0-9_]{1,32}$/),
  /** owner/repo of this GitHub repository. The code is checked against it at startup. */
  GITHUB_REPO: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
  API_TOKEN: z.string().min(16, "API_TOKEN must be at least 16 characters"),
  SESSION_ENC_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, "SESSION_ENC_KEY must be 64 hex characters"),
  TEXTILE_API_BASE: z.string().url().default("https://api.textilecredit.com/v2"),
  TEXTILE_API_KEY: z.string().optional(),
  DB_PATH: z.string().default("./minions.db"),
  PORT: z.coerce.number().int().default(8787),
  POLL_INTERVAL_MS: z.coerce.number().int().min(2_000).default(15_000),
  CONFIRMATIONS: z.coerce.number().int().min(0).default(2),
  /** How often the guardrail self-test runs (ms). Default one hour. */
  CANARY_INTERVAL_MS: z.coerce.number().int().min(10_000).default(3_600_000),
  /** First block to scan for a new owner, when no cursor exists. Defaults to "latest". */
  START_BLOCK: z.string().optional(),
  TOKENS_JSON: z.string().optional(),
  AGENT_NAME: z.string().default("Minions payday agent"),
  AGENT_DESCRIPTION: z.string().default("Leashed worker that splits, converts and pays out an owner's dollar income within limits the owner sets."),
  AGENT_ENDPOINT: z.string().url().optional(),
});

export type Env = z.output<typeof EnvSchema>;

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment:\n${lines.join("\n")}`);
  }
  return parsed.data;
}

export function configuredTokens(env: Env): { symbol: string; address: Address }[] {
  const extra = env.TOKENS_JSON ? (JSON.parse(env.TOKENS_JSON) as { symbol: string; address: Address }[]) : [];
  const merged = new Map<string, { symbol: string; address: Address }>();
  for (const t of [...DEFAULT_TOKENS, ...extra]) merged.set(t.symbol, t);
  return [...merged.values()];
}
