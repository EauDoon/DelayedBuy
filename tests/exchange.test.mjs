import assert from 'node:assert/strict';
import test from 'node:test';
import {merchantState,merchantView,merchantApply,partialSettlementReview,returnableQuantity} from '../core/merchant.mjs';

const view=merchantView, apply=merchantApply;
const mug={sku:'MUG',quantity:1,priceCents:2400};
const tray={sku:'TRAY',quantity:1,priceCents:4500};
const reserve=(s,id,lines,shopper='A') => apply(s,{type:'checkout',requestId:id,lines,shopper,coolingHours:1,quotedAt:view(s).now});
const held=reserve(merchantState(),'mine',[mug,tray]);
const ready=apply(held,{type:'advance',requestId:'hour',hours:1});
const sold=apply(ready,{type:'complete',requestId:'sale',orderId:'mine',actor:'A'});
const order=(s,id='mine') => view(s).orders.find(o => o.id===id);
const line=(s,sku='MUG',id='mine') => order(s,id).lines.find(l => l.sku===sku);
const item=(s,sku='MUG') => view(s).catalog.find(i => i.sku===sku);
const revision=(s,sku='MUG') => view(s).entries.findLast(e => e.sku===sku).seq;
const ask=(s,id='claim',type='requestExchange',sku='MUG') => ({type,requestId:id,actor:'A',orderId:'mine',sku,
  quantity:1,expectedAvailable:returnableQuantity(line(s,sku)),reason:'Defective unit'});
const decide=(s,claimId='claim',requestId='accept',decision='accept',sku='MUG') => ({type:'decideExchange',actor:'merchant',
  requestId,claimId,decision,expectedSeq:decision==='accept'?revision(s,sku):null,reason:'Inspected original'});
const cash=(id,claimId='cash') => ({type:'decideReturn',requestId:id,actor:'merchant',claimId,
  decision:'accept',disposition:'restock',reason:'Inspected for refund'});
const adjust=(s,id,delta,sku='MUG') => apply(s,{type:'stock',requestId:id,sku,delta,reason:'Count adjustment'});
const request=ask(sold);
const pending=apply(sold,request);
const decision=decide(pending);
const exchanged=apply(pending,decision);

test('only the owner chooses the remedy; a request reserves entitlement but no shelf stock or money', () => {
  for (const s of [held,ready]) assert.throws(() => apply(s,request),/completed sale/);
  for (const actor of ['merchant','B']) assert.throws(() => apply(sold,{...request,actor}),/owning shopper/);
  for (const change of [{quantity:0},{quantity:2},{expectedAvailable:0},{sku:'ARC'},{reason:''},{paidCents:1}])
    assert.throws(() => apply(sold,{...request,...change}));
  assert.deepEqual(view(sold).entries,view(pending).entries);
  assert.deepEqual(view(sold).catalog,view(pending).catalog);
  assert.deepEqual(view(sold).reconciliation,view(pending).reconciliation);
  assert.equal(order(pending).returnRequests[0].remedy,'exchange');
  assert.equal(line(pending).pendingReturnQuantity,1);
  assert.equal(returnableQuantity(line(pending)),0);
  assert.throws(() => apply(pending,cash('switch','claim')),/requested remedy/);
  const refund=apply(sold,ask(sold,'cash','requestReturn'));
  assert.throws(() => apply(refund,decide(refund,'cash')),/requested remedy/);
  assert.throws(() => apply(pending,ask(sold,'race','requestReturn')),/quantity changed/);
  assert.throws(() => apply(pending,{type:'return',requestId:'direct',orderId:'mine',actor:'merchant',sku:'MUG',quantity:1,
    expectedReturned:0,disposition:'restock',reason:'At counter'}),/unclaimed/);
  assert.equal(apply(pending,request),pending);
});

