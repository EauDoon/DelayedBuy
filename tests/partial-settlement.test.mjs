import assert from 'node:assert/strict';
import test from 'node:test';
import {merchantState, merchantApply, merchantView, partialSettlementReview} from '../core/merchant.mjs';

const view = merchantView;
const apply = merchantApply;
const mug = {sku:'MUG',quantity:2,priceCents:2400};
const tray = {sku:'TRAY',quantity:1,priceCents:4500};
const arc = {sku:'ARC',quantity:1,priceCents:18000};
const now = s => view(s).now;
const item = (s, sku) => view(s).catalog.find(p => p.sku === sku);
const seq = (s, sku) => view(s).entries.findLast(p => p.sku === sku).seq;
const hold = (s, requestId, lines, shopper = 'A') => apply(s, {type:'checkout',requestId,lines,shopper,quotedAt:now(s),coolingHours:1});
const openCase = (s, sku, requestId) => apply(s,{type:'shortage',requestId,sku,counted:0,reason:'Missing',
  expectedSeq:seq(s,sku)});
const closeCase = (s, sku, caseId, requestId) => apply(s,{type:'resolveShortage',requestId,sku,caseId,
  counted:item(s,sku).onHand,expectedSeq:seq(s,sku),reason:'Found and recounted'});
const tick = (s,hours,id='tick') => apply(s,{type:'advance',requestId:id,hours});
const decide = (s,actor='A',requestId='decision',orderId='mixed') => ({type:'settlePartial',requestId,orderId,actor,
  ...partialSettlementReview(view(s),orderId,actor)});
const held = hold(merchantState(),'mixed',[mug,tray]);
const paused = openCase(held,'MUG','missing');
const ready = tick(paused,1);
const decision = decide(ready);
const finished = apply(ready,decision);
const treturn = {type:'return',requestId:'return-tray',orderId:'mixed',actor:'merchant',sku:'TRAY',quantity:1,
  expectedReturned:0,disposition:'restock',reason:'Unopened'};

test('the owning shopper explicitly releases two paused mugs and buys one tray at the original locked prices', () => {
  const updated = apply(ready,{type:'price',requestId:'new-price',sku:'TRAY',priceCents:9000});
  assert.deepEqual(decide(updated),decision);
  const settled = apply(updated,decision);
  const {orders:[order], reconciliation,entries} = view(settled);
  assert.deepEqual(decision.lines.map(l => [l.sku,l.quantity,l.priceCents,l.decision,l.caseId]),
    [['MUG',2,2400,'release','missing'],['TRAY',1,4500,'buy',null]]);
  assert.equal(decision.paidCents,4500);
  assert.equal(decision.refundedCents,4800);
  assert.equal(order.totalCents,9300);
  assert.equal(order.status,'completed');
  assert.equal(order.closedBy,'A');
  assert.equal(order.netPaidCents,4500);
  assert.deepEqual(order.settlement,{requestId:'decision',at:now(ready),paidCents:4500,refundedCents:4800});
  assert.deepEqual(order.lines.map(l => [l.sku,l.quantity,l.fulfilledQuantity,l.releasedQuantity,l.shortageCaseId]),
    [['MUG',2,0,2,'missing'],['TRAY',1,1,0,undefined]]);
  assert.deepEqual(entries.slice(-4).map(e => [e.kind,e.sku,e.deltaReserved,e.deltaOnHand,e.heldCents,e.paidCents,e.refundedCents]),
    [['release','MUG',-2,0,0,0,0],['fulfil','TRAY',-1,-1,0,0,0],
      ['pay',null,0,0,-4500,4500,0],['refund',null,0,0,-4800,0,4800]]);
  assert.deepEqual(reconciliation,{ok:true,fundedCents:9300,heldCents:0,paidCents:4500,refundedCents:4800,issues:[]});
  assert.deepEqual([item(settled,'MUG').reserved,item(settled,'MUG').sold,item(settled,'MUG').shortageCaseId],[0,0,'missing']);
  assert.deepEqual([item(settled,'TRAY').reserved,item(settled,'TRAY').sold],[0,1]);
});

test('a post-sale return credits only the purchased subtotal and never returns released lines', () => {
  assert.throws(() => apply(finished,{...treturn,sku:'MUG'}),/exceeds/);
  const refunded = apply(finished,treturn);
  const {orders:[order],reconciliation} = view(refunded);
  assert.equal(order.totalCents,9300);
  assert.equal(order.netPaidCents,0);
  assert.equal(order.returnedCents,4500);
  assert.equal(order.settlement.refundedCents,4800);
  assert.equal(item(refunded,'TRAY').available,4);
  assert.equal(item(refunded,'MUG').shortageCaseId,'missing');
  assert.deepEqual(reconciliation,{ok:true,fundedCents:9300,heldCents:0,paidCents:0,refundedCents:9300,issues:[]});
  assert.throws(() => apply(refunded,{...treturn,requestId:'over',expectedReturned:1}),/exceeds/);
  const reopened = JSON.parse(JSON.stringify(refunded));
  assert.deepEqual(view(reopened),view(refunded));
  assert.equal(apply(reopened,treturn),reopened);
  assert.equal(apply(reopened,decision),reopened);
  assert.throws(() => apply(reopened,{...decision,paidCents:4400}),/different details/);
});

