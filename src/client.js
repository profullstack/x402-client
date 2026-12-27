/**
 * The client: a `fetch` that pays.
 *
 * The shape of a paid request, as every x402 server does it:
 *
 *   1. ask for the resource; get 402 with an offer
 *   2. pick an option the wallet can sign, sign an EIP-3009 authorization
 *      for exactly that amount to exactly that address, and ask again with
 *      the proof in a header
 *   3. get the resource — or, from a gateway selling time rather than pages,
 *      a receipt naming a pass, which then opens every page for a day
 *
 * Step 3 is the reason this is a client and not a function: a pass is worth
 * remembering, and a crawler that forgets it pays for the same day on every
 * page. Passes are filed by origin and presented automatically.
 *
 * Two rules keep a key-holding client from being a footgun. It never pays
 * twice for one request: a second 402 after a proof means the payment was
 * refused, and signing another authorization for a server that just refused
 * one would be spending on a guess. And it never pays more than `maxUsd`,
 * which defaults low enough that a misconfigured server or a hostile one
 * cannot drain a wallet by asking.
 *
 * Two opt-in settings close what the ceiling leaves open. The offer names
 * the payee, so a base URL that is wrong, a server that is taken over, or a
 * DNS answer that is forged can name the attacker's address and be paid up
 * to `maxUsd` per call: `payTo` pins the addresses this client will sign
 * for, and refuses before signing. And `maxUsd` bounds one payment, not a
 * loop of them: `budgetUsd` bounds everything the client signs.
 */

import {
  claimIsFresh,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  fileIdempotencyStore,
  idempotencyId,
  memoryIdempotencyStore,
} from './idempotency.js';
import { fileStore, memoryStore, originOf } from './passes.js';
import { walletFromKey } from './wallet.js';
import { amountUsd, readOffer, readReceipt, selectAccept, signPayment } from './x402.js';

/**
 * A failure with a name a program can switch on.
 *
 * `code` is one of `no-key` (nothing to sign with), `no-offer` (402 without
 * x402 in it), `no-option` (nothing signable in the offer), `too-expensive`
 * (over `maxUsd`, or unpriceable), `payee-mismatch` (the offer pays an
 * address `payTo` does not allow), `over-budget` (it would take the total
 * past `budgetUsd`), `rejected` (the server refused the proof).
 */
export class X402Error extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ status?: number, body?: any, offer?: object|null, url?: string }} [detail]
   */
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'X402Error';
    this.code = code;
    this.status = detail.status ?? null;
    this.body = detail.body ?? null;
    this.offer = detail.offer ?? null;
    this.url = detail.url ?? null;
  }
}

/** The default ceiling on one payment, in dollars. A day of crawling costs one. */
export const DEFAULT_MAX_USD = 5;

/**
 * The payees allowed for a URL, lowercased, or null when any is.
 *
 * `payTo` is an address, a list of them, or a map from origin to either,
 * where `'*'` is the fallback for origins the map does not name. An origin
 * the map does not name and no `'*'` covers allows nobody: a pin that
 * silently opened for a site nobody thought of would not be a pin.
 *
 * @param {import('../index.d.ts').ClientOptions['payTo']} payTo
 * @returns {(url: string) => Set<string>|null}
 */
function payeesFor(payTo) {
  if (payTo === undefined || payTo === null) return () => null;
  const set = (v) => new Set((Array.isArray(v) ? v : [v]).map((a) => String(a).toLowerCase()));
  if (typeof payTo === 'string' || Array.isArray(payTo)) {
    const all = set(payTo);
    return () => all;
  }
  const byOrigin = new Map(Object.entries(payTo).map(([k, v]) => [k === '*' ? '*' : originOf(k), set(v)]));
  return (url) => byOrigin.get(originOf(url)) ?? byOrigin.get('*') ?? new Set();
}

/**
 * @param {import('../index.d.ts').ClientOptions} [options]
 * @returns {import('../index.d.ts').X402Client}
 */
