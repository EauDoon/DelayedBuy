import test from 'node:test';
import assert from 'node:assert/strict';
import {merchantState, merchantApply, merchantView, priceRevision, applyReviewedPrice} from '../core/merchant.mjs';
import {buildMerchantAudit, readMerchantBackup} from '../core/recovery.mjs';

const price = (requestId, sku, priceCents) => ({type: 'price', requestId, sku, priceCents});

test('price revision follows only price and listing events on the selected SKU', () => {
  const initial = merchantState();
  assert.equal(priceRevision(initial, 'TRAY'), null);
  const listed = merchantApply(initial, {type: 'list', requestId: 'list-vase', sku: 'VASE', name: 'Vase', priceCents: 1000});
  assert.equal(priceRevision(listed, 'VASE'), 'list-vase');
  const peer = merchantApply(listed, price('other', 'MUG', 2500));
  const counted = merchantApply(peer, {type: 'stock', requestId: 'add', sku: 'TRAY', delta: 1, reason: 'Count adjustment'});
  const proposed = price('review', 'TRAY', 4900);
  const approved = applyReviewedPrice(counted, proposed, null);
  assert.deepEqual(approved.events.at(-1), proposed);
  const packet = buildMerchantAudit({...merchantView(approved), journal: approved});
  assert.equal(packet.schema, 'delayedbuy-merchant-audit/v2');
  assert.deepEqual(readMerchantBackup(JSON.stringify(packet)), approved);
});

test('a later same-SKU write invalidates the review even when the price returns to its original amount', () => {
  const initial = merchantState();
  const first = applyReviewedPrice(initial, price('raise','TRAY',5500), null);
  const reverted = applyReviewedPrice(first, price('revert','TRAY',4500), 'raise');
  const draft = price('draft','TRAY',4900);
  for (const state of [first, reverted]) {
    assert.throws(() => applyReviewedPrice(state, draft, null), /price changed/);
  }
  const final = applyReviewedPrice(reverted, draft, 'revert');
  const next = merchantApply(final, price('later','TRAY',6500));
  assert.equal(applyReviewedPrice(next, draft, 'revert'), next);
  assert.throws(() => applyReviewedPrice(next, {...draft,priceCents:5000}, 'revert'), /reused/);
});
