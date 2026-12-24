import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { capacityPlan, compareCapacity, demandFromFile, openCapacityFile, readCapacityStudy, runCapacity, stockCurve } from '../core/capacity.mjs';

const cli = (args, input) => spawnSync(process.execPath, ['bin/delayedbuy.mjs', ...args], { encoding: 'utf8', input });
const example = 'examples/weekend-requests.csv';

test('spreadsheet exports with a header, BOM, semicolons or tabs load as the same trace', () => {
  const trace = '0,10,0\n1,5,20';
  for (const text of [trace, '\uFEFFarrival,delay,wait\r\n0,10,0\r\n1,5,20\r\n', '0;10;0\n1;5;20', 'a\tb\tc\n0\t10\t0\n1\t5\t20',
    '"a","b","c"\n"0","10","0"\n"1","5","20"'])
    assert.equal(demandFromFile(text), trace);
  assert.throws(() => demandFromFile('arrival,delay,wait'), /Enter 1/);
  assert.equal(demandFromFile('到达,延迟,等待\n0,10,0\n1,5,20'), trace);
  for (const empty of ['', '\n\n', '\uFEFF']) assert.throws(() => demandFromFile(empty), /Enter 1/);
  // A mistyped first request is an error, never a header.
  for (const row of ['1e3,5,0', 'O,120,0', '"0",x,0', '-5m,1,0'])
    assert.throws(() => demandFromFile(row + '\n0,10,0'), /^Error: Line 1: /, row);
  // Errors name the line in the file, header and leading blank lines included.
  assert.throws(() => demandFromFile('arrival,delay,wait\n0,10,0\n0,x,0'), /^Error: Line 3: /);
  assert.throws(() => demandFromFile('\n\narrival,delay,wait\n\n0,x,0'), /^Error: Line 5: /);
  // Only the first row may be a header.
  assert.throws(() => demandFromFile('0,10,0\narrival,delay,wait'), /Line 2/);
});

test('the stock curve ends one unit after immediate allocation and matches independent runs', () => {
  const study = compareCapacity('0,120,0\n0,60,180\n15,600,30\n90,120,180\n120,40,60', 1, 1440);
  assert.deepEqual(stockCurve(study).map(r => [r.units, r.direct, r.fifo]), [[1, 2, 3], [2, 4, 4], [3, 5, 5], [4, 5, 5]]);
  assert.equal(stockCurve(compareCapacity(Array(30).fill('0,5,0').join('\n'), 1, 10)).length, 20);
});

test('the plan is minimal: one unit or one minute less breaks each promise', () => {
  const trace = demandFromFile(readFileSync(example, 'utf8'));
  const study = compareCapacity(trace, 1, 1440);
  const plan = capacityPlan(study);
  assert.equal(runCapacity(trace, plan.immediate, 1440, false).turnedAway, 0);
  assert.ok(runCapacity(trace, plan.immediate - 1, 1440, false).turnedAway > 0);
  assert.equal(runCapacity(trace, plan.fifo.units, 1440, true).timedOut, 0);
  assert.ok(runCapacity(trace, plan.fifo.units - 1, 1440, true).timedOut > 0);
  assert.equal(runCapacity(trace, plan.returns.units, plan.returns.window, true).returns, 8);
  assert.ok(runCapacity(trace, plan.returns.units, plan.returns.window - 1, true).returns < 8);
  assert.deepEqual(capacityPlan(compareCapacity('0,10080,0', 1, 1440)).returns, { window: null, units: null });
});

test('capacity prints a summary, and its JSON opens in the lab', () => {
  const text = cli(['capacity', example, '--stock', '2']);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /8 requests, 2 units in stock, 1440 minute hold/);
  assert.match(text.stdout, /Give everyone a unit on arrival: 4 units/);
  const json = cli(['capacity', '-', '--json'], readFileSync(example));
  assert.equal(readCapacityStudy(json.stdout).units, 1);
});