test('acceptance writes off one defective mug and dispatches one replacement; gross sales, returns, cash and held units are unchanged', () => {
  const claim=order(exchanged).returnRequests[0];
  assert.equal(claim.status,'accepted');
  assert.equal(claim.refundCents,0);
  assert.equal(claim.disposition,null);
  const [receipt]=order(exchanged).exchanges;
  assert.deepEqual(receipt,{claimId:'claim',requestId:'accept',at:view(exchanged).now,sku:'MUG',quantity:1,
    reason:decision.reason,defectiveWrittenOffQuantity:1,replacementIssuedQuantity:1});
  const movements=view(exchanged).entries.slice(-2);
  assert.deepEqual(movements.map(e => [e.kind,e.deltaOnHand,e.deltaReserved,e.claimId,e.orderId,e.sku]),
    [['exchange write-off',0,0,'claim','mine','MUG'],['replacement issued',-1,0,'claim','mine','MUG']]);
  for (const e of movements) for (const k of ['heldCents','fundedCents','paidCents','refundedCents']) assert.equal(e[k],0);
  assert.deepEqual(item(exchanged),{...item(sold),available:4,onHand:4,defectiveWrittenOffQuantity:1,replacementIssuedQuantity:1});
  assert.equal(line(exchanged).returnedQuantity,undefined);
  assert.equal(order(exchanged).returns,undefined);
  assert.deepEqual(view(exchanged).reconciliation,{ok:true,fundedCents:6900,heldCents:0,paidCents:6900,refundedCents:0,issues:[]});
  const restarted=JSON.parse(JSON.stringify(exchanged));
  assert.deepEqual(view(restarted),view(exchanged));
  assert.equal(apply(restarted,decision),restarted);
  assert.equal(apply(restarted,request),restarted);
  assert.throws(() => apply(restarted,{...decision,requestId:'another'}),/already decided/);
  assert.throws(() => apply(restarted,{...decision,reason:'Changed'}),/different details/);
});

test('a replacement itself can be exchanged then refunded once at the original paid price', () => {
  assert.equal(returnableQuantity(line(exchanged)),1);
  const second=apply(exchanged,ask(exchanged,'second'));
  const shipped=apply(second,decide(second,'second','ship2'));
  assert.equal(line(shipped).replacementIssuedQuantity,2);
  assert.equal(line(shipped).defectiveWrittenOffQuantity,2);
  assert.equal(item(shipped).sold,1);
  assert.equal(returnableQuantity(line(shipped)),1);
  const repriced=apply(shipped,{type:'price',requestId:'mark-up',sku:'MUG',priceCents:6000});
  const requested=apply(repriced,ask(repriced,'cash','requestReturn'));
  const refunded=apply(requested,cash('refund'));
  assert.equal(returnableQuantity(line(refunded)),0);
  assert.equal(item(refunded).returned,1);
  assert.deepEqual(view(refunded).reconciliation,{ok:true,fundedCents:6900,heldCents:0,paidCents:4500,refundedCents:2400,issues:[]});
  assert.throws(() => apply(refunded,ask(refunded,'extra')),/exceeds/);
});

test('held stock and shortages block dispatch; rejection is available and has no inventory or financial effect', () => {
  const allHeld=reserve(pending,'other',[{...mug,quantity:5}],'B');
  assert.equal(item(allHeld).available,0);
  assert.throws(() => apply(allHeld,decide(allHeld)),/replacement stock/);
  const short=apply(allHeld,{type:'shortage',requestId:'short',sku:'MUG',counted:1,expectedSeq:revision(allHeld),reason:'Count'});
  assert.throws(() => apply(short,decide(short)),/shortage case/);
  const reject=decide(short,'claim','reject','reject');
  const rejected=apply(short,reject);
  assert.equal(apply(rejected,reject),rejected);
  assert.deepEqual(view(rejected).catalog,view(short).catalog);
  assert.deepEqual(view(rejected).entries,view(short).entries);
  assert.equal(order(rejected).exchanges,undefined);
  assert.equal(returnableQuantity(line(rejected)),1);
  assert.equal(order(rejected).returnRequests[0].decisionReason,reject.reason);
  assert.equal(order(rejected).returnRequests[0].status,'rejected');
  const next=apply(rejected,ask(rejected,'replacement'));
  assert.equal(order(next).returnRequests[1].status,'pending');
  assert.equal(view(next).reconciliation.ok,true);
});

