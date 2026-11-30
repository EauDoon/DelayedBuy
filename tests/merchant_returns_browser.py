"""Return items from a genuine V2.1 sale, then recover and continue in another profile."""
import json
import os
import shutil
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from merchant_browser import audit, button
from merchant_recovery_browser import confirm, download, select_backup


def review(page, order_id, sku, quantity, disposition, reason):
    button(page, "Operations").click()
    page.locator("#sb-return-order").select_option(order_id)
    page.locator("#sb-return-sku").select_option(sku)
    page.locator("#sb-return-quantity").fill(str(quantity))
    page.locator("#sb-return-disposition").select_option(disposition)
    page.locator("#sb-return-reason").fill(reason)
    button(page, "Review return").click()


def run(standalone, static_site):
    chrome = os.environ.get("CHROMIUM_BIN") or shutil.which("google-chrome") or shutil.which("chromium")
    old = Path(__file__).parent / "fixtures/merchant-audit-v2.1.json"
    original = json.loads(old.read_text())
    sale = original["orders"][0]["id"]
    with tempfile.TemporaryDirectory() as scratch, static_site(standalone) as base, sync_playwright() as pw:
        root = Path(scratch)
        launch = dict(executable_path=chrome, headless=True,
                      args=["--disable-background-networking", "--disable-component-update"])
        url = base + "delayedbuy-demo.html#sandbox"
        options = dict(user_data_dir=root / "shop", **launch)
        ctx = pw.chromium.launch_persistent_context(**options)
        page = ctx.new_page()
        page.goto(url)
        select_backup(page, old)
        confirm(page)
        assert audit(page) == original
        review(page, sale, "MUG", 1, "restock", "Sealed item")
        expect(page.locator("#sb-return-preview")).to_contain_text("24.00")
        button(page, "Cancel return preview").click()
        assert audit(page) == original
        review(page, sale, "MUG", 1, "restock", "Sealed item")
        page.locator("#sb-return-confirm").click()
        expect(page.locator("#sb-return-confirm")).to_have_count(0)
        newest = audit(page)
        assert newest["schema"] == "delayedbuy-merchant-audit/v3"
        assert newest["reconciliation"]["refundedCents"] == 2400
        review(page, sale, "MUG", 1, "write-off", "Chipped rim")
        page.locator("#sb-return-confirm").click()
        expect(page.locator("#sb-return-confirm")).to_have_count(0)
        button(page, "Shop").click()
        expect(page.locator("#sb-receipts")).to_contain_text("Chipped rim")
        saved = audit(page)
        assert saved["reconciliation"] == dict(ok=True, fundedCents=11700, heldCents=0,
                                               paidCents=6900, refundedCents=4800, issues=[])
        mug = next(p for p in saved["catalog"] if p["sku"] == "MUG")
        assert (mug["onHand"], mug["sold"], mug["restocked"], mug["writtenOff"]) == (4,3,1,1)
        assert saved["entries"][:len(original["entries"])] == original["entries"]
        backup = download(page, root, "partial-return.json")
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(**options)
        page = ctx.new_page()
        page.goto(url)
        assert audit(page) == saved
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(root / "recovered", **launch)
        page = ctx.new_page()
        page.goto(url)
        select_backup(page, backup)
        confirm(page)
        assert audit(page) == saved, "Cross-profile audit differs"
        tabs = [ctx.new_page() for _ in range(2)]
        commands = []
        for index, tab in enumerate(tabs):
            tab.goto(base + "#sandbox")
            tab.evaluate("""async () => { window.merchant = await import('./ui/merchant-store.mjs') }""")
            commands.append(dict(type="return", requestId="contender"+str(index), orderId=sale, actor="merchant",
                                 sku="MUG", quantity=1, expectedReturned=2, disposition="restock", reason="Unopened"))
        for tab, command in zip(tabs, commands):
            tab.evaluate("""cmd => {window.outcome = merchant.changeMerchant(cmd).then(() => 'ok', e => e.message)}""", command)
        results = [t.evaluate("outcome") for t in tabs]
        assert results.count("ok") == 1, results
        winner = results.index("ok")
        tabs[winner].evaluate("cmd => merchant.changeMerchant(cmd)", commands[winner])
        page.reload()
        terminal = audit(page)
        assert len(terminal["journal"]["events"]) == len(saved["journal"]["events"]) + 1
        assert terminal["reconciliation"]["paidCents"] == 4500 and terminal["reconciliation"]["refundedCents"] == 7200
        assert terminal["reconciliation"]["ok"]
        ctx.close()
        print("Returns: genuine V2.1 sale restored; two SGD 24 refunds after repricing to SGD 30, "
              "restock/write-off reconciled, restart and portable V3 recovery passed. Only one last unit refunded across tabs; "
              "retry was inert. SGD 117 funded = SGD 45 paid + SGD 72 refunded.")


if __name__ == "__main__":
    from browser_smoke import ROOT, static_site
    run(ROOT / "docs/index.html", static_site)
