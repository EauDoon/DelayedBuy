import test from 'node:test';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {merchantState, merchantApply, merchantView, partialSettlementReview} from '../core/merchant.mjs';
import {merchantBackupByteLimit, buildMerchantAudit, readMerchantBackup, recoveryPlan} from '../core/recovery.mjs';

const empty = merchantState();
const start = merchantView(empty).now;
const first = merchantApply(empty, {type:'stock', requestId:'delivery', sku:'ARC', delta:3, reason:'Restock'});
const buy = {type:'checkout', requestId:'basket', shopper:'A', lines:[{sku:'ARC',quantity:2,priceCents:18000}],
  quotedAt:start,coolingHours:1};
const second = merchantApply(first, buy);
const tick = merchantApply(second, {type:'advance',requestId:'day',hours:24});
const closed = merchantApply(tick, {type:'complete',orderId:'basket',actor:'A',requestId:'sold'});

// The original exporter shipped in 4f5479a.
function previousExport(state) {
  return {schema:'delayedbuy-merchant-audit/v2', currency:'SGD', moneyUnit:'cents', ...merchantView(state), journal:state};
}
function reorder(value) {
  if (Array.isArray(value)) return value.map(reorder);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).reverse().map(([k,v]) => [k, reorder(v)]));
  return value;
}

test('reads original V2 audit, including price terms, merchant funds and receipt, with reordered properties', () => {
  const old = previousExport(closed);
  const restored = readMerchantBackup(JSON.stringify(reorder(old)));
  assert.deepEqual(restored, closed);
  assert.deepEqual(buildMerchantAudit({...merchantView(restored),journal:restored}), old);
  assert.deepEqual(merchantView(restored).reconciliation, {
    ok:true, fundedCents:36000, heldCents:0, paidCents:36000, refundedCents:0, issues:[]});
});

test('rejects altered metadata, catalog, receipts, postings, reconciliation, clock and journal', () => {
  const changes = [
    a => { a.currency = 'USD'; }, a => { a.moneyUnit = 'dollars'; }, a => { a.schema = 'new-schema'; },
    a => { delete a.orders; }, a => { a.extra = true; }, a => { a.catalog[0].available++; },
    a => { a.orders[0].lines[0].priceCents++; }, a => { a.entries.pop(); },
    a => { a.entries.reverse(); }, a => { a.reconciliation.paidCents--; }, a => { a.now++; },
    a => { a.entries[1].memo = ''; }, a => { a.journal.events.at(-1).actor = 'B'; },
    a => { a.journal.events[0].delta = 4; }, a => { a.journal.events.push(a.journal.events[0]); },
  ];
  for (const change of changes) {
    const altered = structuredClone(previousExport(closed));
    change(altered);
    assert.throws(() => readMerchantBackup(JSON.stringify(altered)));
  }
});

test('only an exact prefix may be extended; planning is read-only and a repeated import is a no-op', () => {
  const unchanged = structuredClone(first);
  assert.deepEqual(recoveryPlan(empty, empty), {existing:0,incoming:0,missing:0,mode:'identical'});
  assert.deepEqual(recoveryPlan(empty, closed), {existing:0,incoming:4,missing:4,mode:'new'});
  assert.deepEqual(recoveryPlan(reorder(first), closed), {existing:1,incoming:4,missing:3,mode:'extend'});
  assert.deepEqual(unchanged, first);
  const restored = {version:2, events:[...first.events, ...closed.events.slice(1)]};
  assert.deepEqual(recoveryPlan(restored, reorder(closed)), {existing:4,incoming:4,missing:0,mode:'identical'});
  assert.deepEqual(merchantView(restored), merchantView(closed));
  assert.throws(() => recoveryPlan(closed, second), /ahead/);
  const fork = merchantApply(empty, {...buy,lines:[{sku:'ARC',quantity:1,priceCents:18000}]});
  assert.throws(() => recoveryPlan(fork, closed), /diverge at command 1/);
  assert.throws(() => recoveryPlan({version:2,events:[null]}, closed));
});

