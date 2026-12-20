// Persist only accepted commands. The journal is the source for stock, receipts,
// financial postings and simulated time. No browser APIs or real funds are used.
const HOUR = 3_600_000;
const START = Date.UTC(2026, 0, 12, 2);
const LIMIT = 1000;
const SEED = [
  ['ARC', 'Arc table lamp', 18_000, 1],
  ['TRAY', 'Desk tray', 4_500, 4],
  ['MUG', 'Stoneware mug', 2_400, 6],
];
const FIELDS = {
  list: ['sku', 'name', 'priceCents'],
  price: ['sku', 'priceCents'],
  stock: ['sku', 'delta', 'reason'],
  openDelivery: ['actor', 'reference', 'lines'],
  receiveDelivery: ['actor', 'deliveryId', 'expectedRevision', 'slip', 'lines'],
  closeDelivery: ['actor', 'deliveryId', 'expectedRevision', 'reason'],
  correctDeliveryReceipt: ['actor', 'deliveryId', 'receiptId', 'expectedRevision', 'lines', 'reason'],
  stocktake: ['reason', 'lines'],
  shortage: ['sku', 'counted', 'expectedSeq', 'reason'],
  resolveShortage: ['sku', 'caseId', 'counted', 'expectedSeq', 'reason'],
  checkout: ['shopper', 'lines', 'coolingHours', 'quotedAt'],
  complete: ['orderId', 'actor'],
  settlePartial: ['orderId', 'actor', 'lines', 'paidCents', 'refundedCents'],
  cancel: ['orderId', 'actor'],
  return: ['orderId', 'actor', 'sku', 'quantity', 'expectedReturned', 'disposition', 'reason'],
  requestReturn: ['orderId', 'actor', 'sku', 'quantity', 'expectedAvailable', 'reason'],
  requestExchange: ['orderId', 'actor', 'sku', 'quantity', 'expectedAvailable', 'reason'],
  decideExchange: ['actor', 'claimId', 'decision', 'expectedSeq', 'reason'],
  decideReturn: ['actor', 'claimId', 'decision', 'disposition', 'reason'],
  advance: ['hours'],
};

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function fields(value, keys) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)),
  'Unexpected or missing merchant record fields.');
}
function integer(n, min, max) { return Number.isSafeInteger(n) && n >= min && n <= max; }
function validId(id) { return typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id); }
function validSku(sku) { return typeof sku === 'string' && /^[A-Z][A-Z0-9_-]{0,23}$/.test(sku); }
function validPrice(n) { return integer(n, 1, 10_000_000); }
function label(s) { return typeof s === 'string' && s.length > 0 && s.length <= 80 && s === s.trim() && !/[\x00-\x1f\x7f]/.test(s); }

function inboundReference(raw) {
  check(typeof raw === 'string' && raw.length <= 80, 'Enter a delivery reference of 1 to 40 characters.');
  const ref = raw.trim().replace(/ +/g, ' ').toUpperCase();
  check(/^[A-Z0-9][A-Z0-9 ./_-]{0,39}$/.test(ref), 'Use letters, numbers, spaces, periods, slashes, hyphens or underscores in references.');
  return ref;
}

function inboundLines(lines, opening) {
  check(Array.isArray(lines) && lines.length >= 1 && lines.length <= 12, 'Choose 1 to 12 delivery lines.');
  const seen = new Set();
  return Array.from(lines, row => {
    fields(row, opening ? ['sku', 'expected'] : ['sku', 'accepted', 'damaged']);
    const {sku, expected, accepted, damaged} = row;
    check(validSku(sku) && !seen.has(sku), 'Choose each delivery SKU only once.');
    seen.add(sku);
    if (opening) {
      check(integer(expected, 1, 1000), 'Expect 1 to 1,000 whole units per SKU.');
      return {sku, expected};
    }
    check(integer(accepted, 0, 1000) && integer(damaged, 0, 1000) &&
      accepted + damaged > 0 && accepted + damaged <= 1000, 'Record 1 to 1,000 accepted or damaged units per receipt line.');
    return {sku, accepted, damaged};
  });
}

