import assert from 'node:assert/strict';
import test from 'node:test';
import {merchantState, merchantView, merchantApply, advancePreview} from '../core/merchant.mjs';

const fresh = merchantState;
const view = merchantView;
const apply = merchantApply;
const lamp = {sku: 'ARC', quantity: 1, priceCents: 18_000};
const mug = {sku: 'MUG', quantity: 2, priceCents: 2_400};
const tray = {sku: 'TRAY', quantity: 1, priceCents: 4_500};
const checkout = (requestId, overrides = {}) => ({type: 'checkout', requestId, shopper: 'A',
  lines: [lamp, mug], coolingHours: 1, quotedAt: Date.parse('2026-01-12T02:00:00Z'), ...overrides});
const stock = (requestId, sku, delta) => ({type: 'stock', requestId, sku, delta, reason: 'Cycle count'});
const advance = (requestId, hours) => ({type: 'advance', requestId, hours});
const decide = (type, requestId, orderId, actor) => ({type, requestId, orderId, actor});
const item = (state, sku) => view(state).catalog.find(p => p.sku === sku);
const hours = n => n * 3_600_000;

test('deterministic initial book includes physical counts and zero synthetic funding', () => {
  const a = view(fresh());
  assert.deepEqual(a, view(fresh()));
  assert.equal(a.now, Date.parse('2026-01-12T02:00:00Z'));
  assert.deepEqual(a.catalog.map(i => [i.sku, i.onHand, i.available, i.reserved]), [
    ['ARC', 1, 1, 0], ['TRAY', 4, 4, 0], ['MUG', 6, 6, 0]]);
  assert.deepEqual(a.reconciliation, {ok: true, fundedCents: 0, heldCents: 0, paidCents: 0, refundedCents: 0, issues: []});
});

test('list, receive, count down, and reprice a new SKU, with a traceable stock reason', () => {
  const add = {type: 'list', requestId: 'new', sku: 'MAT', name: 'Cork mat', priceCents: 1234};
  let state = apply(fresh(), add);
  assert.equal(item(state, 'MAT').available, 0);
  assert.throws(() => apply(state, {...add, requestId: 'again'}), /already exists/);
  state = apply(state, stock('receive', 'MAT', 10));
  state = apply(state, stock('count', 'MAT', -2));
  state = apply(state, {type: 'price', requestId: 'price', sku: 'MAT', priceCents: 1399});
  assert.equal(item(state, 'MAT').onHand, 8);
  assert.equal(item(state, 'MAT').priceCents, 1399);
  assert.deepEqual(view(state).entries.slice(-2).map(p => [p.requestId, p.reason, p.deltaOnHand]), [
    ['receive', 'Cycle count', 10], ['count', 'Cycle count', -2]]);
  assert.throws(() => apply(state, stock('loss', 'MAT', -9)), /reserved units/);
});

test('atomic multi-item hold fixes prices and rejects a competing checkout or removal of reserved stock', () => {
  let state = apply(fresh(), checkout('basket'));
  assert.equal(item(state, 'ARC').available, 0);
  assert.equal(item(state, 'MUG').reserved, 2);
  assert.equal(view(state).orders[0].totalCents, 22800);
  assert.equal(view(state).reconciliation.heldCents, 22800);
  state = apply(state, {type: 'price', requestId: 'raise', sku: 'ARC', priceCents: 20_000});
  assert.equal(view(state).orders[0].lines[0].priceCents, 18000);
  const before = JSON.stringify(state);
  assert.throws(() => apply(state, checkout('stale', {lines: [tray, lamp]})), /price changed/);
  assert.throws(() => apply(state, checkout('rival', {shopper: 'B', lines: [tray, {...lamp, priceCents: 20_000}]})), /stock/);
  assert.throws(() => apply(state, stock('zero', 'ARC', -1)), /reserved/);
  assert.equal(JSON.stringify(state), before);
  assert.equal(item(state, 'TRAY').reserved, 0);
});

