import { randomBytes } from "node:crypto";
import type { Address, Hex, Quote } from "../core/types.js";
import type { QuoteProvider, QuoteRequest, Clock } from "../core/ports.js";
import type { TokenRegistry } from "../core/tokens.js";

/** Typed-data signer for keyless proof of control (the taker wallet signs). Optional when an API key is set. */
export interface TypedDataInput {
  domain: { name: string; version: string; chainId: number };
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}
export type TypedDataSigner = (typedData: TypedDataInput) => Promise<Hex>;

export interface TextileOptions {
  baseUrl: string;
  chainId: number;
  apiKey?: string;
  /** Used only when there is no API key. */
  signTypedData?: TypedDataSigner;
  fetchImpl?: typeof fetch;
}

export interface TextileFirmQuote {
  status: "quoted" | "no_quote";
  reason?: string;
  rfqId?: string;
  claimToken?: string;
  quote?: { sellAmount: string; buyAmount: string; takerPays: string; expiresAt: string; reactor: Address };
  transactions?: { approval?: TxData; swap: TxData };
}
export interface TxData {
  to: Address;
  data: Hex;
  value: string;
  chainId: number;
}

/**
 * Client for Textile FX v2 RFQ (https://docs.textilecredit.com/api/v2/rfq.html).
 *  preview: indicative, free, no wallet
 *  request: firm, bound to `taker`. Needs an API key, or a TakerControl signature from the taker wallet
 *  submit / status / cancel: authorised by the claimToken returned once by `request`
 * Amounts are strings in token base units.
 */
export class TextileClient {
  private readonly f: typeof fetch;
  constructor(private readonly opts: TextileOptions) {
    this.f = opts.fetchImpl ?? fetch;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json", ...extra };
    if (this.opts.apiKey) h.authorization = `Bearer ${this.opts.apiKey}`;
    return h;
  }

