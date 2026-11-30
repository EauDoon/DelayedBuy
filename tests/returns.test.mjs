import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {merchantApply, merchantState, merchantView} from '../core/merchant.mjs';

const initial = merchantState();
const now = merchantView(initial).now;
const lines = [{sku:'MUG',quantity:4,priceCents:2400}, {sku:'TRAY',quantity:2,priceCents:4500}];
const placed = merchantApply(initial, {type:'checkout',requestId:'receipt',shopper:'B',lines,coolingHours:1,quotedAt:now});
const ready = merchantApply(placed, {type:'advance',requestId:'hour',hours:1});
const sold = merchantApply(ready, {type:'complete',requestId:'sale',orderId:'receipt',actor:'B'});
const returnMugs = {type:'return',requestId:'r1',orderId:'receipt',actor:'merchant',sku:'MUG',quantity:2,
  expectedReturned:0,disposition:'restock',reason:'Unopened box'};
const mug = state => merchantView(state).catalog.find(p => p.sku === 'MUG');

test('completed basket with no returns has byte-for-byte V2.1 projections', () => {
  // SHA-256 of this receipt, catalog, postings and balances from public main 30e1162.
  assert.equal(createHash('sha256').update(JSON.stringify(merchantView(sold))).digest('hex'),
    '8c79da7d9b226f5d14f7969d69f8b4e23b5458c728df678b194fbe42eb3f9b99');
});

test('partial return prices units from the original sale after a reprice and appends one posting', () => {
  const repriced = merchantApply(sold, {type:'price',requestId:'promo',sku:'MUG',priceCents:1000});
  const original = merchantView(repriced);
  const next = merchantApply(repriced, returnMugs);
  const {orders:[order],entries,reconciliation} = merchantView(next);
  assert.deepEqual(entries.slice(0,-1), original.entries);
  assert.equal(entries.at(-1).refundedCents, 4800);
  assert.equal(entries.at(-1).paidCents, -4800);
  assert.equal(entries.at(-1).deltaOnHand, 2);
  assert.equal(entries.at(-1).deltaReserved, 0);
  assert.deepEqual(order.returns, [{requestId:'r1',at:original.now,sku:'MUG',quantity:2,disposition:'restock',
    reason:'Unopened box',refundCents:4800}]);
  assert.equal(order.status, 'completed');
  assert.equal(order.totalCents, 18600);
  assert.equal(order.returnedCents, 4800);
  assert.equal(order.netPaidCents, 13800);
  assert.equal(order.lines[0].returnedQuantity, 2);
  assert.equal(order.lines[1].returnedQuantity, undefined);
  assert.deepEqual(mug(next), {...mug(repriced),onHand:4,available:4,returned:2,restocked:2,writtenOff:0});
  assert.deepEqual(reconciliation,{ok:true,fundedCents:18600,heldCents:0,paidCents:13800,refundedCents:4800,issues:[]});
});

test('restock and write-off can exhaust each receipt line exactly once; restart and retry converge', () => {
  const first = merchantApply(sold, returnMugs);
  const damaged = {...returnMugs,requestId:'damage',quantity:2,disposition:'write-off',reason:'Broken in transit',expectedReturned:2};
  const written = merchantApply(first, damaged);
  assert.equal(mug(written).available, mug(first).available);
  assert.equal(mug(written).sold, 4);
  assert.equal(mug(written).writtenOff, 2);
  assert.equal(merchantView(written).entries.at(-1).deltaOnHand, 0);
  const closed = merchantApply(written, {...returnMugs,requestId:'trays',sku:'TRAY',quantity:2});
  const copy = JSON.parse(JSON.stringify(closed));
  assert.deepEqual(merchantView(copy), merchantView(closed));
  assert.equal(merchantApply(copy, returnMugs), copy);
  assert.equal(merchantApply(copy, damaged), copy);
  assert.throws(() => merchantApply(copy, {...returnMugs,reason:'Other'}), /different details/);
  const {orders:[order],reconciliation} = merchantView(copy);
  assert.equal(order.netPaidCents, 0);
  assert.equal(order.lines[0].returnedQuantity, 4);
  assert.equal(order.lines[0].restockedQuantity, 2);
  assert.equal(order.lines[0].writtenOffQuantity, 2);
  assert.deepEqual(reconciliation, {ok:true,fundedCents:18600,heldCents:0,paidCents:0,refundedCents:18600,issues:[]});
  assert.throws(() => merchantApply(copy, {...returnMugs,requestId:'extra',quantity:1,expectedReturned:4}), /exceeds/);
});