test('cooling ends at the exact hour; only owning shopper can confirm and a sale consumes units once', () => {
  let s = apply(fresh(), checkout('mine'));
  const buy = decide('complete', 'buy', 'mine', 'A');
  assert.throws(() => apply(s, buy), /Cooling/);
  s = apply(s, advance('tick', 1));
  assert.equal(view(s).orders[0].status, 'ready');
  for (const actor of ['B', 'merchant'])
    assert.throws(() => apply(s, {...buy, actor}), /owning shopper/);
  const before = view(s).entries;
  s = apply(s, buy);
  assert.deepEqual(view(s).entries.slice(0, before.length), before);
  assert.equal(apply(s, buy), s);
  assert.throws(() => apply(s, {...buy, requestId: 'buy2'}), /closed/);
  assert.equal(item(s, 'ARC').onHand, 0);
  assert.equal(item(s, 'ARC').sold, 1);
  assert.equal(item(s, 'MUG').available, 4);
  assert.deepEqual(view(s).reconciliation, {ok:true, fundedCents:22800, heldCents:0, paidCents:22800, refundedCents:0, issues:[]});
});

test('merchant and shopper cancellations refund full principal and release units even after cooling', () => {
  for (const actor of ['merchant','A']) {
    let s = apply(fresh(), checkout('ord'));
    if (actor === 'A') s = apply(s, advance('tick', 1));
    assert.throws(() => apply(s, decide('cancel', 'bad', 'ord', 'B')), /owning shopper/);
    s = apply(s, decide('cancel', 'return', 'ord', actor));
    assert.equal(view(s).orders[0].closedBy, actor);
    assert.equal(item(s, 'MUG').available, 6);
    assert.equal(view(s).reconciliation.refundedCents, 22800);
    assert.throws(() => apply(s, decide('cancel', 'twice', 'ord', actor)), /closed/);
    assert.equal(view(s).reconciliation.ok, true);
  }
});

test('deadline wins at exact expiry and a sweep records distinct missed deadlines in order', () => {
  let s = apply(fresh(), checkout('late', {lines: [lamp], coolingHours: 24}));
  s = apply(s, checkout('early', {lines: [mug]}));
  const start = view(s).now;
  s = apply(s, advance('overnight', 48));
  assert.deepEqual(view(s).orders.map(o => [o.status, o.closedBy, o.closedAt]), [
    ['expired','clock',start + hours(48)], ['expired','clock',start + hours(25)]]);
  assert.deepEqual(view(s).entries.filter(e => e.kind === 'refund').map(e => e.at), [start + hours(25), start + hours(48)]);
  assert.equal(view(s).reconciliation.refundedCents, 22800);
  assert.throws(() => apply(s, decide('complete', 'race', 'late', 'A')), /closed/);
  assert.equal(item(s, 'ARC').available, 1);
  s = apply(s, advance('weekend', 48));
  assert.equal(view(s).entries.filter(e => e.kind === 'refund').length, 2);
});

test('restart recreates mixed open, sold and refunded receipts and every ledger posting from the journal', () => {
  let s = apply(fresh(), checkout('sold', {lines:[lamp]}));
  s = apply(s, checkout('refund', {lines:[mug]}));
  s = apply(s, checkout('held', {shopper:'B', lines:[tray], coolingHours:48}));
  s = apply(s, advance('hour', 1));
  s = apply(s, decide('complete','payment','sold','A'));
  s = apply(s, decide('cancel','return','refund','merchant'));
  const recovered = JSON.parse(JSON.stringify(s));
  assert.deepEqual(view(recovered), view(s));
  assert.deepEqual(view(s).reconciliation, {ok:true,fundedCents:27300,heldCents:4500,paidCents:18000,refundedCents:4800,issues:[]});
  assert.equal(apply(recovered, checkout('sold', {lines:[lamp]})), recovered);
  assert.throws(() => apply(recovered, checkout('sold', {lines:[tray]})), /different details/);
});

test('rejects malformed, duplicate, impossible or unsupported saved history before any write', () => {
  const valid = checkout('ok');
  for (const data of [null, {version:1, events:[]}, {...fresh(), balance:99}, {version:2,events:{}},
    {version:2,events:[valid,valid]}, {version:2,events:[decide('cancel','x','missing','merchant')]},
    {version:2,events:[{...valid, checkoutAt:100}]}, {version:2,events:new Array(1001).fill(valid)}]) {
    assert.throws(() => view(data));
    assert.throws(() => apply(data, advance('a',24)));
  }
});