// Copy fields in canonical order so retries can compare equivalent JSON.
function command(input) {
  check(input && typeof input.type === 'string' && Object.hasOwn(FIELDS, input.type), 'Unknown merchant command.');
  const keys = ['type', 'requestId', ...FIELDS[input.type]];
  fields(input, keys);
  const c = Object.fromEntries(keys.map(k => [k, input[k]]));
  check(validId(c.requestId), 'Invalid request ID.');
  if ('sku' in c) check(validSku(c.sku), 'Use an uppercase SKU of 1 to 24 characters.');
  if ('priceCents' in c) check(validPrice(c.priceCents), 'Enter a positive SGD price up to S$100,000 in cents.');
  if ('name' in c) check(label(c.name), 'Use a product name of 1 to 80 characters.');
  if (c.type === 'stock') {
    check(integer(c.delta, -1000, 1000) && c.delta !== 0, 'Use a nonzero stock movement of up to 1,000 units.');
    check(label(c.reason), 'Give a stock movement reason of 1 to 80 characters.');
  }
  if (['openDelivery', 'receiveDelivery', 'closeDelivery'].includes(c.type)) {
    check(c.actor === 'merchant', 'Only the merchant may manage inbound deliveries.');
    if (c.type === 'openDelivery') {
      c.reference = inboundReference(c.reference);
      c.lines = inboundLines(c.lines, true);
    } else {
      check(validId(c.deliveryId) && integer(c.expectedRevision, 0, LIMIT), 'Review the current delivery revision.');
      if (c.type === 'receiveDelivery') {
        c.slip = inboundReference(c.slip);
        c.lines = inboundLines(c.lines, false);
      } else check(label(c.reason), 'Give a short-close reason of 1 to 80 characters.');
    }
  }
  if (c.type === 'correctDeliveryReceipt') {
    check(c.actor === 'merchant', 'Only the merchant may correct a packing slip.');
    check(validId(c.deliveryId) && validId(c.receiptId) && integer(c.expectedRevision, 0, LIMIT), 'Choose a posted packing slip.');
    check(label(c.reason), 'Give a classification correction reason of 1 to 80 characters.');
    check(Array.isArray(c.lines) && c.lines.length >= 1 && c.lines.length <= 12, 'Correct 1 to 12 original packing-slip rows.');
    const seen = new Set();
    c.lines = Array.from(c.lines, row => {
      fields(row, ['sku', 'accepted', 'expectedSeq']);
      const {sku, accepted, expectedSeq} = row;
      check(validSku(sku) && !seen.has(sku) && integer(accepted, 0, 1000), 'Enter one corrected whole accepted count per SKU.');
      check(Number.isSafeInteger(expectedSeq) && expectedSeq >= 0, 'Review this SKU’s stock revision.');
      seen.add(sku);
      return {sku, accepted, expectedSeq};
    });
  }
  if (c.type === 'shortage' || c.type === 'resolveShortage') {
    check(integer(c.counted, 0, 100_000), 'Enter a whole physical count between 0 and 100,000 units.');
    check(Number.isSafeInteger(c.expectedSeq) && c.expectedSeq >= 0, 'Invalid reviewed inventory revision.');
    check(label(c.reason), 'Give a shortage case note of 1 to 80 characters.');
    if (c.type === 'resolveShortage') check(validId(c.caseId), 'Invalid shortage case ID.');
  }
  if (c.type === 'stocktake') {
    check(label(c.reason), 'Give a stocktake reason of 1 to 80 characters.');
    c.lines = countLines(c.lines, true);
  }
  if (c.type === 'checkout') {
    check(Number.isSafeInteger(c.quotedAt), 'Invalid basket quote time.');
    check(['A', 'B'].includes(c.shopper), 'Choose Shopper A or B.');
    check([1, 24, 48].includes(c.coolingHours), 'Choose a cooling period of 1, 24 or 48 hours.');
    check(Array.isArray(c.lines) && c.lines.length >= 1 && c.lines.length <= 12, 'Choose 1 to 12 basket lines.');
    const unique = new Set();
    c.lines = Array.from(c.lines, line => {
      fields(line, ['sku', 'quantity', 'priceCents']);
      const {sku, quantity, priceCents} = line;
      check(validSku(sku) && integer(quantity, 1, 99) && validPrice(priceCents), 'Invalid basket quote.');
      check(!unique.has(sku), 'Each SKU must occur once in the basket.');
      unique.add(sku);
      return {sku, quantity, priceCents};
    });
  }
  if ('orderId' in c) {
    check(validId(c.orderId), 'Invalid order ID.');
    check(['A', 'B', 'merchant'].includes(c.actor), 'Choose a valid acting shopper or merchant.');
  }
  if (c.type === 'settlePartial') {
    check(Array.isArray(c.lines) && c.lines.length >= 2 && c.lines.length <= 12,
      'Review a mixed basket of 2 to 12 lines.');
    c.lines = Array.from(c.lines, line => {
      fields(line, ['sku', 'quantity', 'priceCents', 'decision', 'caseId', 'caseSeq']);
      const {sku, quantity, priceCents, decision, caseId, caseSeq} = line;
      check(validSku(sku) && integer(quantity, 1, 99) && validPrice(priceCents) &&
        ['buy', 'release'].includes(decision) && (caseId === null || validId(caseId)) &&
        Number.isSafeInteger(caseSeq) && caseSeq >= 0, 'Invalid reviewed settlement terms.');
      return {sku, quantity, priceCents, decision, caseId, caseSeq};
    });
    check(integer(c.paidCents, 1, Number.MAX_SAFE_INTEGER) && integer(c.refundedCents, 1, Number.MAX_SAFE_INTEGER),
      'Review the purchase and release amounts.');
  }
  if (c.type === 'return') {
    check(c.actor === 'merchant', 'Only the simulated merchant may record a post-sale return.');
    check(integer(c.quantity, 1, 99), 'Return a positive whole quantity of up to 99 units.');
    check(integer(c.expectedReturned, 0, 99), 'Invalid previously returned quantity.');
    check(['restock', 'write-off'].includes(c.disposition), 'Choose restock or write-off.');
    check(label(c.reason), 'Give a return reason of 1 to 80 characters.');
  }
  if (c.type === 'requestReturn' || c.type === 'requestExchange') {
    check(integer(c.quantity, 1, 99), 'Request a positive whole quantity of up to 99 units.');
    check(integer(c.expectedAvailable, 0, 99), 'Invalid reviewed returnable quantity.');
    check(label(c.reason), 'Give a return request reason of 1 to 80 characters.');
  }
  if (c.type === 'decideReturn' || c.type === 'decideExchange') {
    check(c.actor === 'merchant', 'Only the merchant may decide a return request.');
    check(validId(c.claimId), 'Invalid return request ID.');
    check(['accept', 'reject'].includes(c.decision), 'Choose accept or reject.');
    if (c.type === 'decideExchange') {
      check(c.decision === 'accept' ? Number.isSafeInteger(c.expectedSeq) && c.expectedSeq >= 0 : c.expectedSeq === null,
        'Review the replacement stock revision for an acceptance.');
    } else {
      check(c.decision === 'accept' ? ['restock', 'write-off'].includes(c.disposition) : c.disposition === null,
        'Select a stock disposition only for an accepted return.');
    }
    check(label(c.reason), 'Give a decision reason of 1 to 80 characters.');
  }
  if (c.type === 'advance') check([1, 24, 48].includes(c.hours), 'Advance the simulation by 1, 24 or 48 hours.');
  return c;
}

// A count is an absolute physical quantity, including allocated stock. Only
// committed lines carry a revision. The review captures it from observed data.
function countLines(lines, reviewed) {
  check(Array.isArray(lines) && lines.length >= 1 && lines.length <= 12, 'Count 1 to 12 distinct SKUs.');
  const seen = new Set();
  return Array.from(lines, line => {
    fields(line, reviewed ? ['sku', 'counted', 'expectedSeq'] : ['sku', 'counted']);
    const {sku, counted, expectedSeq} = line;
    check(validSku(sku), 'Invalid stocktake SKU.');
    check(integer(counted, 0, 100_000), 'Enter a whole count between 0 and 100,000 units.');
    check(!seen.has(sku), 'Count each SKU once per stocktake.');
    seen.add(sku);
    if (!reviewed) return {sku, counted};
    check(Number.isSafeInteger(expectedSeq) && expectedSeq >= 0, 'Invalid reviewed inventory revision.');
    return {sku, counted, expectedSeq};
  });
}

function requireClearSku(sku, caseId) {
  check(!caseId, 'SKU ' + sku + ' has open shortage case ' + caseId + '. Resolve the case after a safe recount.');
}

function countResult(item, counted, expectedSeq, caseId = item?.shortageCaseId) {
  check(item, 'Unknown stocktake SKU.');
  requireClearSku(item.sku, caseId);
  check(counted >= item.reserved, 'Count for ' + item.sku + ' is below reserved units. Review the allocation.');
  return {sku: item.sku, name: item.name, recorded: item.onHand, counted, reservedAtCount: item.reserved,
    deltaOnHand: counted - item.onHand, availableAfter: counted - item.reserved, expectedSeq};
}

export function stocktakeReview(view, lines) {
  const counts = countLines(lines, false);
  const catalog = new Map(view.catalog.map(item => [item.sku, item]));
  const revisions = new Map();
  for (const entry of view.entries) if (entry.sku) revisions.set(entry.sku, entry.seq);
  return counts.map(({sku, counted}) => countResult(catalog.get(sku), counted, revisions.get(sku) ?? 0));
}

function product(sku, name, priceCents, onHand = 0) {
  return {sku, name, priceCents, onHand, reserved: 0, sold: 0};
}

function post(book, kind, values) {
  book.entries.push({
    seq: book.entries.length + 1, at: book.now, kind, requestId: book.requestId,
    orderId: null, sku: null, deltaOnHand: 0, deltaReserved: 0,
    fundedCents: 0, heldCents: 0, paidCents: 0, refundedCents: 0, ...values,
  });
  if (values.sku) book.inventorySeq.set(values.sku, book.entries.length);
  if (kind === 'shortage opened' || kind === 'shortage resolved') book.caseSeq.set(values.sku, book.entries.length);
}

