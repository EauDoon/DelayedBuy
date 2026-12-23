import { merchantApply, merchantView, advancePreview, priceRevision, stocktakeReview, partialSettlementReview, returnableQuantity, deliveryReceiptLines } from '../core/merchant.mjs';
import { buildMerchantAudit, readMerchantBackup, recoveryPlan, merchantBackupByteLimit } from '../core/recovery.mjs';
import { readMerchant, changeMerchant, changeReviewedAdvance, changeReviewedPrice, restoreMerchant, subscribeMerchant } from './merchant-store.mjs';
import { icon } from './icons.js';
import { nextStep } from './merchant-guide.mjs';

const sgd = new Intl.NumberFormat('en-SG', { style: 'currency', currency: 'SGD', currencyDisplay: 'code' });
const clock = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
});
const desks = ['Shop', 'Operations', 'Receiving', 'Journal'];
const statuses = { cooling: 'Cooling off', ready: 'Ready to complete', completed: 'Completed', cancelled: 'Cancelled', expired: 'Expired' };

function esc(value) {
  return String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}
function money(cents) { return sgd.format(cents / 100); }
function stamp(ms) { return clock.format(ms) + ' UTC'; }
function action(label, attributes, primary = false) {
  return '<button type="button" class="btn ' + (primary ? 'black' : 'outline') + '" ' + attributes + '>' + label + '</button>';
}
function submit(label) { return '<button type="submit" class="btn black">' + label + '</button>'; }
function options(values, selected) {
  return values.map(([value, label]) => '<option value="' + esc(value) + '"' +
    (String(value) === String(selected) ? ' selected' : '') + '>' + esc(label) + '</option>').join('');
}
function hoursOptions(value) { return options([1, 24, 48].map(h => [h, h + (h === 1 ? ' hour' : ' hours')]), value); }
function table(headings, rows) {
  return '<div class="sb-scroll" tabindex="0" role="region" aria-label="' + esc(headings[0]) + ' table"><table><thead><tr>' +
    headings.map(h => '<th scope="col">' + h + '</th>').join('') + '</tr></thead><tbody>' +
    rows.map(cells => '<tr>' + cells.map(cell => '<td' + (/^-?(?:SGD|\d)/.test(cell) ? ' class="sb-figure"' : '') + '>' + cell + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
}
function lineSummary(lines) {
  return lines.map(l => esc(l.quantity) + ' × ' + esc(l.name) + ' @ ' + money(l.priceCents)).join('<br>');
}
function returnHistory(order) {
  if (!order.returns?.length) return '';
  const rows = order.returns.map(r => [stamp(r.at), esc(r.sku), r.quantity,
    r.disposition === 'restock' ? 'Restocked' : 'Written off', esc(r.reason), money(r.refundCents)]);
  return '<div class="sb-return-history"><h4>Return history</h4><p>Refunded after sale ' + money(order.returnedCents) +
    ' · Net paid ' + money(order.netPaidCents) + '</p>' +
    table(['Return time', 'SKU', 'Units', 'Disposition', 'Reason', 'Refund'], rows) + '</div>';
}
function remedyName(claim) { return claim.remedy === 'exchange' ? 'Identical replacement' : 'Cash refund'; }
function exchangeHistory(order) {
  if (!order.exchanges?.length) return '';
  const rows = order.exchanges.map(e => [stamp(e.at), esc(e.sku), e.defectiveWrittenOffQuantity, e.replacementIssuedQuantity,
    esc(e.claimId), '<a target="_blank" rel="noopener" href="#sandbox/exchange/' + esc(e.requestId) + '">' + esc(e.requestId) + '</a>']);
  const affected = order.lines.filter(l => l.replacementIssuedQuantity);
  return '<div class="sb-exchange-history"><h4>Replacement history</h4><p>Replacements retain the original paid entitlement. ' +
    affected.map(l => esc(l.sku) + ' currently eligible: ' + returnableQuantity(l)).join(' · ') + '.</p>' +
    table(['Issued at', 'SKU', 'Defective units written off', 'Replacements issued', 'Shopper request', 'Merchant decision / journal'], rows) + '</div>';
}
function requestHistory(order) {
  if (!order.returnRequests?.length) return '';
  const rows = order.returnRequests.map(r => [
    esc(r.id) + '<small>' + stamp(r.requestedAt) + '</small>', remedyName(r), esc(r.sku), r.quantity, money(r.priceCents), esc(r.reason),
    esc(r.status) + (r.decidedAt == null ? '' : '<small>' + stamp(r.decidedAt) + '</small>'),
    esc(r.decisionReason ?? '—'), esc(r.disposition ?? '—'), money(r.refundCents),
  ]);
  return '<div class="sb-request-history"><h4>Return requests</h4>' +
    table(['Request', 'Requested remedy', 'Item', 'Units', 'Locked unit price', 'Shopper reason', 'Status', 'Merchant reason', 'Disposition', 'Refund issued'], rows) + '</div>';
}
function requestForm(order, draft) {
  if (order.status !== 'completed') return '';
  const eligible = order.lines.filter(l => returnableQuantity(l) > 0);
  if (!eligible.length) return '';
  if (draft?.orderId !== order.id) return action('Request a return', 'data-sb="start-request" data-order="' + esc(order.id) + '"');
  const line = eligible.find(l => l.sku === draft.sku);
  if (!line) return '';
  const remaining = returnableQuantity(line);
  const cmd = draft.preview;
  const exchange = draft.remedy === 'replacement';
  return '<form id="sb-request-form"><h4>Request a return</h4><div class="sb-fields"><label>Purchased item <select id="sb-request-sku">' +
    options(eligible.map(l => [l.sku, l.sku + ' · ' + l.name]), draft.sku) + '</select></label>' +
    '<label>Requested remedy <select id="sb-request-remedy">' +
    options([['refund','Cash refund'], ['replacement','Identical replacement for a defective unit']], draft.remedy) + '</select></label>' +
    '<label>Requested quantity <input id="sb-request-quantity" type="number" min="1" step="1" max="' + remaining +
    '" value="' + esc(draft.quantity) + '" required></label><label>Shopper reason <input id="sb-request-reason" maxlength="80" required value="' +
    esc(draft.reason) + '"></label>' + submit('Review return request') + action('Close request form', 'data-sb="close-request"') +
    '</div><p>' + remaining + ' units eligible at the locked price of ' + money(line.priceCents) +
    ' each. Units with a pending request are already under review.</p></form><div id="sb-request-preview" tabindex="-1">' +
    (cmd ? '<div class="sb-quote"><h4>Review your return request</h4><p>Shopper ' + esc(cmd.actor) + ' · Receipt ' +
      esc(order.id) + '</p><p>' + cmd.quantity + ' × ' + esc(line.name) + ' at the original unit price of ' + money(line.priceCents) +
      '.</p><p>' + (exchange ? '<strong>Identical replacement.</strong> If accepted, the merchant will write off ' + cmd.quantity +
        ' defective units and issue ' + cmd.quantity + ' replacement units of ' + esc(line.sku) + '. Cash refund ' + money(0) +
        '. Replacement stock is checked at acceptance. Your original paid entitlement continues.' :
        '<strong>Cash refund.</strong> Refund if accepted: ' + money(cmd.quantity * line.priceCents) + '.') +
      '</p><p>Reason · ' + esc(cmd.reason) + '</p><p>Submitting places the requested units under review. The merchant can accept or reject your chosen remedy.</p><div class="sb-buttons">' +
      action('Submit return request', 'id="sb-request-confirm" data-sb="submit-request"', true) +
      action('Back to request', 'data-sb="back-request"') + '</div></div>' : '') + '</div>';
}
function pendingRequests(view) {
  return view.orders.flatMap(order => (order.returnRequests ?? []).filter(r => r.status === 'pending'));
}
function exchangeLimit(item, quantity) {
  if (item.shortageCaseId) return 'An active shortage pauses replacement dispatch for ' + item.sku + '.';
  if (item.available < quantity) return 'Insufficient replacement stock. Only ' + item.available + ' units of ' + item.sku + ' are allocatable.';
  return '';
}
function decisionEffect(cmd, claim, item) {
  if (cmd.decision === 'reject') return 'Reject the request. The refund is ' + money(0) +
    ' and inventory stays unchanged. The units become eligible for a future request.';
  if (cmd.type === 'decideExchange') return 'Accept the identical replacement. Write off ' + claim.quantity +
    ' defective units and issue ' + claim.quantity + ' sellable units of ' + esc(claim.sku) +
    ' from available stock. Allocatable units will fall from ' + item.available + ' to ' + (item.available - claim.quantity) +
    '. Cash refund <strong>' + money(0) + '</strong>. The shopper keeps the original paid entitlement.';
  return 'Accept and refund <strong>' + money(claim.quantity * claim.priceCents) + '</strong> in demo funds. ' +
    (cmd.disposition === 'restock' ? 'Add the accepted units back to sellable stock.' : 'Record the accepted units as unsellable.');
}
function returnQueue(view, draft) {
  const pending = pendingRequests(view);
  const claim = pending.find(r => r.id === draft.claimId);
  const header = '<section class="panel" id="sb-return-queue"><h2>Pending return requests</h2>';
  if (!claim) return header + '<p>No pending requests.</p></section>';
  const total = money(claim.quantity * claim.priceCents);
  const exchange = claim.remedy === 'exchange';
  const item = view.catalog.find(p => p.sku === claim.sku);
  const cmd = draft.preview;
  return header + '<form id="sb-decision-form"><label>Pending request <select id="sb-decision-request">' +
    options(pending.map(r => [r.id, r.sku + ' · ' + remedyName(r) + ' · Shopper ' + r.shopper + ' · ' + r.id]), claim.id) +
    '</select></label><p>Receipt ' + esc(claim.orderId) + ' · Requested ' + stamp(claim.requestedAt) +
    '</p><p>' + claim.quantity + ' × ' + esc(claim.sku) + ' at ' + money(claim.priceCents) + ' each.</p><p>Shopper’s remedy · <strong>' + remedyName(claim) + '</strong>. ' +
    (exchange ? 'Accepting will write off the defective units and issue the same SKU. Allocatable now: ' + item.available + '. Cash refund ' + money(0) +
      '. ' + esc(exchangeLimit(item, claim.quantity)) : 'Requested refund ' + total + '.') +
    '</p><p>Shopper reason · ' + esc(claim.reason) + '</p><div class="sb-fields"><label>Decision <select id="sb-decision-action" required>' +
    options([['','Choose a decision'],['accept','Accept return'],['reject','Reject return']], draft.decision) + '</select></label>' +
    (!exchange && draft.decision === 'accept' ? '<label>Stock disposition <select id="sb-decision-disposition" required>' +
      options([['','Choose a disposition'],['restock','Restock for sale'],['write-off','Write off as unsellable']], draft.disposition) + '</select></label>' : '') +
    '<label>Decision reason <input id="sb-decision-reason" maxlength="80" required value="' + esc(draft.reason) + '"></label>' +
    submit('Review decision') + '</div></form><div id="sb-decision-preview" tabindex="-1">' + (cmd ?
      '<div class="sb-quote"><h3>Review merchant decision</h3><p>Shopper ' + esc(claim.shopper) + ' · ' + claim.quantity + ' × ' +
      esc(claim.sku) + ' at ' + money(claim.priceCents) + ' each.</p><p>' + decisionEffect(cmd, claim, item) +
      '</p><p>Decision reason · ' + esc(cmd.reason) + '</p><div class="sb-buttons">' +
      action('Confirm decision', 'id="sb-decision-confirm" data-sb="confirm-decision"', true) + action('Back to decision', 'data-sb="back-decision"') +
      '</div></div>' : '') + '</div></section>';
}
function allocation(item) {
  return item.shortageCaseId ? '0 · paused<small>Book less held: ' + (item.onHand - item.reserved) + '</small>' : item.available;
}
function caseLink(id) {
  return '<a href="#sandbox/case/' + esc(id) + '" target="_blank" rel="noopener">Case ' + esc(id) + '</a>';
}
function fulfilledQuantity(line) { return line.fulfilledQuantity ?? line.quantity; }
function settlementReceipt(order) {
  const settlement = order.settlement;
  const rows = order.lines.map(line => [esc(line.name) + '<small>' + esc(line.sku) + '</small>', line.quantity,
    money(line.priceCents), fulfilledQuantity(line), line.releasedQuantity || 0, line.shortageCaseId ? caseLink(line.shortageCaseId) : '—']);
  return '<section class="sb-settlement"><h4>Available items purchased</h4><p>Shopper ' + esc(order.shopper) + ' confirmed on ' +
    stamp(settlement.at) + '.</p>' + table(['Item', 'Originally held', 'Locked price', 'Fulfilled', 'Released', 'Shortage'], rows) +
    '<p>Purchase paid ' + money(settlement.paidCents) + ' · Refunded on release ' + money(settlement.refundedCents) + '.</p></section>';
}
function availablePreview(view, order, review) {
  const rows = review.lines.map((line, i) => {
    const opened = line.caseId && view.entries.find(p => p.kind === 'shortage opened' && p.caseId === line.caseId);
    return [esc(order.lines[i].name) + '<small>' + esc(line.sku) + '</small>', line.quantity, money(line.priceCents),
      line.decision === 'buy' ? 'Purchase' : 'Release', money(line.quantity * line.priceCents),
      opened ? esc(opened.reason) + '<small>' + caseLink(line.caseId) + '</small>' : 'Available'];
  });
  const target = 'data-order="' + esc(order.id) + '"';
  return '<section class="sb-quote" id="sb-available-preview" tabindex="-1"><h4>Review your available items</h4><p>Receipt ' +
    esc(order.id) + ' · Original hold ' + money(order.totalCents) + '</p>' +
    table(['Original item', 'Units', 'Locked unit price', 'Decision', 'Line amount', 'Availability'], rows) +
    '<p><strong>Pay ' + money(review.paidCents) + ' · Refund ' + money(review.refundedCents) +
    '</strong></p><p>Confirming closes this entire reservation. The available items become a completed purchase. The shortage items are released and their held funds return to the shopper.</p>' +
    '<div class="sb-buttons">' + action('Confirm available items', 'id="sb-available-confirm" data-sb="confirm-available" ' + target, true) +
    action('Back to receipt', 'data-sb="back-available" ' + target) + '</div></section>';
}
function receipt(order, operator, catalog = [], previewHtml = '', requestDraft) {
  const open = order.status === 'cooling' || order.status === 'ready';
  const paused = open && order.lines.filter(l => catalog.some(p => p.sku === l.sku && p.shortageCaseId)).map(l => l.sku);
  const blocked = paused && paused.length > 0;
  const target = 'data-order="' + esc(order.id) + '"';
  const cancel = open ? action(operator ? 'Release reservation' : 'Cancel reservation', 'data-sb="cancel" ' + target) : '';
  const eligible = !operator && order.status === 'ready' && blocked && paused.length < order.lines.length;
  const review = eligible && !previewHtml ? action('Review available items', 'data-sb="review-available" ' + target) : '';
  const complete = !operator && open ? action('Complete purchase', 'data-sb="complete" ' + target +
    (order.status === 'ready' && !blocked ? '' : ' disabled'), true) : '';
  return '<article class="sb-receipt" data-receipt="' + esc(order.id) + '"><div class="sb-receipt-head"><h3>Shopper ' + esc(order.shopper) +
    ' · ' + (order.settlement ? 'Original hold ' : '') + money(order.totalCents) + '</h3><strong>' + esc(statuses[order.status]) + '</strong></div><p class="sb-ref">Receipt ' +
    esc(order.id) + '</p>' + (order.settlement ? settlementReceipt(order) : '<p>' + lineSummary(order.lines) + '</p>') + '<dl class="sb-dates"><div><dt>Reserved</dt><dd>' +
    stamp(order.createdAt) + '</dd></div><div><dt>Ready</dt><dd>' + stamp(order.readyAt) + '</dd></div><div><dt>Expires</dt><dd>' +
    stamp(order.expiresAt) + '</dd></div></dl>' + (blocked ? '<p>Completion paused for shortage on ' + esc(paused.join(', ')) +
      '. Your original expiry and cancellation option still apply.</p>' : '') + (open ? '<div class="sb-buttons">' + complete + review + cancel + '</div>' + previewHtml :
      '<p>Closed ' + stamp(order.closedAt) + ' by ' + esc(order.closedBy) + '.</p>') + returnHistory(order) + requestHistory(order) + exchangeHistory(order) +
      (operator ? '' : requestForm(order, requestDraft)) + '</article>';
}
function catalogItem(p, quantity, photo) {
  const sku = esc(p.sku), name = esc(p.name);
  const symbol = { TRAY: 'tray', MUG: 'mug' }[p.sku] ?? 'box';
  const stock = p.shortageCaseId ? 'Paused for a shortage' : p.available > 0 ? p.available + ' available' : 'None available';
  const step = (by, verb, symbolName) => '<button type="button" data-step="' + by + '" data-for="' + sku +
    '" aria-label="' + verb + ' one ' + name + '">' + icon(symbolName, 16) + '</button>';
  return '<li class="sb-item"><span class="sb-thumb">' + (photo && p.sku === 'ARC' ?
      '<img src="' + photo + '" width="1254" height="1254" alt="">' : icon(symbol, 30)) + '</span>' +
    '<div class="sb-item-copy"><strong>' + name + '</strong><small>' + sku + '</small></div>' +
    '<div class="sb-item-buy"><div class="sb-item-price"><strong>' + money(p.priceCents) + '</strong><small' + (p.available > 0 ? '' : ' class="sb-out"') + '>' + stock + '</small></div>' +
    '<div class="sb-stepper">' + step(-1, 'Remove', 'minus') + '<input id="sb-qty-' + sku + '" data-quantity="' + sku +
    '" aria-label="Quantity for ' + name + '" type="number" inputmode="numeric" min="0" max="99" step="1" value="' + esc(quantity) + '">' +
    step(1, 'Add', 'plus') + '</div></div></li>';
}
function basketTotal(view, basket) {
  let units = 0, cents = 0;
  for (const p of view.catalog) {
    const quantity = Number(basket.get(p.sku) || 0);
    if (!Number.isInteger(quantity) || quantity < 1) continue;
    units += quantity;
    cents += quantity * p.priceCents;
  }
  return units ? units + (units === 1 ? ' unit' : ' units') + ' in this basket · <strong>' + money(cents) + '</strong>' : 'Your basket is empty.';
}
function shop(view, shopper, cooling, basket, quote, available, requestDraft, photo) {
  const orders = view.orders.filter(o => o.shopper === shopper).reverse();
  return '<section class="panel"><h2>Shop the catalog</h2><form id="sb-basket"><div class="sb-fields"><label>Shopper <select id="sb-shopper">' +
    options([['A', 'Shopper A'], ['B', 'Shopper B']], shopper) + '</select></label><label>Cooling-off period <select id="sb-hours">' +
    hoursOptions(cooling) + '</select></label></div><ul class="sb-catalog">' +
    view.catalog.map(p => catalogItem(p, basket.get(p.sku) || 0, photo)).join('') + '</ul><div class="sb-basket-bar"><p id="sb-basket-total" aria-live="polite">' +
    basketTotal(view, basket) + '</p>' + submit('Review basket') + '</div></form><div id="sb-quote">' + quoteHtml(quote) + '</div></section><section class="panel" id="sb-receipts"><h2>Receipts for Shopper ' +
    esc(shopper) + '</h2>' + (orders.length ? orders.map(o => receipt(o, false, view.catalog,
      available?.orderId === o.id ? availablePreview(view, o, available.review) : '', requestDraft)).join('') : '<p>No reservations yet.</p>') + '</section>';
}
function quoteHtml(quote) {
  if (!quote) return '';
  const amount = quote.lines.reduce((sum, l) => sum + l.priceCents * l.quantity, 0);
  return '<div class="sb-quote"><h3>Review your reservation</h3><p>' + lineSummary(quote.lines) + '</p><p><strong>' + money(amount) +
    ' in demo funds</strong> and the listed units will be held for Shopper ' + quote.shopper + '. You can complete after ' + quote.coolingHours +
    (quote.coolingHours === 1 ? ' simulated hour' : ' simulated hours') + '. An uncompleted reservation expires 24 hours later with a full simulated refund.</p>' +
    '<p>Ready ' + stamp(quote.quotedAt + quote.coolingHours * 3_600_000) + ' · Expires ' +
    stamp(quote.quotedAt + (quote.coolingHours + 24) * 3_600_000) + '</p>' +
    action('Reserve basket', 'data-sb="reserve"', true) + '</div>';
}
function saleLine(view, draft) {
  const sales = view.orders.filter(o => o.status === 'completed').reverse();
  const order = sales.find(o => o.id === draft.orderId) ?? sales[0];
  const sold = order?.lines.filter(l => fulfilledQuantity(l) > 0) ?? [];
  const line = sold.find(l => l.sku === draft.sku) ??
    sold.find(l => returnableQuantity(l) > 0) ?? sold[0];
  return { sales, order, sold, line };
}
function returnDesk(view, draft, reviewed) {
  const { sales, order, sold, line } = saleLine(view, draft);
  const heading = '<h2>Sale returns</h2>';
  if (!order) return heading + '<p>Complete a purchase to review a return against its receipt.</p>';
  const available = returnableQuantity(line);
  const saleOptions = sales.map(o => [o.id, 'Shopper ' + o.shopper + ' · ' + money(o.settlement?.paidCents ?? o.totalCents) + ' · ' + o.id]);
  const skuOptions = sold.map(l => [l.sku, l.sku + ' · ' + l.name]);
  return heading + '<form id="sb-return-form"><div class="sb-fields"><label>Sale receipt <select id="sb-return-order">' +
    options(saleOptions, order.id) + '</select></label><label>Purchased item <select id="sb-return-sku">' +
    options(skuOptions, line.sku) + '</select></label></div><p>' + available + ' of ' + fulfilledQuantity(line) + ' purchased units returnable at ' +
    money(line.priceCents) + ' per unit on the original receipt. ' + (line.pendingReturnQuantity || 0) + ' units pending merchant review.</p>' + (available > 0 ?
    '<div class="sb-fields"><label>Return quantity <input id="sb-return-quantity" type="number" min="1" step="1" max="' + available +
    '" value="' + esc(draft.quantity) + '" required></label><label>Stock disposition <select id="sb-return-disposition">' +
    options([['restock','Restock for sale'], ['write-off','Write off as unsellable']], draft.disposition) +
    '</select></label><label>Reason for return <input id="sb-return-reason" maxlength="80" value="' + esc(draft.reason) +
    '" required></label>' + submit('Review return') + '</div>' : (line.pendingReturnQuantity ? '<p>All remaining units are in the request queue.</p>' : '<p>This line has been fully returned.</p>')) +
    '</form><div id="sb-return-preview" tabindex="-1">' + (reviewed ? returnPreview(reviewed) : '') + '</div>' + receipt(order, true);
}
function returnPreview(reviewed) {
  const { command, priceCents, shopper, name } = reviewed;
  const total = command.quantity * priceCents;
  return '<div class="sb-quote"><h3>Review sale return</h3><p>Refund Shopper ' + esc(shopper) + ' <strong>' + money(total) +
    '</strong> in demo funds for ' + command.quantity + ' × ' + esc(name) + ' (' + esc(command.sku) + ') at the locked price of ' +
    money(priceCents) + ' each.</p><p>Receipt ' + esc(command.orderId) + ' · ' +
    (command.disposition === 'restock' ? 'Add the units back to available stock.' : 'Record the units as unsellable.') +
    '</p><p>Return reason · ' + esc(command.reason) + '</p><div class="sb-buttons">' +
    action('Confirm return', 'id="sb-return-confirm" data-sb="confirm-return"', true) +
    action('Cancel return preview', 'data-sb="discard-return"') + '</div></div>';
}
// Any SKU posting is a new observation boundary, including an exact count or a
// write-off with no on-hand movement. A SKU that has no postings starts at zero.
function stockRevisions(view) {
  const revisions = new Map();
  for (const row of view.entries) if (row.sku) revisions.set(row.sku, row.seq);
  return revisions;
}
function stocktakeTable(rows) {
  return table(['SKU', 'Book on hand', 'Held', 'Counted', 'Variance', 'Available after'],
    rows.map(r => [esc(r.sku), r.recorded, r.reservedAtCount, r.counted, r.deltaOnHand, r.counted - r.reservedAtCount]));
}
function stocktakeDesk(view, draft) {
  const revisions = stockRevisions(view);
  const counts = view.catalog.map(p => {
    const seq = revisions.get(p.sku) || 0;
    const observation = draft.counts.get(p.sku);
    const sku = esc(p.sku);
    const stale = observation && observation.expectedSeq !== seq;
    const input = '<input type="number" min="0" max="100000" step="1" id="sb-count-' + sku +
      '" aria-label="Physical count for ' + sku + '" data-count-sku="' + sku + '" data-seq="' + seq +
      '" value="' + esc(observation?.value ?? '') + '">' + (stale ? '<small>Stock history changed.</small>' +
      action('Recount ' + sku, 'id="sb-recount-' + sku + '" data-recount="' + sku + '"') : '');
    return [sku + '<small>' + esc(p.name) + '</small>', p.onHand, p.reserved, input];
  });
  const preview = draft.reviewed;
  return '<section class="panel" id="sb-stocktake"><h2>Physical stocktake</h2>' +
    '<p>Select the quantity field before counting each item. Count all sellable units on hand, including held units. Exclude unsellable items.</p>' +
    '<p>Enter up to 12 SKU counts. A blank skips the item. Enter 0 when the physical count is zero.</p>' +
    '<form id="sb-stocktake-form">' + table(['Item', 'Book on hand', 'Held', 'Physical count'], counts) +
    '<div class="sb-fields"><label>Count note <input id="sb-stocktake-note" maxlength="80" required value="' +
    esc(draft.note) + '" placeholder="e.g. Closing shelf count"></label>' + submit('Review stocktake') +
    '</div></form>' + (draft.shortSku ? '<p id="sb-count-exception">' + esc(draft.shortSku) + ' requires a shortage review. ' +
    action('Open shortage desk', 'data-sb="open-shortage-desk"') + '</p>' : '') + '<div id="sb-stocktake-preview" tabindex="-1">' + (preview ?
    '<div class="sb-quote"><h3>Review stocktake</h3><p>' + preview.rows.length + ' of ' + view.catalog.length + ' catalog SKUs selected. ' +
    'Confirm to post the observed counts together. Money balances stay the same.</p>' + stocktakeTable(preview.rows) +
    '<p>Count note · ' + esc(preview.command.reason) + '</p><div class="sb-buttons">' +
    action('Confirm stocktake', 'id="sb-stocktake-confirm" data-sb="confirm-stocktake"', true) +
    action('Cancel stocktake preview', 'data-sb="cancel-stocktake"') + '</div></div>' : '') + '</div></section>';
}
function stocktakeHistory(view) {
  const batches = new Map();
  for (const entry of view.entries) {
    if (entry.kind !== 'stocktake') continue;
    if (!batches.has(entry.requestId)) batches.set(entry.requestId, []);
    batches.get(entry.requestId).push(entry);
  }
  const recent = [...batches.values()].reverse().slice(0, 25);
  return '<section class="panel" id="sb-stocktake-history"><h2>Stocktake history</h2>' + (recent.length ?
    '<p>Latest ' + recent.length + ' of ' + batches.size + ' stocktakes. Each table covers the SKUs counted in that session.</p>' +
    recent.map(rows => '<article class="sb-receipt"><h3>' + stamp(rows[0].at) + ' · ' + rows.length +
      (rows.length === 1 ? ' SKU counted' : ' SKUs counted') + '</h3><p>Count note · ' + esc(rows[0].reason) +
      '</p><p class="sb-ref">Stocktake ' + esc(rows[0].requestId) + '</p>' + stocktakeTable(rows) + '</article>').join('') :
    '<p>No stocktakes recorded.</p>') + '</section>';
}
function affectedReceipts(view, sku) {
  const rows = [];
  for (const order of view.orders) {
    if (order.status !== 'ready' && order.status !== 'cooling') continue;
    const line = order.lines.find(l => l.sku === sku);
    if (line) rows.push([esc(order.id), esc(order.shopper), line.quantity, esc(statuses[order.status]), stamp(order.expiresAt)]);
  }
  return rows.length ? table(['Receipt', 'Shopper', 'Units held', 'Status', 'Original expiry'], rows) : '<p>No open receipts for this SKU.</p>';
}
function caseReview(view, item, draft) {
  const command = draft.preview;
  if (!command) return '';
  const resolving = command.type === 'resolveShortage';
  return '<div class="sb-quote"><h3>' + (resolving ? 'Review resolution' : 'Review shortage report') + '</h3><p>' +
    esc(item.sku) + ' · Counted ' + command.counted + ' sellable units, with ' + item.reserved + ' held and ' + item.onHand + ' on the books.</p><p>' +
    (resolving ? 'Set book stock to the verified count and resume allocations with ' + (command.counted - item.reserved) +
      ' units available. Eligible receipts can complete again.' :
      'Pause new allocations of this SKU and completion of baskets containing it. Held units, book stock and original receipt deadlines stay in place.') +
    ' No demo funds move.</p><p>Reason · ' + esc(command.reason) + '</p>' + affectedReceipts(view, item.sku) + '<div class="sb-buttons">' +
    action(resolving ? 'Confirm resolution' : 'Confirm shortage', 'id="sb-shortage-confirm" data-sb="confirm-case"', true) +
    action('Cancel case preview', 'data-sb="cancel-case"') + '</div></div>';
}
function shortageDesk(view, draft) {
  const item = view.catalog.find(p => p.sku === draft.sku) ?? view.catalog[0];
  const revision = stockRevisions(view).get(item.sku) || 0;
  const stale = draft.expectedSeq != null && draft.expectedSeq !== revision;
  const open = view.entries.filter(p => p.kind === 'shortage opened' &&
    view.catalog.some(i => i.sku === p.sku && i.shortageCaseId === p.caseId));
  return '<section id="sb-shortages" class="panel"><h2>Shortage desk</h2><div id="sb-shortage-active"><h3>Active cases</h3>' +
    (open.length ? open.map(e => '<article class="sb-receipt"><h4>' + esc(e.sku) + ' · Allocations paused</h4><p class="sb-ref">Case ' +
      esc(e.caseId) + ' · Reported ' + stamp(e.at) + '</p><p>Observed ' + e.counted + ' against ' + e.reservedAtCount +
      ' held and ' + e.recorded + ' book units. ' + esc(e.reason) + '</p>' + affectedReceipts(view, e.sku) +
      '<p>Original deadlines continue. The shopper can cancel or the operator can release an open reservation.</p></article>').join('') :
      '<p>No open shortages.</p>') + '</div><form id="sb-shortage-form"><h3>Report or resolve a count</h3>' +
    '<p>Choose the SKU and focus the count field before counting sellable stock, including held units. For an open case, record any new delivery in Adjust stock, then recount.</p>' +
    '<div class="sb-fields"><label>Case SKU <select id="sb-shortage-sku">' + options(view.catalog.map(p => [p.sku, p.sku + ' · ' + p.name]), item.sku) +
    '</select></label><label>Observed sellable units <input id="sb-shortage-count" data-seq="' + revision + '" type="number" required min="0" max="100000" step="1" value="' +
    esc(draft.count) + '"></label><label>Case reason <input id="sb-shortage-reason" required maxlength="80" value="' + esc(draft.reason) +
    '"></label>' + submit(item.shortageCaseId ? 'Review resolution' : 'Review shortage') + '</div>' +
    '<p>Book on hand ' + item.onHand + ' · Held ' + item.reserved + ' · Allocatable ' + item.available + '.</p>' +
    (stale ? '<p>This SKU changed during the count. Start a fresh physical observation.</p>' : '') +
    action('Start fresh count', 'id="sb-shortage-recount" data-sb="fresh-case-count"') +
    '</form><div id="sb-shortage-preview" tabindex="-1">' + caseReview(view, item, draft) + '</div></section>';
}
function shortageHistory(view, linkedCase) {
  const cases = new Map();
  for (const e of view.entries) {
    if (e.kind === 'shortage opened') cases.set(e.caseId, { opened: e });
    if (e.kind === 'shortage resolved') cases.get(e.caseId).closed = e;
  }
  const recent = linkedCase ? (cases.has(linkedCase) ? [cases.get(linkedCase)] : []) : [...cases.values()].reverse().slice(0, 25);
  return '<section class="panel" id="sb-shortage-history" tabindex="-1"><h2>Shortage case history</h2>' + (recent.length ?
    (linkedCase ? '' : '<p>Latest ' + recent.length + ' of ' + cases.size + ' cases.</p>') + recent.map(({ opened, closed }) =>
      '<article class="sb-receipt"><h3>' + esc(opened.sku) + ' · ' + (closed ? 'Resolved' : 'Open') + '</h3><p class="sb-ref">Case ' +
      esc(opened.caseId) + '</p>' + table(['Action', 'Time', 'Book before', 'Held', 'Observed', 'Book movement', 'Reason'],
        (closed ? [opened, closed] : [opened]).map(e => [esc(e.kind), stamp(e.at), e.recorded, e.reservedAtCount, e.counted,
          e.deltaOnHand, esc(e.reason)])) + '</article>').join('') : '<p>' + (linkedCase ? 'This case is unavailable in this browser’s journal.' : 'No cases recorded.') + '</p>') + '</section>';
}
function repriceForm(view, draft) {
  const item = view.catalog.find(p => p.sku === draft.sku) ?? view.catalog[0];
  const choices = options(view.catalog.map(p => [p.sku, p.sku + ' · ' + p.name]), item.sku);
  const preview = draft.review ? '<div class="sb-quote"><p>' + esc(item.sku) + ' · Change ' + money(item.priceCents) +
    ' to <strong>' + money(draft.review.priceCents) + '</strong>. Existing reservations keep their quoted price.</p>' +
    action('Confirm price change', 'data-sb="confirm-price"', true) + action('Cancel price change', 'data-sb="cancel-price"') + '</div>' : '';
  return '<form id="sb-reprice"><h3>Reprice an item</h3><label>Item <select id="sb-price-sku">' + choices +
    '</select></label><p>Current unit price <strong id="sb-current-price">' + money(item.priceCents) +
    '</strong></p><label>New unit price (SGD) <input id="sb-price" type="number" min="0.01" max="100000" step="0.01" required value="' +
    esc(draft.raw) + '"></label>' + submit('Review price change') + '<div id="sb-price-preview" tabindex="-1">' + preview + '</div></form>';
}
function clockImpact(view, hours) {
  const {target, due, refundCents} = advancePreview(view, hours);
  const heading = 'By ' + stamp(target) + ', ';
  if (!due.length) return '<p>No reservations expire by ' + stamp(target) + '. <strong>' + money(0) + '</strong> refunded.</p>';
  const rows = due.map(order => [esc(order.id), 'Shopper ' + esc(order.shopper), stamp(order.expiresAt),
    order.lines.map(line => line.quantity + ' × ' + esc(line.sku)).join('<br>'), money(order.totalCents)]);
  return '<div class="sb-quote"><p>' + heading + due.length +
    (due.length === 1 ? ' reservation will have expired.' : ' reservations will have expired.') +
    ' Total simulated refund <strong>' + money(refundCents) + '</strong>.</p>' +
    table(['Receipt', 'Shopper', 'Expires', 'Hold released', 'Refund'], rows) + '</div>';
}

function operations(view, draft, reviewed, stocktake, shortage, decision, price) {
  const skuOptions = options(view.catalog.map(p => [p.sku, p.sku + ' · ' + p.name]));
  const priceInput = ' type="number" min="0.01" max="100000" step="0.01" required';
  const stock = table(['Item', 'Price', 'On hand', 'Reserved', 'Allocatable', 'Gross sold', 'Cash returns', 'Restocked', 'Cash returns written off', 'Replacements issued', 'Defects written off'], view.catalog.map(p =>
    [esc(p.name) + '<small>' + esc(p.sku) + '</small>', money(p.priceCents), p.onHand, p.reserved, allocation(p), p.sold, p.returned || 0, p.restocked || 0, p.writtenOff || 0, p.replacementIssuedQuantity || 0, p.defectiveWrittenOffQuantity || 0]));
  const open = view.orders.filter(o => o.status === 'cooling' || o.status === 'ready').sort((a,b) => a.expiresAt - b.expiresAt);
  const sections = [['sb-inventory', 'Inventory'], ['sb-stocktake', 'Stocktake'], ['sb-shortages', 'Shortages'],
    ['sb-queue', 'Reservations'], ['sb-return-queue', 'Return requests'], ['sb-returns', 'Sale returns'], ['sb-time-desk', 'Time']];
  return '<div class="sb-jump" role="group" aria-label="Jump to a section">' + sections.map(([id, label]) =>
      '<button type="button" data-sb="section" data-target="' + id + '">' + label + '</button>').join('') + '</div>' +
    '<section class="panel" id="sb-inventory"><h2>Inventory</h2>' + stock + '<div class="sb-grids"><form id="sb-stock"><h3>Adjust stock</h3>' +
    '<label>Item <select id="sb-stock-sku">' + skuOptions + '</select></label><label>Units received (+) or written off (−) <input id="sb-stock-delta" type="number" min="-1000" max="1000" step="1" required></label>' +
    '<label>Movement reason <input id="sb-stock-reason" maxlength="80" required placeholder="e.g. Delivery received"></label>' + submit('Record movement') +
    '</form>' + repriceForm(view, price) + '<form id="sb-list"><h3>List a new item</h3><label>SKU <input id="sb-new-sku" maxlength="24" required placeholder="e.g. VASE"></label>' +
    '<label>Item name <input id="sb-new-name" maxlength="80" required></label><label>Unit price (SGD) <input id="sb-new-price"' + priceInput + '></label>' +
    submit('List item') + '</form></div></section>' + stocktakeDesk(view, stocktake) + shortageDesk(view, shortage) + '<section class="panel" id="sb-queue"><h2>Open reservations</h2><p>Earliest expiry first. Releasing a reservation returns its stock and demo funds.</p>' +
    (open.length ? open.map(o => receipt(o, true, view.catalog)).join('') : '<p>Queue empty.</p>') + '</section>' +
    returnQueue(view, decision) + '<section class="panel" id="sb-returns">' + returnDesk(view, draft, reviewed) + '</section>' +
    '<section class="panel" id="sb-time-desk"><h2>Simulation clock</h2><p>Time moves only when you advance it. All shoppers share this clock.</p>' +
    '<form id="sb-clock"><div class="sb-fields"><label>Advance by <select id="sb-advance">' + hoursOptions(1) + '</select></label></div>' +
    '<div id="sb-clock-impact" aria-live="polite"></div>' +
    '<button type="submit" class="btn black" aria-describedby="sb-clock-impact">Advance clock</button></form></section>';
}
function recoveryPanel(recovery) {
  const picker = '<section class="panel" id="sb-recovery"><h2>Recover a journal</h2>' +
    '<p>Choose a DelayedBuy merchant audit from this device. A recovery can append missing commands when the histories match.</p>' +
    '<label for="sb-recovery-file">Audit JSON file</label><input type="file" id="sb-recovery-file" accept=".json,application/json">';
  const cancel = action('Cancel preview', 'id="sb-recovery-cancel" data-sb="cancel-preview"');
  let detail = '';
  if (recovery?.loading) {
    detail = '<p>Checking ' + esc(recovery.name) + '…</p>' + cancel;
  } else if (recovery) {
    const { plan, result } = recovery;
    const next = result.reconciliation;
    const open = result.orders.filter(o => ['ready', 'cooling'].includes(o.status));
    const nextExpiry = open.reduce((first, o) => Math.min(first, o.expiresAt), Infinity);
    const summary = plan.mode === 'identical' ? 'This journal is already present. No restore is needed.' :
      plan.mode === 'new' ? 'This store has no accepted commands. Confirm to recover the saved journal.' :
      'The saved journal continues the local history. Confirm to append its missing commands.';
    detail = '<h3>Recovery preview</h3><p>' + esc(recovery.name) + ' · ' + summary + '</p>' +
      '<p>Local history has ' + plan.existing + ' commands. The audit has ' + plan.incoming + ', with ' + plan.missing + ' to append.</p>' +
      '<p>The recovered store contains ' + result.catalog.length + ' catalog items, ' + result.orders.length + ' receipts (' +
      open.length + ' open), ' + result.entries.length + ' journal postings.</p><dl class="sb-totals">' +
      ['funded','held','paid','refunded'].map(k => '<div><dt>' + k + '</dt><dd>' + money(next[k + 'Cents']) + '</dd></div>').join('') +
      '</dl><p>Simulation time is ' + stamp(result.now) + (open.length ? '. The next reservation expires at ' + stamp(nextExpiry) : '') +
      '</p><div class="sb-buttons">' + (plan.missing ? action('Confirm restore', 'id="sb-recovery-confirm" data-sb="restore"', true) : '') + cancel + '</div>';
  }
  return picker + '<div id="sb-recovery-preview" tabindex="-1">' + detail + '</div></section>';
}
function deliveryLines(lines) {
  return table(['SKU', 'Expected', 'Accepted', 'Damaged', 'Outstanding'], lines.map(l =>
    [esc(l.sku), l.expected, l.accepted, l.damaged, l.remaining]));
}
function deliveryHistory(deliveries, selected) {
  const recent = [...deliveries].reverse().slice(0, 25);
  if (selected && !recent.includes(selected)) recent.push(selected);
  return '<section class="panel" id="sb-inbound-history"><h2>Delivery history</h2>' + (recent.length ?
    '<p>Showing ' + recent.length + ' of ' + deliveries.length + ' deliveries. Select an older reference to see its full record.</p>' +
    recent.map(d => '<article class="sb-receipt"><h3>' + esc(d.reference) + ' · ' + esc(d.status) +
      '</h3><p>Opened ' + stamp(d.openedAt) + (d.closedAt == null ? '' : ' · Closed ' + stamp(d.closedAt)) +
      '</p>' + (d.closeReason ? '<p>Closed short · ' + esc(d.closeReason) + '</p>' : '') + deliveryLines(d.lines) +
      (d.receipts.length ? table(['Original packing slip', 'Received', 'SKU', 'Originally accepted', 'Originally damaged'], d.receipts.flatMap(r =>
        r.lines.map(l => [esc(r.slip), stamp(r.at), esc(l.sku), l.accepted, l.damaged]))) : '<p>No packing slips recorded.</p>') + '</article>').join('') :
    '<p>No deliveries recorded.</p>') + '</section>';
}
function deliveryPreview(review) {
  if (!review) return '';
  const { cmd, result } = review;
  let summary;
  if (cmd.type === 'openDelivery') {
    summary = '<h3>Review expected delivery</h3><p>Open ' + esc(result.reference) +
      ' for the expected quantities below. Shelf stock changes when a packing slip is received.</p>';
  } else if (cmd.type === 'receiveDelivery') {
    summary = '<h3>Review packing slip ' + esc(cmd.slip) + '</h3><p>Receive against ' + esc(result.reference) +
      '. Accepted units go on the shelf. Damaged units count toward the delivery and stay outside sellable stock.</p>' +
      table(['SKU on this slip', 'Add to shelf', 'Damaged'], cmd.lines.map(l => [esc(l.sku), l.accepted, l.damaged])) +
      '<p>' + (result.status === 'received' ? 'This slip completes the delivery.' : 'The delivery stays open for the remaining units.') + '</p>';
  } else {
    summary = '<h3>Review short close</h3><p>Close ' + esc(result.reference) + ' with the outstanding units below. ' +
      'Later packing slips cannot be added. Shelf counts stay unchanged.</p><p>Reason · ' + esc(cmd.reason) + '</p>';
  }
  return '<div class="sb-quote">' + summary + '<h4>Delivery balances after confirmation</h4>' + deliveryLines(result.lines) +
    '<p>This action preserves payment balances and existing shortage cases.</p><div class="sb-buttons">' +
    action(cmd.type === 'openDelivery' ? 'Confirm expected delivery' : cmd.type === 'receiveDelivery' ? 'Confirm packing slip' : 'Confirm short close',
      'data-sb="inbound-confirm" id="sb-inbound-confirm"', true) +
    action('Back to entry', 'data-sb="inbound-back" id="sb-inbound-back"') + '</div></div>';
}
function inboundCount(kind, sku, values, stale = false) {
  return '<input id="sb-' + kind + '-' + esc(sku) + '" data-inbound-kind="' + kind + '" data-sku="' + esc(sku) +
    '" aria-label="' + kind + ' units for ' + esc(sku) + '" type="number" min="' + (kind === 'expected' ? 1 : 0) +
    '" max="1000" step="1" value="' + esc(values.get(sku) ?? '') + '"' + (stale ? ' readonly' : '') + '>';
}
function correctionHistory(delivery) {
  const rows = (delivery.corrections ?? []).flatMap(c => c.lines.map(l => [
    stamp(c.at), esc(c.slip), esc(l.sku), l.beforeAccepted + ' → ' + l.accepted,
    l.beforeDamaged + ' → ' + l.damaged, (l.deltaOnHand > 0 ? '+' : '') + l.deltaOnHand, esc(c.reason)
  ]));
  return '<div id="sb-correction-history"><h3>Classification history</h3>' +
    (rows.length ? table(['Recorded', 'Original slip', 'SKU', 'Accepted before → after', 'Damaged before → after', 'Shelf change', 'Reason'], rows) :
      '<p>No classification corrections recorded for this delivery.</p>') + '</div>';
}
function correctionDesk(view, delivery, draft) {
  if (!delivery?.receipts.length) return '';
  const receipt = delivery.receipts.find(r => r.requestId === draft.receiptId);
  if (!receipt) return '';
  const lines = deliveryReceiptLines(delivery, receipt.requestId);
  const fields = lines.map(l => {
    const total = l.originalAccepted + l.originalDamaged;
    const input = '<input type="number" min="0" max="' + total + '" step="1" id="sb-corrected-' + esc(l.sku) +
      '" data-correction-sku="' + esc(l.sku) + '" aria-label="Corrected accepted units for ' + esc(l.sku) + '" value="' +
      esc(draft.values.get(l.sku) ?? '') + '"' + (draft.stale ? ' readonly' : '') + '>';
    return [esc(l.sku), total, l.originalAccepted + ' / ' + l.originalDamaged, l.accepted + ' / '+ l.damaged, input];
  });
  let preview = '';
  if (draft.review) {
    const rows = draft.review.rows.map(l => {
      const item = view.catalog.find(p => p.sku === l.sku);
      return [esc(l.sku), l.beforeAccepted + ' → ' + l.accepted, l.beforeDamaged + ' → ' + l.damaged,
        (l.deltaOnHand > 0 ? '+' : '') + l.deltaOnHand, item.onHand + ' → ' + (item.onHand + l.deltaOnHand), item.reserved];
    });
    preview = '<div class="sb-quote"><h3>Review classification correction</h3><p>' + esc(delivery.reference) + ' · Packing slip ' +
      esc(receipt.slip) + '</p>' + table(['SKU','Accepted','Damaged','Shelf change','On hand','Reserved'],rows) +
      '<p>Reason · ' + esc(draft.review.cmd.reason) + '</p><div class="sb-buttons">' +
      action('Confirm classification correction','id="sb-correction-confirm" data-sb="confirm-correction"',true) +
      action('Back to entry','id="sb-correction-back" data-sb="back-correction"') + '</div></div>';
  }
  return '<section class="panel" id="sb-correction"><h2>Correct a packing slip</h2><p>Use the inspection result for units on the original slip. ' +
    'Enter the corrected sellable count for each affected item. The remaining units on that slip count as damaged. Leave other SKUs blank.</p>' +
    '<label>Posted packing slip <select id="sb-correction-slip">' + options(delivery.receipts.map(r => [r.requestId, r.slip]),receipt.requestId) +
    '</select></label><form id="sb-correction-form">' + table(['SKU','Units received','Original accepted / damaged','Current accepted / damaged','Corrected accepted'],fields) +
    '<label>Inspection reason <input id="sb-correction-reason" required maxlength="80" value="' + esc(draft.reason) + '"' + (draft.stale ? ' readonly' : '') + '></label>' +
    (draft.stale ? '<p>The slip or shelf changed. Inspect the affected units again before entering a fresh correction.</p>' +
      action('Start fresh correction','id="sb-correction-restart" data-sb="restart-correction"') : submit('Review classification correction')) +
    '</form><div id="sb-correction-preview" tabindex="-1">' + preview + '</div>' + correctionHistory(delivery) + '</section>';
}
function receiving(view, draft, correction) {
  const deliveries = view.deliveries ?? [];
  const selected = deliveries.find(d => d.id === draft.id);
  const open = selected?.status === 'open';
  const queue = [...deliveries].reverse().map(d => [d.id, d.reference + ' · ' + d.status]);
  const selectedPanel = '<section class="panel"><h2>Receive a delivery</h2>' + (deliveries.length ?
    '<label>Delivery reference <select id="sb-inbound-select">' + options(queue, draft.id) + '</select></label>' +
    (open ? '<form id="sb-slip-form"><label>Packing slip <input id="sb-inbound-slip" maxlength="80" required value="' +
      esc(draft.slip) + '"' + (draft.stale ? ' readonly' : '') + '></label>' +
      table(['SKU', 'Outstanding', 'Accepted (sellable)', 'Damaged'], selected.lines.filter(l => l.remaining > 0).map(l =>
        [esc(l.sku), l.remaining, inboundCount('accepted', l.sku, draft.accepted, draft.stale),
          inboundCount('damaged', l.sku, draft.damaged, draft.stale)])) +
      (draft.stale ? '<p>The delivery changed after you started. Check the latest balances and re-enter this slip.</p>' +
        action('Start fresh packing slip', 'data-sb="inbound-restart" id="sb-inbound-restart"') : submit('Review packing slip')) +
      '</form><form id="sb-close-delivery-form"><h3>Close with a shortfall</h3><label>Reason for closing short <input id="sb-inbound-reason" maxlength="80" required value="' +
      esc(draft.reason) + '"></label>' + submit('Review short close') + '</form>' : '<p>This delivery is closed. Its balances and slips appear in Delivery history.</p>') :
    '<p>Open an expected delivery before recording a slip.</p>') + '</section>';
  return '<section class="panel"><h2>Expected delivery</h2><p>Enter expected units for up to 12 items. Leave other items blank.</p>' +
    '<form id="sb-expected-form"><label>Inbound reference <input id="sb-inbound-ref" maxlength="80" required value="' +
    esc(draft.reference) + '"></label>' + table(['Catalog item', 'Expected units'], view.catalog.map(p =>
      [esc(p.sku) + '<small>' + esc(p.name) + '</small>', inboundCount('expected', p.sku, draft.expected)])) +
    submit('Review expected delivery') + '</form></section>' + selectedPanel +
    '<div id="sb-inbound-preview" tabindex="-1">' + deliveryPreview(draft.review) + '</div>' + correctionDesk(view, selected, correction) + deliveryHistory(deliveries, selected);
}
function settlementHistory(view) {
  const orders = view.orders.filter(o => o.settlement).sort((a,b) => b.settlement.at - a.settlement.at);
  return '<section class="panel" id="sb-settlement-history"><h2>Shopper settlement history</h2>' +
    (orders.length ? '<p>Latest ' + Math.min(25, orders.length) + ' of ' + orders.length + ' available-item purchases.</p>' +
      orders.slice(0,25).map(o => '<article class="sb-receipt"><h3>Receipt ' + esc(o.id) + '</h3>' + settlementReceipt(o) +
        '<p>Later sale returns ' + money(o.returnedCents || 0) + ' · Net paid ' + money(o.netPaidCents) + '.</p></article>').join('') :
      '<p>No available-item purchases recorded.</p>') + '</section>';
}
function exchangeJournal(view, linked) {
  const exchanges = view.orders.flatMap(order => (order.exchanges ?? []).map(e => ({ order, e })));
  const included = linked ? exchanges.filter(x => x.e.requestId === linked) : exchanges;
  const recent = included.sort((a,b) => b.e.at - a.e.at).slice(0, 25);
  const postings = new Map();
  for (const p of view.entries) {
    if (p.kind !== 'exchange write-off' && p.kind !== 'replacement issued') continue;
    if (!postings.has(p.claimId)) postings.set(p.claimId, []);
    postings.get(p.claimId).push(p);
  }
  return '<section class="panel" id="sb-exchange-history" tabindex="-1"><h2>Identical replacements</h2>' + (recent.length ?
    '<p>Showing ' + recent.length + ' of ' + exchanges.length + ' accepted exchanges. Each decision links the defect write-off to the replacement dispatch. Demo funds stay unchanged.</p>' +
    recent.map(({order,e}) => '<article class="sb-receipt"><h3>' + esc(e.sku) + ' · Shopper ' + esc(order.shopper) + '</h3><p>Receipt ' + esc(order.id) +
      ' · Request ' + esc(e.claimId) + ' · Decision ' + esc(e.requestId) + '</p><p>' + stamp(e.at) + ' · ' + esc(e.reason) + '</p>' +
      table(['Entry', 'Movement', 'Units', 'On-hand change', 'Refund'], postings.get(e.claimId).map(p =>
        [p.seq, esc(p.kind), p.quantity, p.deltaOnHand, money(p.refundedCents)])) + '</article>').join('') :
    '<p>' + (linked ? 'This exchange is unavailable in the current journal.' : 'No replacements issued.') + '</p>') + '</section>';
}
function postingLookup(view, field, key) {
  const bySku = field === 'sku';
  const entries = view.entries.filter(entry => (bySku ? entry.sku : entry.orderId) === key);
  if (!entries.length) return '<p>No postings match this exact ' + (bySku ? 'SKU' : 'receipt ID') + '.</p>';
  const title = '<h3>' + entries.length + ' postings for ' + (bySku ? 'SKU ' : 'receipt ') + esc(key) + '</h3>';
  return title + table(['Posting', 'Time', 'Movement', 'Request ID', 'Receipt', 'SKU',
    'On-hand Δ', 'Reserved Δ', 'Funded Δ', 'Held Δ', 'Paid Δ', 'Refunded Δ'], entries.map(entry => [
    entry.seq, stamp(entry.at), esc(entry.kind), esc(entry.requestId ?? '—'), esc(entry.orderId ?? '—'), esc(entry.sku ?? '—'),
    entry.deltaOnHand, entry.deltaReserved, money(entry.fundedCents), money(entry.heldCents),
    money(entry.paidCents), money(entry.refundedCents)]));
}

function commandLookup(view, requestId) {
  const index = view.journal.events.findIndex(event => event.requestId === requestId);
  if (index < 0) return '<p>No command matches this exact request ID.</p>';
  const event = view.journal.events[index];
  const entries = view.entries.filter(entry => entry.requestId === requestId);
  const heading = '<h3>Command ' + (index + 1) + ' · ' + esc(event.type) + ' · ' + esc(requestId) + '</h3>';
  if (!entries.length) return heading + '<p>This command has no postings.</p>';
  return heading + table(['Posting', 'Time', 'Movement', 'Receipt', 'SKU', 'On-hand Δ', 'Reserved Δ',
    'Funded Δ', 'Held Δ', 'Paid Δ', 'Refunded Δ'], entries.map(entry => [
    entry.seq, stamp(entry.at), esc(entry.kind), esc(entry.orderId ?? '—'), esc(entry.sku ?? '—'),
    entry.deltaOnHand, entry.deltaReserved, money(entry.fundedCents), money(entry.heldCents),
    money(entry.paidCents), money(entry.refundedCents)]));
}

function journalPage(records, name, limit, pages) {
  // Null follows the latest entry. Hold older pages at an absolute sequence
  // so an append in another tab cannot silently shift the page being read.
  const total = records.length;
  const {start, end} = pages[name] ?? {start: Math.max(0, total - limit), end: total};
  const range = total > limit ? (start + 1) + '–' + end : 'the latest ' + end;
  const step = (label, from, to) => action(label + ' ' + name,
    'data-sb="journal-page" data-history="' + name + '" data-start="' + from + '" data-end="' + to + '"' + (from === to ? ' disabled' : ''));
  const controls = total <= limit ? '' : '<div>' +
    step('Older', Math.max(0, start - limit), start) + ' ' + step('Newer', end, Math.min(total, end + limit)) + '</div>';
  return { rows: records.slice(start, end), start, range, controls };
}
function journal(view, recovery, linkedCase, linkedExchange, pages) {
  const rec = view.reconciliation;
  const amounts = ['funded', 'held', 'paid', 'refunded'];
  const totals = amounts.map(k => '<div><dt>' + k + '</dt><dd>' + money(rec[k + 'Cents']) + '</dd></div>').join('');
  const postings = journalPage(view.entries, 'postings', 100, pages);
  const entries = postings.rows.reverse().map(p => [p.seq, stamp(p.at), esc(p.kind) +
    (p.disposition ? '<small>' + esc(p.quantity) + ' × ' + esc(p.disposition) + '</small>' : '') +
    (p.reason ? '<small>' + esc(p.reason) + '</small>' : ''), esc(p.orderId ?? '—'), esc(p.sku ?? '—'), p.deltaOnHand, p.deltaReserved,
    ...amounts.map(k => money(p[k + 'Cents']))]);
  const events = view.journal.events;
  const history = journalPage(events, 'commands', 50, pages);
  const commands = history.rows.map((event, i) =>
    [history.start + i + 1, esc(event.type), esc(event.requestId), esc(event.sku ?? event.orderId ?? event.shopper ?? '—')]).reverse();
  return '<section class="panel" id="sb-reconcile"><h2>Reconciliation</h2><p><strong>' + (rec.ok ? 'Balanced' : 'Needs review') +
    '</strong> · ' + view.catalog.length + (view.catalog.length === 1 ? ' item, ' : ' items, ') + view.orders.length +
    (view.orders.length === 1 ? ' receipt, ' : ' receipts, ') + view.entries.length +
    ' postings.</p><dl class="sb-totals">' + totals + '</dl><p>Funded equals held plus net paid plus refunded. Refunds include reservation releases and sale returns. Gross sold units include later returns.</p>' +
    rec.issues.map(i => '<p>' + esc(i) + '</p>').join('') + action('Download audit JSON', 'data-sb="export"') +
    '</section><section class="panel"><h2>Find a command or postings</h2><form id="sb-lookup"><div class="sb-fields">' +
    '<label>Find by <select id="sb-find-by"><option value="request">Request ID</option>' +
    '<option value="receipt">Receipt ID</option><option value="sku">SKU</option></select></label>' +
    '<label><span id="sb-find-label">Exact request ID</span> <input id="sb-find-request" required autocomplete="off" spellcheck="false"></label>' +
    submit('Find request') + '</div></form><div id="sb-lookup-result" role="status"></div></section>' +
    recoveryPanel(recovery) + stocktakeHistory(view) + shortageHistory(view, linkedCase) + settlementHistory(view) + exchangeJournal(view, linkedExchange) + '<section class="panel"><h2>Journal postings</h2><p id="sb-range-postings" tabindex="-1">Showing ' + postings.range + ' of ' + view.entries.length +
    ' inventory and money postings. The download covers the entire journal.</p>' + postings.controls +
    table(['Entry', 'Time', 'Movement', 'Receipt', 'SKU', 'On-hand Δ', 'Reserved Δ', 'Funded Δ', 'Held Δ', 'Paid Δ', 'Refunded Δ'], entries) +
    '</section><section class="panel"><h2>Accepted commands</h2><p id="sb-range-commands" tabindex="-1">Showing ' + history.range + ' of ' +
    events.length + '. The download includes every command and its full parameters in replay order.</p>' + history.controls +
    (commands.length ? table(['Sequence', 'Command', 'Request ID', 'Item / receipt / shopper'], commands) : '<p>No commands recorded yet.</p>') + '</section>';
}


function newRequestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}
function asCents(value) {
  if (!/^\d+(\.\d{1,2})?$/.test(value)) throw new Error('Enter an SGD amount with up to two decimal places.');
  const [whole, part = ''] = value.split('.');
  return Number(whole) * 100 + Number(part.padEnd(2, '0'));
}
function downloadAudit(view) {
  const packet = buildMerchantAudit(view);
  const url = URL.createObjectURL(new Blob([JSON.stringify(packet, null, 2) + '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'delayedbuy-merchant-audit.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const stages = ['Reserve', 'Cool off', 'Decide', 'Reconcile'];
function guideHtml(step) {
  return '<ol class="sb-stages">' + stages.map((name, i) => '<li' + (i === step.stage ? ' aria-current="step"' : '') + '>' + name + '</li>').join('') +
    '</ol><p>' + esc(step.text) + '</p>' + action(step.label + ' ' + icon('arrow', 16), 'data-sb="next-step"');
}
function fundsHtml(rec) {
  const parts = [['held', 'Held', rec.heldCents], ['paid', 'Paid to merchant', rec.paidCents], ['returned', 'Refunded', rec.refundedCents]];
  return '<div class="balance-track" aria-hidden="true">' + parts.map(([key, , cents]) =>
      '<span class="' + key + '" style="flex-grow:' + cents + '"></span>').join('') + '</div><dl>' +
    parts.map(([key, label, cents]) => '<div class="' + key + '-key"><dt>' + label + '</dt><dd>' + money(cents) + '</dd></div>').join('') +
    '<div><dt>Total funded</dt><dd>' + money(rec.fundedCents) + '</dd></div></dl>';
}

export function mountMerchant(main, photo) {
  const shell = document.createElement('div');
  shell.className = 'frame workspace sb-workspace';
  shell.innerHTML = '<a class="backlink" href="#home">' + icon('back', 15) + ' Back to home</a><header class="sb-heading"><div><h1>Merchant sandbox</h1>' +
    '<p class="intro">Reserve a basket with demo funds, manage the store and reconcile its books in this browser.</p></div>' +
    '<div class="sb-time"><span>Simulation time</span><strong id="sb-now">Opening store…</strong></div></header>' +
    '<div class="sb-status"><section id="sb-guide" aria-label="What to do next"></section><section id="sb-funds" aria-label="Demo funds"></section></div>' +
    '<div class="sb-desks" role="group" aria-label="Choose a workspace">' +
    desks.map(d => action(d, 'disabled data-desk="' + d + '"')).join('') + '</div>' +
    '<p id="sb-message" role="status" aria-live="polite"></p><div id="sb-content"></div>';
  main.replaceChildren(shell);

  const by = id => shell.querySelector('#' + id);
  const content = by('sb-content');
  const message = by('sb-message');
  const baskets = { A: new Map(), B: new Map() };
  let linkedCase = location.hash.match(/^#sandbox\/case\/([A-Za-z0-9_-]{1,80})$/)?.[1];
  let linkedExchange = location.hash.match(/^#sandbox\/exchange\/([A-Za-z0-9_-]{1,80})$/)?.[1];
  const pages = {postings: null, commands: null};
  let focusLinkedHistory = Boolean(linkedCase || linkedExchange);
  let view, quote, desk = linkedCase || linkedExchange ? 'Journal' : 'Shop', shopper = 'A', cooling = 24;
  let available;
  let choiceEpoch = 0;
  function closeAvailable() {
    choiceEpoch++;
    available = undefined;
  }
  let active = true, busy = false, epoch = 0;
  let recovery;
  const returnDraft = { orderId: '', sku: '', quantity: '1', disposition: 'restock', reason: '' };
  let reviewedReturn;
  let requestDraft;
  const decisionDraft = {};
  const inbound = { reference: '', expected: new Map(), review: null };
  let price = {sku: '', raw: ''};
  const correction = {};
  function resetCorrection(delivery, receiptId = delivery?.receipts.at(-1)?.requestId) {
    Object.assign(correction, {deliveryId: delivery?.id, receiptId, values: new Map(), observed: new Map(), reason: '', stale: false,
      revision: (delivery?.corrections ?? []).filter(c => c.receiptId === receiptId).length, review: null});
  }
  resetCorrection();
  function syncCorrection() {
    const current = view.deliveries?.find(d => d.id === inbound.id);
    if (correction.deliveryId !== current?.id || (!correction.receiptId && current?.receipts.length)) {
      resetCorrection(current);
      return;
    }
    const revision = (current?.corrections ?? []).filter(c => c.receiptId === correction.receiptId).length;
    const revisions = stockRevisions(view);
    const changed = revision !== correction.revision || [...correction.observed].some(([sku, seq]) => revisions.get(sku) !== seq);
    if (!changed) return;
    if (correction.observed.size || correction.reason || correction.review) {
      correction.stale = true;
      correction.review = null;
      showMessage('The slip or stock changed. Start a fresh correction.');
    } else resetCorrection(current, correction.receiptId);
  }
  function clearCorrectionPreview() {
    correction.review = null;
    by('sb-correction-preview')?.replaceChildren();
  }
  function reviewCorrection() {
    invalidateInboundPreview();
    const delivery = view.deliveries?.find(d => d.id === correction.deliveryId);
    if (correction.stale || !delivery) throw new Error('Start a fresh packing-slip correction.');
    const lines = [...correction.values].filter(([, value]) => value !== '').map(([sku, value]) =>
      ({sku, accepted: Number(value), expectedSeq: correction.observed.get(sku)}));
    const cmd = {type: 'correctDeliveryReceipt', requestId: newRequestId(), actor: 'merchant', deliveryId: delivery.id,
      receiptId: correction.receiptId, expectedRevision: correction.revision, lines, reason: correction.reason.trim()};
    const projected = merchantView(merchantApply(view.journal, cmd)).deliveries.find(d => d.id === delivery.id);
    correction.review = {cmd, rows: projected.corrections.at(-1).lines};
    draw();
    by('sb-correction-preview').focus();
    showMessage('Review the inspected classifications and shelf movements before confirming.');
  }
  function resetInbound(delivery) {
    Object.assign(inbound, { id: delivery?.id, revision: delivery?.revision, editing: false, stale: false,
      slip: '', accepted: new Map(), damaged: new Map(), reason: '' });
  }
  resetInbound();
  function syncInbound() {
    const deliveries = view.deliveries ?? [];
    const selected = deliveries.find(d => d.id === inbound.id);
    const cmd = inbound.review?.cmd;
    if (cmd?.type === 'openDelivery' && deliveries.some(d => d.reference === cmd.reference)) {
      inbound.review = null;
      showMessage('That reference was opened elsewhere. Review the delivery list.');
    }
    if (!selected) {
      resetInbound([...deliveries].reverse().find(d => d.status === 'open') ?? deliveries.at(-1));
    } else if (inbound.revision !== selected.revision) {
      if (cmd && cmd.type !== 'openDelivery') inbound.review = null;
      if (inbound.editing && !inbound.stale) {
        inbound.stale = true;
        inbound.reason = '';
        showMessage('The delivery changed. Check the latest quantities before continuing.');
      }
      if (!inbound.editing) resetInbound(selected);
    }
  }
  function invalidateInboundPreview() {
    inbound.review = null;
    by('sb-inbound-preview')?.replaceChildren();
  }
  function resetDecision(claimId = '') {
    Object.assign(decisionDraft, { claimId, decision: '', disposition: '', reason: '', preview: null });
  }
  resetDecision();
  function syncRequests() {
    if (reviewedReturn) {
      const { command } = reviewedReturn;
      const sold = view.orders.find(o => o.id === command.orderId)?.lines.find(l => l.sku === command.sku);
      if (!sold || (sold.returnedQuantity || 0) !== command.expectedReturned || returnableQuantity(sold) !== reviewedReturn.remaining) {
        reviewedReturn = undefined;
        showMessage('The returnable quantity changed. Review the current receipt before confirming.');
      }
    }
    if (requestDraft) {
      const order = view.orders.find(o => o.id === requestDraft.orderId && o.shopper === shopper);
      const line = order?.lines.find(l => l.sku === requestDraft.sku);
      if (!line || !returnableQuantity(line)) {
        requestDraft = undefined;
        showMessage('This receipt changed. Check its remaining returnable units.');
      } else if (requestDraft.preview && returnableQuantity(line) !== requestDraft.preview.expectedAvailable) {
        requestDraft.preview = null;
        showMessage('The returnable quantity changed. Review your request again.');
      }
    }
    const pending = pendingRequests(view);
    const cmd = decisionDraft.preview;
    if (cmd?.type === 'decideExchange' && cmd.decision === 'accept') {
      const claim = pending.find(r => r.id === cmd.claimId);
      if (claim && (stockRevisions(view).get(claim.sku) || 0) !== cmd.expectedSeq) {
        decisionDraft.preview = null;
        showMessage('Replacement stock changed. Review the available units and decision again.');
      }
    }
    if (!pending.some(r => r.id === decisionDraft.claimId)) {
      if (decisionDraft.claimId && (decisionDraft.preview || decisionDraft.reason))
        showMessage('That request is no longer pending. Review its decision on the receipt.');
      resetDecision(pending[0]?.id);
    }
  }
  const stocktake = { counts: new Map(), note: '', reviewed: null };
  let countEpoch = 0;
  const shortage = { sku: null, expectedSeq: null, count: '', reason: '', preview: null };
  let caseEpoch = 0;
  function cancelCaseReview() {
    caseEpoch++;
    shortage.preview = null;
    by('sb-shortage-preview')?.replaceChildren();
  }
  function resetCaseCount(sku) {
    cancelCaseReview();
    Object.assign(shortage, { sku, expectedSeq: null, count: '', reason: '' });
  }
  function cancelCountReview() {
    countEpoch++;
    by('sb-count-exception')?.remove();
    stocktake.shortSku = null;
    stocktake.reviewed = null;
    by('sb-stocktake-preview')?.replaceChildren();
  }
  function observeCount(input) {
    const sku = input.dataset.countSku;
    if (!stocktake.counts.has(sku)) stocktake.counts.set(sku, { expectedSeq: Number(input.dataset.seq), value: '' });
    return stocktake.counts.get(sku);
  }
  let selection = 0;

  function discardPreview() {
    selection++;
    recovery = undefined;
  }
  function showMessage(text) { message.textContent = text; }

  function setInteractive(enabled) {
    content.inert = !enabled;
    shell.querySelectorAll('[data-desk]').forEach(b => { b.disabled = !enabled; });
  }

  let clockReview;
  function updateClockPreview() {
    const hours = Number(by('sb-advance').value);
    by('sb-clock-impact').innerHTML = clockImpact(view, hours);
    clockReview = {hours, journal: view.journal};
  }

  function drawStatus() {
    by('sb-guide').innerHTML = view ? guideHtml(nextStep(view)) : '';
    by('sb-funds').innerHTML = view ? fundsHtml(view.reconciliation) : '';
  }
  function reveal(id) {
    const target = by(id);
    if (!target) return;
    if (!target.matches('input,select,button')) target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: target.matches('section,article') ? 'start' : 'center' });
  }
  function openDesk(name) {
    price = {sku: '', raw: ''};
    resetCorrection(view.deliveries?.find(d => d.id === inbound.id), correction.receiptId);
    invalidateInboundPreview();
    if (desk === 'Receiving' && name !== desk) resetInbound(view.deliveries?.find(d => d.id === inbound.id));
    requestDraft = undefined;
    resetDecision();
    closeAvailable();
    linkedCase = undefined;
    linkedExchange = undefined;
    cancelCaseReview();
    cancelCountReview();
    clearReturnReview();
    discardPreview();
    pages.postings = pages.commands = null;
    desk = name;
    showMessage('');
    draw();
  }
  function draw(preserveFields = false) {
    if (!active || !view) return;
    syncRequests();
    if (price.revision !== undefined && price.revision !== priceRevision(view.journal, price.sku)) {
      price = {sku: price.sku, raw: ''};
      showMessage('The catalog price changed. Enter a new price and review again.');
    }
    if (desk === 'Receiving') {
      syncInbound();
      syncCorrection();
    }
    const focus = document.activeElement;
    const focusedId = content.contains(focus) ? focus.id : '';
    const saved = preserveFields && desk === 'Operations' ?
      [...content.querySelectorAll('input,select')].filter(el => !el.closest('#sb-returns,#sb-stocktake,#sb-shortages,#sb-return-queue,#sb-reprice')).map(el => [el.id, el.value]) : [];
    if (available) {
      let valid = false;
      try {
        valid = desk === 'Shop' && shopper === available.actor &&
          JSON.stringify(partialSettlementReview(view, available.orderId, shopper)) === JSON.stringify(available.review);
      } catch { /* The order closed, expired, or ceased to be a mixed shortage. */ }
      if (!valid) {
        closeAvailable();
        showMessage('The receipt or shortage changed. Review the current options before deciding.');
      }
    }
    if (shortage.preview && shortage.expectedSeq !== (stockRevisions(view).get(shortage.sku) || 0)) {
      cancelCaseReview();
      showMessage('This SKU changed. Start a fresh count before reviewing the case.');
    }
    if (quote && quote.lines.some(l => view.catalog.some(p => p.sku === l.sku && p.shortageCaseId))) {
      quote = null;
      showMessage('A basket item has an open shortage. Review the catalog before reserving.');
    }
    if (stocktake.reviewed) {
      const revisions = stockRevisions(view);
      const stale = stocktake.reviewed.command.lines.find(line => (revisions.get(line.sku) || 0) !== line.expectedSeq);
      if (stale) {
        cancelCountReview();
        showMessage(stale.sku + ' changed. Recount this SKU before reviewing.');
      }
    }
    by('sb-now').textContent = stamp(view.now);
    drawStatus();
    shell.querySelectorAll('[data-desk]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.desk === desk)));
    content.innerHTML = desk === 'Shop' ? shop(view, shopper, cooling, baskets[shopper], quote, available, requestDraft, photo) :
      desk === 'Operations' ? operations(view, returnDraft, reviewedReturn, stocktake, shortage, decisionDraft, price) :
      desk === 'Receiving' ? receiving(view, inbound, correction) : journal(view, recovery, linkedCase, linkedExchange, pages);
    if (focusLinkedHistory && desk === 'Journal') {
      focusLinkedHistory = false;
      by(linkedExchange ? 'sb-exchange-history' : 'sb-shortage-history').focus();
    }
    if (by('sb-shortage-sku')) shortage.sku = by('sb-shortage-sku').value;
    if (by('sb-return-order')) {
      returnDraft.orderId = by('sb-return-order').value;
      returnDraft.sku = by('sb-return-sku').value;
    }
    for (const [id, value] of saved) if (by(id)) by(id).value = value;
    // A peer refresh preserves the selected jump. Preview that duration after restoring fields.
    clockReview = undefined;
    if (desk === 'Operations') updateClockPreview();
    if (focusedId) by(focusedId)?.focus({ preventScroll: true });
  }
  function unavailable(error) {
    requestDraft = undefined;
    resetDecision();
    closeAvailable();
    cancelCaseReview();
    cancelCountReview();
    reviewedReturn = undefined;
    discardPreview();
    view = null;
    setInteractive(false);
    content.replaceChildren();
    by('sb-now').textContent = 'Store unavailable';
    drawStatus();
    showMessage(error.message || 'The merchant store could not be opened.');
  }
  async function refresh() {
    if (!active || busy) return;
    const run = ++epoch;
    try {
      const current = await readMerchant();
      if (!active || run !== epoch) return;
      // Focus/visibility notifications can arrive with no changes.
      if (view && JSON.stringify(view.journal) === JSON.stringify(current.journal)) return;
      if (recovery?.expected && JSON.stringify(recovery.expected) !== JSON.stringify(current.journal)) {
        discardPreview();
        showMessage('Local history changed. Select the audit again to review a fresh preview.');
      }
      view = current;
      setInteractive(true);
      draw(true);
    } catch (error) { if (active && run === epoch) unavailable(error); }
  }
  async function previewFile(file) {
    discardPreview();
    const selected = selection;
    const isCurrent = () => active && selected === selection && desk === 'Journal';
    if (!file) { draw(); return; }
    try {
      if (file.size > merchantBackupByteLimit()) throw new Error('Choose an audit of at most ' + merchantBackupByteLimit() / (1024 * 1024) + ' MiB.');
      recovery = { name: file.name, loading: true };
      showMessage('');
      draw();
      const rawText = await file.text();
      if (!isCurrent()) return;
      const backup = readMerchantBackup(rawText);
      const result = merchantView(backup);
      const current = await readMerchant();
      if (!isCurrent()) return;
      view = current;
      const plan = recoveryPlan(current.journal, backup);
      recovery = { name: file.name, backup, expected: current.journal, result, plan };
      draw();
      showMessage(plan.missing ? 'Audit validated. Review the recovery preview before confirming.' :
        'The local journal already contains this complete history.');
      by('sb-recovery-preview').focus({ preventScroll: true });
    } catch (error) {
      if (!isCurrent()) return;
      discardPreview();
      draw();
      showMessage((error.message || 'Cannot preview this file.') +
        ' Select a matching merchant audit. To recover a separate history, open the sandbox in a fresh browser profile.');
    }
  }

  function commit(command, success) {
    return writeChange(() => changeMerchant(command), success, () => {
      if (command.type === 'checkout') {
        baskets[command.shopper].clear();
        quote = null;
      }
    });
  }

  async function writeChange(apply, success, after = () => {}) {
    if (busy || !view) return;
    busy = true;
    closeAvailable();
    setInteractive(false);
    ++epoch;
    shell.setAttribute('aria-busy', 'true');
    try {
      const current = await apply();
      if (!active) return;
      view = current;
      after();
      draw();
      showMessage(success);
    } catch (error) {
      if (!active) return;
      quote = null;
      try {
        view = await readMerchant();
        if (!active) return;
        draw(true);
        showMessage(error.message || 'The change could not be saved.');
      } catch (readError) { if (active) unavailable(readError); }
    } finally {
      busy = false;
      setInteractive(Boolean(view));
      shell.removeAttribute('aria-busy');
      // A peer may have committed while this write was in flight.
      if (active) refresh();
    }
  }
  function review() {
    const lines = view.catalog.filter(p => Number(baskets[shopper].get(p.sku)) > 0).map(p => {
      const quantity = Number(baskets[shopper].get(p.sku));
      if (p.shortageCaseId) throw new Error(p.sku + ' has an open shortage. Remove it before reserving the basket.');
      if (quantity > p.available) throw new Error('Only ' + p.available + ' units of ' + p.name + ' are available.');
      return { sku: p.sku, name: p.name, quantity, priceCents: p.priceCents };
    });
    if (!lines.length || lines.length > 12) throw new Error('Choose between one and twelve different items.');
    quote = { requestId: newRequestId(), quotedAt: view.now, shopper, coolingHours: cooling, lines };
    by('sb-quote').innerHTML = quoteHtml(quote);
    shell.querySelector('[data-sb="reserve"]').focus();
    showMessage('Review the prices and deadlines, then reserve your basket.');
  }
  async function reviewAvailable(orderId) {
    closeAvailable();
    const ticket = choiceEpoch;
    const actor = shopper;
    try {
      const current = await readMerchant();
      if (!active || busy || ticket !== choiceEpoch || desk !== 'Shop' || shopper !== actor) return;
      view = current;
      const review = partialSettlementReview(view, orderId, actor);
      available = { orderId, actor, review, requestId: newRequestId() };
      draw();
      by('sb-available-preview').focus();
      showMessage('Review the purchased and released lines before confirming.');
    } catch (error) {
      if (!active || desk !== 'Shop' || ticket !== choiceEpoch) return;
      draw();
      showMessage(error.message || 'The available-item review could not be opened.');
    }
  }
  function reviewInbound(form) {
    clearCorrectionPreview();
    invalidateInboundPreview();
    const common = { actor: 'merchant', requestId: newRequestId() };
    let command;
    if (form === 'sb-expected-form') {
      const lines = [...inbound.expected].filter(([, qty]) => qty !== '').map(([sku, qty]) => ({ sku, expected: Number(qty) }));
      command = { ...common, type: 'openDelivery', reference: inbound.reference, lines };
    } else {
      const selected = view.deliveries?.find(d => d.id === inbound.id);
      if (!selected || selected.status !== 'open') throw new Error('Choose an open delivery.');
      if (inbound.stale || inbound.revision !== selected.revision) throw new Error('This delivery changed. Start fresh before confirming.');
      const target = { ...common, deliveryId: selected.id, expectedRevision: inbound.revision };
      if (form === 'sb-slip-form') {
        const lines = selected.lines.map(({sku}) => ({ sku, accepted: Number(inbound.accepted.get(sku) || 0),
          damaged: Number(inbound.damaged.get(sku) || 0) })).filter(l => l.accepted !== 0 || l.damaged !== 0);
        command = { ...target, type: 'receiveDelivery', slip: inbound.slip, lines };
      } else command = { ...target, type: 'closeDelivery', reason: inbound.reason.trim() };
    }
    const simulated = merchantApply(view.journal, command);
    const cmd = simulated.events.at(-1);
    const id = cmd.type === 'openDelivery' ? cmd.requestId : cmd.deliveryId;
    const result = merchantView(simulated).deliveries.find(d => d.id === id);
    inbound.review = { cmd, result, form };
    draw();
    by('sb-inbound-preview').focus();
    showMessage('Review the delivery balances, then confirm.');
  }
  function reviewRequest() {
    if (desk !== 'Shop' || !requestDraft) return;
    const order = view.orders.find(o => o.id === requestDraft.orderId && o.shopper === shopper && o.status === 'completed');
    const line = order?.lines.find(l => l.sku === requestDraft.sku);
    const quantity = Number(requestDraft.quantity);
    if (!line || !Number.isInteger(quantity) || quantity < 1 || quantity > returnableQuantity(line))
      throw new Error('Choose a quantity within the remaining eligible units.');
    const reason = requestDraft.reason.trim();
    if (!reason) throw new Error('Enter a reason for the return request.');
    requestDraft.preview = { type: requestDraft.remedy === 'replacement' ? 'requestExchange' : 'requestReturn', requestId: newRequestId(), actor: shopper, orderId: order.id,
      sku: line.sku, expectedAvailable: returnableQuantity(line), quantity, reason };
    draw();
    by('sb-request-preview')?.focus();
  }
  function reviewDecision() {
    const draft = decisionDraft;
    const claim = pendingRequests(view).find(r => r.id === draft.claimId);
    if (desk !== 'Operations' || !claim) return;
    if (!['accept','reject'].includes(draft.decision)) throw new Error('Choose whether to accept or reject the request.');
    if (claim.remedy !== 'exchange' && draft.decision === 'accept' && !['restock','write-off'].includes(draft.disposition))
      throw new Error('Choose how to handle the returned stock.');
    const reason = draft.reason.trim();
    if (!reason) throw new Error('Enter the merchant decision reason.');
    const common = { requestId: newRequestId(), actor: 'merchant', claimId: claim.id, decision: draft.decision, reason };
    if (claim.remedy === 'exchange') {
      const item = view.catalog.find(p => p.sku === claim.sku);
      const limit = exchangeLimit(item, claim.quantity);
      if (draft.decision === 'accept' && limit) throw new Error(limit);
      draft.preview = { type: 'decideExchange', ...common, expectedSeq: draft.decision === 'accept' ? (stockRevisions(view).get(claim.sku) || 0) : null };
    } else {
      draft.preview = { type: 'decideReturn', ...common, disposition: draft.decision === 'accept' ? draft.disposition : null };
    }
    draw(true);
    by('sb-decision-preview')?.focus();
  }
  function reviewReturn() {
    const { order, line } = saleLine(view, returnDraft);
    if (!line) throw new Error('Select a completed sale and a purchased item.');
    const expectedReturned = line.returnedQuantity || 0;
    const quantity = Number(returnDraft.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > returnableQuantity(line))
      throw new Error('Enter a quantity within the remaining units for this receipt.');
    const reason = returnDraft.reason.trim();
    if (!reason) throw new Error('Enter a reason for this return.');
    const command = { type: 'return', actor: 'merchant', requestId: newRequestId(), orderId: order.id,
      sku: line.sku, quantity, expectedReturned, disposition: returnDraft.disposition, reason };
    reviewedReturn = { command, remaining: returnableQuantity(line), priceCents: line.priceCents, shopper: order.shopper, name: line.name };
    by('sb-return-preview').innerHTML = returnPreview(reviewedReturn);
    by('sb-return-preview').focus();
    showMessage('Review the refund and stock disposition, then confirm the return.');
  }
  async function reviewStocktake() {
    cancelCountReview();
    const reviewEpoch = countEpoch;
    try {
      const reason = stocktake.note.trim();
      if (!reason) throw new Error('Enter a note for this count.');
      const selected = [...stocktake.counts].filter(([, observation]) => observation.value !== '');
      if (!selected.length || selected.length > 12) throw new Error('Enter counts for 1 to 12 SKUs.');
      const current = await readMerchant();
      if (!active || desk !== 'Operations' || reviewEpoch !== countEpoch || busy) return;
      view = current;
      const revisions = stockRevisions(view);
      for (const [sku, observation] of selected) {
        if ((revisions.get(sku) || 0) !== observation.expectedSeq)
          throw new Error(sku + ' changed. Recount this SKU before reviewing.');
      }
      for (const [sku, observation] of selected) {
        const item = view.catalog.find(p => p.sku === sku);
        if (item && (item.shortageCaseId || Number(observation.value) < item.reserved)) {
          stocktake.shortSku = sku;
          throw new Error(sku + (item.shortageCaseId ? ' has an open shortage.' : ' was counted below reserved units.') +
            ' Use the shortage desk to review this observation.');
        }
      }
      const rows = stocktakeReview(view, selected.map(([sku, observation]) => ({ sku, counted: Number(observation.value) })));
      const lines = rows.map(({ sku, counted, expectedSeq }) => ({ sku, counted, expectedSeq }));
      stocktake.reviewed = { rows, command: { type: 'stocktake', requestId: newRequestId(), reason, lines } };
      draw(true);
      by('sb-stocktake-preview').focus();
      showMessage('Review the selected counts and variances, then confirm the stocktake.');
    } catch (error) {
      if (!active || desk !== 'Operations' || reviewEpoch !== countEpoch) return;
      draw(true);
      showMessage(error.message || 'The stocktake could not be reviewed.');
    }
  }

  async function reviewCase() {
    cancelCaseReview();
    const ticket = caseEpoch;
    try {
      const current = await readMerchant();
      if (!active || busy || desk !== 'Operations' || ticket !== caseEpoch) return;
      view = current;
      const item = view.catalog.find(p => p.sku === shortage.sku);
      if (!item || shortage.expectedSeq !== (stockRevisions(view).get(item.sku) || 0))
        throw new Error('This SKU changed. Start a fresh count before reviewing the case.');
      const counted = Number(shortage.count);
      if (!shortage.count || !Number.isInteger(counted) || counted < 0 || counted > 100000)
        throw new Error('Enter the observed sellable quantity between 0 and 100,000.');
      const reason = shortage.reason.trim();
      if (!reason) throw new Error('Enter a reason for this observation.');
      const caseId = item.shortageCaseId;
      if (caseId && counted < item.reserved) throw new Error('This count is below held units. The shortage remains open.');
      if (!caseId && counted >= item.reserved) throw new Error('Use a stocktake for a count that covers all held units.');
      shortage.preview = { type: caseId ? 'resolveShortage' : 'shortage', requestId: newRequestId(), sku: item.sku,
        counted, expectedSeq: shortage.expectedSeq, reason, ...(caseId ? { caseId } : {}) };
      draw(true);
      by('sb-shortage-preview').focus();
      showMessage('Review the physical observation and its effect before confirming.');
    } catch (error) {
      if (!active || desk !== 'Operations' || ticket !== caseEpoch) return;
      draw(true);
      showMessage(error.message || 'The case could not be reviewed.');
    }
  }

  function clearReturnReview() {
    reviewedReturn = undefined;
    by('sb-return-preview')?.replaceChildren();
  }
  function clearQuote() {
    quote = null;
    by('sb-quote')?.replaceChildren();
    showMessage('');
  }
  shell.addEventListener('focusin', event => {
    const sku = event.target.dataset.correctionSku;
    for (const observed of correction.observed.keys()) {
      if (observed !== sku && !correction.values.get(observed)) correction.observed.delete(observed);
    }
    if (sku && !correction.observed.has(sku)) correction.observed.set(sku, stockRevisions(view).get(sku));
    if (event.target.closest('#sb-slip-form,#sb-close-delivery-form')) inbound.editing = true;
    if (event.target.id === 'sb-shortage-count' && shortage.expectedSeq == null)
      shortage.expectedSeq = Number(event.target.dataset.seq);
    if (event.target.hasAttribute('data-count-sku')) observeCount(event.target);
  });
  shell.addEventListener('input', event => {
    if (event.target.id === 'sb-price') {
      const sku = by('sb-price-sku').value;
      if (!price.raw) price.revision = priceRevision(view.journal, sku);
      price.sku = sku;
      price.raw = event.target.value;
      price.review = null;
      if (!price.raw) price.revision = undefined;
      by('sb-price-preview').replaceChildren();
      return;
    }
    if (event.target.closest('#sb-correction-form')) {
      clearCorrectionPreview();
      const sku = event.target.dataset.correctionSku;
      if (sku) {
        if (!correction.observed.has(sku)) correction.observed.set(sku, stockRevisions(view).get(sku));
        correction.values.set(sku, event.target.value);
      } else if (event.target.id === 'sb-correction-reason') correction.reason = event.target.value;
      return;
    }
    if (event.target.closest('#sb-expected-form,#sb-slip-form,#sb-close-delivery-form')) {
      invalidateInboundPreview();
      const field = event.target;
      const kind = field.dataset.inboundKind;
      if (field.closest('#sb-slip-form,#sb-close-delivery-form')) inbound.editing = true;
      if (kind) inbound[kind].set(field.dataset.sku, field.value);
      else if (field.id === 'sb-inbound-ref') inbound.reference = field.value;
      else if (field.id === 'sb-inbound-slip') inbound.slip = field.value;
      else if (field.id === 'sb-inbound-reason') inbound.reason = field.value;
    } else if (event.target.closest('#sb-request-form') && requestDraft) {
      requestDraft.preview = null;
      by('sb-request-preview')?.replaceChildren();
      if (event.target.id === 'sb-request-quantity') requestDraft.quantity = event.target.value;
      if (event.target.id === 'sb-request-reason') requestDraft.reason = event.target.value;
    } else if (event.target.closest('#sb-decision-form')) {
      decisionDraft.preview = null;
      by('sb-decision-preview')?.replaceChildren();
      if (event.target.id === 'sb-decision-reason') decisionDraft.reason = event.target.value;
    } else if (event.target.closest('#sb-shortage-form')) {
      cancelCaseReview();
      showMessage('');
      if (event.target.id === 'sb-shortage-reason') shortage.reason = event.target.value;
      else if (event.target.id === 'sb-shortage-count') {
        shortage.expectedSeq ??= Number(event.target.dataset.seq);
        shortage.count = event.target.value;
      }
    } else if (event.target.closest('#sb-stocktake-form')) {
      cancelCountReview();
      showMessage('');
      if (event.target.id === 'sb-stocktake-note') stocktake.note = event.target.value;
      else if (event.target.hasAttribute('data-count-sku')) observeCount(event.target).value = event.target.value;
    } else if (event.target.closest('#sb-return-form')) {
      clearReturnReview();
      showMessage('');
      if (event.target.id === 'sb-return-quantity') returnDraft.quantity = event.target.value;
      if (event.target.id === 'sb-return-reason') returnDraft.reason = event.target.value;
    } else if (event.target.hasAttribute('data-quantity')) {
      baskets[shopper].set(event.target.dataset.quantity, event.target.value);
      by('sb-basket-total').innerHTML = basketTotal(view, baskets[shopper]);
      clearQuote();
    }
  });
  shell.addEventListener('change', event => {
    const { id, value } = event.target;
    if (id === 'sb-advance') {
      updateClockPreview();
    } else if (id === 'sb-price-sku') {
      price = {sku: value, raw: ''};
      draw(true);
    } else if (id === 'sb-correction-slip') {
      if (correction.receiptId !== value) {
        resetCorrection(view.deliveries.find(d => d.id === inbound.id), value);
        draw();
      }
    } else if (id === 'sb-inbound-select') {
      if (inbound.id !== value) {
        invalidateInboundPreview();
        resetInbound(view.deliveries?.find(d => d.id === value));
        draw();
        showMessage('Selected delivery loaded.');
      }
    } else if (id === 'sb-request-remedy' && requestDraft) {
      Object.assign(requestDraft, { remedy: value, preview: null });
      draw();
    } else if (id === 'sb-request-sku' && requestDraft) {
      Object.assign(requestDraft, { sku: value, quantity: '1', preview: null });
      draw();
    } else if (id === 'sb-decision-request') {
      resetDecision(value);
      draw(true);
    } else if (id === 'sb-decision-action' || id === 'sb-decision-disposition') {
      if (id === 'sb-decision-action') {
        decisionDraft.decision = value;
        decisionDraft.disposition = '';
      } else decisionDraft.disposition = value;
      decisionDraft.preview = null;
      draw(true);
    } else if (id === 'sb-shortage-sku') {
      if (shortage.sku === value) return;
      resetCaseCount(value);
      shortage.expectedSeq = stockRevisions(view).get(value) || 0;
      draw(true);
      by('sb-shortage-count').focus();
    } else if (id === 'sb-return-order' || id === 'sb-return-sku') {
      clearReturnReview();
      returnDraft.orderId = by('sb-return-order').value;
      returnDraft.sku = id === 'sb-return-sku' ? value : '';
      returnDraft.quantity = '1';
      returnDraft.reason = '';
      by('sb-returns').innerHTML = returnDesk(view, returnDraft, undefined);
      returnDraft.sku = by('sb-return-sku').value;
      by(id)?.focus({ preventScroll: true });
    } else if (id === 'sb-return-disposition') {
      clearReturnReview();
      returnDraft.disposition = value;
    } else if (event.target.id === 'sb-recovery-file') {
      previewFile(event.target.files[0]);
    } else if (event.target.id === 'sb-shopper') {
      requestDraft = undefined;
      closeAvailable();
      shopper = event.target.value;
      clearQuote();
      draw();
    } else if (event.target.id === 'sb-hours') {
      cooling = Number(event.target.value);
      clearQuote();
    }
  });
  shell.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || button.disabled || busy || !view) return;
    if (button.dataset.desk) {
      openDesk(button.dataset.desk);
      return;
    }
    if (button.dataset.step) {
      const input = by('sb-qty-' + button.dataset.for);
      const item = view.catalog.find(p => p.sku === button.dataset.for);
      const next = (Number(input.value) || 0) + Number(button.dataset.step);
      input.value = Math.max(0, Math.min(next, item.available, 99));
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    const kind = button.dataset.sb;
    if (kind === 'next-step') {
      const step = nextStep(view);
      const otherShopper = step.shopper && step.shopper !== shopper;
      if (otherShopper) {
        shopper = step.shopper;
        quote = null;
      }
      // Opening a desk clears its drafts, so stay put when it is already open.
      if (otherShopper || step.desk !== desk) openDesk(step.desk);
      if (step.hours) {
        // Offer the shortest jump that ends the wait. The preview still has to be confirmed.
        by('sb-advance').value = step.hours;
        updateClockPreview();
      }
      reveal(step.target);
      return;
    }
    if (kind === 'section' && desk === 'Operations') {
      reveal(button.dataset.target);
      return;
    }
    if (kind === 'journal-page' && desk === 'Journal') {
      const name = button.dataset.history;
      pages[name] = {start: Number(button.dataset.start), end: Number(button.dataset.end)};
      draw();
      by('sb-range-' + name).focus();
      return;
    }
    if (kind === 'confirm-price' && desk === 'Operations' && price.review) {
      const {review, revision} = price;
      writeChange(() => changeReviewedPrice(review, revision), 'Catalog price updated.', () => {
        price = {sku: review.sku, raw: ''};
      });
    } else if (kind === 'cancel-price' && desk === 'Operations') {
      price = {sku: price.sku, raw: ''};
      draw(true);
      by('sb-price').focus();
    } else if (kind === 'restart-correction' && desk === 'Receiving') {
      resetCorrection(view.deliveries.find(d => d.id === inbound.id), correction.receiptId);
      draw();
      by('sb-correction-form')?.querySelector('input')?.focus();
    } else if (kind === 'back-correction') {
      clearCorrectionPreview();
      by('sb-correction-reason')?.focus();
    } else if (kind === 'confirm-correction' && desk === 'Receiving' && correction.review) {
      const {cmd} = correction.review;
      clearCorrectionPreview();
      writeChange(() => changeMerchant(cmd), 'Packing-slip classification corrected.', () =>
        resetCorrection(view.deliveries.find(d => d.id === cmd.deliveryId), cmd.receiptId));
    } else if (kind === 'inbound-restart' && desk === 'Receiving') {
      invalidateInboundPreview();
      resetInbound(view.deliveries?.find(d => d.id === inbound.id));
      draw();
      by('sb-inbound-slip')?.focus();
      showMessage('Enter this packing slip against the current outstanding quantities.');
    } else if (kind === 'inbound-back' && inbound.review) {
      const form = inbound.review.form;
      invalidateInboundPreview();
      by(form)?.querySelector('input')?.focus();
      showMessage('Review cancelled. The entry is available to edit.');
    } else if (kind === 'inbound-confirm' && desk === 'Receiving' && inbound.review) {
      const { cmd } = inbound.review;
      invalidateInboundPreview();
      const notices = { openDelivery: 'Expected delivery opened.', receiveDelivery: 'Packing slip recorded.', closeDelivery: 'Delivery closed short.' };
      writeChange(() => changeMerchant(cmd), notices[cmd.type], () => {
        if (cmd.type === 'openDelivery') {
          inbound.reference = '';
          inbound.expected.clear();
          if (!inbound.editing) resetInbound(view.deliveries.find(d => d.id === cmd.requestId));
        } else resetInbound(view.deliveries.find(d => d.id === cmd.deliveryId));
      });
    } else if (kind === 'start-request' && desk === 'Shop') {
      const order = view.orders.find(o => o.shopper === shopper && o.id === button.dataset.order && o.status === 'completed');
      const line = order?.lines.find(l => returnableQuantity(l) > 0);
      if (!line) return;
      requestDraft = { orderId: order.id, sku: line.sku, remedy: 'refund', quantity: '1', reason: '', preview: null };
      draw();
      by('sb-request-sku')?.focus();
    } else if (kind === 'close-request' || kind === 'back-request') {
      if (!requestDraft) return;
      const orderId = requestDraft.orderId;
      if (kind === 'close-request') requestDraft = undefined;
      else requestDraft.preview = null;
      draw();
      (by('sb-request-quantity') || shell.querySelector('[data-sb="start-request"][data-order="' + CSS.escape(orderId) + '"]'))?.focus();
    } else if (kind === 'submit-request' && desk === 'Shop' && requestDraft?.preview?.actor === shopper) {
      const command = requestDraft.preview;
      requestDraft.preview = null;
      writeChange(() => changeMerchant(command), command.type === 'requestExchange' ?
        'Replacement request submitted for merchant review.' : 'Return request submitted for merchant review.', () => { requestDraft = undefined; });
    } else if (kind === 'back-decision') {
      decisionDraft.preview = null;
      draw(true);
      by('sb-decision-action')?.focus();
    } else if (kind === 'confirm-decision' && desk === 'Operations' && decisionDraft.preview) {
      const command = decisionDraft.preview;
      decisionDraft.preview = null;
      const success = command.type === 'decideExchange' ?
        (command.decision === 'accept' ? 'Replacement issued. Defective units written off.' : 'Replacement request rejected.') :
        (command.decision === 'accept' ? 'Return request accepted. Refund recorded.' : 'Return request rejected.');
      writeChange(() => changeMerchant(command), success, () => resetDecision());
    } else if (kind === 'review-available' && desk === 'Shop') {
      reviewAvailable(button.dataset.order);
    } else if (kind === 'back-available' && desk === 'Shop') {
      const id = button.dataset.order;
      closeAvailable();
      draw();
      shell.querySelector('[data-sb="review-available"][data-order="' + CSS.escape(id) + '"]')?.focus();
      showMessage('Reservation remains open.');
    } else if (kind === 'confirm-available' && desk === 'Shop' && available?.actor === shopper &&
        available.orderId === button.dataset.order) {
      const { orderId, actor, review, requestId } = available;
      commit({ type: 'settlePartial', requestId, orderId, actor, ...review }, 'Available items purchased. The remaining held funds were refunded.');
    } else if (kind === 'open-shortage-desk' && stocktake.shortSku) {
      const sku = stocktake.shortSku;
      const observed = stocktake.counts.get(sku);
      resetCaseCount(sku);
      Object.assign(shortage, { expectedSeq: observed.expectedSeq, count: observed.value, reason: stocktake.note });
      draw(true);
      by('sb-shortage-count').focus();
    } else if (kind === 'fresh-case-count') {
      resetCaseCount(shortage.sku);
      draw(true);
      by('sb-shortage-count').focus();
      showMessage('Recount the sellable units now, then enter your observation.');
    } else if (kind === 'cancel-case') {
      cancelCaseReview();
      by('sb-shortage-reason').focus();
      showMessage('Case preview cancelled.');
    } else if (kind === 'confirm-case' && shortage.preview) {
      const command = shortage.preview;
      cancelCaseReview();
      writeChange(() => changeMerchant(command), command.type === 'shortage' ? 'Shortage reported.' : 'Shortage resolved.',
        () => { resetCaseCount(command.sku); stocktake.shortSku = null; });
    } else if (button.dataset.recount) {
      cancelCountReview();
      const sku = button.dataset.recount;
      stocktake.counts.delete(sku);
      draw(true);
      by('sb-count-' + sku).focus();
      showMessage('Recount ' + sku + ' now, then enter its physical quantity.');
    } else if (kind === 'cancel-stocktake') {
      cancelCountReview();
      by('sb-stocktake-note').focus();
      showMessage('Stocktake preview cancelled. The entered counts are available to edit.');
    } else if (kind === 'confirm-stocktake' && stocktake.reviewed) {
      const command = stocktake.reviewed.command;
      cancelCountReview();
      writeChange(() => changeMerchant(command), 'Stocktake recorded.', () => {
        stocktake.counts.clear();
        stocktake.note = '';
      });
    } else if (kind === 'discard-return') {
      clearReturnReview();
      showMessage('Return preview cancelled.');
      by('sb-return-quantity')?.focus();
    } else if (kind === 'confirm-return' && reviewedReturn) {
      const { command } = reviewedReturn;
      clearReturnReview();
      writeChange(() => changeMerchant(command), 'Sale return recorded.', () => {
        returnDraft.orderId = command.orderId;
        returnDraft.sku = command.sku;
        returnDraft.quantity = '1';
        returnDraft.reason = '';
      });
    } else if (kind === 'cancel-preview') {
      discardPreview();
      draw();
      showMessage('Recovery preview cancelled.');
      by('sb-recovery-file').focus();
    } else if (kind === 'restore' && recovery?.plan?.missing) {
      const { backup, expected, plan } = recovery;
      discardPreview();
      writeChange(() => restoreMerchant(backup, expected), 'Recovery complete. The local journal contains ' + plan.incoming +
        (plan.incoming === 1 ? ' command.' : ' commands.'), () => { quote = null; });
    } else if (kind === 'reserve' && quote) {
      const { lines, ...terms } = quote;
      commit({ type: 'checkout', ...terms, lines: lines.map(({sku, quantity, priceCents}) => ({sku, quantity, priceCents})) },
        'Basket reserved. Your receipt is below.');
    } else if (kind === 'complete' || kind === 'cancel') {
      commit({ type: kind, requestId: newRequestId(), orderId: button.dataset.order, actor: desk === 'Operations' ? 'merchant' : shopper },
        kind === 'complete' ? 'Purchase completed with demo funds.' : 'Reservation released and demo funds refunded.');
    } else if (kind === 'export') {
      downloadAudit(view);
      showMessage('Audit download prepared.');
    }
  });
  shell.addEventListener('input', event => {
    if (event.target.id === 'sb-find-by') {
      const mode = event.target.value;
      by('sb-lookup').querySelector('button').textContent = mode === 'request' ? 'Find request' : 'Find postings';
      by('sb-find-label').textContent = mode === 'sku' ? 'Exact SKU' : mode === 'receipt' ? 'Exact receipt ID' : 'Exact request ID';
      by('sb-lookup-result').replaceChildren();
    }
    if (event.target.id === 'sb-find-request') by('sb-lookup-result').replaceChildren();
  });
  shell.addEventListener('submit', event => {
    event.preventDefault();
    if (busy || !view) return;
    const value = id => by(id).value;
    if (event.target.id === 'sb-lookup' && desk === 'Journal') {
      const mode = value('sb-find-by');
      const key = value('sb-find-request').trim();
      by('sb-lookup-result').innerHTML = mode === 'request' ? commandLookup(view, key) : postingLookup(view, mode, key);
      return;
    }
    const req = { requestId: newRequestId() };
    try {
      switch (event.target.id) {
        case 'sb-correction-form': reviewCorrection(); break;
        case 'sb-expected-form':
        case 'sb-slip-form':
        case 'sb-close-delivery-form': reviewInbound(event.target.id); break;
        case 'sb-basket': review(); break;
        case 'sb-return-form': reviewReturn(); break;
        case 'sb-request-form': reviewRequest(); break;
        case 'sb-decision-form': reviewDecision(); break;
        case 'sb-stocktake-form': reviewStocktake(); break;
        case 'sb-shortage-form': reviewCase(); break;
        case 'sb-stock':
          commit({ ...req, type: 'stock', sku: value('sb-stock-sku'), delta: Number(value('sb-stock-delta')), reason: value('sb-stock-reason').trim() },
            'Stock movement recorded.');
          break;
        case 'sb-reprice': {
          const item = view.catalog.find(p => p.sku === price.sku);
          const priceCents = asCents(value('sb-price'));
          if (!item || price.revision === undefined || price.revision !== priceRevision(view.journal, item.sku))
            throw new Error('Enter a current price proposal and review again.');
          if (priceCents === item.priceCents) throw new Error('Enter a price different from the current unit price.');
          price.review = {...req, type: 'price', sku: item.sku, priceCents};
          draw(true);
          by('sb-price-preview').focus();
          break;
        }
        case 'sb-list':
          commit({ ...req, type: 'list', sku: value('sb-new-sku').trim().toUpperCase(),
            name: value('sb-new-name').trim(), priceCents: asCents(value('sb-new-price')) }, 'Item listed. Record a stock receipt to make it available.');
          break;
        case 'sb-clock': {
          const hours = Number(value('sb-advance'));
          if (!clockReview || clockReview.hours !== hours || clockReview.journal !== view.journal) {
            updateClockPreview();
            showMessage('Review the updated clock preview before advancing.');
            break;
          }
          const expected = clockReview.journal;
          writeChange(() => changeReviewedAdvance({...req, type: 'advance', hours}, expected),
            'Simulation clock advanced.');
          break;
        }
      }
    } catch (error) { showMessage(error.message); }
  });
  const unsubscribe = subscribeMerchant(refresh);
  refresh();
  return () => { active = false; unsubscribe(); };
}
