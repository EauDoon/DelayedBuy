import assert from 'node:assert/strict';
import test from 'node:test';
import {merchantState,merchantView,merchantApply,stocktakeReview} from '../core/merchant.mjs';

const apply = merchantApply;
const view = merchantView;
const fresh = merchantState();
const mug = {sku:'MUG',quantity:1,priceCents:2400};
const tray = {sku:'TRAY',quantity:1,priceCents:4500};
const arc = {sku:'ARC',quantity:1,priceCents:18000};
const item = (s,sku='MUG') => view(s).catalog.find(p => p.sku === sku);
const seq = (s,sku='MUG') => view(s).entries.findLast(p => p.sku === sku)?.seq ?? 0;
const checkout = (s,requestId,lines) => apply(s,{type:'checkout',shopper:'A',requestId,lines,coolingHours:1,quotedAt:view(s).now});
const tick = (s,hours,id) => apply(s,{type:'advance',requestId:id,hours});
const decision = (type,id,orderId) => ({type,requestId:id,actor:'A',orderId});
const opening = (s,requestId='case',sku='MUG',counted=1) => ({
  type:'shortage',requestId,sku,counted,expectedSeq:seq(s,sku),reason:'Physical count below allocations'});
const closing = (s,counted=2,requestId='resolved',sku='MUG',caseId='case') => ({
  type:'resolveShortage',requestId,caseId,sku,counted,expectedSeq:seq(s,sku),reason:'Supervisor recount'});
const physical = apply(fresh,{type:'stocktake',requestId:'count',lines:[{sku:'MUG',counted:3,expectedSeq:3}],reason:'Opening count'});
const held = checkout(physical,'receipt',[{...mug,quantity:2},tray]);
const open = apply(held,opening(held));

test('one observed, two held, three booked blocks new baskets and mixed-basket fulfilment while preserving the original receipt', () => {
  assert.equal(item(held).available,1);
  assert.deepEqual(item(open),{...item(held),available:0,shortageCaseId:'case'});
  assert.deepEqual(view(open).orders,view(held).orders);
  assert.deepEqual(view(open).reconciliation,view(held).reconciliation);
  const p = view(open).entries.at(-1);
  assert.deepEqual([p.kind,p.caseId,p.sku,p.counted,p.recorded,p.reservedAtCount,p.expectedSeq,p.deltaOnHand,p.deltaReserved],
    ['shortage opened','case','MUG',1,3,2,seq(held),0,0]);
  for (const k of ['fundedCents','heldCents','paidCents','refundedCents']) assert.equal(p[k],0);
  assert.throws(() => checkout(open,'late',[arc,mug]),/open shortage case/);
  const ready = tick(open,1,'hour');
  assert.throws(() => apply(ready,decision('complete','pay','receipt')),/open shortage case/);
  assert.equal(item(ready,'TRAY').sold,0);
  assert.equal(view(ready).orders[0].status,'ready');
  const separate = checkout(ready,'other',[arc]);
  const settled = apply(tick(separate,1,'next-hour'),decision('complete','other-pay','other'));
  assert.equal(view(settled).reconciliation.paidCents,18000);
  assert.equal(view(settled).reconciliation.heldCents,9300);
  assert.equal(item(settled).shortageCaseId,'case');
  assert.throws(() => stocktakeReview(view(ready),[{sku:'MUG',counted:2}]),/open shortage/);
  assert.throws(() => apply(ready,{type:'stocktake',requestId:'count2',reason:'Count',
    lines:[{sku:'TRAY',counted:10,expectedSeq:seq(ready,'TRAY')},{sku:'MUG',counted:3,expectedSeq:seq(ready)}]}),/open shortage/);
  assert.equal(item(ready,'TRAY').onHand,4);
});

test('only a reviewed safe recount of the active case unlocks fulfilment at the held quantity exactly', () => {
  assert.throws(() => apply(open,closing(open,1)),/below reserved/);
  assert.throws(() => apply(open,{...closing(open),caseId:'wrong'}),/active shortage/);
  assert.throws(() => apply(open,opening(open,'second')),/open shortage/);
  const resolve = closing(open);
  const released = apply(open,resolve);
  assert.deepEqual(view(released).orders,view(open).orders);
  assert.deepEqual(view(released).reconciliation,view(open).reconciliation);
  assert.equal(item(released).shortageCaseId,undefined);
  assert.deepEqual([item(released).onHand,item(released).reserved,item(released).available],[2,2,0]);
  const p = view(released).entries.at(-1);
  assert.deepEqual([p.kind,p.requestId,p.caseId,p.recorded,p.counted,p.reservedAtCount,p.deltaOnHand],
    ['shortage resolved','resolved','case',3,2,2,-1]);
  const done = apply(tick(released,1,'ready'),decision('complete','pay','receipt'));
  assert.equal(view(done).reconciliation.paidCents,9300);
  assert.equal(item(done).sold,2);
  assert.equal(view(done).reconciliation.ok,true);
  assert.deepEqual(view(JSON.parse(JSON.stringify(done))),view(done));
  assert.equal(apply(done,opening(held)),done);
  assert.equal(apply(done,resolve),done);
});

