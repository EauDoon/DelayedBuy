import { parseAuditJson, sameValue } from './audit-json.mjs';

// Offline planning units are integer minutes. Each request describes when it arrives,
// how long it would need the unit AFTER allocation, and how long it will wait.
function integer(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw Error(label + ' must be an integer between ' + min + ' and ' + max + '.');
}
export function readDemand(text, linesBefore = 0) {
  if (typeof text !== 'string' || text.length > 12000) throw Error('Trace must be at most 12,000 characters.');
  const trimmed = text.trim();
  const lines = trimmed.split(/\r?\n/);
  if (!trimmed || lines.length > 200) throw Error('Enter 1–200 request lines.');
  // Leading blank lines count in the editor, but never change saved request IDs.
  const firstLine = linesBefore + text.slice(0, text.indexOf(trimmed)).split('\n').length;
  return lines.map((line, i) => {
    const location = 'Line ' + (firstLine + i) + ': ';
    const parts = line.split(',').map(v => v.trim());
    if (parts.length !== 3 || parts.some(v => !/^\d{1,6}$/.test(v))) throw Error(location + 'expected arrival, visit delay and patience in whole minutes.');
    const [arrival, need, patience] = parts.map(Number);
    integer(arrival,0,100800,location + 'Arrival');
    integer(need,1,10080,location + 'Visit delay');
    integer(patience,0,10080,location + 'Patience');
    return { id: i+1, arrival, need, patience };
  });
}
// Accept what a spreadsheet exports: a byte-order mark, one header row, and
// commas, semicolons or tabs between columns, and quotes around each cell.
// Validation stays in readDemand.
export function demandFromFile(text) {
  if (typeof text !== 'string') throw Error('Choose a text file with one request per line.');
  const lines = text.replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/);
  // Errors name the line in the file, so count every row skipped here.
  const total = lines.length;
  while (lines.length && !lines[0].trim()) lines.shift();
  // A header has words and no cell that starts like a number. Anything else,
  // such as 1e3 or a mistyped O, must reach validation instead of vanishing.
  if (lines.length && /\p{L}/u.test(lines[0]) && !lines[0].split(/[,;\t]/).some(cell => /^["'\s]*[-+.]?\d/.test(cell))) lines.shift();
  const trace = lines.map(line => line.split(line.includes(',') ? ',' : /[;\t]/).map(v => v.trim().replace(/^"([^"]*)"$/, '$1')).join(',')).join('\n');
  readDemand(trace, total - lines.length);
  return trace;
}
export function runCapacity(trace, units, window, queue) {
  integer(units,1,20,'Stock'); integer(window,1,10080,'Window');
  if (typeof queue !== 'boolean') throw Error('Choose a queue policy.');
  const requests = readDemand(trace).sort((a,b) => a.arrival-b.arrival || a.id-b.id);
  const freeAt = Array(units).fill(0);
  const rows = [];
  let returns = 0, expiries = 0, turnedAway = 0, timedOut = 0, held = 0, waited = 0;
  for (const r of requests) {
    const unit = freeAt.indexOf(Math.min(...freeAt));
    const start = Math.max(freeAt[unit],r.arrival);
    const wait = start-r.arrival;
    if (wait && (!queue || wait > r.patience)) {
      const status = queue ? 'wait expired' : 'no stock';
      if (queue) timedOut++; else turnedAway++;
      rows.push({...r,unit:null,start:null,end:null,decisionAt:r.arrival+(queue?r.patience:0),status,wait:queue?r.patience:0}); continue;
    }
    // At the exact deadline the reservation expires, consistent with the rehearsal.
    const returned = r.need < window;
    const end = start + Math.min(window,r.need);
    freeAt[unit] = end; held += end-start; waited += wait;
    if (returned) returns++; else expiries++;
    rows.push({...r,unit:unit+1,start,end,decisionAt:end,status:returned?'return':'expired',wait});
  }
  const first = requests[0].arrival, last = Math.max(...rows.map(r=>r.decisionAt));
  const possible = units*(last-first);
  return { units, window, queue, rows, first, last, accepted:returns+expiries, returns, expiries, turnedAway, timedOut,
    heldUnitMinutes:held, availableUnitMinutes:possible, utilization:possible ? held/possible : null,
    meanAcceptedWait:returns+expiries ? waited/(returns+expiries) : null };
}
// Every request must occupy a unit from arrival until return or expiry.
// Release before admitting at the same minute, regardless of policy.
export function immediateStock({direct, window}) {
  const events = direct.rows.flatMap(({arrival, need}) =>
    [[arrival, 1], [arrival + Math.min(need, window), -1]]);
  let active = 0, peak = 0;
  for (const [, change] of events.sort(([a,x], [b,y]) => a-b || x-y)) {
    active += change;
    peak = Math.max(peak, active);
  }
  return peak;
}

// A queue may fit inside the lab limit even when simultaneous demand does
// not. Test the actual FIFO policy at each smaller stock before offering it.
export function fifoStock({trace, window}) {
  for (let units = 1; units <= 20; units++) {
    const result = runCapacity(trace, units, window, true);
    if (!result.timedOut) return {units, longestWait: Math.max(...result.rows.map(row => row.wait))};
  }
  return null;
}

// The smallest settings that meet each service goal for this trace.
// A null means that no setting inside the lab limits meets it.
export function capacityPlan(study) {
  const immediate = immediateStock(study);
  const fifo = fifoStock(study);
  // A visit on the deadline expires. Once all visits fit, longer holds
  // cannot change occupancy, so the FIFO minimum also minimizes stock.
  const window = Math.max(...study.direct.rows.map(r => r.need)) + 1;
  const returns = window > 10080 ? null : study.window >= window ? fifo : fifoStock({trace: study.trace, window});
  return { immediate, fifo, returns: { window: window > 10080 ? null : window, units: returns?.units ?? null } };
}

// Return visits at each stock level, up to the point where nobody waits.
export function stockCurve({trace, units, window, direct}) {
  const last = Math.min(20, Math.max(units, immediateStock({direct, window})) + 1);
  return Array.from({length: last}, (_, i) => ({
    units: i + 1,
    direct: runCapacity(trace, i + 1, window, false).returns,
    fifo: runCapacity(trace, i + 1, window, true).returns,
  }));
}

export function compareCapacity(trace, units, window) {
  const direct = runCapacity(trace,units,window,false), fifo = runCapacity(trace,units,window,true);
  const windows = [...new Set([Math.max(1,Math.floor(window/2)),window,Math.min(10080,window*2)])].sort((a,b)=>a-b);
  return {schema:'delayedbuy/capacity-study@1',simulationOnly:true,trace,units,window,
    rules:'At a tie, earlier input lines are admitted first; release precedes admission. Waiting through the exact patience cutoff is allowed. A visit at the hold deadline is too late. No sales or payments.',
    direct,fifo,delta:{accepted:fifo.accepted-direct.accepted,returns:fifo.returns-direct.returns},
    sensitivity:windows.map(w=>{const r=runCapacity(trace,units,w,true);return {window:w,accepted:r.accepted,returns:r.returns,expired:r.expiries,heldUnitMinutes:r.heldUnitMinutes};})};
}

// Each study holds at most 400 audit rows; a comparison carries two studies.
export function capacityStudyByteLimit() { return 512 * 1024; }

function parseCapacityFile(rawText) {
  const limit = capacityStudyByteLimit();
  if (typeof rawText !== 'string' || rawText.length > limit ||
      (rawText.length * 3 > limit && new TextEncoder().encode(rawText).length > limit)) {
    throw new Error('Choose a Capacity lab JSON file of at most 512 KiB.');
  }
  return parseAuditJson(rawText);
}

function verifyStudy(saved) {
  if (saved?.schema !== 'delayedbuy/capacity-study@1' || saved.simulationOnly !== true) {
    throw new Error('Choose a version 1 DelayedBuy Capacity lab study.');
  }
  const replayed = compareCapacity(saved.trace, saved.units, saved.window);
  if (!sameValue(saved, replayed)) {
    throw new Error('Saved results differ from the replay of these inputs.');
  }
  return replayed;
}

export function readCapacityStudy(rawText) {
  return verifyStudy(parseCapacityFile(rawText));
}

const comparisonSchema = 'delayedbuy/capacity-comparison@1';

export function capacityComparisonFile(previous, current) {
  return { schema: comparisonSchema, previous, current };
}

export function openCapacityFile(rawText) {
  const file = parseCapacityFile(rawText);
  if (file?.schema !== comparisonSchema) return { current: verifyStudy(file) };
  if (Object.keys(file).length !== 3 || !Object.hasOwn(file, 'previous') || !Object.hasOwn(file, 'current')) {
    throw new Error('A comparison file must contain its previous and current studies.');
  }
  const previous = verifyStudy(file.previous);
  const current = verifyStudy(file.current);
  return { previous, current, differences: compareStudyOutcomes(previous, current) };
}

// Compare parsed requests before scheduling sorts them by arrival.
function demandMismatch(previous, current) {
  const saved = readDemand(previous.trace);
  const open = readDemand(current.trace);
  const fields = [['arrival', 'arrival'], ['need', 'visit delay'], ['patience', 'maximum queue wait']];
  const line = r => r ? [r.arrival, r.need, r.patience].join(',') : 'Missing';
  const differences = [];
  let message = '';
  for (let i = 0; i < Math.max(saved.length, open.length); i++) {
    const field = fields.find(([key]) => saved[i]?.[key] !== open[i]?.[key]);
    if (!field) continue;
    differences.push([i + 1, line(saved[i]), line(open[i])]);
    if (message) continue;

    // Keep the first discrepancy concise for the status announcement.
    const request = 'Request ' + (i + 1);
    if (!saved[i]) message = request + ' is missing from the saved study.';
    else if (!open[i]) message = request + ' is missing from the current study.';
    else {
      const [key, label] = field;
      message = request + ' differs in ' + label +
        ' (saved ' + saved[i][key] + ' min, current ' + open[i][key] + ' min).';
    }
    if (saved[i]) message += ' The saved input line is ' + line(saved[i]) + '.';
  }
  return differences.length ? { message, differences } : null;
}

export function sameDemand(previous, current) {
  return !demandMismatch(previous, current);
}

// Both studies are produced locally or replay-verified by readCapacityStudy.
export function compareStudyOutcomes(previous, current) {
  const mismatch = demandMismatch(previous, current);
  if (mismatch) {
    const error = new Error(mismatch.message + ' Choose a study with the same requests in the same input order.');
    error.requestDifferences = mismatch.differences;
    throw error;
  }
  const changes = [];
  const ids = new Set();
  for (let i = 0; i < current.direct.rows.length; i++) {
    for (const policy of ['direct', 'fifo']) {
      const before = previous[policy].rows[i];
      const after = current[policy].rows[i];
      if (!sameValue(before, after)) {
        changes.push({ id: after.id, policy, before, after });
        ids.add(after.id);
      }
    }
  }
  return { changes, changedRequests: ids.size };
}
