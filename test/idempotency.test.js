import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClient, memoryIdempotencyStore, X402Error } from '../src/index.js';
import { KEY_ONE, startGateway } from './helpers.js';

const nonceOf = (payment) => payment?.payload?.authorization?.nonce;

test('a repeat with the same idempotency key returns the first result, paying nothing more', async () => {
  const gateway = await startGateway({ mode: 'resource' });
  try {
    const client = createClient({ key: KEY_ONE });

    const first = await client.pay(`${gateway.url}/thing`, { idempotencyKey: 'order-42' });
    assert.equal(gateway.state.payments.length, 1);
    assert.equal(client.spentUsd, 1);

    const again = await client.pay(`${gateway.url}/thing`, { idempotencyKey: 'order-42' });
    assert.deepEqual(again, first, 'the retry returns the cached result');
    assert.equal(gateway.state.payments.length, 1, 'no second authorization was sent');
    assert.equal(client.spentUsd, 1, 'the dollar is counted once');

    // A different key is a different purchase and pays again.
    const other = await client.pay(`${gateway.url}/thing`, { idempotencyKey: 'order-43' });
    assert.equal(gateway.state.payments.length, 2);
    assert.notEqual(nonceOf(gateway.state.payments[1]), first.nonce, 'a new key mints a new nonce');
    assert.equal(other.amountUsd, 1);
  } finally {
    await gateway.close();
  }
});

test('without a key, every call is independent (unchanged behaviour)', async () => {
  const gateway = await startGateway({ mode: 'resource' });
  try {
    const client = createClient({ key: KEY_ONE });
    const a = await client.pay(`${gateway.url}/thing`);
    const b = await client.pay(`${gateway.url}/thing`);
    assert.equal(gateway.state.payments.length, 2);
    assert.notEqual(a.nonce, b.nonce, 'each call signs its own nonce');
  } finally {
    await gateway.close();
  }
});

test('a lost response re-sends the same authorization, never a second nonce', async () => {
  const gateway = await startGateway({ mode: 'resource' });
  try {
    // A fetch that lets the paid request reach the server (so it settles) but
    // loses the response the first time — a dropped connection, a killed
    // process, an outer retry wrapper. The client must not sign a new nonce.
    let dropped = false;
    const lossy = async (input, init) => {
      const headers = new Headers(init?.headers ?? {});
      const paying = headers.has('x-payment');
      const res = await globalThis.fetch(input, init);
      if (paying && !dropped) {
        dropped = true;
        await res.arrayBuffer(); // drain, as a real client would before the drop
        throw new TypeError('fetch failed: connection reset');
      }
      return res;
    };

    const client = createClient({ key: KEY_ONE, fetch: lossy });

    await assert.rejects(
      client.pay(`${gateway.url}/thing`, { idempotencyKey: 'ship-7' }),
      /connection reset/,
      'the first attempt throws when the response is lost',
    );
    assert.equal(gateway.state.payments.length, 1, 'the server settled the first authorization');
    assert.equal(client.spentUsd, 1);

    // The retry re-sends the stored authorization. Its nonce is already used,
    // so the gateway refuses it — which is exactly the proof that the chain
    // sees one authorization, not two.
    await assert.rejects(
      client.pay(`${gateway.url}/thing`, { idempotencyKey: 'ship-7' }),
      (err) => {
        assert.ok(err instanceof X402Error);
        assert.equal(err.code, 'rejected');
        return true;
      },
    );

    assert.equal(gateway.state.payments.length, 2, 'the same proof went out twice');
    assert.equal(
      nonceOf(gateway.state.payments[0]),
      nonceOf(gateway.state.payments[1]),
      'both sends carried the same nonce — no second authorization was minted',
    );
    assert.equal(gateway.state.nonces.size, 1, 'the chain saw exactly one settleable nonce');
    assert.equal(client.spentUsd, 1, 'the retry signed nothing, so nothing more was spent');
  } finally {
    await gateway.close();
  }
});

test('a shared claim store dedupes across client instances', async () => {
  const gateway = await startGateway({ mode: 'resource' });
  try {
    const claims = memoryIdempotencyStore();
    const a = createClient({ key: KEY_ONE, idempotencyStore: claims });
    const first = await a.pay(`${gateway.url}/thing`, { idempotencyKey: 'batch-1' });
    assert.equal(gateway.state.payments.length, 1);

    // A second process/invocation sharing the same claim file.
    const b = createClient({ key: KEY_ONE, idempotencyStore: claims });
    const again = await b.pay(`${gateway.url}/thing`, { idempotencyKey: 'batch-1' });
    assert.deepEqual(again, first);
    assert.equal(gateway.state.payments.length, 1, 'the other instance paid nothing');
    assert.equal(b.spentUsd, 0, 'the second instance signed nothing');
  } finally {
    await gateway.close();
  }
});
