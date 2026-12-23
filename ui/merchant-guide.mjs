// Picks the one action that moves the shop forward. Pure: reads a merchant view, changes nothing.
// `target` is an element ID inside the chosen desk; `stage` indexes Reserve, Cool off, Decide, Reconcile.
export function nextStep(view) {
  const claim = view.orders.flatMap(o => o.returnRequests ?? []).find(r => r.status === 'pending');
  if (claim) return { stage: 2, desk: 'Operations', target: 'sb-return-queue', label: 'Answer the shopper',
    text: 'Shopper ' + claim.shopper + ' has asked to ' + (claim.remedy === 'exchange' ? 'replace ' : 'return ') + claim.quantity + ' × ' + claim.sku + '. Accept or reject it.' };

  const paused = new Set(view.catalog.filter(p => p.shortageCaseId).map(p => p.sku));
  const open = view.orders.filter(o => o.status === 'ready' || o.status === 'cooling').sort((a, b) => a.expiresAt - b.expiresAt);
  const ready = open.find(o => o.status === 'ready' && !o.lines.some(l => paused.has(l.sku)));
  if (ready) return { stage: 2, desk: 'Shop', shopper: ready.shopper, target: 'sb-receipts', label: 'Decide now',
    text: 'Shopper ' + ready.shopper + ' can now buy the basket or cancel for a full refund.' };
  if (open.some(o => o.status === 'ready')) return { stage: 2, desk: 'Operations', target: 'sb-shortages', label: 'Resolve the shortage',
    text: 'A basket is ready, but a shortage has paused one of its items.' };
  const next = open.reduce((first, o) => !first || o.readyAt < first.readyAt ? o : first, null);
  if (next) return { stage: 1, desk: 'Operations', target: 'sb-time-desk', label: 'Move time forward',
    hours: [1, 24, 48].find(h => view.now + h * 3_600_000 >= next.readyAt),
    text: 'Shopper ' + next.shopper + ' is cooling off. The goods and demo funds are held. Move the clock to end the wait.' };
  if (view.orders.length) return { stage: 3, desk: 'Journal', target: 'sb-reconcile', label: 'Check the books',
    text: 'Every reservation is closed. See where each unit and cent went, or start another basket in Shop.' };
  const first = view.catalog.find(p => p.available > 0);
  if (!first) return { stage: 0, desk: 'Operations', target: 'sb-inventory', label: 'Add stock', text: 'Nothing is available to reserve. Record a stock movement first.' };
  return { stage: 0, desk: 'Shop', shopper: 'A', target: 'sb-qty-' + first.sku, label: 'Fill a basket',
    text: 'Start as Shopper A. Pick a few items and reserve them at today’s price.' };
}