test('rejects malformed amounts, duplicate lines, foreign destinations and unknown commands', () => {
  for (const input of [
    checkout('dup', {lines:[mug,mug]}), checkout('mix',{lines:[{...mug, payTo:'external'}]}),
    checkout('qty',{lines:[{...mug,quantity:-1}]}), checkout('bad',{lines:[{...mug,priceCents:NaN}]}),
    checkout('bad',{lines:[{...mug,quantity:1.1}]}), checkout('empty',{lines:[]}),
    checkout('bad',{shopper:'merchant'}), stock('zero','ARC',0), stock('unit','ARC',0.5),
    {...stock('bad','ARC',1),reason:'  '}, {...stock('bad','ARC',1),to:'external'},
    {type:'price',requestId:'a',sku:'ARC',priceCents:0}, {type:'__proto__',requestId:'bad'},
    {type:'advance',requestId:'x',hours:-1}, {type:'advance',requestId:'x',hours:1,now:0},
    {...decide('cancel','x','y','B'),address:'outside'}, checkout('x',{lines:new Array(4)}),
  ]) assert.throws(() => apply(fresh(), input));
});

test('bounded journal preserves room for every open order to resolve', () => {
  const events = Array.from({length:997}, (_, i) => ({type:'price',requestId:'p'+i,sku:'ARC',priceCents:18_000}));
  let s = apply({version:2, events}, checkout('a'));
  s = apply(s, advance('hour',1));
  assert.throws(() => apply(s, stock('more','MUG',1)), /capacity/);
  s = apply(s, decide('complete','final','a','A'));
  assert.equal(s.events.length, 1000);
  assert.equal(view(s).reconciliation.paidCents, 22800);
  assert.equal(apply(s, checkout('a')), s);
});

test('a pending basket must be reviewed again after a clock change; a committed retry keeps the original receipt', () => {
  const quote = checkout('first', {lines:[mug]});
  const later = apply(apply(fresh(), quote), advance('tick',1));
  assert.throws(() => apply(later, {...quote, requestId:'second'}), /clock changed/);
  assert.equal(apply(later, quote), later);
  const current = view(later).now;
  const next = apply(later, {...quote, requestId:'reviewed', quotedAt:current});
  assert.equal(view(next).orders.at(-1).readyAt, current + hours(1));
});

// For each history compare the preview with actual postings, not a second deadline filter.
test('clock preview matches all 435 simulated jumps without moving time', () => {
  const periods = [1, 24, 48];
  let trials = 0;
  function compare(state) {
    const prior = view(state);
    const saved = structuredClone(prior);
    for (const hours of periods) {
      const preview = advancePreview(prior, hours);
      const next = view(apply(state, advance('jump', hours)));
      const postings = next.entries.slice(prior.entries.length);
      assert.equal(preview.target, next.now);
      assert.deepEqual(preview.due.map(order => [order.id, order.totalCents, order.expiresAt]),
        postings.filter(p => p.kind === 'refund').map(p => [p.orderId, p.refundedCents, p.at]));
      assert.deepEqual(preview.due.flatMap(o => o.lines.map(l => [o.id, l.sku, l.quantity])),
        postings.filter(p => p.kind === 'release').map(p => [p.orderId, p.sku, -p.deltaReserved]));
      assert.equal(preview.refundCents, next.reconciliation.refundedCents - prior.reconciliation.refundedCents);
      assert.equal(next.reconciliation.ok, true);
      trials++;
    }
    assert.deepEqual(prior, saved);
  }
  compare(fresh());
  for (const a of periods) for (const b of periods) {
    for (const gap of [0, ...periods]) for (const wait of [0, ...periods]) {
      let state = apply(fresh(), checkout('first', {coolingHours: a}));
      if (gap) state = apply(state, advance('gap', gap));
      state = apply(state, checkout('second', {shopper: 'B', lines: [tray], coolingHours: b, quotedAt: view(state).now}));
      if (wait) state = apply(state, advance('wait', wait));
      compare(state);
    }
  }
  assert.equal(trials, 435);
});

test('clock preview uses the held price and includes the exact deadline while another tray becomes ready', () => {
  let state = apply(fresh(), checkout('first'));
  state = apply(state, {type: 'price', requestId: 'raise', sku: 'ARC', priceCents: 19900});
  state = apply(state, advance('day', 24));
  state = apply(state, checkout('tray', {shopper: 'B', lines: [tray], quotedAt: view(state).now}));
  const preview = advancePreview(view(state), 1);
  assert.deepEqual(preview.due.map(order => order.id), ['first']);
  assert.equal(preview.refundCents, 22800);
  const next = view(apply(state, advance('jump', 1)));
  assert.deepEqual(next.orders.map(o => o.status), ['expired', 'ready']);
  assert.equal(next.reconciliation.heldCents, 4500);
  assert.throws(() => advancePreview(next, 25), /Advance/);
  const closed = view(apply(apply(state, advance('jump', 1)), decide('cancel','release','tray','B')));
  assert.deepEqual(advancePreview(closed, 48).due, []);
});
