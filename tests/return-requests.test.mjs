import assert from 'node:assert/strict';
import test from 'node:test';
import {merchantState, merchantView, merchantApply, partialSettlementReview, returnableQuantity} from '../core/merchant.mjs';

const view = merchantView;
const apply = merchantApply;
const mug = {sku:'MUG',quantity:3,priceCents:2400};
const tray = {sku:'TRAY',quantity:1,priceCents:4500};
const hold = (s,id,lines,shopper='A') => apply(s,{type:'checkout',requestId:id,lines,shopper,coolingHours:1,quotedAt:view(s).now});
const held = hold(merchantState(),'sale',[mug,tray]);
const ready = apply(held,{type:'advance',requestId:'tick',hours:1});
const sold = apply(ready,{type:'complete',requestId:'pay',orderId:'sale',actor:'A'});
const order = s => view(s).orders.find(o => o.id === 'sale');
const line = (s,sku='MUG') => order(s).lines.find(l => l.sku === sku);
const item = (s,sku='MUG') => view(s).catalog.find(p => p.sku === sku);
const ask = (s,requestId='claim',quantity=1,sku='MUG') => ({type:'requestReturn',requestId,orderId:'sale',actor:'A',
  sku,quantity,expectedAvailable:returnableQuantity(line(s,sku)),reason:'Arrived chipped'});
const accept = (claimId='claim',requestId='decision',disposition='write-off') => ({
  type:'decideReturn',actor:'merchant',claimId,requestId,decision:'accept',disposition,reason:'Inspection complete'});
const reject = (claimId='claim',requestId='decline') => ({...accept(claimId,requestId),decision:'reject',disposition:null,
  reason:'Inspection did not confirm defect'});
const direct = (quantity,expectedReturned=0) => ({type:'return',requestId:'counter',actor:'merchant',orderId:'sale',
  sku:'MUG',quantity,expectedReturned,disposition:'restock',reason:'Counter return'});
const pending = apply(sold,ask(sold,'claim',2));

test('only the receipt owner can open a return request for purchased units; opening creates no refund or stock movement', () => {
  for (const state of [held,ready]) assert.throws(() => apply(state,ask(sold)),/completed sale/);
  for (const actor of ['merchant','B']) assert.throws(() => apply(sold,{...ask(sold),actor}),/owning shopper/);
  for (const change of [{quantity:0},{quantity:4},{quantity:1.5},{expectedAvailable:-1},{reason:''},{sku:'ARC'},{refundCents:1}])
    assert.throws(() => apply(sold,{...ask(sold),...change}));
  assert.deepEqual(view(pending).catalog,view(sold).catalog);
  assert.deepEqual(view(pending).entries,view(sold).entries);
  assert.deepEqual(view(pending).reconciliation,view(sold).reconciliation);
  assert.equal(returnableQuantity(line(pending)),1);
  assert.equal(line(pending).pendingReturnQuantity,2);
  const [claim] = order(pending).returnRequests;
  assert.deepEqual(claim,{id:'claim',orderId:'sale',shopper:'A',sku:'MUG',quantity:2,priceCents:2400,
    reason:'Arrived chipped',requestedAt:view(sold).now,status:'pending',decisionId:null,decidedAt:null,
    decisionReason:null,disposition:null,refundCents:0});
});

test('accept locks refund to original terms, links exactly one posting and refund receipt, and tracks both stock dispositions', () => {
  for (const disposition of ['restock','write-off']) {
    const repriced = apply(pending,{type:'price',requestId:'sale-price',sku:'MUG',priceCents:100});
    const command = accept('claim','decision',disposition);
    const end = apply(repriced,command);
    const [claim] = order(end).returnRequests;
    assert.deepEqual([claim.status,claim.decisionReason,claim.decisionId,claim.decidedAt,claim.disposition,claim.refundCents],
      ['accepted',command.reason,'decision',view(end).now,disposition,4800]);
    const [receipt] = order(end).returns;
    const posting = view(end).entries.at(-1);
    for (const r of [receipt,posting]) {
      assert.equal(r.claimId,'claim');
      assert.equal(r.requestId,'decision');
      assert.equal(r.reason,'Inspection complete');
      assert.equal(r.quantity,2);
    }
    assert.equal(posting.paidCents,-4800);
    assert.equal(posting.refundedCents,4800);
    assert.equal(returnableQuantity(line(end)),1);
    assert.equal(line(end).pendingReturnQuantity,0);
    assert.equal(item(end).onHand-item(pending).onHand,disposition === 'restock' ? 2 : 0);
    assert.deepEqual(view(end).reconciliation,{ok:true,fundedCents:11700,heldCents:0,paidCents:6900,refundedCents:4800,issues:[]});
    const restarted=JSON.parse(JSON.stringify(end));
    assert.deepEqual(view(restarted),view(end));
    assert.equal(apply(restarted,command),restarted);
    assert.equal(apply(restarted,ask(sold,'claim',2)),restarted);
    assert.throws(() => apply(restarted,reject()),/already decided/);
    assert.throws(() => apply(restarted,{...command,reason:'Other'}),/different details/);
  }
});

test('merchant rejection records its reason and restores entitlement without any money or inventory entry', () => {
  const end=apply(pending,reject());
  assert.deepEqual(view(end).entries,view(pending).entries);
  assert.deepEqual(view(end).catalog,view(pending).catalog);
  assert.deepEqual(view(end).reconciliation,view(pending).reconciliation);
  assert.equal(returnableQuantity(line(end)),3);
  const [claim]=order(end).returnRequests;
  assert.equal(claim.status,'rejected');
  assert.equal(claim.refundCents,0);
  assert.equal(claim.decisionReason,reject().reason);
  assert.equal(order(end).returns,undefined);
  assert.doesNotThrow(() => apply(end,ask(end,'retry',3)));
  assert.equal(apply(end,reject()),end);
  assert.throws(() => apply(end,accept()),/already decided/);
});