test('audit replays a journal and refuses one with edited totals', () => {
  const path = 'tests/fixtures/merchant-audit-v2.5-settled.json';
  const good = cli(['audit', path, '--json']);
  assert.equal(good.status, 0, good.stderr);
  const sum = JSON.parse(good.stdout);
  assert.equal(sum.fundedCents, sum.heldCents + sum.paidCents + sum.refundedCents);
  const edited = readFileSync(path, 'utf8').replace(/"priceCents": ?\d+/, '"priceCents": 1');
  const bad = cli(['audit', '-'], edited);
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, '');
});

test('usage mistakes exit 2, bad data exits 1, and neither prints a result', () => {
  for (const args of [[], ['sell'], ['toString', 'x'], ['capacity'], ['capacity', example, '--stock', '1.5'], ['capacity', example, '--what'],
    ['audit', example, '--hold', '5']]) {
    const run = cli(args);
    assert.equal(run.status, 2, args.join(' '));
    assert.equal(run.stdout, '');
  }
  for (const args of [['capacity', 'missing.csv'], ['capacity', example, '--stock', '21'], ['audit', example]]) assert.equal(cli(args).status, 1);
  assert.equal(cli(['--help']).status, 0);
});

test('capacity exceptions identify the input row, policy and decision minute', () => {
  const args = ['capacity', '-', '--hold', '6', '--exceptions'];
  const trace = '6,6,1\n0,4,0\n1,3,2';
  assert.deepEqual(JSON.parse(cli([...args, '--json'], trace).stdout), [
    { id: 3, policy: 'direct', arrival: 1, decisionAt: 1, status: 'no stock' },
    { id: 1, policy: 'direct', arrival: 6, decisionAt: 12, status: 'expired' },
    { id: 3, policy: 'fifo', arrival: 1, decisionAt: 3, status: 'wait expired' },
    { id: 1, policy: 'fifo', arrival: 6, decisionAt: 12, status: 'expired' },
  ]);
  assert.match(cli(args, trace).stdout, /3\s+fifo\s+1\s+3\s+wait expired/);
  assert.equal(JSON.parse(cli([...args, '--json'], '0,4,0\n1,3,3').stdout).length, 1);
  assert.match(cli(args, '0,5,0').stdout, /All requests returned/);
  for (const invalid of [[...args, '--compare', 'x'], ['audit', '-', '--exceptions'], ['audit', '-', '--compare', 'x'], ['capacity', '-', '--compare=-']]) {
    assert.equal(cli(invalid, trace).status, 2);
  }
});