function opening() {
  const book = {now: START, catalog: new Map(), orders: new Map(), requests: new Map(),
    deliveries: new Map(), deliveryRefs: new Set(), openDeliveries: new Set(), correctedReceipts: new Map(),
    pendingClaims: new Map(), entries: [], inventorySeq: new Map(), caseSeq: new Map(), requestId: null, openOrders: new Set(), openShortages: new Map()};
  for (const [sku, name, priceCents, count] of SEED) {
    book.catalog.set(sku, product(sku, name, priceCents, count));
    post(book, 'opening stock', {sku, deltaOnHand: count});
  }
  return book;
}

function findProduct(book, sku) {
  const item = book.catalog.get(sku);
  check(item, 'Unknown catalog SKU.');
  return item;
}

function checkout(book, c) {
  check(c.quotedAt === book.now, 'The simulation clock changed. Review the basket and deadlines again.');
  const lines = c.lines.map(({sku, priceCents, quantity}) => {
    const item = findProduct(book, sku);
    requireClearSku(sku, book.openShortages.get(sku));
    check(item.priceCents === priceCents, 'A listed price changed. Review the basket again.');
    check(quantity <= item.onHand - item.reserved, 'Insufficient available stock. Review the basket.');
    return {sku, name: item.name, quantity, priceCents};
  });
  const totalCents = lines.reduce((total, line) => total + line.quantity * line.priceCents, 0);
  const readyAt = book.now + c.coolingHours * HOUR;
  const order = {id: c.requestId, shopper: c.shopper, lines, totalCents, status: 'cooling',
    createdAt: book.now, readyAt, expiresAt: readyAt + 24 * HOUR, closedAt: null, closedBy: null};
  book.orders.set(order.id, order);
  book.openOrders.add(order);
  for (const line of lines) {
    book.catalog.get(line.sku).reserved += line.quantity;
    post(book, 'reserve', {orderId: order.id, sku: line.sku, deltaReserved: line.quantity});
  }
  post(book, 'fund', {orderId: order.id, heldCents: totalCents, fundedCents: totalCents});
}

function settlementTerms(order, now, actor, openCases, revisions) {
  check(order && order.shopper === actor, 'Only the owning shopper may choose a partial purchase.');
  check(order.status === 'ready' && now >= order.readyAt && now < order.expiresAt,
    'The reservation must be ready and before its deadline.');
  let paidCents = 0, refundedCents = 0;
  const lines = order.lines.map(({sku, quantity, priceCents}) => {
    const caseId = openCases.get(sku) ?? null;
    const decision = caseId ? 'release' : 'buy';
    const amount = quantity * priceCents;
    if (caseId) refundedCents += amount;
    else paidCents += amount;
    return {sku, quantity, priceCents, decision, caseId, caseSeq: revisions.get(sku) ?? 0};
  });
  check(paidCents && refundedCents, 'Partial purchase requires both paused and available receipt lines.');
  return {lines, paidCents, refundedCents};
}

export function partialSettlementReview(view, orderId, actor) {
  const order = view.orders.find(o => o.id === orderId);
  const openCases = new Map(view.catalog.map(p => [p.sku, p.shortageCaseId]));
  const revisions = new Map();
  for (const e of view.entries) {
    if (e.kind === 'shortage opened' || e.kind === 'shortage resolved') revisions.set(e.sku, e.seq);
  }
  return settlementTerms(order, view.now, actor, openCases, revisions);
}

function close(book, order, status, actor, at, settlement) {
  const sale = status === 'completed';
  for (const [i, line] of order.lines.entries()) {
    const {sku, quantity} = line;
    const reviewed = settlement?.lines[i];
    const fulfil = sale && reviewed?.decision !== 'release';
    const item = book.catalog.get(sku);
    item.reserved -= quantity;
    if (fulfil) {
      item.onHand -= quantity;
      item.sold += quantity;
    }
    if (reviewed) {
      line.fulfilledQuantity = fulfil ? quantity : 0;
      line.releasedQuantity = fulfil ? 0 : quantity;
      if (reviewed.caseId) line.shortageCaseId = reviewed.caseId;
    }
    post(book, fulfil ? 'fulfil' : 'release', {at, orderId: order.id, sku, deltaReserved: -quantity,
      deltaOnHand: fulfil ? -quantity : 0, ...(reviewed?.caseId ? {caseId: reviewed.caseId} : {})});
  }
  const paidCents = sale ? settlement?.paidCents ?? order.totalCents : 0;
  const refundedCents = order.totalCents - paidCents;
  if (paidCents) post(book, 'pay', {at, orderId: order.id, heldCents: -paidCents, paidCents});
  if (refundedCents) post(book, 'refund', {at, orderId: order.id, heldCents: -refundedCents, refundedCents});
  if (settlement) {
    order.settlement = {requestId: book.requestId, at, paidCents, refundedCents};
    order.netPaidCents = paidCents;
  }
  Object.assign(order, {status, closedBy: actor, closedAt: at});
  book.openOrders.delete(order);
}

export function returnableQuantity(line) {
  return (line.fulfilledQuantity ?? line.quantity) - (line.returnedQuantity ?? 0) - (line.pendingReturnQuantity ?? 0);
}

function purchasedLine(order, sku) {
  check(order?.status === 'completed', 'Only a completed sale can be returned.');
  const line = order.lines.find(row => row.sku === sku);
  check(line, 'This SKU is not on the completed receipt.');
  return line;
}

function returnLine(book, c, claimId) {
  const order = book.orders.get(c.orderId);
  const line = purchasedLine(order, c.sku);
  const previous = line.returnedQuantity ?? 0;
  check(c.expectedReturned === previous, 'The receipt changed. Review the remaining quantity again.');
  check(c.quantity <= returnableQuantity(line), 'The return exceeds the unclaimed units remaining on this receipt.');
  const item = findProduct(book, c.sku);
  const restocked = c.disposition === 'restock' ? c.quantity : 0;
  const writtenOff = c.quantity - restocked;
  check(item.onHand + restocked <= 100_000, 'Restocking would exceed the stock limit.');

  const refundCents = c.quantity * line.priceCents;
  line.returnedQuantity = previous + c.quantity;
  line.restockedQuantity = (line.restockedQuantity ?? 0) + restocked;
  line.writtenOffQuantity = (line.writtenOffQuantity ?? 0) + writtenOff;
  item.onHand += restocked;
  item.returned = (item.returned ?? 0) + c.quantity;
  item.restocked = (item.restocked ?? 0) + restocked;
  item.writtenOff = (item.writtenOff ?? 0) + writtenOff;
  order.returnedCents = (order.returnedCents ?? 0) + refundCents;
  order.netPaidCents = (order.settlement?.paidCents ?? order.totalCents) - order.returnedCents;
  const {requestId, sku, quantity, disposition, reason} = c;
  const link = claimId ? {claimId} : {};
  (order.returns ??= []).push({requestId, at: book.now, sku, quantity, disposition, reason, refundCents, ...link});
  post(book, 'sale return', {orderId: order.id, sku, quantity, disposition, reason,
    deltaOnHand: restocked, paidCents: -refundCents, refundedCents: refundCents, ...link});
}

