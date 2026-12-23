// Pictures of a verified capacity study. Every value also appears in the tables, so the plots are hidden from
// screen readers. All input is numeric or a fixed enum label from the bounded model.
const outcomes = { return: 'Returned in time', expired: 'Hold expired', 'no stock': 'Turned away', 'wait expired': 'Gave up waiting' };

function duration(minutes) {
  if (minutes < 60) return minutes + ' min';
  const [size, unit] = minutes < 2880 ? [60, 'h'] : [1440, 'd'];
  return Number((minutes / size).toFixed(1)) + ' ' + unit;
}
function plot(result, first, span) {
  const at = minute => (100 * (minute - first) / span).toFixed(3) + '%';
  const wide = minutes => (100 * minutes / span).toFixed(3) + '%';
  const rows = result.rows.map(r => {
    const waiting = r.wait ? '<i class="cap-wait" style="left:' + at(r.arrival) + ';width:' + wide(r.wait) + '"></i>' : '';
    const served = r.unit != null;
    const mark = served ? '<b class="cap-' + r.status + '" style="left:' + at(r.start) + ';width:' + wide(r.end - r.start) + '"></b>'
      : '<b class="cap-lost" style="left:' + at(r.decisionAt) + '"></b>';
    const detail = 'Request ' + r.id + ': ' + outcomes[r.status] + (served ? ', unit ' + r.unit + ', ' + duration(r.end - r.start) + ' held' : '') +
      (r.wait ? ', waited ' + duration(r.wait) : '');
    return '<li title="' + detail + '"><span>' + r.id + '</span><div>' + waiting + mark + '</div></li>';
  }).join('');
  const served = result.rows.filter(r => r.status === 'return').length;
  return '<div class="cap-plot"><h3>' + (result.queue ? 'Shoppers may queue' : 'Turn away when full') + ' <span>' + served + ' of ' +
    result.rows.length + ' returned in time</span></h3><ol>' + rows + '</ol><div class="cap-axis"><span>' + duration(first) + '</span><span>' +
    duration(first + span / 2) + '</span><span>' + duration(first + span) + '</span></div></div>';
}
export function timelineFigure({ direct, fifo }) {
  const first = Math.min(direct.first, fifo.first);
  const span = Math.max(direct.last, fifo.last) - first || 1;
  return '<figure class="cap-figure"><div class="cap-plots" aria-hidden="true">' + plot(direct, first, span) + plot(fifo, first, span) +
    '</div><figcaption><span class="cap-key cap-return">Held, returned in time</span><span class="cap-key cap-expired">Held, expired</span>' +
    '<span class="cap-key cap-wait">Waiting in the queue</span><span class="cap-key cap-lost">Left without a unit</span>' +
    '<span>One row per request, in arrival order. Both charts share one time scale.</span></figcaption></figure>';
}
export function stockFigure(curve, current, total) {
  const bar = (kind, value) => '<i class="' + kind + '" style="height:' + (100 * value / total).toFixed(2) + '%"></i>';
  return '<figure class="cap-figure"><ol class="cap-curve">' + curve.map(({ units, direct, fifo }) => {
    const label = units + (units === 1 ? ' unit' : ' units');
    return '<li><button type="button" data-units="' + units + '"' + (units === current ? ' aria-pressed="true"' : ' aria-pressed="false"') +
      ' aria-label="Try ' + label + ': ' + direct + ' of ' + total + ' return when full means no, ' + fifo + ' with a queue">' +
      '<small>' + direct + ' / ' + fifo + '</small><span>' + bar('cap-direct', direct) + bar('cap-fifo', fifo) + '</span><strong>' + units + '</strong></button></li>';
  }).join('') + '</ol><figcaption><span class="cap-key cap-direct">Turn away when full</span><span class="cap-key cap-fifo">Shoppers may queue</span>' +
    '<span>Return visits out of ' + total + ' by units in stock, at the current hold window. Choose a column to run it.</span></figcaption></figure>';
}