export function createClient(options = {}) {
  const {
    key,
    networks,
    maxUsd = DEFAULT_MAX_USD,
    budgetUsd = Infinity,
    validForSeconds,
    userAgent,
    fetch: f = globalThis.fetch,
  } = options;

  const wallet = options.wallet ?? (key ? walletFromKey(key) : null);
  const store = options.store === 'file' ? fileStore() : (options.store ?? memoryStore());
  // Idempotency claims default to the same kind of store as passes: a file-
  // backed client is a CLI invoked once per call, the one place a process dies
  // between signing and seeing the response, so its claims must outlive it too.
  const idemTtlMs = options.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
  const idem =
    options.idempotencyStore === 'file' || (options.idempotencyStore === undefined && options.store === 'file')
      ? fileIdempotencyStore()
      : (options.idempotencyStore ?? memoryIdempotencyStore());
  // One logical payment in flight at a time per key, within this process: two
  // concurrent calls with the same key share the first's promise rather than
  // both racing past an empty store and each signing a nonce.
  const inflight = new Map();
  const allowedPayees = payeesFor(options.payTo);
  // Counted when an authorization is signed, not when it settles: a signed
  // authorization is spendable by whoever holds it, whatever the server says.
  let spentUsd = 0;

  const baseHeaders = (init) => {
    const headers = new Headers(init?.headers ?? {});
    if (userAgent && !headers.has('user-agent')) headers.set('user-agent', userAgent);
    return headers;
  };

  /** The live pass for a URL's origin, if one is filed. */
  const passFor = (url) => store.get(originOf(url));

  /**
   * Send one signed authorization, read the response, file any pass, and shape
   * the result. Shared by a fresh payment and by the re-send of a remembered
   * one, so both go out byte-for-byte the same way.
   */
  const settle = async (target, init, signed, usd, offer = null) => {
    const headers = baseHeaders(init);
    // CoinPay's dialect reads the v1 name; v2 facilitators read the other.
    // Sending both costs a few hundred bytes and works against either.
    headers.set('x-payment', signed.header);
    headers.set('payment-signature', signed.header);
    if (!headers.has('accept')) headers.set('accept', 'application/json');

    const paid = await f(target, { ...init, headers });
    const text = await paid.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }

    if (paid.status === 402) {
      const reason = json?.error ?? (text.slice(0, 200) || String(paid.status));
      throw new X402Error('rejected', `${target} refused the payment: ${reason}`, {
        status: 402,
        body: json ?? text,
        offer,
        url: target,
      });
    }

    const receipt = readReceipt(paid, json);
    if (receipt.pass) {
      store.set(originOf(target), {
        token: receipt.pass,
        header: receipt.header,
        expires: receipt.expires,
        boughtAt: new Date().toISOString(),
        url: target,
      });
    }

    return {
      status: paid.status,
      body: json ?? text,
      receipt,
      payer: wallet.address,
      network: signed.network,
      amount: signed.authorization.value,
      amountUsd: usd,
      payTo: signed.payTo,
      nonce: signed.authorization.nonce,
      payment: signed.payment,
    };
  };

  /**
   * Resolve an offer, pick an option, sign one authorization, and settle it.
   * `onSigned` is called with the signed authorization the instant it exists,
   * before it is sent — the hook that lets an idempotency key remember it so a
   * retry re-sends this one rather than minting another.
   */
  const payOnce = async (target, { offer: given, init = {} }, onSigned) => {
    let offer = given ?? null;
    let body = null;
    if (!offer) {
      const headers = baseHeaders(init);
      if (!headers.has('accept')) headers.set('accept', 'application/json');
      const first = await f(target, { ...init, headers });
      if (first.status !== 402) {
        throw new X402Error('no-offer', `${target} answered ${first.status}, not 402; there is nothing to pay for`, {
          status: first.status,
          url: target,
        });
      }
      ({ offer, body } = await readOffer(first));
      if (!offer) {
        throw new X402Error('no-offer', `${target} answered 402 without an x402 offer`, { status: 402, body, url: target });
      }
    }

    const payees = allowedPayees(target);
    const signable = Array.isArray(offer.accepts) ? offer.accepts : [];
    const pinned = payees ? signable.filter((a) => payees.has(String(a?.payTo ?? '').toLowerCase())) : signable;
    const entry = selectAccept(pinned, { networks });
    if (!entry) {
      if (payees && selectAccept(signable, { networks })) {
        const named = [...new Set(signable.map((a) => a?.payTo).filter(Boolean))].join(', ') || 'nobody';
        throw new X402Error('payee-mismatch', `Refusing to pay ${named} for ${target}; payTo does not allow that address`, {
          offer,
          url: target,
        });
      }
      const offered = (offer.accepts ?? []).map((a) => a?.network).filter(Boolean).join(', ') || 'nothing';
      throw new X402Error('no-option', `The offer has no option this wallet can sign (offered: ${offered})`, { offer, url: target });
    }

    const usd = amountUsd(entry);
    if (usd === null || usd > maxUsd) {
      const price = usd === null ? 'a token this client cannot price' : `$${usd.toFixed(2)}`;
      throw new X402Error('too-expensive', `Refusing to pay ${price} for ${target}; the ceiling is $${maxUsd} (maxUsd)`, {
        offer,
        url: target,
      });
    }

    if (spentUsd + usd > budgetUsd) {
      throw new X402Error(
        'over-budget',
        `Refusing to pay $${usd.toFixed(2)} for ${target}; $${spentUsd.toFixed(2)} of the $${budgetUsd} budget (budgetUsd) is spent`,
        { offer, url: target },
      );
    }

    const signed = { ...signPayment(entry, wallet, { validForSeconds }), network: entry.network, payTo: entry.payTo };
    spentUsd += usd;
    // Remember the authorization before it goes out: if the send is lost, a
    // retry re-sends this one rather than signing a second, separately
    // settleable nonce.
    if (onSigned) onSigned(signed, usd);

    return settle(target, init, signed, usd, offer);
  };

  /**
   * Pay for a URL and file whatever pass comes back.
   *
   * With no `offer` given, the URL is asked first, as JSON, to get one. The
   * proof is sent on the same request the offer came from: a gateway wants it
   * on the page or on `/crawl`, a plain resource wants it on itself.
   *
   * Pass an `idempotencyKey` to make a retried purchase safe: the first call
   * under a key is remembered, and a later call with the same key returns that
   * result (or re-sends the same authorization if the first never completed)
   * instead of minting a fresh nonce and paying again. See idempotency.js.
   */
  const pay = async (url, { offer: given, init = {}, idempotencyKey } = {}) => {
    const target = String(url instanceof Request ? url.url : url);
    if (!wallet) throw new X402Error('no-key', 'Nothing to pay with: create the client with a `key` or a `wallet`', { url: target });

    if (!idempotencyKey) return payOnce(target, { offer: given, init });

    const id = idempotencyId(String(idempotencyKey), target);
    // A call already running for this key in this process: join it rather than
    // start a second that would sign its own nonce.
    if (inflight.has(id)) return inflight.get(id);

    const run = (async () => {
      const existing = idem.get(id);
      if (claimIsFresh(existing, idemTtlMs)) {
        if (existing.status === 'done') return existing.result;
        if (existing.status === 'pending' && existing.signed) {
          // The first attempt signed but we never recorded a result (it threw,
          // or the process died mid-send). Re-send the very same authorization;
          // its nonce is single-use on chain, so this cannot pay a second time.
          const result = await settle(target, init, existing.signed, existing.usd);
          idem.set(id, { status: 'done', result, at: existing.at });
          return result;
        }
      }
      const result = await payOnce(target, { offer: given, init }, (signed, usd) =>
        idem.set(id, { status: 'pending', signed, usd, at: Date.now() }),
      );
      idem.set(id, { status: 'done', result, at: Date.now() });
      return result;
    })();

    inflight.set(id, run);
    try {
      return await run;
    } finally {
      inflight.delete(id);
    }
  };

  /**
   * `fetch`, paying once if asked to.
   *
   * A filed pass is presented on the way in. On a 402 the offer is paid, and
   * then: a pass means the original request is made again with it, since a
   * gateway's receipt is not the page; no pass means the paid response was
   * the resource and is returned as it came.
   */
  const paidFetch = async (input, init = {}, { pay: shouldPay = true, idempotencyKey } = {}) => {
    const target = String(input instanceof Request ? input.url : input);
    const headers = baseHeaders(init);

    const filed = passFor(target);
    if (filed) headers.set(filed.header, filed.token);

    const first = await f(target, { ...init, headers });
    if (first.status !== 402 || !shouldPay) return first;

    const { offer, body } = await readOffer(first);
    if (!offer) {
      // A 402 that is not x402 is the server's to explain, so hand it back
      // whole rather than as an exception about a protocol it does not speak.
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status: 402,
        statusText: first.statusText,
        headers: first.headers,
      });
    }

    const result = await pay(target, { offer, init, idempotencyKey });
    if (!result.receipt.pass) {
      return new Response(typeof result.body === 'string' ? result.body : JSON.stringify(result.body), {
        status: result.status,
        headers: { 'content-type': typeof result.body === 'string' ? 'text/plain' : 'application/json' },
      });
    }

    const again = baseHeaders(init);
    again.set(result.receipt.header, result.receipt.pass);
    return f(target, { ...init, headers: again });
  };

  return {
    get address() {
      return wallet?.address ?? null;
    },
    // The wallet signs and names itself and does nothing else; sharing it
    // between clients (one per fetch implementation, say) leaks no key.
    wallet,
    store,
    idempotencyStore: idem,
    get spentUsd() {
      return spentUsd;
    },
    fetch: paidFetch,
    pay,
    passFor,
  };
}