test('two shopper requests, direct returns and competing reviews cannot consume the same entitlement', () => {
  const current=ask(pending,'second',1);
  assert.throws(() => apply(pending,ask(sold,'racing',2)),/quantity changed/);
  assert.throws(() => apply(pending,direct(2)),/unclaimed/);
  const all=apply(pending,current);
  assert.equal(returnableQuantity(line(all)),0);
  assert.equal(line(all).pendingReturnQuantity,3);
  assert.throws(() => apply(all,direct(1)),/unclaimed/);
  const freed=apply(all,reject('second','reject-second'));
  const counter=apply(freed,direct(1));
  assert.equal(returnableQuantity(line(counter)),0);
  const final=apply(counter,accept());
  assert.equal(line(final).returnedQuantity,3);
  assert.equal(line(final).pendingReturnQuantity,0);
  assert.equal(order(final).returns.length,2);
  assert.equal(order(final).returns[0].claimId,undefined);
  assert.deepEqual(view(final).reconciliation,{ok:true,fundedCents:11700,heldCents:0,paidCents:4500,refundedCents:7200,issues:[]});
});

test('merchant authority, decision shape and rollback leave claims pending after an impossible disposition', () => {
  for (const change of [{actor:'A'},{actor:'B'},{claimId:'missing'},{decision:'maybe'},{decision:'reject',disposition:'restock'},
    {disposition:null},{reason:''},{quantity:1},{refundCents:1000},{expectedReturned:0}])
    assert.throws(() => apply(pending,{...accept(),...change}));
  const full=apply(pending,{type:'stocktake',requestId:'full',reason:'Counted',lines:[
    {sku:'MUG',counted:100000,expectedSeq:view(pending).entries.findLast(p => p.sku === 'MUG').seq}]});
  assert.throws(() => apply(full,accept('claim','bad','restock')),/stock limit/);
  assert.equal(line(full).pendingReturnQuantity,2);
  assert.equal(view(full).reconciliation.refundedCents,0);
  assert.doesNotThrow(() => apply(full,accept('claim','writeoff','write-off')));
  assert.doesNotThrow(() => apply(full,reject()));
});

test('partial settlement limits claims to fulfilled lines; separate receipts for the same SKU retain independent claims', () => {
  const two=hold(held,'sibling',[{...mug,quantity:1}],'B');
  const short=apply(two,{type:'shortage',requestId:'pause',sku:'MUG',counted:0,
    expectedSeq:view(two).entries.findLast(p => p.sku === 'MUG').seq,reason:'Missing'});
  const at=apply(short,{type:'advance',requestId:'hour',hours:1});
  const partial=apply(at,{type:'settlePartial',requestId:'choose',orderId:'sale',actor:'A',
    ...partialSettlementReview(view(at),'sale','A')});
  assert.throws(() => apply(partial,ask(partial)),/exceeds/);
  const trayClaim=apply(partial,ask(partial,'tray-claim',1,'TRAY'));
  const end=apply(trayClaim,accept('tray-claim','tray-credit','restock'));
  assert.equal(order(end).netPaidCents,0);
  assert.equal(view(end).reconciliation.heldCents,2400);
  assert.equal(view(end).reconciliation.refundedCents,11700);
  const next=hold(sold,'sibling',[{...mug,quantity:1}],'B');
  const later=apply(next,{type:'advance',requestId:'later',hours:1});
  const paid=apply(later,{type:'complete',requestId:'paid2',orderId:'sibling',actor:'B'});
  const first=apply(paid,ask(paid));
  const sibling=apply(first,{...ask(first,'sibling-claim'),actor:'B',orderId:'sibling',expectedAvailable:1});
  const resolved=apply(sibling,accept('sibling-claim'));
  assert.equal(line(resolved).pendingReturnQuantity,1);
  assert.equal(order(resolved).netPaidCents,undefined);
  assert.equal(view(resolved).orders[1].netPaidCents,0);
  assert.equal(view(resolved).reconciliation.ok,true);
});

test('the journal reserves a decision slot per claim alongside orders and shortages at capacity', () => {
  const held2=hold(sold,'held',[tray]);
  const flagged=apply(held2,{type:'shortage',requestId:'missing',sku:'TRAY',counted:0,reason:'Missing',
    expectedSeq:view(held2).entries.findLast(p => p.sku === 'TRAY').seq});
  const one=apply(flagged,ask(flagged,'first'));
  const two=apply(one,ask(one,'second'));
  const filler=Array.from({length:996-two.events.length},(_,i) => ({type:'price',requestId:'p'+i,sku:'ARC',priceCents:18000}));
  const limit={version:2,events:[...two.events,...filler]};
  assert.throws(() => apply(limit,ask(limit,'too-many')),/capacity/);
  const accepted=apply(limit,accept('first','credit'));
  const declined=apply(accepted,reject('second','decline'));
  const closed=apply(declined,{type:'cancel',requestId:'closed',orderId:'held',actor:'A'});
  const end=apply(closed,{type:'resolveShortage',requestId:'resolved',sku:'TRAY',caseId:'missing',counted:0,
    reason:'Verified',expectedSeq:view(closed).entries.findLast(p => p.sku === 'TRAY').seq});
  assert.equal(end.events.length,1000);
  assert.equal(view(end).reconciliation.ok,true);
  assert.equal(apply(end,reject('second','decline')),end);
});
