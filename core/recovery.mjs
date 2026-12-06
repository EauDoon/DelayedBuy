import { parseAuditJson, sameValue } from './audit-json.mjs';
import { merchantView } from './merchant.mjs';

// V2 permits 1,000 commands, 12 lines per checkout, 80-character IDs/names
// and 24-character SKUs. Each checkout produces at most 26 postings over its
// lifetime (under 600 bytes each in the V2 pretty printer) and at most 12
// receipt/quote line pairs (under 900 bytes per pair even for escaped names).
// The remaining command, receipt, catalog and balance fields fit in the margin.
const BYTE_LIMIT = 32 * 1024 * 1024;
const LEGACY_SCHEMA = 'delayedbuy-merchant-audit/v2';
const RETURNS_SCHEMA = 'delayedbuy-merchant-audit/v3';
const STOCKTAKE_SCHEMA = 'delayedbuy-merchant-audit/v4';
const SHORTAGE_SCHEMA = 'delayedbuy-merchant-audit/v5';
const PARTIAL_SETTLEMENT_SCHEMA = 'delayedbuy-merchant-audit/v6';
const RETURN_REQUEST_SCHEMA = 'delayedbuy-merchant-audit/v7';
const EXCHANGE_SCHEMA = 'delayedbuy-merchant-audit/v8';
const RECEIVING_SCHEMA = 'delayedbuy-merchant-audit/v9';
const CORRECTION_SCHEMA = 'delayedbuy-merchant-audit/v10';

// A return adds quantity, disposition and net-refund projections that V2
// readers cannot validate. Keep the V2 wire format for older event histories.
function auditSchema(journal) {
  if (journal.events.some(event => event.type === 'correctDeliveryReceipt')) return CORRECTION_SCHEMA;
  if (journal.events.some(event => event.type === 'openDelivery')) return RECEIVING_SCHEMA;
  if (journal.events.some(event => event.type === 'requestExchange')) return EXCHANGE_SCHEMA;
  if (journal.events.some(event => event.type === 'requestReturn')) return RETURN_REQUEST_SCHEMA;
  if (journal.events.some(event => event.type === 'settlePartial')) return PARTIAL_SETTLEMENT_SCHEMA;
  if (journal.events.some(event => event.type === 'shortage')) return SHORTAGE_SCHEMA;
  if (journal.events.some(event => event.type === 'stocktake')) return STOCKTAKE_SCHEMA;
  return journal.events.some(event => event.type === 'return') ? RETURNS_SCHEMA : LEGACY_SCHEMA;
}
const PROJECTIONS = ['now', 'catalog', 'orders', 'entries', 'reconciliation'];
const RECEIVING_PROJECTIONS = [...PROJECTIONS, 'deliveries'];

export function merchantBackupByteLimit() { return BYTE_LIMIT; }

export function buildMerchantAudit(view) {
  const {now, catalog, orders, entries, reconciliation, deliveries, journal} = view;
  return {schema: auditSchema(journal), currency: 'SGD', moneyUnit: 'cents', now, catalog, orders, entries, reconciliation,
    ...(deliveries ? {deliveries} : {}), journal};
}

export function readMerchantBackup(rawText) {
  // Three UTF-8 bytes per UTF-16 code unit bounds all strings, including
  // surrogate pairs. Avoid encoding smaller files just to measure their size.
  if (typeof rawText !== 'string' || rawText.length > BYTE_LIMIT ||
    (rawText.length * 3 > BYTE_LIMIT && new TextEncoder().encode(rawText).length > BYTE_LIMIT))
    throw new Error('Choose an audit JSON file of at most 32 MiB.');
  const packet = parseAuditJson(rawText);
  const projections = [RECEIVING_SCHEMA, CORRECTION_SCHEMA].includes(packet?.schema) ? RECEIVING_PROJECTIONS : PROJECTIONS;
  const headerFields = ['schema', 'currency', 'moneyUnit', ...projections, 'journal'];
  if (!packet || typeof packet !== 'object' || Array.isArray(packet) ||
    Object.keys(packet).length !== headerFields.length || !headerFields.every(k => Object.hasOwn(packet, k)) ||
    ![LEGACY_SCHEMA, RETURNS_SCHEMA, STOCKTAKE_SCHEMA, SHORTAGE_SCHEMA, PARTIAL_SETTLEMENT_SCHEMA, RETURN_REQUEST_SCHEMA, EXCHANGE_SCHEMA, RECEIVING_SCHEMA, CORRECTION_SCHEMA].includes(packet.schema) || packet.currency !== 'SGD' || packet.moneyUnit !== 'cents')
    throw new Error('Expected a complete DelayedBuy merchant audit in SGD cents.');
  const expected = merchantView(packet.journal);
  if (packet.schema !== auditSchema(packet.journal)) throw new Error('Audit schema does not match its command history.');
  if (!expected.reconciliation.ok) throw new Error('The replayed journal did not reconcile.');
  for (const k of projections) {
    if (!sameValue(packet[k], expected[k])) throw new Error('Audit ' + k + ' differs from the replayed journal.');
  }
  return packet.journal;
}

export function recoveryPlan(targetState, backupState) {
  merchantView(targetState);
  merchantView(backupState);
  const existing = targetState.events.length;
  const incoming = backupState.events.length;
  if (existing > incoming) throw new Error('The current journal is ahead of this backup. Recovery would discard commands.');
  for (let i = 0; i < existing; i++) {
    if (!sameValue(targetState.events[i], backupState.events[i]))
      throw new Error('The journals diverge at command ' + (i + 1) + '. Recovery would replace existing history.');
  }
  const missing = incoming - existing;
  const mode = missing === 0 ? 'identical' : existing === 0 ? 'new' : 'extend';
  return {existing, incoming, missing, mode};
}