test('a competing review of the same line loses even when enough units remain; other lines remain independent', () => {
  const local = merchantApply(sold, {...returnMugs,quantity:1});
  const before = JSON.stringify(local);
  assert.throws(() => merchantApply(local, {...returnMugs,requestId:'stale',quantity:1}), /Review the remaining/);
  assert.equal(JSON.stringify(local), before);
  assert.doesNotThrow(() => merchantApply(local, {...returnMugs,requestId:'fresh',quantity:1,expectedReturned:1}));
  assert.doesNotThrow(() => merchantApply(local, {...returnMugs,requestId:'independent',sku:'TRAY'}));
});

test('ownership is a fixture role; only merchant commands against a completed receipt and its listed SKU are valid', () => {
  const cancelled = merchantApply(placed, {type:'cancel',requestId:'cancel',orderId:'receipt',actor:'B'});
  const expired = merchantApply(placed, {type:'advance',requestId:'weekend',hours:48});
  for (const state of [initial,placed,ready,cancelled,expired])
    assert.throws(() => merchantApply(state, returnMugs), /completed sale/);
  for (const invalid of [
    {actor:'A'}, {actor:'B'}, {quantity:0}, {quantity:5}, {quantity:1.5}, {expectedReturned:-1}, {sku:'ARC'},
    {disposition:'deliver'}, {reason:'   '}, {requestId:'sale'}, {refundCents:100}, {destination:'wallet'}, {priceCents:1},
  ]) assert.throws(() => merchantApply(sold, {...returnMugs,...invalid}));
});

test('a full shelf blocks restock atomically but the same item can still be written off', () => {
  const stockEvents = Array.from({length:100}, (_,i) => ({type:'stock',requestId:'restock'+i,sku:'MUG',
    delta:i === 99 ? 998 : 1000,reason:'Delivery'}));
  const full = {version:2, events:[...sold.events,...stockEvents]};
  assert.equal(mug(full).onHand, 100000);
  assert.throws(() => merchantApply(full, returnMugs), /stock limit/);
  assert.equal(merchantView(full).reconciliation.refundedCents, 0);
  const damaged = merchantApply(full, {...returnMugs,disposition:'write-off'});
  assert.equal(mug(damaged).onHand, 100000);
  assert.equal(merchantView(damaged).reconciliation.refundedCents, 4800);
});

test('capacity preserves history and an open order’s closure slot when a sale return cannot fit', () => {
  const additional = {type:'checkout',requestId:'tray',shopper:'A',lines:[{sku:'TRAY',quantity:1,priceCents:4500}],
    coolingHours:1, quotedAt:merchantView(sold).now};
  const filler = Array.from({length:995}, (_,i) => ({type:'price',requestId:'p'+i,sku:'ARC',priceCents:18000}));
  const full = {version:2,events:[...sold.events, additional, ...filler]};
  assert.equal(full.events.length, 999);
  assert.throws(() => merchantApply(full, returnMugs), /capacity/);
  const after = merchantApply(full, {type:'cancel',requestId:'close',orderId:'tray',actor:'A'});
  assert.equal(after.events.length, 1000);
  assert.deepEqual(merchantView(after).reconciliation,
    {ok:true,fundedCents:23100,heldCents:0,paidCents:18600,refundedCents:4500,issues:[]});
});

test('a second receipt for the same SKU keeps its own quantity cap and locked unit price', () => {
  let state = merchantApply(sold, {type:'price',requestId:'discount',sku:'MUG',priceCents:1800});
  state = merchantApply(state, {type:'checkout',requestId:'second',shopper:'A',quotedAt:merchantView(state).now,
    coolingHours:1,lines:[{sku:'MUG',quantity:1,priceCents:1800}]});
  state = merchantApply(state, {type:'advance',requestId:'next-hour',hours:1});
  state = merchantApply(state, {type:'complete',requestId:'second-sale',orderId:'second',actor:'A'});
  state = merchantApply(state, returnMugs);
  state = merchantApply(state, {...returnMugs,requestId:'second-return',orderId:'second',quantity:1,disposition:'write-off'});
  assert.throws(() => merchantApply(state, {...returnMugs,requestId:'spill',orderId:'second',quantity:1,expectedReturned:1}), /exceeds/);
  const {orders, reconciliation} = merchantView(state);
  assert.deepEqual(orders.map(o => [o.id,o.netPaidCents,o.returnedCents]), [['receipt',13800,4800], ['second',0,1800]]);
  assert.deepEqual(reconciliation, {ok:true,fundedCents:20400,heldCents:0,paidCents:13800,refundedCents:6600,issues:[]});
});
