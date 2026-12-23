import assert from 'node:assert/strict';
import test from 'node:test';
import { merchantApply, merchantState, merchantView, returnableQuantity } from '../core/merchant.mjs';
import { nextStep } from '../ui/merchant-guide.mjs';

const step = s => nextStep(merchantView(s));
const hold = (s, id, sku, coolingHours, shopper = 'A') => merchantApply(s, { type: 'checkout', requestId: id, shopper, coolingHours,
  lines: [{ sku, quantity: 1, priceCents: { TRAY: 4500, MUG: 2400, ARC: 18000 }[sku] }], quotedAt: merchantView(s).now });
const tick = (s, id, hours) => merchantApply(s, { type: 'advance', requestId: id, hours });

test('the guide walks a new shop from basket to books', () => {
  let s = merchantState();
  assert.deepEqual([step(s).desk, step(s).target], ['Shop', 'sb-qty-ARC']);
  s = hold(s, 'sale', 'MUG', 24);
  assert.deepEqual([step(s).target, step(s).hours], ['sb-time-desk', 24]);
  // One hour in, 23 remain: only the 24-hour jump ends the wait.
  s = tick(s, 't1', 1);
  assert.equal(step(s).hours, 24);
  s = tick(s, 't2', 24);
  assert.deepEqual([step(s).label, step(s).shopper], ['Decide now', 'A']);
  s = merchantApply(s, { type: 'complete', requestId: 'pay', orderId: 'sale', actor: 'A' });
  assert.deepEqual([step(s).desk, step(s).stage], ['Journal', 3]);
  const line = merchantView(s).orders[0].lines[0];
  for (const [type, asks] of [['requestReturn', 'return'], ['requestExchange', 'replace']]) {
    const claimed = merchantApply(s, { type, requestId: 'claim', orderId: 'sale', actor: 'A', sku: 'MUG', quantity: 1,
      expectedAvailable: returnableQuantity(line), reason: 'Chipped' });
    assert.equal(step(claimed).target, 'sb-return-queue');
    assert.match(step(claimed).text, new RegExp('asked to ' + asks + ' 1 × MUG'));
  }
});

test('the shortest useful jump follows the reservation that is ready first, not the one that opened first', () => {
  const s = hold(hold(merchantState(), 'long', 'TRAY', 48), 'short', 'MUG', 1, 'B');
  assert.deepEqual([step(s).hours, step(s).text.startsWith('Shopper B')], [1, true]);
});

test('a ready basket paused by a shortage sends the merchant to the shortage desk', () => {
  let s = tick(hold(merchantState(), 'sale', 'MUG', 1), 't', 1);
  const seq = merchantView(s).entries.filter(e => e.sku === 'MUG').at(-1).seq;
  s = merchantApply(s, { type: 'shortage', requestId: 'case', sku: 'MUG', counted: 0, expectedSeq: seq, reason: 'Empty shelf' });
  assert.equal(step(s).target, 'sb-shortages');
});