test('the exact reviewed snapshot rejects changed amount, SKU, quantity, unit price, decision, case or line set atomically', () => {
  const original = JSON.stringify(ready);
  const changes = [
    c => {c.paidCents++;}, c => {c.refundedCents--;}, c => {c.lines[1].sku='ARC';},
    c => {c.lines[1].priceCents++;}, c => {c.lines[0].quantity--;}, c => {c.lines[1].decision='release';},
    c => {c.lines[0].caseId='wrong';}, c => {c.lines[1].caseSeq++;}, c => {c.lines.reverse();},
    c => {c.lines.pop();}, c => {c.lines[1]=c.lines[0];}, c => {c.lines[1].refundTo='external';},
    c => {c.currency='USD';}, c => {c.lines=null;}, c => {c.lines[0].priceCents=0;},
  ];
  for (const change of changes) {
    const forged=structuredClone(decision);
    change(forged);
    assert.throws(() => apply(ready,forged));
  }
  assert.equal(JSON.stringify(ready),original);
  assert.deepEqual(view(ready).reconciliation,{ok:true,fundedCents:9300,heldCents:9300,paidCents:0,refundedCents:0,issues:[]});
});

test('owner consent only, after cooling and strictly before deadline; expiry and cancellation still release the full hold', () => {
  for (const actor of ['B','merchant']) {
    assert.throws(() => decide(ready,actor),/owning shopper/);
    assert.throws(() => apply(ready,{...decision,actor}),/owning shopper/);
  }
  assert.throws(() => decide(paused),/must be ready/);
  assert.throws(() => apply(paused,decision),/must be ready/);
  const expired = tick(ready,24,'deadline');
  const cancelled = apply(ready,{type:'cancel',requestId:'cancel',orderId:'mixed',actor:'A'});
  for (const closed of [expired,cancelled]) {
    assert.throws(() => apply(closed,decision),/must be ready/);
    assert.equal(view(closed).reconciliation.refundedCents,9300);
    assert.equal(view(closed).reconciliation.paidCents,0);
    assert.equal(item(closed,'MUG').shortageCaseId,'missing');
  }
  assert.throws(() => apply(finished,{...decision,requestId:'second'}),/must be ready/);
});

test('no case, all lines paused, reopened case or temporary new shortage invalidate an earlier choice', () => {
  const none = closeCase(ready,'MUG','missing','found');
  const all = openCase(ready,'TRAY','tray-case');
  for (const state of [none,all]) {
    assert.throws(() => decide(state),/both paused and available/);
    assert.throws(() => apply(state,decision),/both paused and available/);
  }
  const reopened = openCase(none,'MUG','new-case');
  assert.throws(() => apply(reopened,decision),/terms changed/);
  assert.doesNotThrow(() => apply(reopened,decide(reopened)));
  const afterTemporary = closeCase(all,'TRAY','tray-case','tray-found');
  assert.throws(() => apply(afterTemporary,decision),/terms changed/);
  assert.doesNotThrow(() => apply(afterTemporary,decide(afterTemporary)));
});

test('a new shortage on one previously selected line requires consent again even if the basket stays mixed', () => {
  const three = hold(merchantState(),'mixed',[mug,tray,arc]);
  const initial = tick(openCase(three,'MUG','missing'),1);
  const proposed = decide(initial);
  const revised = openCase(initial,'ARC','lamp-missing');
  assert.throws(() => apply(revised,proposed),/terms changed/);
  const current = decide(revised);
  assert.deepEqual([current.paidCents,current.refundedCents],[4500,22800]);
  assert.equal(view(apply(revised,current)).reconciliation.ok,true);
});

test('an independent receipt holding the same paused SKU retains its units, funds and eligibility to cancel', () => {
  const two = hold(held,'sibling',[mug],'B');
  const shared = tick(openCase(two,'MUG','missing'),1);
  const resolved = apply(shared,decide(shared));
  const sibling = v => view(v).orders.find(o => o.id === 'sibling');
  assert.deepEqual(sibling(resolved),sibling(shared));
  assert.deepEqual([item(resolved,'MUG').reserved,item(resolved,'MUG').available],[2,0]);
  assert.throws(() => decide(resolved,'B','second','sibling'), /both paused and available/);
  const end = apply(resolved,{type:'cancel',requestId:'release-sibling',orderId:'sibling',actor:'B'});
  assert.deepEqual(view(end).reconciliation,{ok:true,fundedCents:14100,heldCents:0,paidCents:4500,refundedCents:9600,issues:[]});
});
