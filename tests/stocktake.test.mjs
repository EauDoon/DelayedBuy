import assert from 'node:assert/strict';
import test from 'node:test';
import {merchantState, merchantView, merchantApply, stocktakeReview} from '../core/merchant.mjs';
import {buildMerchantAudit, merchantBackupByteLimit, readMerchantBackup} from '../core/recovery.mjs';

const fresh = merchantState();
const row = (sku, counted) => ({sku, counted});
const item = (view, sku) => view.catalog.find(i => i.sku === sku);
function prepare(state, rows, id = 'count') {
  const reviewed = stocktakeReview(merchantView(state), rows);
  return {type:'stocktake', requestId:id, reason:'Shelf count', lines:reviewed.map(({sku,counted,expectedSeq}) => ({sku,counted,expectedSeq}))};
}
function checkout(state, id, sku, quantity, priceCents) {
  return merchantApply(state, {type:'checkout',requestId:id,shopper:'B',quotedAt:merchantView(state).now,
    coolingHours:1,lines:[{sku,quantity,priceCents}]});
}
function adjust(state, requestId, sku, delta) {
  return merchantApply(state, {type:'stock',requestId,sku,delta,reason:'Delivery count'});
}
const sale = merchantApply(merchantApply(checkout(fresh,'sale','MUG',3,2400),
  {type:'advance',requestId:'hour',hours:1}), {type:'complete',requestId:'pay',orderId:'sale',actor:'B'});
const returned = {type:'return',requestId:'returned',orderId:'sale',actor:'merchant',sku:'MUG',
  quantity:1,expectedReturned:0,disposition:'restock',reason:'Intact'};
const restocked = merchantApply(sale, returned);
const damaged = {...returned, requestId:'broken',expectedReturned:1,disposition:'write-off',reason:'Broken'};
const trading = checkout(merchantApply(restocked, damaged), 'waiting','MUG',2,2400);

test('physical count reconciles a sold, returned, written-off and reserved SKU without moving money or receipts', () => {
  const before = merchantView(trading);
  const [review] = stocktakeReview(before, [row('MUG',3)]);
  assert.deepEqual([review.name,review.recorded,review.reservedAtCount,review.counted,review.deltaOnHand,review.availableAfter],
    ['Stoneware mug',4,2,3,-1,1]);
  const command = prepare(trading, [row('MUG',3),row('TRAY',4)]);
  const next = merchantApply(trading, command);
  const after = merchantView(next);
  assert.deepEqual(after.entries.slice(0,-2), before.entries);
  assert.deepEqual(after.orders,before.orders);
  assert.deepEqual(after.reconciliation,before.reconciliation);
  assert.deepEqual(after.reconciliation,{ok:true,fundedCents:12000,heldCents:4800,paidCents:2400,refundedCents:4800,issues:[]});
  assert.deepEqual(item(after,'MUG'), {...item(before,'MUG'),onHand:3,available:1});
  assert.deepEqual(after.entries.slice(-2).map(p => [p.kind,p.sku,p.requestId,p.reason,p.recorded,p.counted,p.reservedAtCount,p.deltaOnHand]),
    [['stocktake','MUG','count','Shelf count',4,3,2,-1], ['stocktake','TRAY','count','Shelf count',4,4,0,0]]);
  for (const p of after.entries.slice(-2)) {
    for (const key of ['fundedCents','heldCents','paidCents','refundedCents','deltaReserved']) assert.equal(p[key],0);
    assert.equal(p.orderId,null);
    assert.equal(p.expectedSeq,before.entries.findLast(e => e.sku === p.sku).seq);
  }
  const resumed = JSON.parse(JSON.stringify(next));
  assert.deepEqual(merchantView(resumed),after);
  assert.equal(merchantApply(resumed, command),resumed);
  assert.throws(() => merchantApply(resumed,{...command,reason:'Conflicting retry'}),/different details/);
});

test('a bad second row rejects the complete batch; below-reserved counts fail at review and commit', () => {
  const before = JSON.stringify(trading);
  const valid = prepare(trading,[row('TRAY',0),row('MUG',2)]);
  assert.throws(() => stocktakeReview(merchantView(trading), [row('TRAY',0),row('MUG',1)]), /below reserved/);
  for (const change of [{counted:1},{expectedSeq:0},{sku:'UNKNOWN',expectedSeq:0}]) {
    const invalid = structuredClone(valid);
    Object.assign(invalid.lines[1],change);
    assert.throws(() => merchantApply(trading,invalid));
  }
  assert.equal(JSON.stringify(trading),before);
  assert.doesNotThrow(() => merchantApply(trading,valid));
});

