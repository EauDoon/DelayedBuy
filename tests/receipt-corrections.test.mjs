import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {deliveryReceiptLines, merchantApply, merchantState, merchantView} from '../core/merchant.mjs';
import {buildMerchantAudit, merchantBackupByteLimit, readMerchantBackup, recoveryPlan} from '../core/recovery.mjs';

const fixture = readFileSync(new URL('./fixtures/merchant-audit-v2.8-closed-slip.json', import.meta.url), 'utf8');
const v9 = JSON.parse(fixture);
const original = readMerchantBackup(fixture);
const actor = 'merchant';
const source = v9.deliveries.find(d => d.reference === 'COUNTER 10');
const sourceSlip = source.receipts.find(r => r.slip === 'QC-10');
const audit = journal => buildMerchantAudit({...merchantView(journal), journal});
const delivery = (s, id = source.id) => merchantView(s).deliveries.find(d => d.id === id);
const shelf = (s, sku) => merchantView(s).catalog.find(item => item.sku === sku);
const seq = (s, sku) => merchantView(s).entries.findLast(p => p.sku === sku)?.seq ?? 0;

function correction(s, requestId, accepted, deliveryId = source.id, receiptId = sourceSlip.requestId) {
  const d = delivery(s, deliveryId);
  const expectedRevision = (d.corrections ?? []).filter(row => row.receiptId === receiptId).length;
  const lines = Object.entries(accepted).map(([sku, count]) => ({sku, accepted: count, expectedSeq: seq(s, sku)}));
  return {type:'correctDeliveryReceipt', requestId, actor, deliveryId, receiptId, expectedRevision, lines,
    reason:'Reinspected the accepted and damaged units'};
}

const first = correction(original, 'inspect', {TRAY:1, ARC:1});
const corrected = merchantApply(original, first);
const adjust = (s, sku, delta, requestId) => merchantApply(s, {type:'stock', requestId, sku, delta, reason:'Shelf count'});
const counts = d => d.lines.map(({sku, accepted, damaged, remaining}) => [sku, accepted, damaged, remaining]);

test('the actual V9 closed-short receipt keeps its original slip and customer history through opposite SKU corrections', () => {
  assert.equal(v9.schema,'delayedbuy-merchant-audit/v9');
  assert.deepEqual(audit(original),v9);
  const after = merchantView(corrected);
  const d = delivery(corrected);
  assert.equal(d.status,'closed-short');
  assert.equal(d.closedAt,source.closedAt);
  assert.equal(d.closeReason,'Final carton one mug short');
  assert.deepEqual(d.receipts,source.receipts);
  assert.deepEqual(counts(d),[['TRAY',1,2,0],['ARC',1,1,0],['MUG',1,0,1]]);
  assert.equal(d.revision,source.revision + 1);
  assert.deepEqual(after.orders,v9.orders);
  assert.deepEqual(after.reconciliation,{ok:true, fundedCents:9300, heldCents:0, paidCents:4500, refundedCents:4800, issues:[]});
  assert.deepEqual(after.entries.slice(0,-2),v9.entries);
  assert.deepEqual(after.catalog.map(p => [p.sku,p.onHand,p.available]),[['ARC',2,2],['TRAY',3,3],['MUG',7,0]]);
  const [record] = d.corrections;
  assert.equal(record.receiptId,sourceSlip.requestId);
  assert.equal(record.slip,sourceSlip.slip);
  assert.equal(record.reason,first.reason);
  assert.equal(record.at,after.now);
  assert.deepEqual(record.lines,[
    {sku:'TRAY',beforeAccepted:2,beforeDamaged:1,accepted:1,damaged:2,deltaOnHand:-1},
    {sku:'ARC',beforeAccepted:0,beforeDamaged:2,accepted:1,damaged:1,deltaOnHand:1},
  ]);
  for (const [i,posting] of after.entries.slice(-2).entries()) {
    assert.equal(posting.kind,'inbound correction');
    assert.equal(posting.receiptId,sourceSlip.requestId);
    assert.equal(posting.deliveryId,source.id);
    assert.equal(posting.requestId,first.requestId);
    assert.equal(posting.expectedSeq,first.lines[i].expectedSeq);
    assert.equal(posting.orderId,null);
    for (const [field,value] of Object.entries(record.lines[i])) assert.equal(posting[field],value);
    for (const key of ['fundedCents','paidCents','heldCents','refundedCents','deltaReserved']) assert.equal(posting[key],0);
  }
  assert.deepEqual(deliveryReceiptLines(d,sourceSlip.requestId),[
    {sku:'TRAY',originalAccepted:2,originalDamaged:1,accepted:1,damaged:2},
    {sku:'ARC',originalAccepted:0,originalDamaged:2,accepted:1,damaged:1},
    {sku:'MUG',originalAccepted:1,originalDamaged:0,accepted:1,damaged:0},
  ]);
});

