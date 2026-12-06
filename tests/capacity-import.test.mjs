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
