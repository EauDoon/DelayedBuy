import assert from 'node:assert/strict';
import test from 'node:test';
import { mountCapacity } from '../ui/capacity.mjs';
import { compareCapacity, fifoStock } from '../core/capacity.mjs';

function lab(trace, window) {
  const nodes = new Map();
  const main = {
    querySelector(selector) {
      if (!nodes.has(selector)) nodes.set(selector, {
        value: selector === '#cap-stock' ? 1 : 1440,
        get valueAsNumber() { return Number(this.value); },
        querySelector() { return null; },
        replaceChildren() { this.innerHTML = ''; },
        click() { this.onclick(); },
        focus() { main.focused = selector; },
      });
      return nodes.get(selector);
    },
  };
  const field = id => main.querySelector('#cap-' + id);
  // The request locator only needs its button in this test.
  field('find-request').querySelector = name => name === 'button' ? {} : null;
  field('find-change').querySelector = field('find-request').querySelector;
  mountCapacity(main);
  field('trace').value = trace;
  field('window').value = window;
  field('run').click();
  return { field, main, results: () => field('results').innerHTML };
}

test('plan for every return, including a visit exactly at the old deadline', () => {
  for (const [patience, units] of [[10, 1], [9, 2]]) {
    const trace = '0,10,0\n0,1,' + patience;
    const old = compareCapacity(trace, 1, 10);
    assert.equal(old.fifo.expiries, 1);
    if (patience === 10) assert.equal(fifoStock(old).units, 1);
    const { field, main, results } = lab(trace, 10);
    field('pin').click();
    assert.match(results(), /id="cap-use-returns"/);
    field('use-returns').click();
    assert.equal(field('stock').valueAsNumber, units);
    assert.equal(field('window').valueAsNumber, 11);
    assert.equal(field('trace').value, trace);
    assert.equal(main.focused, '#cap-window');
    assert.match(field('differences').innerHTML, /Saved: 1 stock, 10 min hold/);
    assert.equal(compareCapacity(trace, units, 11).fifo.returns, 2);
    assert.doesNotMatch(results(), /id="cap-use-returns"/);
    field('window').oninput();
    assert.equal(results(), '');
  }
});

test('show the constraint if the required window or stock exceeds the lab limit', () => {
  const long = lab('0,10080,0', 10);
  assert.match(long.results(), /10,081 minutes/);
  assert.doesNotMatch(long.results(), /id="cap-use-returns"/);
  const rush = lab(Array(21).fill('0,4,0').join('\n'), 2);
  assert.match(rush.results(), /more than 20 units/);
  assert.doesNotMatch(rush.results(), /id="cap-use-returns"/);
});

test('the plan agrees with the number of equal simultaneous visits each unit can serve', () => {
  // With delay 4 and patience 8, one unit can start visits at 0, 4, and 8.
  const trace = Array(21).fill('0,4,8').join('\n');
  for (const window of [2, 5, 30]) {
    const { field, results } = lab(trace, window);
    assert.match(results(), /id="cap-use-returns"/);
    field('use-returns').click();
    assert.equal(field('stock').valueAsNumber, 7);
    assert.equal(field('window').valueAsNumber, 5);
    assert.equal(compareCapacity(trace, 7, 5).fifo.returns, 21);
    assert.equal(compareCapacity(trace, 6, 5).fifo.returns, 18);
  }
});