test('the next correction starts from effective counts, and an exact retry stays inert after another correction and restart', () => {
  const revision = correction(corrected,'audit-two',{TRAY:3});
  const twice = merchantApply(corrected,revision);
  const resumed = readMerchantBackup(JSON.stringify(audit(twice)));
  assert.deepEqual(merchantView(resumed),merchantView(twice));
  assert.equal(merchantApply(resumed,first),resumed);
  assert.equal(merchantApply(resumed,{...first,lines:first.lines.map(l => ({expectedSeq:l.expectedSeq,accepted:l.accepted,sku:l.sku}))}),resumed);
  assert.equal(merchantApply(resumed,revision),resumed);
  assert.throws(() => merchantApply(resumed,{...first,reason:'Different details'}),/different details/);
  const d = delivery(resumed);
  assert.deepEqual(d.receipts,source.receipts);
  assert.deepEqual(d.corrections[0],delivery(corrected).corrections[0]);
  assert.deepEqual(d.corrections[1].lines,[
    {sku:'TRAY',beforeAccepted:1,beforeDamaged:2,accepted:3,damaged:0,deltaOnHand:2},
  ]);
  assert.equal(shelf(resumed,'TRAY').onHand,5);
  assert.equal(merchantView(resumed).reconciliation.ok,true);
});

test('merchant role, original row identities, slip totals, revision shape and bounded whole counts are checked before posting', () => {
  const badLine = fields => ({...first,lines:[first.lines[0],{...first.lines[1],...fields}]});
  for (const invalid of [
    {...first,actor:'A'}, {...first,actor:'B'}, {...first,reason:' '}, {...first,reason:'X'.repeat(81)},
    {...first,deliveryId:'elsewhere'}, {...first,receiptId:sourceSlip.slip}, {...first,expectedRevision:'0'},
    {...first,lines:[]}, {...first,lines:Array(13).fill(first.lines[0])}, {...first,lines:[first.lines[0],first.lines[0]]},
    {...first,priceCents:1000}, badLine({sku:'UNKNOWN'}), badLine({damaged:1}),
    badLine({accepted:0}), badLine({accepted:3}), badLine({accepted:0.5}), badLine({accepted:-1}), badLine({accepted:'1'}),
    badLine({expectedSeq:-1}), badLine({expectedSeq:0.75}), badLine({expectedSeq:null}), badLine({expectedSeq:0}),
  ]) assert.throws(() => merchantApply(original,invalid));
  assert.deepEqual(audit(original),v9);
  assert.doesNotThrow(() => merchantApply(original,correction(original,'all-damaged',{TRAY:0})));
  assert.doesNotThrow(() => merchantApply(original,correction(original,'all-accepted',{TRAY:3})));
});

test('receipt revisions protect different rows of the same slip; SKU revisions detect stock returning to its old value', () => {
  const peer = correction(original,'peer',{MUG:0});
  assert.throws(() => merchantApply(corrected,peer),/slip was corrected/);
  const cameBack = adjust(adjust(original,'TRAY',1,'plus'),'TRAY',-1,'minus');
  assert.deepEqual(shelf(cameBack,'TRAY'),shelf(original,'TRAY'));
  assert.throws(() => merchantApply(cameBack,first),/Stock changed/);
  assert.doesNotThrow(() => merchantApply(cameBack,correction(cameBack,'fresh',{TRAY:1,ARC:1})));
  // An unrelated inventory entry may advance the global posting sequence.
  const unrelated = adjust(original,'MUG',1,'mug-delivery');
  assert.doesNotThrow(() => merchantApply(unrelated,first));
  const reverse = merchantApply(corrected,correction(corrected,'reverse',{TRAY:2,ARC:0}));
  assert.deepEqual(counts(delivery(reverse)),counts(source));
  assert.throws(() => merchantApply(reverse,{...peer,lines:[{sku:'MUG',accepted:0,expectedSeq:seq(reverse,'MUG')}]}),/slip was corrected/);
});