test('a stock review detects an intervening round trip; unrelated SKU movements preserve the original review', () => {
  const same=adjust(adjust(pending,'plus',1),'minus',-1);
  assert.deepEqual(item(same),item(pending));
  assert.throws(() => apply(same,decision),/Inventory changed/);
  assert.doesNotThrow(() => apply(same,decide(same)));
  const other=adjust(pending,'other',1,'TRAY');
  assert.doesNotThrow(() => apply(other,decision));
  for (const change of [{actor:'A'},{actor:'B'},{decision:'reject'},{expectedSeq:null},{expectedSeq:-1},
    {reason:'  '},{quantity:2},{disposition:'restock'},{sku:'TRAY'},{refundCents:2400}])
    assert.throws(() => apply(pending,{...decision,...change}));
});

test('two requests racing for the final replacement yield one shipment; remaining customer may be rejected', () => {
  const first=reserve(merchantState(),'mine',[{...mug,quantity:5}]);
  const at=apply(first,{type:'advance',requestId:'hour',hours:1});
  const stock=apply(at,{type:'complete',requestId:'sale',orderId:'mine',actor:'A'});
  const one=apply(stock,ask(stock,'c1'));
  const two=apply(one,ask(one,'c2'));
  const left=decide(two,'c1','one'), right=decide(two,'c2','two');
  const winner=apply(two,left);
  assert.throws(() => apply(winner,right),/Inventory changed/);
  assert.throws(() => apply(winner,decide(winner,'c2','two')),/replacement stock/);
  assert.equal(order(winner).returnRequests[1].status,'pending');
  const end=apply(winner,decide(winner,'c2','reject','reject'));
  assert.equal(item(end).onHand,0);
  assert.equal(item(end).replacementIssuedQuantity,1);
  assert.equal(returnableQuantity(line(end)),5);
  assert.equal(view(end).reconciliation.ok,true);
});

test('a released line cannot be exchanged; only the fulfilled line of a partial sale supports issuing a replacement', () => {
  const paused=apply(held,{type:'shortage',requestId:'pause',sku:'MUG',counted:0,expectedSeq:revision(held),reason:'Missing'});
  const matured=apply(paused,{type:'advance',requestId:'wait',hours:1});
  const settled=apply(matured,{type:'settlePartial',requestId:'settle',orderId:'mine',actor:'A',
    ...partialSettlementReview(view(matured),'mine','A')});
  assert.throws(() => apply(settled,ask(settled)),/exceeds/);
  const q=apply(settled,ask(settled,'tray','requestExchange','TRAY'));
  const end=apply(q,decide(q,'tray','ship','accept','TRAY'));
  assert.equal(line(end,'MUG').replacementIssuedQuantity,undefined);
  assert.deepEqual(view(end).reconciliation,{ok:true,fundedCents:6900,heldCents:0,paidCents:4500,refundedCents:2400,issues:[]});
});

test('a full journal preserves separate final slots for cash and exchange decisions', () => {
  const two=apply(pending,ask(pending,'cash','requestReturn','TRAY'));
  const filler=Array.from({length:998-two.events.length},(_,i)=>({type:'price',requestId:'f'+i,sku:'ARC',priceCents:18000}));
  const crowded={version:2,events:[...two.events,...filler]};
  assert.throws(() => adjust(crowded,'extra',1),/capacity/);
  const accepted=apply(crowded,decide(crowded));
  const end=apply(accepted,cash('payment','cash'));
  assert.equal(end.events.length,1000);
  assert.equal(item(end).replacementIssuedQuantity,1);
  assert.deepEqual(view(end).reconciliation,{ok:true,fundedCents:6900,heldCents:0,paidCents:2400,refundedCents:4500,issues:[]});
});