test('rejects duplicate or escaped duplicate keys, missing syntax and deeply nested or oversized input', () => {
  const text = JSON.stringify(previousExport(first));
  assert.throws(() => readMerchantBackup(text.replace('"currency":"SGD"', '"currency":"USD","curr\\u0065ncy":"SGD"')), /Duplicate/);
  assert.throws(() => readMerchantBackup(text.replace('"delta":3','"delta":9,"delta":3')), /Duplicate/);
  for (const raw of ['null','[]','', '{"', '[}', '{"data":' + '['.repeat(100_000) + '1' + ']'.repeat(100_000) + '}'])
    assert.throws(() => readMerchantBackup(raw));
  assert.throws(() => readMerchantBackup('[' + '0,'.repeat(600_001) + '0]'), /too many/);
  const limit = merchantBackupByteLimit();
  assert.throws(() => readMerchantBackup(' '.repeat(limit + 1)), /32 MiB/);
  assert.throws(() => readMerchantBackup('猫'.repeat(Math.floor(limit / 3) + 1)), /32 MiB/);
});

test('strings containing literal braces, brackets, quotes and escaped backslashes survive validation', () => {
  const added = merchantApply(empty, {type:'list', requestId:'id', sku:'PAP', name:'paper "fold" {[]}: \u00a5\\',priceCents:12});
  assert.deepEqual(readMerchantBackup(JSON.stringify(previousExport(added))), added);
});

test('restores a full 1,000-command V2 export with 12-line receipts and maximum-length escaped names', t => {
  const events = [];
  const lines = [];
  const id = label => label.padEnd(80, '_');
  const name = '\uD800'.repeat(80); // JSON.stringify escapes each unpaired surrogate to six bytes.
  for (let i = 0; i < 12; i++) {
    const sku = ('ITEM' + i).padEnd(24, 'X');
    const priceCents = 10_000_000;
    events.push({type:'list',requestId:id('list'+i),sku,name,priceCents});
    events.push({type:'stock',requestId:id('receive'+i),sku,delta:1000,reason:name});
    lines.push({sku,quantity:1,priceCents});
  }
  let now = start;
  while (1000 - events.length >= 2) {
    const count = Math.min(100, Math.floor((1000 - events.length) / 2));
    for (let i = 0; i < count; i++)
      events.push({...buy,requestId:id('basket'+events.length),quotedAt:now,lines});
    events.push({type:'advance',requestId:id('tick'+events.length),hours:48});
    now += 48 * 3_600_000;
  }
  if (events.length < 1000) events.push({type:'advance',requestId:'last',hours:1});
  const state = {version:2,events};
  const old = previousExport(state);
  const text = JSON.stringify(old, null, 2) + '\n';
  const size = Buffer.byteLength(text);
  assert.equal(events.length, 1000);
  assert.ok(size > 16 * 1024 * 1024 && size < merchantBackupByteLimit());
  assert.deepEqual(readMerchantBackup(text), state);
  t.diagnostic(size + ' bytes, ' + old.orders.length + ' receipts, ' + old.entries.length + ' postings');
});

test('a genuine 2.1 standalone download keeps its V2 projections and return-bearing audits use V3', () => {
  // Captured through Download audit JSON on public main 30e1162, before the return feature.
  const file = readFileSync(new URL('./fixtures/merchant-audit-v2.1.json', import.meta.url), 'utf8');
  const old = JSON.parse(file);
  const recovered = readMerchantBackup(file);
  const oldView = merchantView(recovered);
  assert.deepEqual(buildMerchantAudit({...oldView, journal: recovered}), old);
  const receipt = oldView.orders[0];
  const returned = merchantApply(recovered, {type:'return',requestId:'first-return',orderId:receipt.id,actor:'merchant',
    sku:'MUG',quantity:1,expectedReturned:0,disposition:'write-off',reason:'Cracked handle'});
  const next = buildMerchantAudit({...merchantView(returned), journal:returned});
  assert.equal(next.schema, 'delayedbuy-merchant-audit/v3');
  assert.equal(next.reconciliation.refundedCents, 2400);
  assert.equal(next.reconciliation.paidCents, 9300);
  assert.deepEqual(readMerchantBackup(JSON.stringify(next)), returned);
  assert.throws(() => readMerchantBackup(JSON.stringify({...next, schema:old.schema})), /schema/i);
  assert.throws(() => readMerchantBackup(JSON.stringify({...old, schema:next.schema})), /schema/i);
  next.orders[0].returnedCents++;
  assert.throws(() => readMerchantBackup(JSON.stringify(next)), /orders/);
});