test('same-label slips on different deliveries stay distinct, including open and fully received delivery corrections', () => {
  const newDelivery = (s,id,n) => merchantApply(s,{type:'openDelivery',requestId:id,actor,reference:id,
    lines:[{sku:'TRAY',expected:n}]});
  const receive = (s,id,receipt,slip,accepted) => merchantApply(s,{type:'receiveDelivery',requestId:receipt,actor,
    deliveryId:id,expectedRevision:delivery(s,id).revision,slip,lines:[{sku:'TRAY',accepted,damaged:1}]});
  const a = receive(newDelivery(merchantState(),'delivery-a',4),'delivery-a','slip-a','SHARED',1);
  const both = receive(newDelivery(a,'delivery-b',2),'delivery-b','slip-b',' shared ',1);
  assert.deepEqual(merchantView(both).deliveries.map(d=>[d.status,d.receipts[0].slip]),[['open','SHARED'],['received','SHARED']]);
  const fixA = correction(both,'correct-a',{TRAY:0},'delivery-a','slip-a');
  assert.throws(() => merchantApply(both,{...fixA,receiptId:'slip-b'}),/on this delivery/);
  const next = merchantApply(both,fixA);
  assert.deepEqual(delivery(next,'delivery-b'),delivery(both,'delivery-b'));
  assert.deepEqual(counts(delivery(next,'delivery-a')),[['TRAY',0,2,2]]);
  assert.equal(delivery(next,'delivery-a').status,'open');
  const fixB = correction(next,'correct-b',{TRAY:2},'delivery-b','slip-b');
  const updated = merchantApply(next,fixB);
  assert.deepEqual(counts(delivery(updated,'delivery-b')),[['TRAY',2,0,0]]);
  assert.equal(delivery(updated,'delivery-b').status,'received');
  assert.deepEqual(delivery(updated,'delivery-a'),delivery(next,'delivery-a'));
  const completed = receive(updated,'delivery-a','final-slip','SECOND',1);
  assert.equal(delivery(completed,'delivery-a').status,'received');
  assert.deepEqual(counts(delivery(completed,'delivery-a')),[['TRAY',1,3,0]]);
});

test('reserved and subsequently sold stock prevent a correction from crediting only the other SKU', () => {
  const reservation = {type:'checkout',requestId:'two-lamps',shopper:'B',lines:[{sku:'ARC',quantity:2,priceCents:18000}],
    quotedAt:merchantView(corrected).now,coolingHours:1};
  const held = merchantApply(corrected,reservation);
  const another = s => correction(s,'remove-lamp',{TRAY:2,ARC:0});
  const fresh = another(held);
  const before = audit(held);
  assert.equal(shelf(held,'ARC').available,0);
  assert.throws(() => merchantApply(held,fresh),/reserved stock/);
  assert.deepEqual(audit(held),before);
  const mature = merchantApply(held,{type:'advance',requestId:'hour',hours:1});
  const sold = merchantApply(mature,{type:'complete',requestId:'sold',orderId:'two-lamps',actor:'B'});
  assert.equal(shelf(sold,'ARC').onHand,0);
  assert.throws(() => merchantApply(sold,another(sold)),/unavailable/);
  assert.deepEqual(delivery(sold),delivery(held));
  assert.equal(shelf(sold,'TRAY').onHand,3);
});

test('positive correction respects the SKU shelf ceiling and negative correction can reach zero', () => {
  const full = merchantApply(original,{type:'stocktake',requestId:'full',reason:'Shelf census',
    lines:[{sku:'ARC',counted:100000,expectedSeq:seq(original,'ARC')}]});
  const before = audit(full);
  assert.throws(() => merchantApply(full,correction(full,'overflow',{TRAY:1,ARC:1})),/stock limit/);
  assert.deepEqual(audit(full),before);
  const low = adjust(original,'TRAY',-2,'two-moved');
  const zero = merchantApply(low,correction(low,'none-sellable',{TRAY:0}));
  assert.equal(shelf(zero,'TRAY').onHand,0);
  assert.equal(merchantView(zero).reconciliation.ok,true);
});

