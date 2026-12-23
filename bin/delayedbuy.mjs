#!/usr/bin/env node
// Run the same engines as the browser demo on local files. Reads files, prints to stdout, writes nothing.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { capacityPlan, compareCapacity, demandFromFile, stockCurve } from '../core/capacity.mjs';
import { merchantView } from '../core/merchant.mjs';
import { readMerchantBackup } from '../core/recovery.mjs';

const help = `Usage:
  delayedbuy capacity <requests.csv | -> [--stock 1] [--hold 1440] [--json]
  delayedbuy audit <merchant-audit.json | -> [--json]

capacity  Replays requests with and without a queue, then prints the smallest
          stock and hold window that serve everyone. Columns, in minutes:
          arrival, visit delay after allocation, maximum queue wait.
          One header row is allowed. --json prints a study the Capacity lab
          can open.
audit     Replays a merchant audit downloaded from the Journal and checks that
          stock and money reconcile.

Use - to read standard input. Exit codes: 0 success, 1 invalid data, 2 usage.`;

class UsageError extends Error {}

function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map(row => String(row[i]).length)));
  return rows.map(row => row.map((cell, i) => i ? String(cell).padStart(widths[i]) : String(cell).padEnd(widths[i])).join('  ')).join('\n');
}
function whole(value, name) {
  if (!/^\d{1,6}$/.test(value)) throw new UsageError(`--${name} must be a whole number.`);
  return Number(value);
}
const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const percent = value => value == null ? 'n/a' : (100 * value).toFixed(1) + '%';
const sgd = cents => 'SGD ' + (cents / 100).toFixed(2);

function capacity(text, { stock, hold, json }) {
  const study = compareCapacity(demandFromFile(text), whole(stock, 'stock'), whole(hold, 'hold'));
  if (json) return JSON.stringify(study, null, 2);
  const plan = capacityPlan(study);
  const stats = (name, r) => [name, r.accepted, r.returns, r.expiries, r.turnedAway + r.timedOut,
    r.meanAcceptedWait == null ? 'n/a' : r.meanAcceptedWait.toFixed(1), percent(r.utilization)];
  const { window, units } = plan.returns;
  return [
    `${count(study.direct.rows.length, 'request')}, ${count(study.units, 'unit')} in stock, ${study.window} minute hold`, '',
    table([['Policy', 'Allocated', 'Returned', 'Expired', 'Unserved', 'Mean wait (min)', 'Utilization'],
      stats('Turn away when full', study.direct), stats('Shoppers may queue', study.fifo)]), '',
    table([['Stock', 'Returned, no queue', 'Returned, with queue'], ...stockCurve(study).map(r => [r.units, r.direct, r.fifo])]), '',
    `Give everyone a unit on arrival: ${count(plan.immediate, 'unit')}`,
    'Give everyone a unit within their wait limit: ' +
      (plan.fifo ? `${count(plan.fifo.units, 'unit')}, longest wait ${plan.fifo.longestWait} min` : 'needs more than 20 units'),
    'Let every visit return before expiry, with a queue: ' + (!window ? 'needs a hold longer than 10,080 minutes'
      : units ? `${count(units, 'unit')} and a ${window} minute hold` : `needs more than 20 units at a ${window} minute hold`),
  ].join('\n');
}
function audit(text, { json }) {
  const journal = readMerchantBackup(text);
  const view = merchantView(journal);
  const { catalog, orders, entries, reconciliation: rec } = view;
  if (!rec.ok) throw new Error('The journal does not reconcile. ' + rec.issues.join(' '));
  const summary = { valid: true, at: new Date(view.now).toISOString(), items: catalog.length, receipts: orders.length,
    commands: journal.events.length, postings: entries.length,
    fundedCents: rec.fundedCents, heldCents: rec.heldCents, paidCents: rec.paidCents, refundedCents: rec.refundedCents };
  if (json) return JSON.stringify(summary, null, 2);
  return [
    `Valid. ${count(summary.commands, 'command')} replayed into ${count(summary.postings, 'posting')} and ${count(summary.receipts, 'receipt')}.`,
    `Funded ${sgd(rec.fundedCents)} = held ${sgd(rec.heldCents)} + paid ${sgd(rec.paidCents)} + refunded ${sgd(rec.refundedCents)}`, '',
    table([['SKU', 'On hand', 'Reserved', 'Available', 'Sold'], ...catalog.map(p => [p.sku, p.onHand, p.reserved, p.available, p.sold])]),
  ].join('\n');
}

function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      stock: { type: 'string' }, hold: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  } catch (error) { throw new UsageError(error.message); }
  const { values, positionals: [command, file, ...extra] } = parsed;
  if (values.help) return help;
  if (!Object.hasOwn({ capacity, audit }, command ?? '')) throw new UsageError(command ? `Unknown command: ${command}` : 'Choose a command.');
  if (!file || extra.length) throw new UsageError(`${command} needs exactly one file.`);
  if (command === 'audit' && (values.stock ?? values.hold) !== undefined) throw new UsageError('--stock and --hold belong to capacity.');
  const text = readFileSync(file === '-' ? 0 : file, 'utf8');
  return command === 'audit' ? audit(text, values) : capacity(text, { stock: '1', hold: '1440', ...values });
}

// A closed pipe, such as `| head`, is not a failure.
process.stdout.on('error', error => { if (error.code !== 'EPIPE') throw error; });
try {
  process.stdout.write(main(process.argv.slice(2)) + '\n');
} catch (error) {
  const usage = error instanceof UsageError;
  process.stderr.write(`delayedbuy: ${error.message}\n${usage ? '\n' + help + '\n' : ''}`);
  process.exitCode = usage ? 2 : 1;
}