test('a genuine V3 shop with returns and a hold acquires V4 physical count evidence', () => {
  const file = readFileSync(new URL('./fixtures/merchant-audit-v2.2-stocktake.json', import.meta.url), 'utf8');
  const previous = JSON.parse(file);
  const journal = readMerchantBackup(file);
  const before = merchantView(journal);
  assert.deepEqual(buildMerchantAudit({...before,journal}), previous);
  const lines = [['MUG',3],['TRAY',3]].map(([sku,counted]) => ({
    sku, counted, expectedSeq: before.entries.findLast(entry => entry.sku === sku).seq,
  }));
  const next = merchantApply(journal, {type:'stocktake', requestId:'count-1', reason:'Shelf A', lines});
  const audit = buildMerchantAudit({...merchantView(next), journal:next});
  assert.equal(audit.schema, 'delayedbuy-merchant-audit/v4');
  assert.deepEqual(audit.orders, previous.orders);
  assert.deepEqual(audit.reconciliation, previous.reconciliation);
  assert.deepEqual(readMerchantBackup(JSON.stringify(audit)), next);
  for (const schema of ['delayedbuy-merchant-audit/v2', previous.schema])
    assert.throws(() => readMerchantBackup(JSON.stringify({...audit,schema})), /schema/i);
  const altered = structuredClone(audit);
  altered.entries.at(-1).counted++;
  assert.throws(() => readMerchantBackup(JSON.stringify(altered)), /entries/);
  assert.throws(() => readMerchantBackup(JSON.stringify({...previous,schema:audit.schema})), /schema/i);
});

test('a genuine V4 physical count can acquire a portable shortage and retain the original order and money records', () => {
  const text = readFileSync(new URL('./fixtures/merchant-audit-v2.3-shortage.json', import.meta.url), 'utf8');
  const original = JSON.parse(text);
  const journal = readMerchantBackup(text);
  assert.deepEqual(buildMerchantAudit({...merchantView(journal),journal}), original);
  const open = merchantApply(journal, {type:'shortage',requestId:'missing-mugs',sku:'MUG',counted:1,
    expectedSeq:original.entries.findLast(row => row.sku === 'MUG').seq, reason:'One physical unit for two holds'});
  const audit = buildMerchantAudit({...merchantView(open),journal:open});
  assert.equal(audit.schema,'delayedbuy-merchant-audit/v5');
  assert.deepEqual(audit.orders,original.orders);
  assert.deepEqual(audit.reconciliation,original.reconciliation);
  assert.deepEqual(readMerchantBackup(JSON.stringify(audit)),open);
  assert.throws(() => readMerchantBackup(JSON.stringify({...audit,schema:original.schema})), /schema/i);
  const changed = structuredClone(audit);
  delete changed.catalog.find(row => row.sku === 'MUG').shortageCaseId;
  assert.throws(() => readMerchantBackup(JSON.stringify(changed)), /catalog/);
  const closed = merchantApply(open,{type:'resolveShortage',requestId:'found',caseId:'missing-mugs',sku:'MUG',counted:3,
    expectedSeq:audit.entries.at(-1).seq, reason:'Recounted all physically present units'});
  const closedAudit = buildMerchantAudit({...merchantView(closed),journal:closed});
  assert.equal(closedAudit.schema,audit.schema);
  assert.deepEqual(readMerchantBackup(JSON.stringify(closedAudit)),closed);
  const alteredLedger = structuredClone(closedAudit);
  alteredLedger.entries.at(-1).caseId = 'unknown';
  assert.throws(() => readMerchantBackup(JSON.stringify(alteredLedger)), /entries/);
});