  private async call<T>(path: string, init: RequestInit & { timeoutMs?: number }): Promise<{ status: number; body: T }> {
    const res = await this.f(`${this.opts.baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 20_000) });
    const text = await res.text();
    let body: unknown = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = { raw: text };
    }
    return { status: res.status, body: body as T };
  }

  async preview(args: { sellToken: Address; buyToken: Address; sellAmount: bigint }): Promise<{ status: "preview" | "no_quote"; buyAmount?: string; reason?: string }> {
    const { status, body } = await this.call<{ data?: { status: "preview" | "no_quote"; buyAmount?: string; reason?: string } }>("/rfq/preview", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ chainId: this.opts.chainId, sellToken: args.sellToken, buyToken: args.buyToken, sellAmount: args.sellAmount.toString() }),
    });
    if (status !== 200 || !body.data) throw new Error(`textile preview failed: HTTP ${status} ${JSON.stringify(body).slice(0, 200)}`);
    return body.data;
  }

  private async proof(taker: Address) {
    if (!this.opts.signTypedData) throw new Error("Textile needs an API key, or a typed-data signer for the proof of control");
    const nonce = `0x${randomBytes(32).toString("hex")}` as Hex;
    const issuedAt = Date.now();
    const signature = await this.opts.signTypedData({
      domain: { name: "Textile Taker Control", version: "1", chainId: this.opts.chainId },
      types: {
        TakerControl: [
          { name: "taker", type: "address" },
          { name: "chainId", type: "uint256" },
          { name: "nonce", type: "bytes32" },
          { name: "issuedAt", type: "uint256" },
        ],
      },
      primaryType: "TakerControl",
      message: { taker, chainId: BigInt(this.opts.chainId), nonce, issuedAt: BigInt(issuedAt) },
    });
    return { nonce, issuedAt, signature };
  }

  /** Firm, all-or-nothing quote bound to `taker`. Blocks while makers answer; the docs advise a 75 s client timeout. */
  async request(args: { sellToken: Address; buyToken: Address; sellAmount: bigint; taker: Address }): Promise<TextileFirmQuote> {
    const base = { chainId: this.opts.chainId, sellToken: args.sellToken, buyToken: args.buyToken, sellAmount: args.sellAmount.toString(), taker: args.taker };
    const send = (extra: object = {}) => this.call<{ data?: TextileFirmQuote; error?: { details?: { reason?: string } } }>("/rfq/request", { method: "POST", headers: this.headers(), body: JSON.stringify({ ...base, ...extra }), timeoutMs: 75_000 });
    let res = await send();
    // Keyless: send unsigned first; sign only when asked (a grant covers ~12 hours).
    if (!this.opts.apiKey && res.status === 401 && res.body.error?.details?.reason === "proof_of_control_required") {
      res = await send({ takerProof: await this.proof(args.taker) });
    }
    if (res.status !== 200 || !res.body.data) throw new Error(`textile request failed: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 300)}`);
    return res.body.data;
  }

  async submit(rfqId: string, claimToken: string, txHash: string): Promise<void> {
    await this.call(`/rfq/${rfqId}/submit`, { method: "POST", headers: this.headers({ "x-rfq-claim": claimToken }), body: JSON.stringify({ txHash }) });
  }

  async status(rfqId: string, claimToken: string): Promise<{ status: string; buyAmount?: string; txHash?: string }> {
    const { status, body } = await this.call<{ data?: { status: string; buyAmount?: string; txHash?: string } }>(`/rfq/${rfqId}`, { method: "GET", headers: this.headers({ "x-rfq-claim": claimToken }) });
    if (status !== 200 || !body.data) throw new Error(`textile status failed: HTTP ${status}`);
    return body.data;
  }

  async cancel(rfqId: string, claimToken: string): Promise<void> {
    await this.call(`/rfq/${rfqId}/cancel`, { method: "POST", headers: this.headers({ "x-rfq-claim": claimToken }), body: "{}" });
  }
}

/** Indicative prices (free, no inventory reserved). Used for planning and as the Sentinel's reference. */
export class TextilePreviewProvider implements QuoteProvider {
  constructor(private readonly client: TextileClient, private readonly tokens: TokenRegistry, private readonly clock: Clock, private readonly ttlMs = 60_000, private readonly label = "textile-preview") {}

  async getQuote(req: QuoteRequest): Promise<Quote> {
    const sell = this.tokens.get(req.sellToken);
    const buy = this.tokens.get(req.buyToken);
    const p = await this.client.preview({ sellToken: sell.address, buyToken: buy.address, sellAmount: req.amountIn });
    if (p.status !== "preview" || !p.buyAmount) throw new Error(`no indicative quote: ${p.reason ?? p.status}`);
    const now = this.clock.now();
    return { id: `preview-${req.sellToken}-${req.buyToken}-${now}`, sellToken: req.sellToken, buyToken: req.buyToken, amountIn: req.amountIn, amountOut: BigInt(p.buyAmount), issuedAt: now, expiresAt: now + this.ttlMs, source: this.label };
  }
}

/**
 * Firm, binding quotes for one taker wallet. The quote carries what the executor needs
 * (rfq id, claim token, calldata) in `meta`. A firm quote reserves maker inventory and
 * lives about a minute, so only ask for one right before executing.
 */
export class TextileFirmProvider implements QuoteProvider {
  constructor(private readonly client: TextileClient, private readonly tokens: TokenRegistry, private readonly clock: Clock, private readonly taker: Address) {}

  async getQuote(req: QuoteRequest): Promise<Quote> {
    const sell = this.tokens.get(req.sellToken);
    const buy = this.tokens.get(req.buyToken);
    const r = await this.client.request({ sellToken: sell.address, buyToken: buy.address, sellAmount: req.amountIn, taker: this.taker });
    if (r.status !== "quoted" || !r.quote || !r.rfqId || !r.claimToken || !r.transactions) throw new Error(`no firm quote: ${r.reason ?? r.status}`);
    const now = this.clock.now();
    return {
      id: r.rfqId,
      sellToken: req.sellToken,
      buyToken: req.buyToken,
      // The split's amount is the spend cap; any fee-rounding dust stays in the wallet.
      amountIn: req.amountIn,
      amountOut: BigInt(r.quote.buyAmount),
      issuedAt: now,
      expiresAt: Date.parse(r.quote.expiresAt),
      source: "textile-firm",
      meta: { rfqId: r.rfqId, claimToken: r.claimToken, takerPays: r.quote.takerPays, reactor: r.quote.reactor, approval: r.transactions.approval, swap: r.transactions.swap },
    };
  }
}
