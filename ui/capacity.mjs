import { capacityComparisonFile, capacityStudyByteLimit, compareCapacity, compareStudyOutcomes, openCapacityFile, capacityPlan, demandFromFile, sameDemand, stockCurve } from '../core/capacity.mjs';
import { fileText } from '../core/audit-json.mjs';
import { stockFigure, timelineFigure } from './capacity-charts.mjs';
import { icon } from './icons.js';

const presets = {
  rush:'0,120,0\n0,60,180\n15,600,30\n90,120,180\n120,40,60',
  staggered:'0,60,30\n120,60,30\n240,60,30\n360,60,30',
  expiry:'0,1500,0\n15,80,1800\n30,70,30\n60,90,1500'
};
// Keep pasted cells in the editor, but save the comma format older studies use.
// Preserve tabs used as whitespace around comma-separated values.
function studyTrace(value) {
  if (value.length > 12000 || !value.includes('\t')) return value;
  return value.split('\n').map(line =>
    line.includes(',') || !line.trim() ? line : line.replaceAll('\t', ',')
  ).join('\n');
}

function table(headers, rows, label = headers[0] + ' comparison') {
  // Cell values come only from the bounded model: numbers and fixed enum labels.
  return '<div class="res-table-wrap" tabindex="0" role="region" aria-label="'+label+'"><table><thead><tr>'+headers.map(h=>'<th scope="col">'+h+'</th>').join('')+'</tr></thead><tbody>'+
    rows.map(r=>'<tr>'+r.map(v=>'<td>'+(v??'—')+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
}
function returnImpact({direct, fifo}) {
  const gained = [], lost = [];
  direct.rows.forEach((row, i) => {
    const without = row.status === 'return';
    const queued = fifo.rows[i].status === 'return';
    if (without !== queued) (queued ? gained : lost).push(row.id);
  });
  if (!gained.length && !lost.length) return 'The same requests return under both policies.';
  const describe = ids => ids.length === 0 ? 'no returns'
    : ids.length === 1 ? '1 return (request '+ids[0]+')'
    : ids.length+' returns (requests '+ids.join(', ')+')';
  return 'FIFO adds '+describe(gained)+' and loses '+describe(lost)+'.';
}
function requestAudit(study) {
  const row = (policy, r) => [r.id, r.arrival, policy, r.status, r.wait, r.unit, r.start, r.decisionAt];
  // Both simulations run the same trace in arrival and request order.
  const rows = study.direct.rows.flatMap((direct, i) => [
    row('No queue', direct),
    row('FIFO', study.fifo.rows[i]),
  ]);
  return table(['Request', 'Arrival', 'Policy', 'Outcome', 'Wait', 'Unit', 'Allocated at', 'Decision at'], rows);
}
function utilization(result) {
  if (result.utilization == null) return null;
  const percent = (100 * result.utilization).toFixed(1);
  // Reserve the endpoints for genuinely empty or fully occupied stock.
  if (percent === '0.0' && result.heldUnitMinutes > 0) return '&lt;0.1%';
  if (percent === '100.0' && result.heldUnitMinutes < result.availableUnitMinutes) return '&gt;99.9%';
  return percent + '%';
}
function meanWait(result) {
  const minutes = result.meanAcceptedWait;
  if (minutes == null) return null;
  const rounded = minutes.toFixed(1);
  return minutes > 0 && rounded === '0.0' ? '&lt;0.1' : rounded;
}
function policyChanges(saved, current) {
  const policy = saved.queue ? 'FIFO with patience' : 'Reject when full';
  return table([policy, 'Saved', 'Current'], [
    ['Stock utilization', utilization(saved), utilization(current)],
    ['Occupied unit-minutes', saved.heldUnitMinutes, current.heldUnitMinutes],
    ['Available unit-minutes', saved.availableUnitMinutes, current.availableUnitMinutes],
    ['Allocated', saved.accepted, current.accepted],
    ['Return visits', saved.returns, current.returns],
    ['Expired holds', saved.expiries, current.expiries],
    ['Unserved', saved.timedOut + saved.turnedAway, current.timedOut + current.turnedAway],
    ['Mean wait of allocated (min)', meanWait(saved), meanWait(current)],
  ]);
}
function downloadJson(file, name) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2) + '\n'], {type: 'application/json'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function mountCapacity(main) {
  main.innerHTML = `<div class="frame workspace cap-page"><a class="backlink" href="#reservation">${icon('back', 15)} 24-hour rehearsal</a>
    <h1>Plan stock for a pause.</h1>
    <p class="intro">How many units does a cooling-off period need? Replay a list of requests twice: once turning shoppers away when stock runs out, once letting them queue. Use the examples or your own data.</p>
    <section class="panel cap-setup"><h2>Your scenario</h2>
      <div class="cap-form">
        <div class="cap-settings">
          <label>Demand preset <select id="cap-preset"><option value="rush">Morning rush</option><option value="staggered">Staggered visits</option><option value="expiry">Expiry pressure</option><option value="custom" disabled>Custom trace</option></select></label>
          <label>Stock units <input id="cap-stock" type="number" min="1" max="20" value="1"></label>
          <label>Hold window (minutes) <input id="cap-window" type="number" min="1" max="10080" value="1440"></label>
        </div>
        <div class="cap-trace-field">
          <label for="cap-trace">Requests, one per line</label>
          <p id="cap-trace-help" class="help">Arrival, visit delay after allocation, maximum queue wait. Whole minutes, separated by commas or pasted from three spreadsheet columns.</p>
          <textarea id="cap-trace" rows="7" cols="32" spellcheck="false" aria-describedby="cap-trace-help"></textarea>
          <label for="cap-load" class="cap-load">Or load a CSV file <input id="cap-load" type="file" accept=".csv,.tsv,.txt,text/csv,text/plain"></label>
        </div>
      </div>
      <div class="action-row"><button class="btn orange" type="button" id="cap-run">Compare policies</button>
        <button class="btn outline" type="button" id="cap-pin" aria-describedby="cap-pin-help">Use current as baseline</button>
        <button class="btn outline" type="button" id="cap-download">Download study JSON</button></div>
      <p id="cap-pin-help" class="help">A baseline keeps these results in this tab as the Saved study. Then change stock or the hold window and compare again.</p>
      <p role="status" id="cap-message"></p><div id="cap-choice" role="group" aria-labelledby="cap-message"></div>
      <div class="cap-files">
        <div><label for="cap-open">Open a saved study or comparison</label><input id="cap-open" type="file" accept=".json,application/json" aria-describedby="cap-open-help"><p id="cap-open-help" class="help">A comparison restores both studies and their differences. Files stay on this device.</p></div>
        <div><label for="cap-compare">Compare against a saved study or comparison</label><input id="cap-compare" type="file" accept=".json,application/json" aria-describedby="cap-compare-help"><p id="cap-compare-help" class="help">Use the same requests in the same order. From a comparison file, choose either study.</p></div>
      </div></section>
    <div id="cap-differences"></div><div id="cap-results"></div></div>`;
  const by=id=>main.querySelector('#cap-'+id);
  const trace=by('trace');trace.value=presets.rush;
  const open = by('open');
  const compare = by('compare');
  let packet;
  let earlierStudy;
  let pendingBaseline;
  let revision = 0;

  function addRequestLocator(target, rows) {
    // IDs follow input order. The audit follows arrival order, and the saved
    // trace may have different leading whitespace from the current editor.
    const lines = trace.value.split('\n');
    const first = lines.findIndex(line => line.trim());
    const ids = [...new Set(rows.map(row => row.id))].sort((a,b) => a-b);
    const select = target.querySelector('select');
    if (select) {
      for (const id of ids) select.add(new Option('Request '+id+' · line '+(first+id), id));
    }
    target.querySelector('button').onclick = () => {
      const id = select ? Number(select.value) : ids[0];
      const index = first + id - 1;
      const start = lines.slice(0,index).reduce((offset,line) => offset+line.length+1, 0);
      trace.focus();
      trace.setSelectionRange(start, start + lines[index].length);
      // Selection alone can leave the old line in view. Measure the prefix
      // at the editor's text width so wrapped lines count at any zoom.
      if (trace.scrollHeight > trace.clientHeight) {
        const measure = trace.cloneNode(false);
        measure.removeAttribute('id');
        measure.rows = 1;
        Object.assign(measure.style, {
          position:'fixed', visibility:'hidden', overflow:'hidden',
          border:'0', minHeight:'0', boxSizing:'border-box', width:trace.clientWidth + 'px'
        });
        measure.value = trace.value.slice(0, start) + '0';
        trace.after(measure);
        trace.scrollTop = measure.scrollHeight - trace.clientHeight / 2;
        measure.remove();
      }
    };
  }

  function show(study, prefix = '') {
    packet = study;
    compare.disabled = false;
    by('differences').replaceChildren();
    by('download').disabled=false;
    by('pin').disabled = false;
    const count = study.direct.rows.length;
    by('message').textContent = prefix + count + (count === 1 ? ' simulated request compared.' : ' simulated requests compared.');
    const { immediate: peak, fifo: queued, returns: { window: returnWindow, units: returnUnits } } = capacityPlan(study);
    const replay = peak > 20 ? ' This exceeds the lab limit of 20 units.'
      : peak === study.units ? ' This is the current stock.'
      : ' <button type="button" class="btn outline" id="cap-use-peak">Run with minimum stock</button>';
    const queuePlan = !queued ? 'Even with FIFO, no stock from 1 to 20 units allocates every request within its wait limit.'
      : 'Minimum stock with FIFO to allocate every request within its wait limit: '+queued.units+
        (queued.units === 1 ? ' unit.' : ' units.')+' Longest wait: '+queued.longestWait+' min.'+
        (queued.units === study.units ? ' This is the current stock.'
          : queued.units === peak ? ' Same as immediate allocation.'
          : ' <button type="button" class="btn outline" id="cap-use-fifo">Run with FIFO minimum</button>');
    const returnPlan = !returnWindow
      ? 'A visit after 10,080 minutes needs a hold of 10,081 minutes. That exceeds the lab limit.'
      : !returnUnits ? 'Serving every return visit with FIFO needs more than 20 units, even at the shortest sufficient hold.'
      : 'For every visit to return with FIFO, use at least '+returnWindow+' minutes and '+returnUnits+
        (returnUnits === 1 ? ' unit.' : ' units.')+' A visit at the deadline expires.'+
        (study.window === returnWindow && study.units === returnUnits ? ' Both settings are at their minimum.'
          : ' <button type="button" class="btn outline" id="cap-use-returns">Run with minimum hold and stock for all returns</button>');
    const stats=r=>[r.queue?'FIFO with patience':'Reject when full',r.accepted,r.returns,r.expiries,r.timedOut+r.turnedAway,meanWait(r),utilization(r)];
    by('results').innerHTML='<section class="panel"><h2>What happened to each request</h2>'+timelineFigure(study)+'</section>'+
    '<section class="panel"><h2>What another unit buys</h2>'+stockFigure(stockCurve(study), study.units, count)+'</section>'+
    '<section class="panel"><h2>Policy comparison</h2>'+table(['Policy','Allocated','Return visits','Expired holds','Unserved','Mean wait of allocated (min)','Stock utilization'],[stats(packet.direct),stats(packet.fifo)])+
    '<p id="cap-impact">'+returnImpact(study)+'</p>'+
    '<div class="cap-plan"><p id="cap-peak">Minimum stock to allocate every request on arrival: '+peak+(peak === 1 ? ' unit.' : ' units.')+' Holds can still expire.'+replay+'</p>'+
    '<p id="cap-fifo-stock">'+queuePlan+'</p>'+
    '<p id="cap-return-plan">'+returnPlan+'</p></div>'+
    '<p class="help">Utilization is occupied unit-minutes divided by stock × elapsed minutes from the first arrival to the last decision under that policy. Return visits are not purchases.</p></section>'+
    '<section class="panel"><h2>Hold-window sensitivity</h2>'+table(['FIFO window (min)','Allocated','Returns','Expired','Occupied unit-minutes'],packet.sensitivity.map(r=>[r.window,r.accepted,r.returns,r.expired,r.heldUnitMinutes]))+
    '</section><section class="panel"><h2>Request-by-request audit</h2><p>Each request has one row per policy. Times are in minutes. A dash means no unit was allocated.</p>'+
    '<p id="cap-find-request"><label>Audit request <select></select></label> <button type="button" class="btn outline">Show in trace</button></p>'+requestAudit(packet)+
    '<p class="help">'+packet.rules+'</p></section>';
    addRequestLocator(by('find-request'), packet.direct.rows);
    function offerStock(id, units) {
      const button = by(id);
      if (button) button.onclick = () => {
        by('stock').value = units;
        by('run').click();
        by('stock').focus();
      };
    }
    offerStock('use-peak', peak);
    offerStock('use-fifo', queued?.units);
    const applyReturns = by('use-returns');
    if (applyReturns) applyReturns.onclick = () => {
      by('stock').value = returnUnits;
      by('window').value = returnWindow;
      by('run').click();
      by('window').focus();
    };
  }
  function invalidateChoice() {
    pendingBaseline = null;
    by('choice').replaceChildren();
    return ++revision;
  }
  function draw() {
    invalidateChoice();
    try {
      const study = compareCapacity(studyTrace(trace.value), by('stock').valueAsNumber, by('window').valueAsNumber);
      if (earlierStudy && !sameDemand(earlierStudy, study)) {
        earlierStudy = null;
        show(study, 'Requests changed. Comparison cleared. ');
        return;
      }
      show(study);
      if (earlierStudy) {
        showDifferences(earlierStudy, study, compareStudyOutcomes(earlierStudy, study), 'Comparison updated. ');
      }
    } catch(e) {dirty();by('message').textContent=e.message;}
  }
  function dirty() {
    invalidateChoice();
    packet = null;
    compare.disabled = true;
    by('download').disabled = true;
    by('pin').disabled = true;
    by('results').replaceChildren();
    by('differences').replaceChildren();
    by('message').textContent = earlierStudy
      ? 'Compare policies to refresh. Changing the requests or their order clears the comparison.'
      : 'Inputs changed. Compare again to refresh the results.';
  }
  by('preset').onchange = () => {
    earlierStudy = null;
    trace.value = presets[by('preset').value];
    draw();
  };
  function markPreset() {
    by('preset').value = Object.keys(presets).find(key => presets[key] === trace.value) || 'custom';
  }
  for (const control of [by('stock'), by('window')]) control.oninput = dirty;
  trace.oninput = () => { markPreset(); dirty(); };
  function showDifferences(previous, currentStudy, { changes, changedRequests }, prefix = 'Saved study verified. ') {
    pendingBaseline = null;
    earlierStudy = previous;
    const summary = changedRequests+' of '+currentStudy.direct.rows.length+' requests changed.';
    const details = changes.map(({ id, policy, before, after }) => [
      id, policy === 'direct' ? 'Reject when full' : 'FIFO', before.status, after.status,
      before.wait, after.wait, before.unit, after.unit, before.start, after.start, before.decisionAt, after.decisionAt,
    ]);
    by('differences').innerHTML = '<section class="panel"><h2>Saved and current study</h2><p>Saved: '+
      previous.units+' stock, '+previous.window+' min hold. Current: '+currentStudy.units+' stock, '+currentStudy.window+' min hold.</p><p>'+summary+'</p>'+
      policyChanges(previous.direct, currentStudy.direct) + policyChanges(previous.fifo, currentStudy.fifo) +
      (details.length ? '<p id="cap-find-change"><label>Changed request <select></select></label> <button type="button" class="btn outline">Show in trace</button></p>'+
        table(['Request','Policy','Saved outcome','Current outcome','Saved wait (min)','Current wait (min)',
        'Saved unit','Current unit','Saved start (min)','Current start (min)','Saved decision (min)','Current decision (min)'], details, 'Saved and current request changes') : '')+
      '<button class="btn outline" type="button" id="cap-download-comparison">Download comparison JSON</button> '+
      '<button class="btn outline" type="button" id="cap-clear-comparison">Clear comparison</button></section>';
    if (changes.length) addRequestLocator(by('find-change'), changes);
    by('download-comparison').onclick = () =>
      downloadJson(capacityComparisonFile(previous, currentStudy), 'delayedbuy-capacity-comparison.json');
    by('clear-comparison').onclick = () => {
      invalidateChoice();
      earlierStudy = null;
      by('differences').replaceChildren();
      by('message').textContent = 'Comparison cleared. The current study is still open.';
      compare.focus();
    };
    by('message').textContent = prefix + summary;
  }
  function offerStudies(previous, current, prior) {
    // Both studies were replayed together. Check the open demand before offering either.
    const choices = [
      ['use-previous', 'Saved', previous, compareStudyOutcomes(previous, packet)],
      ['use-current', 'Current', current, compareStudyOutcomes(current, packet)]
    ];
    by('message').textContent = 'Both studies verified. Choose a study from the file to compare with your open results.';
    function addButton(id, label, action) {
      const button = document.createElement('button');
      button.id = 'cap-' + id;
      button.type = 'button';
      button.className = 'btn outline';
      button.textContent = label;
      button.onclick = () => {
        if (!button.isConnected) return;
        invalidateChoice();
        action();
        compare.focus();
      };
      by('choice').append(button, ' ');
    }
    for (const [id, label, study, changes] of choices) {
      addButton(id, label + ': ' + study.units + ' stock, ' + study.window + ' min hold',
        () => showDifferences(study, packet, changes));
    }
    addButton('cancel-choice', 'Cancel', () => {
      if (prior) showDifferences(prior, packet, compareStudyOutcomes(prior, packet), 'Previous comparison restored. ');
      else by('message').textContent = 'Comparison cancelled. The current study is still open.';
    });
    by('use-previous').focus();
  }
  function offerTrace(saved, alternative) {
    // Only replay-verified studies reach this point. Keep the current policy
    // settings and let the planner choose the baseline in a comparison file.
    const original = packet;
    const originalInput = trace.value;
    const choice = by('choice');
    const note = document.createElement('p');
    note.textContent = 'Replace the trace with the file’s requests and compare using your ' +
      original.units + ' stock and ' + original.window + ' min hold. You can undo before your next change.';
    choice.append(note);
    function addReplay(study, id, label) {
      const button = document.createElement('button');
      button.id = 'cap-' + id;
      button.type = 'button';
      button.className = 'btn outline';
      button.textContent = label + ' (' + study.units + ' stock, ' + study.window + ' min hold)';
      button.onclick = () => {
        if (!button.isConnected || packet !== original) return;
        const revised = compareCapacity(study.trace, original.units, original.window);
        const changes = compareStudyOutcomes(study, revised);
        invalidateChoice();
        trace.value = revised.trace;
        markPreset();
        show(revised);
        showDifferences(study, revised, changes, 'Using requests from the file. ');
        const undo = document.createElement('button');
        undo.type = 'button';
        undo.className = 'btn outline';
        undo.id = 'cap-undo-trace';
        undo.textContent = 'Undo trace replacement';
        undo.onclick = () => {
          if (!undo.isConnected) return;
          invalidateChoice();
          earlierStudy = null;
          trace.value = originalInput;
          markPreset();
          show(original, 'Original trace restored. ');
          trace.focus();
        };
        choice.append(undo);
        undo.focus();
      };
      choice.append(button, ' ');
    }
    addReplay(saved, 'use-trace', alternative ? 'Use file requests and compare with Saved' : 'Use saved requests and compare');
    if (alternative) addReplay(alternative, 'use-current-trace', 'Use file requests and compare with Current');
  }
  function reviewRequests(saved, rows) {
    // A request missing from the current study has no line to select.
    const available = rows.filter(([id]) => id <= packet.direct.rows.length).map(([id]) => ({ id }));
    if (rows.length === 1) {
      if (!available.length) return;
      by('choice').innerHTML = '<button type="button" class="btn outline">Show request ' + available[0].id + ' in trace</button>';
      addRequestLocator(by('choice'), available);
      return;
    }
    // Wrap between fields without splitting a number or changing copied text.
    const wrap = line => line.replaceAll(',', ',<wbr>');
    const inputs = rows.map(([id, prior, current]) => [id, wrap(prior), wrap(current)]);
    by('choice').innerHTML = '<details><summary>Review ' + rows.length + ' mismatched request positions</summary>' +
      '<p>Positions follow input order. Adding or removing a line can shift later requests.</p>' +
      (available.length ? '<p id="cap-find-mismatch"><label>Mismatched request <select></select></label> <button type="button" class="btn outline">Show in trace</button></p>' : '') +
      table(['Request', 'Saved', 'Current'], inputs, 'Mismatched request inputs in minutes') +
      '<label for="cap-saved-requests">Saved requests in input order</label> ' +
      '<textarea id="cap-saved-requests" rows="4" cols="20" readonly></textarea></details>';
    by('saved-requests').value = saved.trace;
    if (available.length) addRequestLocator(by('find-mismatch'), available);
  }
  async function selectStudy(input) {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    // Consecutive file choices are one replacement until a study is confirmed.
    const interrupted = pendingBaseline;
    const prior = earlierStudy ?? interrupted;
    const selected = invalidateChoice();
    if (input === compare) {
      pendingBaseline = prior;
      earlierStudy = null;
      by('differences').replaceChildren();
    } else if (interrupted && packet) {
      // Open ends the pending choice. Keep the verified pair until a replacement opens.
      showDifferences(interrupted, packet, compareStudyOutcomes(interrupted, packet));
    }
    const current = () => selected === revision && input.isConnected;
    let verifiedFile;
    try {
      if (file.size > capacityStudyByteLimit()) throw new Error('Choose a Capacity lab JSON file of at most 512 KiB.');
      by('message').textContent = 'Checking saved study…';
      const raw = fileText(await file.arrayBuffer());
      if (!current()) return;
      verifiedFile = openCapacityFile(raw);
      const { current: study, previous, differences } = verifiedFile;
      if (input === compare) {
        if (previous) offerStudies(previous, study, prior);
        else showDifferences(study, packet, compareStudyOutcomes(study, packet));
        return;
      }
      earlierStudy = null;
      trace.value = study.trace;
      by('stock').value = study.units;
      by('window').value = study.window;
      markPreset();
      show(study, 'Saved study verified and opened. ');
      if (previous) showDifferences(previous, study, differences, 'Saved comparison verified and opened. ');
    } catch (error) {
      if (!current()) return;
      pendingBaseline = null;
      by('message').textContent = (input === compare ? 'Study could not be compared. ' : 'Study could not be opened. ') + error.message;
      // Only compare a verified file with the open study. A rejected file can
      // itself contain two incompatible studies.
      if (input === compare && verifiedFile && error.requestDifferences?.length) {
        const { previous, current } = verifiedFile;
        reviewRequests(previous ?? current, error.requestDifferences);
        offerTrace(previous ?? current, previous && current);
      }
    }
  }
  open.onchange = () => selectStudy(open);
  compare.onchange = () => selectStudy(compare);
  by('run').onclick = () => {
    // Rerunning the unchanged inputs ends the offer without accepting either study.
    earlierStudy ??= pendingBaseline;
    draw();
  };
  for (const control of [by('stock'), by('window')]) control.onkeydown = event => {
    if (event.key === 'Enter') by('run').click();
  };
  by('results').onclick = event => {
    const column = event.target.closest('[data-units]');
    if (!column) return;
    const { units } = column.dataset;
    by('stock').value = units;
    by('run').click();
    main.querySelector('[data-units="' + units + '"]')?.focus({ preventScroll: true });
  };
  by('load').onchange = async () => {
    const file = by('load').files[0];
    if (!file) return;
    const interrupted = pendingBaseline;
    const ticket = invalidateChoice();
    // Loading a file ends a pending choice, but keeps the baseline it would have replaced.
    if (interrupted && packet) showDifferences(interrupted, packet, compareStudyOutcomes(interrupted, packet));
    const before = trace.value;
    try {
      if (file.size > 48_000) throw new Error('Choose a CSV file with at most 200 requests.');
      const loaded = demandFromFile(fileText(await file.arrayBuffer()));
      // An edit, another file or leaving the lab wins over a slow read.
      if (trace.isConnected && ticket === revision && trace.value === before) {
        trace.value = loaded;
        markPreset();
        draw();
      }
    } catch (error) {
      if (trace.isConnected && ticket === revision) by('message').textContent = 'The file was not loaded. ' + error.message;
    }
    if (trace.isConnected) by('load').value = '';
  };
  by('pin').onclick = () => {
    if (!packet) return;
    invalidateChoice();
    showDifferences(packet, packet, compareStudyOutcomes(packet, packet),
      'Baseline set. Change stock or the hold window and compare again. ');
    by('stock').focus();
  };
  by('download').onclick = () => {
    if (packet) downloadJson(packet, 'delayedbuy-capacity-study.json');
  };
  draw();
}