test('an original mixed V5 receipt upgrades to a replay-checked V6 only upon shopper confirmation', () => {
  const file = readFileSync(new URL('./fixtures/merchant-audit-v2.4-mixed-ready.json',import.meta.url),'utf8');
  const previous = JSON.parse(file);
  const journal = readMerchantBackup(file);
  const view = merchantView(journal);
  assert.deepEqual(buildMerchantAudit({...view,journal}),previous);
  const {id,shopper} = view.orders[0];
  const terms = partialSettlementReview(view,id,shopper);
  const next = merchantApply(journal,{type:'settlePartial',requestId:'consent',orderId:id,actor:shopper,...terms});
  const audit = buildMerchantAudit({...merchantView(next),journal:next});
  assert.equal(audit.schema,'delayedbuy-merchant-audit/v6');
  assert.deepEqual(audit.reconciliation,{ok:true,fundedCents:9300,heldCents:0,paidCents:4500,refundedCents:4800,issues:[]});
  assert.deepEqual(readMerchantBackup(JSON.stringify(audit)),next);
  assert.throws(() => readMerchantBackup(JSON.stringify({...audit,schema:previous.schema})),/schema/i);
  assert.throws(() => readMerchantBackup(JSON.stringify({...previous,schema:audit.schema})),/schema/i);
  const changed = structuredClone(audit);
  changed.orders[0].lines.find(l=>l.sku==='MUG').fulfilledQuantity = 1;
  assert.throws(() => readMerchantBackup(JSON.stringify(changed)),/orders/);
  const afterReturn = merchantApply(next,{type:'return',requestId:'tray-return',orderId:id,actor:'merchant',
    sku:'TRAY',quantity:1,expectedReturned:0,disposition:'restock',reason:'Sealed tray'});
  const returned = buildMerchantAudit({...merchantView(afterReturn),journal:afterReturn});
  assert.equal(returned.schema,audit.schema);
  assert.deepEqual(returned.reconciliation,{ok:true,fundedCents:9300,heldCents:0,paidCents:0,refundedCents:9300,issues:[]});
  assert.deepEqual(readMerchantBackup(JSON.stringify(returned)),afterReturn);
});

test('genuine V6 settles unchanged; V7 restores pending and decided return entitlements at locked prices', () => {
  const originalText = readFileSync(new URL('./fixtures/merchant-audit-v2.5-settled.json',import.meta.url),'utf8');
  const original = JSON.parse(originalText);
  const prior = readMerchantBackup(originalText);
  const exportState = journal => buildMerchantAudit({...merchantView(journal),journal});
  assert.deepEqual(exportState(prior),original);
  const order = original.orders[0];
  const request = {type:'requestReturn',requestId:'customer-tray',orderId:order.id,actor:order.shopper,
    sku:'TRAY',quantity:1,expectedAvailable:1,reason:'Handle cracked'};
  const decision = {type:'decideReturn',requestId:'inspected',actor:'merchant',claimId:request.requestId,
    decision:'accept',disposition:'write-off',reason:'Received with a cracked handle'};
  const pending = merchantApply(prior,request);
  const pendingAudit = exportState(pending);
  assert.equal(pendingAudit.schema,'delayedbuy-merchant-audit/v7');
  assert.deepEqual(pendingAudit.catalog,original.catalog);
  assert.deepEqual(pendingAudit.reconciliation,original.reconciliation);
  assert.deepEqual(readMerchantBackup(JSON.stringify(reorder(pendingAudit))),pending);
  assert.throws(() => readMerchantBackup(JSON.stringify({...pendingAudit,schema:original.schema})),/schema/i);
  const tampered = structuredClone(pendingAudit);
  tampered.orders[0].returnRequests[0].quantity = 2;
  assert.throws(() => readMerchantBackup(JSON.stringify(tampered)),/orders/);
  const approved = merchantApply(readMerchantBackup(JSON.stringify(pendingAudit)),decision);
  const final = exportState(approved);
  assert.equal(final.schema,pendingAudit.schema);
  assert.deepEqual(final.reconciliation,{ok:true,fundedCents:9300,heldCents:0,paidCents:0,refundedCents:9300,issues:[]});
  assert.deepEqual(readMerchantBackup(JSON.stringify(final)),approved);
  assert.deepEqual(recoveryPlan(pending,approved),{existing:pending.events.length,incoming:approved.events.length,missing:1,mode:'extend'});
  const wrongLink = structuredClone(final);
  wrongLink.orders[0].returns[0].claimId = 'other';
  assert.throws(() => readMerchantBackup(JSON.stringify(wrongLink)),/orders/);
});