test('even equal on-hand and allocation values require fresh reviews after two opposing movements or a zero-delta posting', () => {
  const first = prepare(fresh,[row('ARC',1)]);
  const same = adjust(adjust(fresh,'delivery','ARC',1),'loss','ARC',-1);
  assert.deepEqual(item(merchantView(same),'ARC'),item(merchantView(fresh),'ARC'));
  assert.throws(() => merchantApply(same,first),/Inventory changed/);
  const exact = merchantApply(fresh,first);
  assert.throws(() => merchantApply(exact,{...first,requestId:'peer'}), /Inventory changed/);
  assert.doesNotThrow(() => merchantApply(exact,prepare(exact,[row('ARC',1)],'new')));
  const count = prepare(restocked,[row('MUG',4)]);
  const discarded = merchantApply(restocked,damaged);
  assert.equal(item(merchantView(discarded),'MUG').onHand,item(merchantView(restocked),'MUG').onHand);
  assert.throws(() => merchantApply(discarded,count),/Inventory changed/);
});

test('unrelated movements, price changes and clock advancement preserve the selected SKU review', () => {
  const first = prepare(fresh,[row('MUG',7)]);
  let later = adjust(fresh,'tray-delivery','TRAY',1);
  later = checkout(later,'lamp','ARC',1,18000);
  later = merchantApply(later, {type:'advance',requestId:'time',hours:1});
  later = merchantApply(later, {type:'complete',requestId:'lamp-paid',orderId:'lamp',actor:'B'});
  later = merchantApply(later, {type:'price',requestId:'changed',sku:'MUG',priceCents:999});
  const next = merchantApply(later,first);
  assert.equal(item(merchantView(next),'MUG').available,7);
  assert.deepEqual(merchantView(next).reconciliation,merchantView(later).reconciliation);
});

test('new listings start at revision zero and a real zero count is distinct from missing or malformed values', () => {
  const state = merchantApply(fresh,{type:'list',requestId:'listed',sku:'NEW',name:'Shelf',priceCents:100});
  const command = prepare(state,[row('NEW',0)]);
  assert.equal(command.lines[0].expectedSeq,0);
  assert.doesNotThrow(() => merchantApply(state,command));
  const invalids = [
    {...command, reason:'   '}, {...command, actor:'merchant'}, {...command,lines:[]},
    {...command,lines:[...command.lines,...command.lines]}, {...command,lines:new Array(13).fill(command.lines[0])},
    ...['', '0', undefined, null, -1, 0.1, NaN, Infinity, 100001].map(counted => ({...command,lines:[{...command.lines[0],counted}]})),
    ...[-1, '0', 0.5, null].map(expectedSeq => ({...command,lines:[{...command.lines[0],expectedSeq}]})),
    {...command,lines:[{...command.lines[0],paidCents:1}]},
  ];
  for (const invalid of invalids) assert.throws(() => merchantApply(state,invalid));
  assert.doesNotThrow(() => merchantApply(state,prepare(state,[row('NEW',100000)])));
});

test('an outstanding reservation keeps its closure slot at the journal limit', () => {
  const held = checkout(fresh,'lamp','ARC',1,18000);
  const filler = Array.from({length:998}, (_,i) => ({type:'price',requestId:'p'+i,sku:'MUG',priceCents:1750}));
  const full = {version:2,events:[...held.events,...filler]};
  assert.throws(() => merchantApply(full,prepare(full,[row('ARC',1)])),/capacity/);
  assert.doesNotThrow(() => merchantApply(full,{type:'cancel',requestId:'close',orderId:'lamp',actor:'B'}));
});

test('a capacity journal of maximum-width stocktakes can be exported, validated and replayed within the portable limit', t => {
  const events = [];
  const catalog = Array.from({length:12},(_,i) => ('SHELF'+i).padEnd(24,'X'));
  const reason = '\uD800'.repeat(80);
  for (const sku of catalog) events.push({type:'list',requestId:'new'+sku,sku,name:reason,priceCents:10000000});
  const sequence = new Map();
  let seq = 3;
  while (events.length < 1000) {
    const count = events.length % 2 === 0 ? 0 : 100000;
    const lines = catalog.map(sku => {
      const expectedSeq = sequence.get(sku) ?? 0;
      sequence.set(sku,++seq);
      return {sku,counted:count,expectedSeq};
    });
    events.push({type:'stocktake',requestId:('ct'+events.length).padEnd(80,'a'),reason,lines});
  }
  const state = {version:2,events};
  const projected = merchantView(state);
  assert.equal(projected.reconciliation.ok,true);
  assert.equal(projected.entries.length,11859);
  const exported = JSON.stringify(buildMerchantAudit({...projected, journal:state}),null,2) + '\n';
  const size = Buffer.byteLength(exported);
  assert.ok(size < merchantBackupByteLimit());
  assert.deepEqual(readMerchantBackup(exported),state);
  t.diagnostic(size+' bytes, '+projected.entries.length+' postings');
});
