import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as capacity from '../core/capacity.mjs';

const exported = readFileSync(new URL('./fixtures/capacity-study-v1.json', import.meta.url), 'utf8');
const source = JSON.parse(exported);

test('reopen a previous study, recompute the exact queue outcome and accept reordered object keys', () => {
  const previous = { ...source, fifo: Object.fromEntries(Object.entries(source.fifo).reverse()) };
  const restored = capacity.readCapacityStudy(JSON.stringify(previous));
  assert.deepEqual(restored, source);
  assert.equal(restored.direct.accepted, 1);
  assert.equal(restored.fifo.accepted, 2);
  assert.deepEqual(restored.fifo.rows.map(row => [row.start, row.decisionAt, row.status]),
    [[0, 10, 'expired'], [null, 4, 'wait expired'], [10, 11, 'return']]);
});

test('refuse contradictory, incomplete, ambiguous and unsupported evidence', () => {
  const reversedRows = { ...source.fifo, rows: [...source.fifo.rows].reverse() };
  const changedWindow = source.sensitivity.map((row, i) => i ? row : { ...row, heldUnitMinutes: row.heldUnitMinutes + 1 });
  for (const changed of [
    { ...source, fifo: reversedRows }, { ...source, sensitivity: changedWindow },
    { ...source, simulationOnly: false }, { ...source, window: 11 }, { ...source, direct: null },
    { ...source, trace: '0,,2' }, { ...source, schema: 'delayedbuy/capacity-study@2' },
  ]) assert.throws(() => capacity.readCapacityStudy(JSON.stringify(changed)));
  assert.throws(() => capacity.readCapacityStudy(exported.replace('"units": 1', '"units": 2, "units": 1')));
  assert.throws(() => capacity.readCapacityStudy('{"unfinished":'));
  assert.throws(() => capacity.readCapacityStudy(' '.repeat(capacity.capacityStudyByteLimit() + 1)), /512 KiB/);
});

test('the largest supported demand count from the current producer can be reopened', () => {
  const trace = Array(200).fill('100800,10080,10080').join('\n');
  const study = capacity.compareCapacity(trace, 20, 10080);
  const pretty = JSON.stringify(study, null, 2);
  assert.ok(Buffer.byteLength(pretty) < capacity.capacityStudyByteLimit());
  assert.deepEqual(capacity.readCapacityStudy(pretty), study);
});

test('compare decisions for the same demand when aggregate allocations hide a swap', () => {
  const trace = '0,10,0\n2,6,0\n3,1,0';
  const original = capacity.compareCapacity(trace, 1, 2);
  const revised = capacity.compareCapacity(trace.replaceAll(',', ', '), 1, 3);
  assert.equal(original.fifo.accepted, revised.fifo.accepted);
  const { changedRequests, changes } = capacity.compareStudyOutcomes(original, revised);
  assert.equal(changedRequests, 3);
  assert.deepEqual(changes.filter(row => row.policy === 'fifo').map(({ id, before, after }) =>
    [id, before.status, after.status, before.decisionAt, after.decisionAt]), [
    [1, 'expired', 'expired', 2, 3], [2, 'expired', 'wait expired', 4, 2], [3, 'wait expired', 'return', 3, 4],
  ]);
  assert.deepEqual(capacity.compareStudyOutcomes(original, original), { changes: [], changedRequests: 0 });
  const other = capacity.compareCapacity('2,6,0\n0,10,0\n3,1,0', 1, 3);
  assert.throws(() => capacity.compareStudyOutcomes(original, other), /same requests/);
});

test('a portable comparison replays both sides before returning their request differences', () => {
  const current = capacity.compareCapacity(source.trace, 1, 5);
  const pair = capacity.capacityComparisonFile(source, current);
  const reopened = capacity.openCapacityFile(JSON.stringify(pair));
  assert.deepEqual(reopened.previous, source);
  assert.deepEqual(reopened.current, current);
  assert.equal(reopened.differences.changedRequests, 2);
  assert.deepEqual(reopened.differences.changes.filter(row => row.policy === 'fifo')
    .map(({id, before, after}) => [id, before.decisionAt, after.decisionAt]), [[1, 10, 5], [3, 11, 6]]);
  assert.deepEqual(capacity.openCapacityFile(exported), { current: source });
  assert.throws(() => capacity.readCapacityStudy(JSON.stringify(pair)));
  const altered = { ...source, delta: { ...source.delta, accepted: 7 } };
  const differentTrace = capacity.compareCapacity('0,2,0', 1, 5);
  for (const file of [{ ...pair, previous: altered }, { ...pair, current: altered },
    { ...pair, previous: differentTrace }, { ...pair, extra: 1 }, { ...pair, current: null }]) {
    assert.throws(() => capacity.openCapacityFile(JSON.stringify(file)));
  }
});