function requestReturn(book, c) {
  const order = book.orders.get(c.orderId);
  check(order && c.actor === order.shopper, 'Only the owning shopper may request a return.');
  const line = purchasedLine(order, c.sku);
  const available = returnableQuantity(line);
  check(c.expectedAvailable === available, 'Returnable quantity changed. Review the receipt again.');
  check(c.quantity <= available, 'The request exceeds the unclaimed fulfilled quantity.');
  line.pendingReturnQuantity = (line.pendingReturnQuantity ?? 0) + c.quantity;
  const claim = {id: c.requestId, orderId: order.id, shopper: c.actor, sku: c.sku, quantity: c.quantity,
    priceCents: line.priceCents, reason: c.reason, requestedAt: book.now, status: 'pending',
    decisionId: null, decidedAt: null, decisionReason: null, disposition: null, refundCents: 0};
  if (c.type === 'requestExchange') claim.remedy = 'exchange';
  (order.returnRequests ??= []).push(claim);
  book.pendingClaims.set(claim.id, claim);
}

// The defective unit is already outside sellable stock. Writing it off leaves
// on-hand unchanged. Shipping its replacement removes one unit per exchange.
function exchangeLine(book, order, line, claim, c) {
  const {id: claimId, sku, quantity} = claim;
  const item = findProduct(book, sku);
  check(c.expectedSeq === book.inventorySeq.get(sku), 'Inventory changed. Review replacement stock again.');
  requireClearSku(sku, book.openShortages.get(sku));
  check(item.onHand - item.reserved >= quantity, 'Insufficient available replacement stock.');
  item.onHand -= quantity;
  for (const target of [line, item]) {
    target.replacementIssuedQuantity = (target.replacementIssuedQuantity ?? 0) + quantity;
    target.defectiveWrittenOffQuantity = (target.defectiveWrittenOffQuantity ?? 0) + quantity;
  }
  const exchange = {requestId: c.requestId, claimId, at: book.now, sku, quantity, reason: c.reason};
  (order.exchanges ??= []).push({...exchange, replacementIssuedQuantity: quantity, defectiveWrittenOffQuantity: quantity});
  const movement = {orderId: order.id, claimId, sku, quantity, reason: c.reason};
  post(book, 'exchange write-off', {...movement, expectedSeq: c.expectedSeq});
  post(book, 'replacement issued', {...movement, deltaOnHand: -quantity});
}

function decideReturn(book, c) {
  const claim = book.pendingClaims.get(c.claimId);
  check(claim, 'The return request is missing or already decided.');
  const exchange = c.type === 'decideExchange';
  check(exchange === (claim.remedy === 'exchange'), 'Decision must match the shopper’s requested remedy.');
  const {orderId, sku, quantity} = claim;
  const order = book.orders.get(orderId);
  const line = purchasedLine(order, sku);
  // Release this claim only. Other pending claims retain their entitlement.
  line.pendingReturnQuantity -= quantity;
  const accepted = c.decision === 'accept';
  if (accepted && exchange) exchangeLine(book, order, line, claim, c);
  if (accepted && !exchange) {
    returnLine(book, {orderId, sku, quantity, requestId: c.requestId, expectedReturned: line.returnedQuantity ?? 0,
      disposition: c.disposition, reason: c.reason}, claim.id);
  }
  Object.assign(claim, {status: accepted ? 'accepted' : 'rejected', decisionId: c.requestId, decidedAt: book.now,
    decisionReason: c.reason, disposition: c.disposition ?? null, refundCents: accepted && !exchange ? quantity * line.priceCents : 0});
  book.pendingClaims.delete(claim.id);
}

function shortageCase(book, c) {
  const {sku, counted, expectedSeq, reason} = c;
  const item = findProduct(book, sku);
  const openId = book.openShortages.get(sku);
  check(expectedSeq === (book.inventorySeq.get(sku) ?? 0), 'Inventory changed for ' + sku + '. Review the count again.');
  const recorded = item.onHand;
  const reservedAtCount = item.reserved;
  if (c.type === 'shortage') {
    requireClearSku(sku, openId);
    check(counted < reservedAtCount, 'Open a shortage only when the observed count is below reserved units.');
    book.openShortages.set(sku, c.requestId);
    // Preserve existing allocations and book stock until a safe recount can be applied.
    post(book, 'shortage opened', {sku, caseId: c.requestId, counted, recorded, reservedAtCount, expectedSeq, reason});
  } else {
    check(openId === c.caseId, 'This case is no longer the active shortage for ' + sku + '.');
    check(counted >= reservedAtCount, 'Recount is below reserved units. Keep the shortage open.');
    item.onHand = counted;
    book.openShortages.delete(sku);
    post(book, 'shortage resolved', {sku, caseId: c.caseId, counted, recorded, reservedAtCount, expectedSeq,
      reason, deltaOnHand: counted - recorded});
  }
}

export function deliveryReceiptLines(delivery, receiptId) {
  const receipt = delivery?.receipts.find(r => r.requestId === receiptId);
  if (!receipt) return [];
  const lines = new Map(receipt.lines.map(({sku, accepted, damaged}) =>
    [sku, {sku, originalAccepted: accepted, originalDamaged: damaged, accepted, damaged}]));
  for (const correction of delivery.corrections ?? []) {
    if (correction.receiptId !== receiptId) continue;
    for (const {sku, accepted, damaged} of correction.lines) Object.assign(lines.get(sku), {accepted, damaged});
  }
  return [...lines.values()];
}

function correctReceipt(book, c) {
  const delivery = book.deliveries.get(c.deliveryId);
  const receipt = delivery?.receipts.find(r => r.requestId === c.receiptId);
  check(receipt, 'Choose a packing slip on this delivery.');
  // Repeated corrections of one slip replay in time proportional to the number of rows.
  const current = book.correctedReceipts.get(c.receiptId) ?? {
    revision: 0, lines: new Map(receipt.lines.map(row => [row.sku, {...row}]))
  };
  check(c.expectedRevision === current.revision, 'This slip was corrected elsewhere. Review the current classification.');
  const lines = c.lines.map(({sku, accepted, expectedSeq}) => {
    const prior = current.lines.get(sku);
    check(prior, 'SKU ' + sku + ' was not on the original packing slip.');
    const total = prior.accepted + prior.damaged;
    check(accepted <= total, 'The corrected count exceeds the physical slip quantity for ' + sku + '.');
    const deltaOnHand = accepted - prior.accepted;
    check(deltaOnHand !== 0, 'Enter a changed classification for ' + sku + '.');
    check((book.inventorySeq.get(sku) ?? 0) === expectedSeq, 'Stock changed for ' + sku + '. Review the shelf and slip again.');
    const item = findProduct(book, sku);
    check(integer(item.onHand + deltaOnHand, item.reserved, 100_000),
      'Correction would remove unavailable or reserved stock, or exceed the stock limit for ' + sku + '.');
    return {sku, beforeAccepted: prior.accepted, beforeDamaged: prior.damaged, accepted, damaged: total - accepted, deltaOnHand};
  });
  for (const row of lines) {
    const line = delivery.lines.find(l => l.sku === row.sku);
    line.accepted += row.deltaOnHand;
    line.damaged -= row.deltaOnHand;
    Object.assign(current.lines.get(row.sku), {accepted: row.accepted, damaged: row.damaged});
    book.catalog.get(row.sku).onHand += row.deltaOnHand;
    post(book, 'inbound correction', {deliveryId: delivery.id, receiptId: c.receiptId, slip: receipt.slip,
      expectedSeq: book.inventorySeq.get(row.sku), ...row});
  }
  current.revision++;
  book.correctedReceipts.set(c.receiptId, current);
  (delivery.corrections ??= []).push({requestId: c.requestId, receiptId: c.receiptId, slip: receipt.slip,
    at: book.now, reason: c.reason, lines});
  delivery.revision++;
}

