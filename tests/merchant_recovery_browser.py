"""Exercise portable recovery with separate shop profiles and actual audit downloads."""
import json
import os
import re
import shutil
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from merchant_browser import advance, audit, button, reserve


def select_backup(page, path):
    button(page, "Journal").click()
    page.locator("#sb-recovery-file").set_input_files(path)


def download(page, directory, name):
    button(page, "Journal").click()
    with page.expect_download() as event:
        button(page, "Download audit JSON").click()
    path = directory / name
    event.value.save_as(path)
    return path


def confirm(page):
    page.locator("#sb-recovery-confirm").click()
    expect(page.locator("#sb-recovery-confirm")).to_have_count(0)


def run(standalone, static_site, original=None):
    chrome = os.environ.get("CHROMIUM_BIN") or shutil.which("google-chrome") or shutil.which("chromium")
    with tempfile.TemporaryDirectory() as scratch, sync_playwright() as pw, \
            static_site(original or standalone) as original_base, static_site(standalone) as base:
        root = Path(scratch)
        launch = dict(executable_path=chrome, headless=True,
                      args=["--disable-background-networking", "--disable-component-update"])
        source = pw.chromium.launch_persistent_context(root / "source", **launch)
        shop = source.new_page()
        shop.goto(original_base + "delayedbuy-demo.html#sandbox")
        reserve(shop, {"TRAY": 1, "MUG": 2})
        prefix = download(shop, root, "open.json")
        open_audit = audit(shop)
        advance(shop, 1)
        button(shop, "Shop").click()
        button(shop, "Complete purchase").click()
        expect(shop.locator("#sb-receipts")).to_contain_text("Completed")
        reserve(shop, {"ARC": 1})
        newest = download(shop, root, "longer.json")
        full_audit = audit(shop)
        source.close()

        options = dict(user_data_dir=root / "destination", **launch)
        target = pw.chromium.launch_persistent_context(**options)
        # Deliberately break the second append only in this disposable profile.
        # The first append must roll back too.
        target.add_init_script("""const add = IDBObjectStore.prototype.add;
          IDBObjectStore.prototype.add = function(...args) {
            if (window.failSecondAppend && this.name === 'journal' && args[1] === 2)
              throw new DOMException('Simulated storage interruption', 'QuotaExceededError');
            return add.apply(this,args);
          }""")
        url = base + "delayedbuy-demo.html#sandbox"
        page = target.new_page()
        page.goto(url)
        empty = audit(page)
        select_backup(page, newest)
        expect(page.locator("#sb-recovery-confirm")).to_be_enabled()
        page.locator("#sb-recovery-cancel").click()
        assert audit(page) == empty

        select_backup(page, newest)
        page.evaluate("window.failSecondAppend = true")
        page.locator("#sb-recovery-confirm").click()
        expect(page.locator("#sb-message")).to_contain_text(re.compile("interruption|quota", re.I))
        assert audit(page) == empty, "Partial journal survived a failed restore"
        page.evaluate("window.failSecondAppend = false")

        select_backup(page, prefix)
        confirm(page)
        assert audit(page) == open_audit
        select_backup(page, newest)
        confirm(page)
        assert audit(page) == full_audit, "Missing suffix was not restored exactly"
        select_backup(page, newest)
        expect(page.locator("#sb-recovery-preview")).to_contain_text(re.compile("identical|already|matches", re.I))
        assert audit(page) == full_audit
        select_backup(page, prefix)
        expect(page.locator("#sb-message")).to_contain_text(re.compile("newer|older|ahead|rewind|shorter", re.I))
        assert audit(page) == full_audit
        target.close()

        target = pw.chromium.launch_persistent_context(**options)
        page = target.new_page()
        page.goto(url)
        assert audit(page) == full_audit, "Restart changed recovered book"
        advance(page, 1)
        button(page, "Shop").click()
        button(page, "Complete purchase").click()
        expect(page.locator("#sb-receipts")).to_contain_text("Completed")
        settled = audit(page)
        assert settled["reconciliation"]["paidCents"] == 27300
        assert settled["reconciliation"]["heldCents"] == 0
        target.close()

        # A peer writes between preview and confirmation. The reviewed recovery
        # must not overwrite the new local command or append any remote suffix.
        other = pw.chromium.launch_persistent_context(root / "contested", **launch)
        page = other.new_page()
        page.goto(url)
        select_backup(page, newest)
        expect(page.locator("#sb-recovery-confirm")).to_be_enabled()
        peer = other.new_page()
        peer.goto(url)
        advance(peer, 24)
        peer_audit = audit(peer)
        page.bring_to_front()
        # If the UI still offers the preview, exercise its stale-write guard.
        if page.locator("#sb-recovery-confirm").count() and page.locator("#sb-recovery-confirm").is_enabled():
            page.locator("#sb-recovery-confirm").click()
        select_backup(page, newest)
        expect(page.locator("#sb-message")).to_contain_text(re.compile("different|diverg|conflict|match", re.I))
        assert audit(page) == peer_audit
        other.close()

        # Recover a long audit into a fresh standalone shop. Each table
        # must expose its whole history without changing the downloaded file.
        reader = pw.chromium.launch_persistent_context(root / "history", **launch)
        tab = reader.new_page()
        tab.goto(base + "#sandbox")
        packet = tab.evaluate("""async () => {
          const {merchantState, merchantApply, merchantView} = await import('./core/merchant.mjs');
          const {buildMerchantAudit} = await import('./core/recovery.mjs');
          let journal = merchantState();
          for (let i = 1; i <= 105; i++) journal = merchantApply(journal, {
            type: 'stock', requestId: 'delivery-' + i, sku: 'MUG',
            delta: i % 2 ? 1 : -1, reason: 'Cycle count'
          });
          return buildMerchantAudit({...merchantView(journal), journal});
        }""")
        tab.goto(url)
        select_backup(tab, {'name': 'long.json', 'mimeType': 'application/json',
                            'buffer': json.dumps(packet).encode()})
        confirm(tab)
        lookup = tab.get_by_label('Exact request ID')
        result = tab.locator('#sb-lookup-result')
        for key, expected in [('delivery-1', 'Command 1 · stock · delivery-1'),
                              ('delivery-105', 'Command 105 · stock · delivery-105'),
                              ('delivery-', 'No command'), ('Delivery-1', 'No command')]:
            lookup.fill(key)
            expect(result).to_be_empty()
            lookup.press('Enter')
            expect(result).to_contain_text(expected)
            if key == 'delivery-1':
                expect(result.locator('tbody tr')).to_have_count(1)
                expect(result).to_contain_text('MUG')
        tab.locator('#sb-find-by').select_option('sku')
        expect(result).to_be_empty()
        tab.get_by_label('Exact SKU').fill('MUG')
        button(tab, 'Find postings').click()
        expected = [row['seq'] for row in packet['entries'] if row.get('sku') == 'MUG']
        assert len(expected) > 100
        expect(result.locator('tbody tr').first.locator('td').nth(3)).to_have_text('—')
        assert list(map(int, result.locator('tbody tr td:first-child').all_text_contents())) == expected
        tab.locator('#sb-find-by').select_option('request')
        expect(result).to_be_empty()
        for name, label, count in [('commands', 'Sequence', 105), ('postings', 'Entry', 108)]:
            table = tab.get_by_role('region', name=label + ' table', exact=True)
            numbers = table.locator('tbody tr td:first-child')
            observed = []
            older = button(tab, 'Older ' + name)
            newer = button(tab, 'Newer ' + name)
            expect(newer).to_be_disabled()
            for _ in range(3):
                observed.extend(map(int, numbers.all_text_contents()))
                if older.is_disabled():
                    break
                older.press('Enter')
                expect(tab.locator('#sb-range-' + name)).to_be_focused()
            assert observed == list(range(count, 0, -1))
            expect(older).to_be_disabled()
            newer.click()
            assert newer.is_enabled() == (name == 'commands')
        assert audit(tab) == packet
        reader.close()

        # Validate the store lease even when both candidate journals share the
        # same prefix and a preview from the empty shop would otherwise look safe.
        checks = pw.chromium.launch_persistent_context(root / "leases", **launch)
        tab = checks.new_page()
        tab.goto(base + "#sandbox")
        tab.evaluate("""async () => {window.store = await import('./ui/merchant-store.mjs')}""")
        local = tab.evaluate("store.readMerchant()")["journal"]
        history = dict(short=open_audit["journal"], full=full_audit["journal"], local=local)
        verified = tab.evaluate("""async ({short, full, local}) => {
          await store.restoreMerchant(short, local);
          const stale = await store.restoreMerchant(full, local).then(() => '', e => e.message);
          const afterStale = (await store.readMerchant()).journal;
          const writes = await Promise.all([store.restoreMerchant(full, short), store.restoreMerchant(full, short)]);
          return {stale, afterStale, results: writes.map(result => result.journal)};
        }""", history)
        assert "changed" in verified["stale"] and verified["afterStale"] == history["short"]
        assert verified["results"] == [history["full"], history["full"]]

        damage = tab.evaluate("""async ({full}) => {
          const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open('delayedbuy.merchant.v2');
            req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
          });
          await new Promise((resolve, reject) => {
            const tx = db.transaction('journal','readwrite');
            tx.objectStore('journal').add({invalid:true}, 999);
            tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
          });
          const error = await store.restoreMerchant(full,full).then(() => '', e => e.message);
          const last = await new Promise(resolve => {
            const req = db.transaction('journal').objectStore('journal').get(999);
            req.onsuccess = () => resolve(req.result);
          });
          db.close(); return {error, last};
        }""", history)
        assert "sequence" in damage["error"] and damage["last"] == {"invalid": True}
        checks.close()
        print("Portable recovery: prior-format download, cancellation, failed second write rollback, "
              "fresh restore, append-only catch-up, identical retry, older/divergent rejection, "
              "new-process restart and SGD 273 completed.")


if __name__ == "__main__":
    import argparse
    from browser_smoke import ROOT, static_site
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--original", type=Path, help="Export using a previous V2 standalone build.")
    run(ROOT / "docs/index.html", static_site, parser.parse_args().original)
