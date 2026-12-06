import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { assertTokensKnown, parsePolicy } from "../core/policy.js";
import type { TokenRegistry } from "../core/tokens.js";
import { encryptSecret } from "../infra/crypto.js";
import { runOwnerCanary } from "./canaryJob.js";
import type { SqliteStore } from "../infra/sqliteStore.js";

export interface ApiDeps {
  store: SqliteStore;
  tokens: TokenRegistry;
  apiToken: string;
  sessionEncKey: string;
  now: () => number;
  indexHtmlPath: string;
  /** Block explorer base URL, used by the dashboard to link transactions. */
  explorerUrl?: string;
  /** True only for the local simulation (npm run ui:sim): the dashboard shows a banner. */
  simulated?: boolean;
  /** Drop cached wiring for an owner after its session or policy changes. */
  invalidate: (owner: string) => void;
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};

async function readBody(req: IncomingMessage, limit = 256_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function authorised(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

/**
 * Small HTTP API for the dashboard and the setup CLI. No accounts or sign-up: an owner is a wallet
 * address, and writes need the operator's API token. (Self-serve wallet-signature login is the next step.)
 */
export function createApi(deps: ApiDeps): Server {
  const { store } = deps;
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;

      if (req.method === "GET" && path === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(readFileSync(deps.indexHtmlPath));
        return;
      }
      if (req.method === "GET" && path === "/api/health") return json(res, 200, { ok: true, simulated: deps.simulated ?? false, explorer: deps.explorerUrl ?? null, tokens: deps.tokens.list().map((t) => ({ symbol: t.symbol, decimals: t.decimals })) });
      if (!path.startsWith("/api/")) return json(res, 404, { error: "not found" });
      if (!authorised(req, deps.apiToken)) return json(res, 401, { error: "unauthorised" });

      const owner = /^\/api\/owners\/(0x[a-fA-F0-9]{40})$/.exec(path)?.[1];
      if (req.method === "GET" && owner) {
        const policy = store.getPolicy(owner);
        if (!policy) return json(res, 404, { error: "unknown owner" });
        const session = store.getSession(owner);
        const rows = store.jobsFor(owner, 200);
        let deposited = 0n, spent = 0n, completed = 0;
        const saved: Record<string, bigint> = {};
        const jobs = rows.map((j) => {
          const entries = store.entries(j.jobId);
          const first = entries[0]?.data as { amount?: string; token?: string } | undefined;
          const receipt = (entries.find((e) => e.state === "RECEIPTED")?.data as { receipt?: { spend?: string; savingsVsBaseline?: Record<string, string> } } | undefined)?.receipt;
          if (receipt) {
            completed += 1;
            spent += BigInt(receipt.spend ?? "0");
            if (first?.amount) deposited += BigInt(first.amount);
            for (const [t, v] of Object.entries(receipt.savingsVsBaseline ?? {})) saved[t] = (saved[t] ?? 0n) + BigInt(v);
          }
          return { ...j, amount: first?.amount ?? null, token: first?.token ?? null };
        });
        return json(res, 200, {
          policy,
          active: store.isActive(owner),
          canary: store.getCanary(owner) ?? null,
          session: session ? { wallet: session.wallet, expiry: session.expiry } : null,
          pendingApprovals: store.pendingApprovals(owner),
          jobs,
          summary: { paydays: rows.length, completed, deposited, spent, saved },
          messages: store.messages(owner),
        });
      }

      const jobId = /^\/api\/jobs\/([^/]+)$/.exec(path)?.[1];
      if (req.method === "GET" && jobId) return json(res, 200, { entries: store.entries(decodeURIComponent(jobId)) });

      const decision = /^\/api\/jobs\/([^/]+)\/decision$/.exec(path)?.[1];
      if (req.method === "POST" && decision) {
        const body = (await readBody(req)) as { decision?: string };
        if (!["approved", "rejected", "vetoed"].includes(body.decision ?? "")) return json(res, 400, { error: "decision must be approved, rejected or vetoed" });
        const ok = store.decide(decodeURIComponent(decision), body.decision as "approved" | "rejected" | "vetoed");
        return json(res, ok ? 200 : 409, { ok });
      }

      const canaryOwner = /^\/api\/owners\/(0x[a-fA-F0-9]{40})\/canary$/.exec(path)?.[1];
      if (req.method === "POST" && canaryOwner) {
        const pol = store.getPolicy(canaryOwner);
        if (!pol) return json(res, 404, { error: "unknown owner" });
        return json(res, 200, runOwnerCanary(store, deps.tokens, pol, deps.now()));
      }

      const active = /^\/api\/owners\/(0x[a-fA-F0-9]{40})\/active$/.exec(path)?.[1];
      if (req.method === "POST" && active) {
        const body = (await readBody(req)) as { active?: boolean };
        store.setActive(active, body.active === true);
        deps.invalidate(active);
        return json(res, 200, { ok: true });
      }

      if (req.method === "POST" && path === "/api/owners") {
        const body = (await readBody(req)) as { policy?: unknown; serialized?: unknown; sessionKey?: string; wallet?: string; expiry?: number };
        const policy = parsePolicy(body.policy);
        assertTokensKnown(policy, deps.tokens);
        if (!body.serialized || !body.sessionKey || !body.wallet || !body.expiry) return json(res, 400, { error: "serialized, sessionKey, wallet and expiry are required" });
        if (body.wallet.toLowerCase() !== policy.owner.toLowerCase()) return json(res, 400, { error: "policy.owner must be the wallet address the session was granted on" });
        store.savePolicy(policy, deps.now());
        store.saveSession(policy.owner, body.wallet, encryptSecret(JSON.stringify({ serialized: body.serialized, sessionKey: body.sessionKey }), deps.sessionEncKey), body.expiry, deps.now());
        deps.invalidate(policy.owner);
        return json(res, 200, { ok: true, owner: policy.owner });
      }

      return json(res, 404, { error: "not found" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return json(res, 400, { error: message });
    }
  });
}