function recordDelivery(book, c) {
  if (c.type === 'openDelivery') {
    check(!book.deliveryRefs.has(c.reference), 'This inbound reference has already been recorded.');
    const lines = c.lines.map(({sku, expected}) => {
      findProduct(book, sku);
      return {sku, expected, accepted: 0, damaged: 0, remaining: expected};
    });
    book.deliveries.set(c.requestId, {id: c.requestId, reference: c.reference, openedAt: book.now,
      status: 'open', revision: 0, closedAt: null, closeReason: null, lines, receipts: []});
    book.deliveryRefs.add(c.reference);
    book.openDeliveries.add(c.requestId);
    return;
  }
  const delivery = book.deliveries.get(c.deliveryId);
  check(delivery?.status === 'open', 'This inbound delivery is missing or already closed.');
  check(delivery.revision === c.expectedRevision, 'The delivery changed. Review its outstanding quantities again.');
  if (c.type === 'closeDelivery') {
    delivery.status = 'closed-short';
    delivery.closeReason = c.reason;
  } else {
    check(!delivery.receipts.some(r => r.slip === c.slip), 'This packing slip has already been recorded for the delivery.');
    // Validate the whole receipt before changing any shelf or outstanding line.
    const rows = c.lines.map(({sku, accepted, damaged}) => {
      const line = delivery.lines.find(row => row.sku === sku);
      check(line && accepted + damaged <= line.remaining, 'Receipt exceeds the outstanding quantity for ' + sku + '.');
      const item = findProduct(book, sku);
      check(item.onHand + accepted <= 100_000, 'Receipt would exceed the stock limit for ' + sku + '.');
      return {line, item, accepted, damaged};
    });
    for (const {line, item, accepted, damaged} of rows) {
      item.onHand += accepted;
      line.accepted += accepted;
      line.damaged += damaged;
      line.remaining -= accepted + damaged;
      post(book, 'inbound receipt', {sku: line.sku, deliveryId: delivery.id, slip: c.slip, accepted, damaged, deltaOnHand: accepted});
    }
    delivery.receipts.push({requestId: c.requestId, at: book.now, slip: c.slip, lines: c.lines});
    if (delivery.lines.every(line => line.remaining === 0)) delivery.status = 'received';
  }
  delivery.revision++;
  if (delivery.status !== 'open') {
    delivery.closedAt = book.now;
    book.openDeliveries.delete(delivery.id);
  }
}

function apply(book, c) {
  book.requestId = c.requestId;
  switch (c.type) {
    case 'list':
      check(!book.catalog.has(c.sku), 'This SKU already exists.');
      check(book.catalog.size < 100, 'Catalog limit reached (100 SKUs).');
      book.catalog.set(c.sku, product(c.sku, c.name, c.priceCents));
      break;
    case 'price':
      findProduct(book, c.sku).priceCents = c.priceCents;
      break;
    case 'correctDeliveryReceipt':
      correctReceipt(book, c);
      break;
    case 'openDelivery':
    case 'receiveDelivery':
    case 'closeDelivery':
      recordDelivery(book, c);
      break;
    case 'stock': {
      const item = findProduct(book, c.sku);
      const next = item.onHand + c.delta;
      check(integer(next, item.reserved, 100_000), 'Stock movement would remove reserved units or exceed the stock limit.');
      item.onHand = next;
      post(book, 'adjust stock', {sku: c.sku, reason: c.reason, deltaOnHand: c.delta});
      break;
    }
    case 'shortage':
    case 'resolveShortage':
      shortageCase(book, c);
      break;
    case 'stocktake': {
      // Validate the complete batch before changing the first shelf.
      const rows = c.lines.map(({sku, counted, expectedSeq}) => {
        check(expectedSeq === (book.inventorySeq.get(sku) ?? 0), 'Inventory changed for ' + sku + '. Review the count again.');
        return countResult(book.catalog.get(sku), counted, expectedSeq, book.openShortages.get(sku));
      });
      for (const {sku, counted, recorded, reservedAtCount, expectedSeq, deltaOnHand} of rows) {
        book.catalog.get(sku).onHand = counted;
        post(book, 'stocktake', {sku, reason: c.reason, counted, recorded, reservedAtCount, expectedSeq, deltaOnHand});
      }
      break;
    }
    case 'checkout':
      checkout(book, c);
      break;
    case 'requestExchange':
    case 'requestReturn':
      requestReturn(book, c);
      break;
    case 'decideExchange':
    case 'decideReturn':
      decideReturn(book, c);
      break;
    case 'return':
      returnLine(book, c);
      break;
    case 'settlePartial': {
      const order = book.orders.get(c.orderId);
      const terms = settlementTerms(order, book.now, c.actor, book.openShortages, book.caseSeq);
      check(terms.paidCents === c.paidCents && terms.refundedCents === c.refundedCents &&
        JSON.stringify(terms.lines) === JSON.stringify(c.lines), 'Settlement terms changed. Review the basket again.');
      close(book, order, 'completed', c.actor, book.now, terms);
      break;
    }
    case 'complete':
    case 'cancel': {
      const order = book.orders.get(c.orderId);
      check(order, 'Unknown merchant order.');
      check(book.openOrders.has(order), 'This order is already closed.');
      check(c.actor === order.shopper || (c.type === 'cancel' && c.actor === 'merchant'),
        'Only the owning shopper may decide, or the merchant may cancel.');
      if (c.type === 'complete') {
        for (const {sku} of order.lines) requireClearSku(sku, book.openShortages.get(sku));
        check(book.now >= order.readyAt, 'Cooling-off period is still running.');
      }
      close(book, order, c.type === 'complete' ? 'completed' : 'cancelled', c.actor, book.now);
      break;
    }
    case 'advance': {
      book.now += c.hours * HOUR;
      const due = [...book.openOrders].filter(o => o.expiresAt <= book.now).sort((a,b) => a.expiresAt - b.expiresAt);
      for (const order of due) close(book, order, 'expired', 'clock', order.expiresAt);
      for (const order of book.openOrders) if (order.readyAt <= book.now) order.status = 'ready';
      break;
    }
  }
  book.requests.set(c.requestId, JSON.stringify(c));
  // Leave a closing command for each open reservation, shortage, claim and delivery.
  check(book.requests.size + book.openOrders.size + book.openShortages.size + book.pendingClaims.size + book.openDeliveries.size <= LIMIT,
    'Merchant journal capacity reached. Export the journal.');
}