test('shopper cancellation and natural expiry return allocations and demo funds but leave the SKU quarantined until recount', () => {
  for (const [expected,s] of [['cancelled',apply(open,decision('cancel','release','receipt'))],
    ['expired',tick(open,48,'expiry')]]) {
    assert.equal(view(s).orders[0].status,expected);
    assert.deepEqual([item(s).onHand,item(s).reserved,item(s).available],[3,0,0]);
    assert.equal(view(s).reconciliation.refundedCents,9300);
    assert.throws(() => checkout(s,'blocked',[mug]),/open shortage/);
    // Last seen revision changed when the reservation released.
    assert.throws(() => apply(s,closing(open)),/Inventory changed/);
    const released = apply(s,closing(s,1));
    assert.equal(item(released).available,1);
    assert.doesNotThrow(() => checkout(released,'new',[mug]));
  }
});

test('ordinary deliveries and post-sale returns remain possible and invalidate outstanding resolution reviews', () => {
  const earlier = checkout(fresh,'earlier',[mug]);
  const paid = apply(tick(earlier,1,'hour'),decision('complete','paid','earlier'));
  const reserved = checkout(paid,'mine',[{...mug,quantity:2}]);
  const flagged = apply(reserved,opening(reserved));
  const stale = closing(flagged);
  const returned = apply(flagged,{type:'return',requestId:'return',orderId:'earlier',actor:'merchant',sku:'MUG',
    expectedReturned:0,quantity:1,disposition:'restock',reason:'Unopened'});
  const delivered = apply(returned,{type:'stock',requestId:'delivery',sku:'MUG',delta:2,reason:'Delivery'});
  assert.deepEqual([item(delivered).onHand,item(delivered).available,item(delivered).shortageCaseId],[8,0,'case']);
  assert.throws(() => apply(delivered,stale),/Inventory changed/);
  const discharged = apply(delivered,closing(delivered,7));
  assert.equal(item(discharged).available,5);
  assert.deepEqual(view(discharged).reconciliation,view(delivered).reconciliation);
});

test('stale openings, racing resolutions, even a new case for the same SKU cannot overwrite prior evidence', () => {
  const proposal = opening(held);
  const plus = apply(held,{type:'stock',requestId:'plus',sku:'MUG',delta:1,reason:'Delivery'});
  const netZero = apply(plus,{type:'stock',requestId:'minus',sku:'MUG',delta:-1,reason:'Damage'});
  assert.throws(() => apply(netZero,proposal),/Inventory changed/);
  assert.throws(() => apply(open,{...proposal,requestId:'competing'}),/Inventory changed/);
  assert.equal(apply(open,proposal),open);
  assert.throws(() => apply(open,{...proposal,counted:0}),/different details/);
  const resolution = closing(open);
  const closed = apply(open,resolution);
  assert.throws(() => apply(closed,{...resolution,requestId:'competing'}),/Inventory changed/);
  const reopened = apply(closed,opening(closed,'next'));
  assert.throws(() => apply(reopened,{...closing(reopened),requestId:'wrong-case'}),/active shortage/);
  assert.equal(apply(reopened,resolution),reopened);
  assert.equal(item(reopened).shortageCaseId,'next');
});

test('case fields reject invalid or unneeded observations, foreign financial fields and spoofed revisions', () => {
  for (const fields of [{counted:2},{counted:3},{counted:-1},{counted:0.25},{counted:''},{counted:null},{counted:100001},
    {reason:''},{expectedSeq:-1},{expectedSeq:0.5},{sku:'MISSING'},{refundCents:2400},{orderId:'receipt'}])
    assert.throws(() => apply(held,{...opening(held),...fields}));
  for (const fields of [{caseId:''},{caseId:'bad id'},{counted:100001},{deltaOnHand:1}])
    assert.throws(() => apply(open,{...closing(open),...fields}));
  assert.doesNotThrow(() => apply(held,opening(held,'zero','MUG',0)));
  assert.throws(() => apply(fresh,opening(fresh,'none','MUG',0)),/below reserved/);
});

test('journal capacity protects every order release and every case resolution, even with overlapping multi-SKU holds', () => {
  let s = checkout(held,'second',[mug,tray]);
  s = apply(s,opening(s));
  s = apply(s,opening(s,'trays','TRAY',0));
  const fill = Array.from({length:996 - s.events.length},(_,i) =>
    ({type:'price',requestId:'f'+i,sku:'ARC',priceCents:18000}));
  s = {version:2,events:[...s.events,...fill]};
  assert.throws(() => tick(s,1,'no-time'),/capacity/);
  assert.throws(() => checkout(s,'new',[arc]),/capacity/);
  s = apply(s,decision('cancel','clear2','second'));
  s = apply(s,decision('cancel','clear1','receipt'));
  s = apply(s,closing(s,1));
  s = apply(s,closing(s,0,'clear-trays','TRAY','trays'));
  assert.equal(s.events.length,1000);
  assert.deepEqual([item(s).shortageCaseId,item(s,'TRAY').shortageCaseId],[undefined,undefined]);
  assert.equal(view(s).reconciliation.heldCents,0);
  assert.equal(view(s).reconciliation.ok,true);
  assert.equal(apply(s,opening(checkout(held,'second',[mug,tray]))),s);
});

test('opening at capacity is rejected unless both the new evidence and its future resolution fit', () => {
  const fill = length => Array.from({length},(_,i) =>
    ({type:'price',requestId:'fill'+i,sku:'ARC',priceCents:18000}));
  const crowded = {version:2,events:[...held.events,...fill(998-held.events.length)]};
  assert.throws(() => apply(crowded,opening(crowded)),/capacity/);
  const enough = {version:2,events:crowded.events.slice(0,-1)};
  const flagged = apply(enough,opening(enough));
  const settled = apply(flagged,closing(flagged,2));
  const end = apply(settled,decision('cancel','release','receipt'));
  assert.equal(end.events.length,1000);
  assert.equal(view(end).reconciliation.ok,true);
});