test('a full pair of 200-request studies fits the existing file limit and reopens', () => {
  const trace = Array(200).fill('100800,10080,10080').join('\n');
  const previous = capacity.compareCapacity(trace, 19, 10079);
  const current = capacity.compareCapacity(trace, 20, 10080);
  const raw = JSON.stringify(capacity.capacityComparisonFile(previous, current), null, 2) + '\n';
  assert.ok(Buffer.byteLength(raw) < capacity.capacityStudyByteLimit());
  assert.deepEqual(capacity.openCapacityFile(raw).current, current);
});

test('locate the first different request in input order and name the differing field', () => {
  const saved = capacity.compareCapacity('9,1,2\n0,4,7', 1, 10);
  const compare = trace => capacity.compareStudyOutcomes(saved, capacity.compareCapacity(trace, 2, 10));
  assert.doesNotThrow(() => compare('\n  09,01,02\n0,4,7\n'));
  assert.throws(() => compare('8,5,2\n0,4,9'), /Request 1 differs in arrival \(saved 9 min, current 8 min\)/);
  assert.throws(() => compare('9,1,2\n0,5,9'), /Request 2 differs in visit delay \(saved 4 min, current 5 min\)/);
  assert.throws(() => compare('\n\n9,1,2\n0,4,9'), /Request 2 differs in maximum queue wait \(saved 7 min, current 9 min\)/);
  assert.throws(() => compare('9,1,2'), /Request 2 is missing from the current study/);
  assert.throws(() => compare('9,1,2\n0,4,7\n1,2,3'), /Request 3 is missing from the saved study/);
});

test('recover a complete missing or changed request from the verified study in input order', () => {
  const saved = capacity.compareCapacity('9,1,2\n000, 04, 007', 1, 10);
  const compare = trace => capacity.compareStudyOutcomes(saved, capacity.compareCapacity(trace, 2, 10));
  for (const trace of ['9,1,2', '9,1,2\n0,8,9']) {
    assert.throws(() => compare(trace), error => {
      const line = error.message.match(/The saved input line is (\d+,\d+,\d+)\./)?.[1];
      assert.equal(line, '0,4,7');
      assert.doesNotThrow(() => compare('9,1,2\n' + line));
      return true;
    });
  }
  assert.throws(() => compare('9,1,2\n0,4,7\n2,1,8'), error => {
    assert.match(error.message, /Request 3 is missing from the saved study/);
    assert.doesNotMatch(error.message, /saved input line/);
    return true;
  });
});

test('review each mismatched position once in input order before correcting a trace', () => {
  const saved = capacity.compareCapacity('9,1,2\n2,1,0\n0,4,7\n0,1,2', 1, 10);
  const current = capacity.compareCapacity('\n9,3,8\n002,01,00\n0,5,7', 2, 10);
  const check = (a, b, rows) => assert.throws(() => capacity.compareStudyOutcomes(a, b), error => {
    assert.match(error.message, /Request 1 differs in visit delay/);
    assert.deepEqual(error.requestDifferences, rows);
    return true;
  });
  check(saved, current, [[1, '9,1,2', '9,3,8'], [3, '0,4,7', '0,5,7'], [4, '0,1,2', 'Missing']]);
  check(current, saved, [[1, '9,3,8', '9,1,2'], [3, '0,5,7', '0,4,7'], [4, 'Missing', '0,1,2']]);
  assert.equal(capacity.sameDemand(saved, current), false);
  assert.equal(capacity.sameDemand(saved, {trace: '\n' + saved.trace + '\n'}), true);
});