function replay(state) {
  fields(state, ['version', 'events']);
  check(state.version === 2 && Array.isArray(state.events) && state.events.length <= LIMIT,
    'Invalid merchant journal version or length.');
  const book = opening();
  for (const raw of state.events) {
    const c = command(raw);
    check(!book.requests.has(c.requestId), 'Duplicate request ID in merchant journal.');
    apply(book, c);
  }
  return book;
}

// A jump can cross several deadlines. Use receipt totals even if the catalog changed.
export function advancePreview(view, hours) {
  check([1, 24, 48].includes(hours), 'Advance the simulation by 1, 24 or 48 hours.');
  const target = view.now + hours * HOUR;
  const due = view.orders.filter(order =>
    (order.status === 'cooling' || order.status === 'ready') && order.expiresAt <= target
  ).sort((a, b) => a.expiresAt - b.expiresAt);
  return {target, due, refundCents: due.reduce((sum, order) => sum + order.totalCents, 0)};
}

export function merchantEventLimit() { return LIMIT; }

export function merchantState() { return {version: 2, events: []}; }

// Price reviews depend only on the selected SKU's last catalog price write, including a round trip to the same amount.
export function priceRevision(state, sku) {
  return state.events.findLast(event => event.sku === sku && (event.type === 'price' || event.type === 'list'))?.requestId ?? null;
}

export function applyReviewedPrice(state, input, expectedRevision) {
  check(input.type === 'price', 'Review a catalog price change.');
  const next = merchantApply(state, input);
  // An identical retry already posted this request. It cannot replace a later price.
  if (next !== state)
    check(priceRevision(state, input.sku) === expectedRevision, 'The catalog price changed. Enter a new price and review again.');
  return next;
}

export function merchantApply(state, input) {
  const book = replay(state);
  const c = command(input);
  if (book.requests.has(c.requestId)) {
    check(book.requests.get(c.requestId) === JSON.stringify(c), 'Request ID reused with different details.');
    return state;
  }
  apply(book, c);
  return {version: 2, events: [...state.events, c]};
}

// Reconcile each decision against its original line, the refund posting and
// the receipt entry. Pending quantities are reserved for the submitting shopper.
function reconcileClaims(book, order, claimPostings, issues) {
  const pendingUnits = new Map();
  if (!order.returnRequests) return pendingUnits;
  const receipts = new Map();
  for (const receipt of order.returns ?? []) {
    if (!receipt.claimId) continue;
    if (receipts.has(receipt.claimId)) issues.push('Duplicate return receipt for ' + receipt.claimId);
    receipts.set(receipt.claimId, receipt);
  }
  for (const claim of order.returnRequests) {
    const line = order.lines.find(l => l.sku === claim.sku);
    const pending = claim.status === 'pending';
    const accepted = claim.status === 'accepted';
    const cashRefund = accepted && claim.remedy !== 'exchange';
    const amount = cashRefund && line ? claim.quantity * line.priceCents : 0;
    const posting = claimPostings.get(claim.id);
    const receipt = receipts.get(claim.id);
    if (order.status !== 'completed' || !line || claim.shopper !== order.shopper || claim.orderId !== order.id ||
      line.priceCents !== claim.priceCents || claim.refundCents !== amount || pending !== book.pendingClaims.has(claim.id))
      issues.push('Return request mismatch for ' + claim.id);
    if (pending) pendingUnits.set(claim.sku, (pendingUnits.get(claim.sku) ?? 0) + claim.quantity);
    if (cashRefund) {
      if (!posting || !receipt || posting.orderId !== order.id || posting.paidCents !== -amount ||
        posting.refundedCents !== amount || receipt.refundCents !== amount ||
        [posting, receipt].some(row => row.requestId !== claim.decisionId || row.sku !== claim.sku ||
          row.quantity !== claim.quantity || row.disposition !== claim.disposition || row.reason !== claim.decisionReason ||
          row.at !== claim.decidedAt))
        issues.push('Accepted request refund mismatch for ' + claim.id);
    } else if (posting || receipt) issues.push('Unexpected refund for return request ' + claim.id);
    claimPostings.delete(claim.id);
    receipts.delete(claim.id);
  }
  if (receipts.size) issues.push('Unmatched return receipt for ' + order.id);
  return pendingUnits;
}

// Check each accepted exchange against both physical postings and its receipt.
// These are turnover counts: a replacement can itself later be exchanged.
function reconcileExchanges(order, exchangePostings, issues) {
  const bySku = new Map();
  const receipts = new Map();
  for (const receipt of order.exchanges ?? []) {
    if (receipts.has(receipt.claimId)) issues.push('Duplicate exchange receipt for ' + receipt.claimId);
    receipts.set(receipt.claimId, receipt);
  }
  for (const claim of order.returnRequests ?? []) {
    if (claim.remedy !== 'exchange') continue;
    const moves = exchangePostings.get(claim.id) ?? [];
    const receipt = receipts.get(claim.id);
    if (claim.status === 'accepted') {
      const [defective, issued] = moves;
      if (moves.length !== 2 || defective.kind !== 'exchange write-off' || issued.kind !== 'replacement issued' ||
        defective.orderId !== order.id || issued.orderId !== order.id || issued.seq !== defective.seq + 1 ||
        receipt?.defectiveWrittenOffQuantity !== claim.quantity || receipt?.replacementIssuedQuantity !== claim.quantity ||
        [defective, issued, receipt].some(row => row.requestId !== claim.decisionId || row.sku !== claim.sku ||
          row.quantity !== claim.quantity || row.reason !== claim.decisionReason || row.at !== claim.decidedAt))
        issues.push('Exchange decision mismatch for ' + claim.id);
      bySku.set(claim.sku, (bySku.get(claim.sku) ?? 0) + claim.quantity);
    } else if (moves.length || receipt) issues.push('Unexpected exchange movement for ' + claim.id);
    exchangePostings.delete(claim.id);
    receipts.delete(claim.id);
  }
  if (receipts.size) issues.push('Unmatched exchange receipt for ' + order.id);
  return bySku;
}

