import { merchantState, merchantApply, applyReviewedPrice, merchantView, merchantEventLimit } from '../core/merchant.mjs';

import { recoveryPlan } from '../core/recovery.mjs';

const DB = 'delayedbuy.merchant.v2';
const JOURNAL = 'journal';
let opening;
let channel;

function openJournal() {
  if (opening) return opening;
  opening = new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) {
      reject(new Error('Enable browser database storage to open the merchant sandbox.'));
      return;
    }
    const request = indexedDB.open(DB, 1);
    let blocked = false;
    request.onupgradeneeded = () => {
      // A blocked open can finish after the caller was asked to retry.
      if (blocked) request.transaction.abort();
      else request.result.createObjectStore(JOURNAL);
    };
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Close other DelayedBuy tabs and reopen the merchant sandbox.'));
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      if (blocked) { database.close(); return; }
      database.onversionchange = () => { database.close(); opening = undefined; };
      database.onclose = () => { opening = undefined; };
      resolve(database);
    };
  }).catch(error => {
    opening = undefined;
    throw error;
  });
  return opening;
}

function notifications() {
  try {
    if (!channel && globalThis.BroadcastChannel) channel = new BroadcastChannel(DB);
  } catch { /* Returning to the tab also refreshes the journal. */ }
  return channel;
}

async function access(transition) {
  const database = await openJournal();
  const write = transition !== undefined;
  return new Promise((resolve, reject) => {
    // Replay and append run in one transaction. Competing tabs see the winner's
    // stock allocation before they get to validate their own basket.
    const transaction = database.transaction(JOURNAL, write ? 'readwrite' : 'readonly');
    const journal = transaction.objectStore(JOURNAL);
    const state = merchantState();
    let view, failure, changed = false;
    const count = journal.count();
    count.onsuccess = () => {
      if (count.result > merchantEventLimit()) {
        failure = new Error('The saved merchant journal exceeds its size limit.');
        transaction.abort();
      }
    };
    const cursor = journal.openCursor();
    cursor.onsuccess = () => {
      try {
        const row = cursor.result;
        if (row) {
          if (row.key !== state.events.length + 1) throw new Error('The saved journal has a missing sequence number.');
          state.events.push(row.value);
          row.continue();
          return;
        }
        const next = write ? transition(state) : state;
        view = { ...merchantView(next), journal: next };
        for (let i = state.events.length; i < next.events.length; i++) {
          journal.add(next.events[i], i + 1);
          changed = true;
        }
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
    transaction.onabort = () => reject(failure || transaction.error || new Error('The journal transaction was interrupted.'));
    transaction.oncomplete = () => {
      if (changed) {
        try { notifications()?.postMessage('committed'); } catch { /* Journal already committed. */ }
      }
      resolve(view);
    };
  });
}

export function readMerchant() { return access(); }
export function changeMerchant(command) {
  if (!command) return Promise.reject(new Error('A merchant command is required.'));
  return access(state => merchantApply(state, command));
}
// Even a previously safe jump may now close a reservation from another tab.
// Compare the reviewed journal inside the same transaction that appends the jump.
export function changeReviewedAdvance(command, expected) {
  return access(current => {
    if (command.type !== 'advance' || JSON.stringify(current) !== JSON.stringify(expected))
      throw new Error('The shop changed. Review the updated clock preview before advancing.');
    return merchantApply(current, command);
  });
}
export function changeReviewedPrice(command, revision) {
  return access(state => applyReviewedPrice(state, command, revision));
}
// Compare against the committed journal inside the same transaction that appends
// the missing rows. A failed append rolls back the entire suffix.
export function restoreMerchant(backupState, expectedState) {
  return access(current => {
    const plan = recoveryPlan(current, backupState);
    if (plan.mode === 'identical') return current;
    const reviewed = recoveryPlan(expectedState, current);
    if (reviewed.mode !== 'identical') throw new Error('This shop changed after preview. Review the backup again.');
    return backupState;
  });
}

export function subscribeMerchant(refresh) {
  const target = notifications();
  const visible = () => { if (!document.hidden) refresh(); };
  target?.addEventListener('message', refresh);
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', visible);
  return () => {
    target?.removeEventListener('message', refresh);
    window.removeEventListener('focus', refresh);
    document.removeEventListener('visibilitychange', visible);
  };
}