test('capacity compares only verified studies with the same demand', t => {
  const dir = mkdtempSync(join(tmpdir(), 'capacity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'study.json');
  const trace = '0,4,0\n1,3,2\n6,7,1';
  const base = cli(['capacity', '-', '--hold', '6', '--json'], trace).stdout;
  writeFileSync(path, base);
  const args = ['capacity', '-', '--compare', path];
  assert.match(cli([...args, '--hold', '6'], trace).stdout, /0 requests changed/);
  const next = [...args, '--hold', '8', '--stock', '2'];
  assert.match(cli(next, trace).stdout, /2 requests changed[\s\S]*wait expired at 3 min\s+return at 4 min/);
  const replay = openCapacityFile(cli([...next, '--json'], trace).stdout);
  assert.equal(replay.differences.changes.length, 4);
  assert.equal(replay.current.fifo.returns, 3);
  assert.equal(replay.previous.direct.returns, 1);
  for (const [file, demand] of [[base, '0,4,0'], [base.replace('"returns": 1', '"returns": 3'), trace]]) {
    writeFileSync(path, file);
    const bad = cli([...next, '--json'], demand);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, '');
  }
});

const morning = '0,5,0\n1,2,4\n2,3,6\n5,3,5';
test('pressure counts all arrivals, clips long holds and releases stock before same-minute arrivals', () => {
  const args = ['capacity', '-', '--hold', '6', '--pressure'];
  assert.match(cli(args, morning).stdout, /immediate allocation: 5/);
  const report = JSON.parse(cli([...args, '--json'], morning).stdout);
  assert.deepEqual(report.shortages, [
    { start: 1, end: 2, extra: 1, requests: [1, 2] },
    { start: 2, end: 3, extra: 2, requests: [1, 2, 3] },
    { start: 3, end: 5, extra: 1, requests: [1, 3] },
  ]);
  for (const trace of [morning, '6,1,0\n0,12,0\n0,1,2', '1,3,1\n1,4,0\n4,1,0']) {
    const rows = trace.split('\n').map(line => line.split(',').map(Number));
    const actual = JSON.parse(cli([...args, '--json'], trace).stdout);
    let minutes = 0;
    for (let i = 0; i < 20; i++) {
      const visits = rows.filter(([a, need]) => a <= i && i < a + need && i < a + 6);
      minutes += Math.max(0, visits.length - 1);
    }
    assert.equal(actual.extraUnitMinutes, minutes);
  }
  assert.match(cli(args, '0,12,0\n6,1,0').stdout, /covers every arrival/);
});

test('service counts timely returns against all arrivals without changing patience', () => {
  const plan = (percent, wait, trace = morning) => JSON.parse(cli(['capacity', '-', '--hold', '6',
    '--service', String(percent), '--within', String(wait), '--json'], trace).stdout);
  assert.deepEqual(plan(75, 2).current, { direct: 2, fifo: 1 });
  assert.deepEqual(plan(75, 2).minimum, { direct: 2, fifo: 2 });
  assert.deepEqual(plan(76, 2).minimum, { direct: 3, fifo: 2 });
  assert.deepEqual(plan(100, 0).minimum, { direct: 3, fifo: 3 });
  assert.equal(plan(100, 5).minimum.fifo, 1);
  assert.equal(plan(100, 5, '0,5,0\n1,1,3').minimum.fifo, 2);
  assert.equal(plan(100, 5, '0,5,0\n1,1,4').minimum.fifo, 1);
  assert.deepEqual(plan(100, 1, '0,6,0').minimum, { direct: null, fifo: null });
  const impossible = cli(['capacity', '-', '--service', '100', '--within', '0'], Array(21).fill('0,1,0').join('\n'));
  assert.match(impossible.stdout, /unattainable/);
  for (const flags of [['--within', '1'], ['--service', '88'], ['--service', '0', '--within', '2'],
    ['--pressure', '--exceptions'], ['--service', '50', '--within', '10081']]) {
    assert.equal(cli(['capacity', '-', ...flags], morning).status, 2);
  }
  assert.equal(cli(['audit', '-', '--pressure'], morning).status, 2);
});

test('files saved as UTF-16 by Windows PowerShell 5.1 or Excel give the same reports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'delayedbuy-utf16-'));
  try {
    const save = (name, text, swap) => {
      const bytes = Buffer.from('\uFEFF' + text.replaceAll('\n', '\r\n'), 'utf16le');
      writeFileSync(join(dir, name), swap ? bytes.swap16() : bytes);
      return join(dir, name);
    };
    const study = cli(['capacity', example, '--json']).stdout;
    writeFileSync(join(dir, 'utf8.json'), study);
    const expected = cli(['capacity', example, '--stock', '2', '--compare', join(dir, 'utf8.json')]);
    assert.equal(expected.status, 0, expected.stderr);
    for (const swap of [false, true]) {
      const requests = save('requests.txt', readFileSync(example, 'utf8').replaceAll(',', '\t'), swap);
      const compared = cli(['capacity', requests, '--stock', '2', '--compare', save('study.json', study, swap)]);
      assert.equal(compared.stderr, '');
      assert.equal(compared.stdout, expected.stdout);
    }
    const audit = 'tests/fixtures/merchant-audit-v2.5-settled.json';
    assert.match(cli(['audit', save('audit.json', readFileSync(audit, 'utf8'))]).stdout, /^Valid\./);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