// Compare postings with receipts and physical counts per SKU and per order.
// A globally balanced transfer must not hide a misallocated receipt or unit.
function reconcile(book) {
  const issues = [];
  const stock = new Map();
  const money = new Map();
  const returnLines = new Map();
  const claimPostings = new Map();
  const exchangePostings = new Map();
  const inboundPostings = new Map();
  const correctionPostings = new Map();
  const settlementMovements = new Map();
  const activeCases = new Map();
  const totals = {fundedCents: 0, heldCents: 0, paidCents: 0, refundedCents: 0};
  for (const p of book.entries) {
    if (p.sku) {
      const balance = stock.get(p.sku) ?? {onHand: 0, reserved: 0, sold: 0, lastSeq: 0};
      if (p.kind === 'shortage opened' || p.kind === 'shortage resolved') {
        const opening = p.kind === 'shortage opened';
        const current = activeCases.get(p.sku);
        if (p.recorded !== balance.onHand || p.reservedAtCount !== balance.reserved || p.expectedSeq !== balance.lastSeq ||
          p.deltaReserved !== 0 || p.orderId !== null || Object.keys(totals).some(k => p[k] !== 0) ||
          (opening ? current || p.caseId !== p.requestId || p.counted >= balance.reserved || p.deltaOnHand !== 0
            : current !== p.caseId || p.counted < balance.reserved || p.counted !== balance.onHand + p.deltaOnHand))
          issues.push('Shortage posting mismatch for ' + p.caseId);
        if (opening) activeCases.set(p.sku, p.caseId);
        else activeCases.delete(p.sku);
      } else if (activeCases.has(p.sku) && ['stocktake','reserve','fulfil','replacement issued','exchange write-off'].includes(p.kind)) {
        issues.push('Blocked SKU movement for ' + p.sku);
      }
      if (p.kind === 'stocktake' && (p.recorded !== balance.onHand || p.reservedAtCount !== balance.reserved ||
        p.expectedSeq !== balance.lastSeq || p.counted !== balance.onHand + p.deltaOnHand ||
        p.counted < balance.reserved || p.deltaReserved !== 0 || p.orderId !== null ||
        p.fundedCents !== 0 || p.heldCents !== 0 || p.paidCents !== 0 || p.refundedCents !== 0))
        issues.push('Stocktake posting mismatch for ' + p.requestId + ' / ' + p.sku);
      if (p.kind === 'inbound correction') {
        const rows = correctionPostings.get(p.requestId) ?? new Map();
        if (rows.has(p.sku) || p.orderId !== null || p.expectedSeq !== balance.lastSeq || p.deltaReserved !== 0 ||
          p.deltaOnHand !== p.accepted - p.beforeAccepted || p.deltaOnHand !== p.beforeDamaged - p.damaged ||
          !integer(balance.onHand + p.deltaOnHand, balance.reserved, 100_000) || Object.keys(totals).some(k => p[k] !== 0))
          issues.push('Invalid packing-slip correction for ' + p.requestId + ' / ' + p.sku);
        rows.set(p.sku, p);
        correctionPostings.set(p.requestId, rows);
      }
      if (p.kind === 'inbound receipt') {
        const rows = inboundPostings.get(p.requestId) ?? new Map();
        if (rows.has(p.sku) || p.orderId !== null || p.deltaOnHand !== p.accepted ||
          p.deltaReserved !== 0 || Object.keys(totals).some(k => p[k] !== 0))
          issues.push('Invalid inbound posting for ' + p.requestId + ' / ' + p.sku);
        rows.set(p.sku, p);
        inboundPostings.set(p.requestId, rows);
      }
      if (p.kind === 'exchange write-off' || p.kind === 'replacement issued') {
        const issuing = p.kind === 'replacement issued';
        const key = issuing ? 'replacementIssuedQuantity' : 'defectiveWrittenOffQuantity';
        balance[key] = (balance[key] ?? 0) + p.quantity;
        if (p.deltaReserved !== 0 || p.deltaOnHand !== (issuing ? -p.quantity : 0) ||
          balance.onHand - balance.reserved < p.quantity || (!issuing && p.expectedSeq !== balance.lastSeq) ||
          Object.keys(totals).some(k => p[k] !== 0))
          issues.push('Exchange posting mismatch for ' + p.claimId);
        const moves = exchangePostings.get(p.claimId) ?? [];
        moves.push(p);
        exchangePostings.set(p.claimId, moves);
      }
      balance.lastSeq = p.seq;
      balance.onHand += p.deltaOnHand;
      balance.reserved += p.deltaReserved;
      if (p.kind === 'fulfil') balance.sold -= p.deltaOnHand;
      if (p.requestId === book.orders.get(p.orderId)?.settlement?.requestId && p.orderId) {
        const lines = settlementMovements.get(p.orderId) ?? new Map();
        if (lines.has(p.sku)) issues.push('Duplicate settlement line for ' + p.orderId + ' / ' + p.sku);
        lines.set(p.sku, p);
        settlementMovements.set(p.orderId, lines);
      }
      if (p.kind === 'sale return') {
        if (p.claimId) {
          if (claimPostings.has(p.claimId)) issues.push('Duplicate refund for return request ' + p.claimId);
          claimPostings.set(p.claimId, p);
        }
        const lines = returnLines.get(p.orderId) ?? new Map();
        const sums = lines.get(p.sku) ?? {quantity: 0, restocked: 0, writtenOff: 0, refundedCents: 0};
        sums.quantity += p.quantity;
        if (p.disposition === 'restock') sums.restocked += p.quantity;
        else sums.writtenOff += p.quantity;
        sums.refundedCents += p.refundedCents;
        lines.set(p.sku, sums);
        returnLines.set(p.orderId, lines);
        if (p.paidCents !== -p.refundedCents || p.deltaOnHand !== (p.disposition === 'restock' ? p.quantity : 0))
          issues.push('Return posting mismatch for ' + p.requestId);
      }
      stock.set(p.sku, balance);
    }
    if (p.orderId) {
      const balance = money.get(p.orderId) ?? {fundedCents: 0, heldCents: 0, paidCents: 0, refundedCents: 0};
      for (const key of Object.keys(totals)) {
        balance[key] += p[key];
        totals[key] += p[key];
      }
      money.set(p.orderId, balance);
    }
  }
  for (const delivery of book.deliveries.values()) {
    const sums = new Map();
    const classifications = new Map();
    for (const receipt of delivery.receipts) {
      const postings = inboundPostings.get(receipt.requestId);
      if (postings?.size !== receipt.lines.length) issues.push('Incomplete packing slip ' + receipt.slip);
      for (const {sku, accepted, damaged} of receipt.lines) {
        const posting = postings?.get(sku);
        if (posting?.deliveryId !== delivery.id || posting?.slip !== receipt.slip || posting?.at !== receipt.at ||
          posting?.accepted !== accepted || posting?.damaged !== damaged) issues.push('Inbound receipt mismatch for ' + receipt.slip + ' / ' + sku);
        const sum = sums.get(sku) ?? {accepted: 0, damaged: 0};
        sum.accepted += accepted;
        sum.damaged += damaged;
        sums.set(sku, sum);
      }
      classifications.set(receipt.requestId, {slip: receipt.slip, lines: new Map(receipt.lines.map(l => [l.sku, {...l}]))});
      inboundPostings.delete(receipt.requestId);
    }
    for (const correction of delivery.corrections ?? []) {
      const source = classifications.get(correction.receiptId);
      const postings = correctionPostings.get(correction.requestId);
      if (source?.slip !== correction.slip || postings?.size !== correction.lines.length)
        issues.push('Incomplete correction for ' + correction.requestId);
      for (const row of correction.lines) {
        const prior = source?.lines.get(row.sku);
        const posting = postings?.get(row.sku);
        if (!prior || prior.accepted !== row.beforeAccepted || prior.damaged !== row.beforeDamaged ||
          posting?.deliveryId !== delivery.id || posting?.receiptId !== correction.receiptId ||
          posting?.slip !== correction.slip || posting?.at !== correction.at ||
          ['accepted','damaged','beforeAccepted','beforeDamaged','deltaOnHand'].some(key => posting?.[key] !== row[key]))
          issues.push('Packing-slip classification mismatch for ' + correction.requestId + ' / ' + row.sku);
        if (prior) Object.assign(prior, {accepted: row.accepted, damaged: row.damaged});
        const sum = sums.get(row.sku);
        if (sum) {
          sum.accepted += row.deltaOnHand;
          sum.damaged -= row.deltaOnHand;
        }
      }
      correctionPostings.delete(correction.requestId);
    }
    for (const line of delivery.lines) {
      const sum = sums.get(line.sku);
      if (line.accepted !== (sum?.accepted ?? 0) || line.damaged !== (sum?.damaged ?? 0) || line.remaining < 0 ||
        line.expected !== line.accepted + line.damaged + line.remaining) issues.push('Inbound balance mismatch for ' + delivery.reference + ' / ' + line.sku);
    }
    if ((delivery.status === 'received') !== delivery.lines.every(line => line.remaining === 0) ||
      (delivery.status === 'open') !== book.openDeliveries.has(delivery.id)) issues.push('Inbound status mismatch for ' + delivery.reference);
  }
  if (correctionPostings.size) issues.push('Correction postings lack a matching receipt correction.');
  if (inboundPostings.size) issues.push('Inbound postings lack a matching delivery receipt.');
  const allocations = new Map();
  for (const order of book.orders.values()) {
    const active = book.openOrders.has(order);
    const sold = order.status === 'completed';
    const pendingUnits = reconcileClaims(book, order, claimPostings, issues);
    const exchanges = reconcileExchanges(order, exchangePostings, issues);
    let returnedCents = 0, releasedCents = 0;
    for (const line of order.lines) {
      const a = allocations.get(line.sku) ?? {reserved: 0, sold: 0, returned: 0, restocked: 0, writtenOff: 0};
      const fulfilled = sold ? (line.fulfilledQuantity ?? line.quantity) : 0;
      if (order.settlement) {
        const movement = settlementMovements.get(order.id)?.get(line.sku);
        const withheld = !!line.shortageCaseId;
        if (fulfilled !== (withheld ? 0 : line.quantity) || line.releasedQuantity !== line.quantity - fulfilled ||
          movement?.kind !== (withheld ? 'release' : 'fulfil') || movement?.caseId !== line.shortageCaseId ||
          movement?.deltaOnHand !== -fulfilled || movement?.deltaReserved !== -line.quantity)
          issues.push('Settlement mismatch for ' + order.id + ' / ' + line.sku);
        releasedCents += line.releasedQuantity * line.priceCents;
      }
      const returned = line.returnedQuantity ?? 0;
      const restocked = line.restockedQuantity ?? 0;
      const writtenOff = line.writtenOffQuantity ?? 0;
      const refund = returned * line.priceCents;
      const posting = returnLines.get(order.id)?.get(line.sku);
      const exchanged = exchanges.get(line.sku) ?? 0;
      if ((line.replacementIssuedQuantity ?? 0) !== exchanged || (line.defectiveWrittenOffQuantity ?? 0) !== exchanged)
        issues.push('Exchange quantity mismatch for ' + order.id + ' / ' + line.sku);
      a.exchanged = (a.exchanged ?? 0) + exchanged;
      const pending = line.pendingReturnQuantity ?? 0;
      if (pending !== (pendingUnits.get(line.sku) ?? 0) || pending + returned > fulfilled)
        issues.push('Return entitlement mismatch for ' + order.id + ' / ' + line.sku);
      if (returned > fulfilled || returned !== restocked + writtenOff ||
        returned !== (posting?.quantity ?? 0) || restocked !== (posting?.restocked ?? 0) ||
        writtenOff !== (posting?.writtenOff ?? 0) || refund !== (posting?.refundedCents ?? 0))
        issues.push('Return mismatch for ' + order.id + ' / ' + line.sku);
      returnedCents += refund;
      a.returned += returned;
      a.restocked += restocked;
      a.writtenOff += writtenOff;
      if (active) a.reserved += line.quantity;
      a.sold += fulfilled;
      allocations.set(line.sku, a);
    }
    const actual = money.get(order.id);
    const total = order.totalCents;
    const saleCents = sold ? total - releasedCents : 0;
    if (order.settlement && (order.settlement.paidCents !== saleCents || order.settlement.refundedCents !== releasedCents))
      issues.push('Settlement amount mismatch for ' + order.id);
    if (!actual || actual.fundedCents !== total || actual.heldCents !== (active ? total : 0) ||
      actual.paidCents !== saleCents - returnedCents ||
      actual.refundedCents !== (!active && !sold ? total : releasedCents + returnedCents) ||
      returnedCents !== (order.returnedCents ?? 0) ||
      ((order.settlement || returnedCents > 0) && order.netPaidCents !== saleCents - returnedCents))
      issues.push('Money mismatch for ' + order.id);
  }
  if (exchangePostings.size) issues.push('Exchange postings lack a matching shopper request.');
  if (claimPostings.size) issues.push('Refund postings lack a matching return request.');
  for (const item of book.catalog.values()) {
    const movements = stock.get(item.sku);
    const a = allocations.get(item.sku);
    if (['replacementIssuedQuantity','defectiveWrittenOffQuantity'].some(k =>
      (item[k] ?? 0) !== (movements?.[k] ?? 0) || (item[k] ?? 0) !== (a?.exchanged ?? 0)))
      issues.push('Exchange inventory mismatch for ' + item.sku);
    if (book.openShortages.get(item.sku) !== activeCases.get(item.sku) ||
      ['onHand','reserved','sold'].some(k => (movements?.[k] ?? 0) !== item[k]) ||
      ['returned', 'restocked', 'writtenOff'].some(k => (item[k] ?? 0) !== (a?.[k] ?? 0)) ||
      item.reserved !== (a?.reserved ?? 0) || item.sold !== (a?.sold ?? 0) || item.onHand < item.reserved)
      issues.push('Inventory mismatch for ' + item.sku);
  }
  return {ok: issues.length === 0, ...totals, issues};
}

export function merchantView(state) {
  const book = replay(state);
  const catalog = Array.from(book.catalog.values(), item => {
    const shortageCaseId = book.openShortages.get(item.sku);
    if (shortageCaseId) return {...item, available: 0, shortageCaseId};
    return {...item, available: item.onHand - item.reserved};
  });
  return {now: book.now, catalog, orders: [...book.orders.values()], entries: book.entries,
    ...(book.deliveries.size ? {deliveries: [...book.deliveries.values()]} : {}), reconciliation: reconcile(book)};
}