test('an actual pending V7 refund keeps its remedy; V8 exchange receipts recover without a second sale or refund', () => {
  const oldText = readFileSync(new URL('./fixtures/merchant-audit-v2.6-pending.json',import.meta.url),'utf8');
  const old = JSON.parse(oldText);
  const oldState = readMerchantBackup(oldText);
  const exportShop = journal => buildMerchantAudit({...merchantView(journal),journal});
  assert.deepEqual(exportShop(oldState),old);
  const order = old.orders[0];
  const refundId = order.returnRequests[0].id;
  const decide = {type:'decideExchange',requestId:'replacement',claimId:refundId,actor:'merchant',decision:'accept',
    expectedSeq:old.entries.findLast(p => p.sku === 'TRAY').seq,reason:'Tray received at counter'};
  assert.throws(() => merchantApply(oldState,decide));
  const declined = merchantApply(oldState,{type:'decideReturn',claimId:refundId,requestId:'refund-declined',actor:'merchant',
    decision:'reject',disposition:null,reason:'Shopper will request the same item'});
  assert.equal(exportShop(declined).schema,old.schema);
  const request = {type:'requestExchange',requestId:'replacement-asked',orderId:order.id,actor:'A',sku:'TRAY',quantity:1,
    expectedAvailable:1,reason:'Defective handle'};
  const pending = merchantApply(declined,request);
  const pendingAudit = exportShop(pending);
  assert.equal(pendingAudit.schema,'delayedbuy-merchant-audit/v8');
  assert.deepEqual(pendingAudit.catalog,old.catalog);
  assert.deepEqual(pendingAudit.reconciliation,old.reconciliation);
  assert.deepEqual(readMerchantBackup(JSON.stringify(reorder(pendingAudit))),pending);
  assert.throws(() => readMerchantBackup(JSON.stringify({...pendingAudit,schema:old.schema})),/schema/i);
  const forgedPending = structuredClone(pendingAudit);
  forgedPending.orders[0].returnRequests.at(-1).remedy = 'refund';
  assert.throws(() => readMerchantBackup(JSON.stringify(forgedPending)),/orders/);
  const done = merchantApply(pending,{...decide,claimId:request.requestId});
  const issued = exportShop(done);
  assert.deepEqual(issued.reconciliation,old.reconciliation);
  assert.equal(issued.catalog.find(p => p.sku==='TRAY').onHand,2);
  assert.deepEqual(readMerchantBackup(JSON.stringify(issued)),done);
  assert.equal(recoveryPlan(pending,done).mode,'extend');
  const altered = structuredClone(issued);
  altered.entries.find(p => p.kind === 'replacement issued').deltaOnHand = 0;
  assert.throws(() => readMerchantBackup(JSON.stringify(altered)),/entries/);
  const swapped = structuredClone(issued);
  swapped.orders[0].exchanges[0].claimId = refundId;
  assert.throws(() => readMerchantBackup(JSON.stringify(swapped)),/orders/);
  const refund = merchantApply(done,{type:'return',requestId:'later-refund',actor:'merchant',orderId:order.id,sku:'TRAY',
    quantity:1,expectedReturned:0,disposition:'restock',reason:'Replacement sealed'});
  assert.deepEqual(readMerchantBackup(JSON.stringify(exportShop(refund))),refund);
  assert.equal(exportShop(refund).reconciliation.refundedCents,9300);
});
