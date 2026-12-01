import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {merchantApply as apply, merchantState, merchantView as view} from '../core/merchant.mjs';
import {buildMerchantAudit, readMerchantBackup, recoveryPlan} from '../core/recovery.mjs';

const oldFile = readFileSync(new URL('./fixtures/merchant-audit-v2.7-exchanged.json',import.meta.url),'utf8');
const prior = JSON.parse(oldFile);
const original = readMerchantBackup(oldFile);
const actor = 'merchant';
const open = {type:'openDelivery',requestId:'inbound-1',actor,reference:' PO-17 ',lines:[{sku:'TRAY',expected:4},{sku:'MUG',expected:3}]};
const first = {type:'receiveDelivery',requestId:'receipt-1',actor,deliveryId:open.requestId,expectedRevision:0,slip:' ps-17 ',
  lines:[{sku:'TRAY',accepted:2,damaged:1},{sku:'MUG',accepted:1,damaged:0}]};
const second = {...first,requestId:'receipt-2',expectedRevision:1,slip:'PS-19',
  lines:[{sku:'TRAY',accepted:1,damaged:0},{sku:'MUG',accepted:1,damaged:0}]};
const short = {type:'closeDelivery',requestId:'short',actor,deliveryId:open.requestId,expectedRevision:2,reason:'One mug missing at final unload'};
const opened = apply(original,open);
const partial = apply(opened,first);
const received = apply(partial,second);
const closed = apply(received,short);
const delivery = state => view(state).deliveries[0];
const shelf = (state,sku) => view(state).catalog.find(item=>item.sku===sku);
const audit = journal => buildMerchantAudit({...view(journal),journal});

test('expecting goods preserves the V8 receipt and cash history; accepted, damaged and remaining units reconcile separately', () => {
  assert.deepEqual(audit(original),prior);
  assert.equal(view(original).deliveries,undefined);
  assert.deepEqual(view(opened).catalog,prior.catalog);
  assert.deepEqual(view(opened).entries,prior.entries);
  assert.equal(delivery(opened).reference,'PO-17');
  assert.equal(delivery(partial).receipts[0].slip,'PS-17');
  assert.deepEqual(delivery(partial).lines,[
    {sku:'TRAY',expected:4,accepted:2,damaged:1,remaining:1},{sku:'MUG',expected:3,accepted:1,damaged:0,remaining:2}]);
  assert.equal(shelf(partial,'TRAY').onHand,4);
  assert.equal(shelf(partial,'MUG').onHand,7);
  assert.equal(shelf(partial,'MUG').available,0);
  assert.equal(shelf(partial,'MUG').shortageCaseId,shelf(original,'MUG').shortageCaseId);
  assert.equal(delivery(closed).status,'closed-short');
  assert.equal(delivery(closed).closeReason,short.reason);
  assert.deepEqual(delivery(closed).lines.map(l=>l.remaining),[0,1]);
  assert.deepEqual(view(closed).entries,view(received).entries);
  for(const state of [opened,partial,received,closed]) {
    assert.deepEqual(view(state).reconciliation,prior.reconciliation);
    assert.deepEqual(view(state).orders,prior.orders);
  }
  const postings=view(partial).entries.slice(prior.entries.length);
  assert.deepEqual(postings.map(p=>[p.sku,p.slip,p.deltaOnHand,p.accepted,p.damaged]),[
    ['TRAY','PS-17',2,2,1],['MUG','PS-17',1,1,0]]);
});

test('a mixed invalid receipt cannot leave partial writes; overage, wrong role, unseen SKU and invalid quantities fail', () => {
  const before=JSON.stringify(opened);
  const invalid=[
    {...first,actor:'A'},{...first,slip:''},{...first,deliveryId:'missing'},
    {...first,lines:[first.lines[0],{sku:'MUG',accepted:3,damaged:1}]},
    {...first,lines:[first.lines[0],{sku:'ARC',accepted:1,damaged:0}]},
    {...first,lines:[first.lines[0],first.lines[0]]},{...first,lines:[]},
    ...[0,-1,1.5,1001,NaN].map(accepted=>({...first,lines:[{sku:'TRAY',accepted,damaged:0}]}))
  ];
  for(const c of invalid)assert.throws(()=>apply(opened,c));
  assert.equal(JSON.stringify(opened),before);
  for(const c of [{...open,actor:'B'},{...open,lines:[{sku:'MISSING',expected:2}]},{...open,reference:''},
    {...open,lines:[{sku:'TRAY',expected:0}]},{...open,lines:[open.lines[0],open.lines[0]]}])assert.throws(()=>apply(original,c));
  const max = apply(opened,{type:'stocktake',requestId:'full',reason:'Physical count',lines:[
    {sku:'TRAY',counted:100000,expectedSeq:prior.entries.findLast(p=>p.sku==='TRAY').seq}]});
  assert.throws(()=>apply(max,{...first,lines:[first.lines[1],first.lines[0]]}),/stock limit/);
  assert.equal(shelf(max,'MUG').onHand,6);
});

test('normalised references block duplicate slips; exact retry is inert and an unrelated delivery is independent', () => {
  assert.equal(apply(opened,{...open,reference:'po-17'}),opened);
  assert.throws(()=>apply(closed,{...open,requestId:'another',reference:'po-17'}),/already/);
  assert.equal(apply(closed,{...first,slip:'pS-17'}),closed);
  assert.throws(()=>apply(partial,{...first,requestId:'re-entered',slip:'pS-17',expectedRevision:1}),/already/);
  assert.throws(()=>apply(partial,{...first,lines:[{sku:'MUG',accepted:2,damaged:0}]}),/different details/);
  const other = apply(partial,{...open,requestId:'inbound-2',reference:'PO-18'});
  const cross = apply(other,{...first,requestId:'other-slip',deliveryId:'inbound-2'});
  assert.doesNotThrow(()=>apply(cross,second));
  assert.deepEqual(view(cross).deliveries.map(d=>d.revision),[1,1]);
  assert.equal(view(cross).reconciliation.ok,true);
});