test('V10 replay rejects altered classifications, links, contemporaneous stock and audit versions', () => {
  const packet = audit(corrected);
  assert.equal(packet.schema,'delayedbuy-merchant-audit/v10');
  assert.deepEqual(readMerchantBackup(JSON.stringify(packet)),corrected);
  assert.deepEqual(recoveryPlan(original,corrected),{existing:original.events.length,incoming:corrected.events.length,missing:1,mode:'extend'});
  for (const tamper of [
    a=>{a.schema=v9.schema;}, a=>{delete a.deliveries;}, a=>{a.entries.at(-1).accepted++;},
    a=>{a.entries.at(-1).expectedSeq++;}, a=>{a.entries.at(-1).receiptId='different';},
    a=>{a.deliveries[0].receipts[0].lines[0].accepted++;}, a=>{a.deliveries[0].lines[0].remaining++;},
    a=>{a.deliveries[0].corrections[0].lines[0].beforeDamaged++;}, a=>{a.deliveries[0].corrections[0].reason='Forged';},
    a=>{a.deliveries[0].corrections[0].receiptId='other';}, a=>{a.journal.events.at(-1).lines[1].expectedSeq=0;},
    a=>{a.reconciliation.paidCents++;}, a=>{a.catalog[0].onHand++;},
  ]) {
    const modified = structuredClone(packet);
    tamper(modified);
    assert.throws(() => readMerchantBackup(JSON.stringify(modified)));
  }
  assert.throws(() => readMerchantBackup(JSON.stringify({...v9,schema:packet.schema})));
  assert.deepEqual(audit(readMerchantBackup(fixture)),v9);
});

test('closing the last open delivery can still use its reserved slot when a correction would exceed journal capacity', () => {
  const s = merchantState();
  const opened = merchantApply(s,{type:'openDelivery',requestId:'open',actor,reference:'CURRENT',lines:[{sku:'MUG',expected:2}]});
  const received = merchantApply(opened,{type:'receiveDelivery',requestId:'partial',actor,deliveryId:'open',expectedRevision:0,
    slip:'CURRENT-01',lines:[{sku:'MUG',accepted:0,damaged:1}]});
  const state = {version:2,events:[...received.events,...Array.from({length:997},(_,i)=>({
    type:'price',requestId:'p'+i,sku:'TRAY',priceCents:4500}))]};
  const proposed = correction(state,'late',{MUG:1},'open','partial');
  assert.throws(() => merchantApply(state,proposed),/capacity/);
  const finished = merchantApply(state,{type:'closeDelivery',requestId:'close',actor,deliveryId:'open',expectedRevision:1,reason:'Short'});
  assert.equal(finished.events.length,1000);
  assert.deepEqual(delivery(finished,'open').lines,[{sku:'MUG',expected:2,accepted:0,damaged:1,remaining:1}]);
});

test('a full journal of maximum-width correction batches exports and restores inside the existing byte budget', t => {
  const journal = merchantState();
  const skus = Array.from({length:12},(_,i)=>('COUNTED'+i).padEnd(24,'Z'));
  const longId = id => id.padEnd(80,'X');
  const reason = '\uD800'.repeat(80);
  const deliveryId = longId('delivery');
  const receiptId = longId('receipt');
  for (const sku of skus) journal.events.push({type:'list',requestId:longId(sku),sku,name:reason,priceCents:10000000});
  journal.events.push({type:'openDelivery',requestId:deliveryId,actor,reference:'D'.repeat(40),lines:skus.map(sku=>({sku,expected:1000}))});
  journal.events.push({type:'receiveDelivery',requestId:receiptId,actor,deliveryId,expectedRevision:0,slip:'P'.repeat(40),
    lines:skus.map(sku=>({sku,accepted:0,damaged:1000}))});
  let revision = 0;
  const lastSequence = new Map(skus.map((sku,i)=>[sku,4+i]));
  let seqNumber = 3 + skus.length;
  while (journal.events.length < 1000) {
    const accepted = revision % 2 === 0 ? 1000 : 0;
    const lines = skus.map(sku => {
      const expectedSeq = lastSequence.get(sku);
      lastSequence.set(sku,++seqNumber);
      return {sku,accepted,expectedSeq};
    });
    journal.events.push({type:'correctDeliveryReceipt',requestId:longId('C'+revision),actor,deliveryId,receiptId,
      expectedRevision:revision,lines,reason});
    revision++;
  }
  const packet = audit(journal);
  const text = JSON.stringify(packet,null,2) + '\n';
  const bytes = Buffer.byteLength(text);
  assert.equal(packet.deliveries[0].corrections.length,986);
  assert.equal(packet.entries.length,11847);
  assert.equal(packet.schema,'delayedbuy-merchant-audit/v10');
  assert.equal(packet.reconciliation.ok,true);
  assert.ok(bytes < merchantBackupByteLimit());
  assert.deepEqual(readMerchantBackup(text),journal);
  t.diagnostic(bytes+' bytes, '+revision+' batches, '+packet.entries.length+' postings');
});
