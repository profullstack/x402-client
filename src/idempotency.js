/**
 * Not paying twice for one logical request.
 *
 * `pay()` mints a fresh random nonce every time it is called, which is right:
 * each nonce is one single-use authorization. But a caller that retries a
 * *logical* purchase — a `p-retry` wrapper around `fetch`, a job runner that
 * re-runs a step, a process killed between settlement and seeing the response —
 * calls `pay()` again, and a second call with no memory of the first mints a
 * second, independently settleable authorization. The chain has no way to know
 * the two are "the same purchase"; it settles both, and the wallet pays twice.
 *
 * An `idempotencyKey` closes that. The authorization a key signs is remembered
 * *before* it is sent, and any later call with the same key reuses it rather
 * than minting a new one:
 *
 *   - a completed call returns the first call's result, with nothing signed or
 *     sent — the retry spins harmlessly against a cache hit;
 *   - a call whose outcome is unknown (it threw, or the process died mid-send)
 *     re-sends the *same* authorization, same nonce. An EIP-3009 nonce is
 *     single-use on chain, so a correct facilitator settles it at most once:
 *     the re-send cannot double-charge, whatever happened to the first.
 *
 * The key is scoped to the target URL as well, so one key reused across two
 * different resources does not return one's result for the other.
 *
 * Two stores, mirroring passes: memory for a long-lived process, a file for a
 * CLI invoked once per call that would otherwise forget the claim the moment
 * it exits — which is the one case where "killed mid-send" actually happens.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** A day. Long enough to cover any retry of one request, short enough to forget. */
export const DEFAULT_IDEMPOTENCY_TTL_MS = 86_400_000;

/**
 * The id a key is filed under: the key and the target together, hashed so the
 * store holds no raw URLs or caller secrets on disk and every id is a fixed
 * safe length.
 *
 * @param {string} key
 * @param {string} target
 * @returns {string}
 */
export function idempotencyId(key, target) {
  return createHash('sha256').update(`${key}\n${target}`).digest('hex');
}

/**
 * Claims kept in memory for the life of the process.
 *
 * @returns {import('../index.d.ts').IdempotencyStore}
 */
export function memoryIdempotencyStore() {
  const claims = new Map();
  return {
    get: (id) => claims.get(id) ?? null,
    set: (id, claim) => {
      claims.set(id, claim);
    },
    delete: (id) => {
      claims.delete(id);
    },
    all: () => Object.fromEntries(claims),
  };
}

/**
 * The default file: `$XDG_CONFIG_HOME/x402-client/idempotency.json`, or the
 * same under `~/.config`. A sibling of the pass file, not the same file: a
 * pass is a bearer token worth sharing, a claim is a private record of what
 * this payer signed.
 */
export function defaultIdempotencyPath() {
  const base = globalThis.process?.env?.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'x402-client', 'idempotency.json');
}

/**
 * Claims kept in a JSON file, read on every get and rewritten on every set, so
 * two CLI invocations of the same logical payment share one claim. Mode 0600,
 * because the stored authorization is spendable; an unreadable file is treated
 * as empty rather than fatal.
 *
 * @param {string} [path]
 * @returns {import('../index.d.ts').IdempotencyStore}
 */
export function fileIdempotencyStore(path = defaultIdempotencyPath()) {
  const read = () => {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  };
  const write = (all) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  };

  return {
    get: (id) => read()[id] ?? null,
    set: (id, claim) => {
      const all = read();
      all[id] = claim;
      write(all);
    },
    delete: (id) => {
      const all = read();
      delete all[id];
      write(all);
    },
    all: () => read(),
    path,
  };
}

/**
 * Whether a stored claim is still inside its TTL. A claim older than the TTL is
 * treated as absent — a retry that far after the first attempt is a new
 * purchase, not a duplicate of one the chain has long since settled.
 *
 * @param {{ at?: number }|null} claim
 * @param {number} ttlMs
 * @param {number} [now]
 * @returns {boolean}
 */
export function claimIsFresh(claim, ttlMs, now = Date.now()) {
  if (!claim || typeof claim.at !== 'number') return false;
  return now - claim.at <= ttlMs;
}