test('competing receipt and short closure require fresh review; a damaged-only final slip completes without adding stock', () => {
  const earlyClose={...short,expectedRevision:0};
  const stopped=apply(opened,earlyClose);
  assert.throws(()=>apply(stopped,first),/closed/);
  assert.equal(apply(stopped,earlyClose),stopped);
  assert.throws(()=>apply(partial,earlyClose),/changed/);
  assert.throws(()=>apply(received,{...second,requestId:'duplicate-tab',slip:'PS-20'}),/changed/);
  const final={...first,requestId:'last-slip',expectedRevision:2,slip:'PS-20',lines:[{sku:'MUG',accepted:0,damaged:1}]};
  const done=apply(received,final);
  assert.equal(delivery(done).status,'received');
  assert.equal(delivery(done).closedAt,view(done).now);
  assert.deepEqual(delivery(done).lines.map(l=>l.remaining),[0,0]);
  assert.deepEqual(view(done).catalog,view(received).catalog);
  assert.equal(view(done).entries.at(-1).damaged,1);
  assert.throws(()=>apply(done,short),/closed/);
  assert.equal(apply(done,final),done);
  assert.throws(()=>apply(opened,{...earlyClose,reason:' '}));
});

test('incoming sellable units support ordinary checkout and existing held units remain allocated', () => {
  const hold={type:'checkout',requestId:'shelf-hold',shopper:'B',lines:[{sku:'TRAY',quantity:2,priceCents:4500}],
    quotedAt:prior.now,coolingHours:1};
  const held=apply(opened,hold);
  const next={...hold,requestId:'new-basket',shopper:'A'};
  assert.throws(()=>apply(held,next),/Insufficient/);
  const stocked=apply(held,first);
  assert.deepEqual(view(stocked).orders,view(held).orders);
  assert.deepEqual(view(stocked).reconciliation,view(held).reconciliation);
  assert.equal(shelf(stocked,'TRAY').reserved,2);
  assert.equal(shelf(apply(stocked,next),'TRAY').reserved,4);
});

test('V9 requires replayed delivery projections, authentic postings and exact earlier history; V8 stays unchanged', () => {
  for(const state of [opened,partial,received,closed]){
    const packet=audit(state);
    assert.equal(packet.schema,'delayedbuy-merchant-audit/v9');
    assert.deepEqual(readMerchantBackup(JSON.stringify(packet)),state);
    assert.equal(recoveryPlan(original,state).mode,'extend');
  }
  for(const mutate of [
    p=>{p.deliveries[0].lines[0].accepted++;},p=>{p.deliveries[0].receipts[0].slip='X';},
    p=>{p.entries.at(-1).damaged++;},p=>{delete p.deliveries;},p=>{p.schema=prior.schema;}
  ]){
    const packet=audit(closed);mutate(packet);assert.throws(()=>readMerchantBackup(JSON.stringify(packet)));
  }
  assert.throws(()=>readMerchantBackup(JSON.stringify({...prior,deliveries:[]})));
});

test('each outstanding delivery reserves one slot; its last receipt or explicit short close can finish the journal', () => {
  const many={version:2,events:Array.from({length:997},(_,i)=>({type:'price',requestId:'p'+i,sku:'MUG',priceCents:2400}))};
  const filling=apply(many,open);
  const near=apply(filling,first);
  assert.equal(near.events.length,999);
  assert.throws(()=>apply(near,{...second,requestId:'not-final'}),/capacity/);
  const final=apply(near,{...short,expectedRevision:1});
  assert.equal(final.events.length,1000);
  const complete=apply(near,{...second,lines:[{sku:'TRAY',accepted:1,damaged:0},{sku:'MUG',accepted:2,damaged:0}]});
  assert.equal(delivery(complete).status,'received');
  assert.equal(readMerchantBackup(JSON.stringify(audit(complete))).events.length,1000);
});

test('a full V9 journal with maximum-width packing slips remains portable in the existing recovery bounds', () => {
  const state=merchantState();
  const skus=['ARC','TRAY','MUG'];
  for(let i=0;i<9;i++){
    const sku='X'.repeat(22)+String(i).padStart(2,'0');
    skus.push(sku);
    state.events.push({type:'list',requestId:'list-'+i,sku,name:'Expected merchandise',priceCents:1000});
  }
  state.events.push({...open,lines:skus.map(sku=>({sku,expected:1000}))});
  for(let i=0;i<989;i++){
    const suffix=String(i).padStart(3,'0');
    state.events.push({...first,requestId:'R'.repeat(77)+suffix,expectedRevision:i,slip:'S'.repeat(37)+suffix,
      lines:skus.map(sku=>({sku,accepted:0,damaged:1}))});
  }
  state.events.push({...short,expectedRevision:989});
  const exported=JSON.stringify(audit(state),null,2);
  const restored=readMerchantBackup(exported);
  assert.deepEqual(restored,state);
  assert.equal(restored.events.length,1000);
  assert.deepEqual(delivery(restored).lines.map(l=>l.remaining),skus.map(()=>11));
});
