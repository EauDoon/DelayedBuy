"""V2 browser acceptance. Starts only a local server and temporary Chromium profile."""
import json
import os
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright


def button(page, name):
    return page.get_by_role("button", name=name, exact=True)


def audit(page):
    button(page, "Journal").click()
    with page.expect_download() as output:
        button(page, "Download audit JSON").click()
    return json.loads(output.value.path().read_text())


def reserve(page, quantities):
    button(page, "Shop").click()
    for sku, qty in quantities.items():
        page.locator("#sb-qty-" + sku).fill(str(qty))
    page.locator("#sb-hours").select_option("1")
    button(page, "Review basket").click()
    button(page, "Reserve basket").click()
    expect(page.locator("#sb-receipts")).to_contain_text("cooling", ignore_case=True)


def advance(page, hours):
    button(page, "Operations").click()
    page.locator("#sb-advance").select_option(str(hours))
    button(page, "Advance clock").click()
    expect(page.locator("#sb-message")).to_contain_text("Simulation clock advanced.")


def run(standalone, static_site):
    chrome = os.environ.get("CHROMIUM_BIN") or shutil.which("google-chrome") or shutil.which("chromium")
    with static_site(standalone) as base, tempfile.TemporaryDirectory() as profile, sync_playwright() as pw:
        options = dict(user_data_dir=profile, executable_path=chrome, headless=True,
                       args=["--disable-background-networking", "--disable-component-update"])
        url = base + "delayedbuy-demo.html"
        context = pw.chromium.launch_persistent_context(**options)
        page = context.new_page()
        page.goto(url)
        page.locator("nav a[href='#sandbox']").click()
        button(page, "Operations").click()
        page.locator("#sb-new-sku").fill("DESK")
        page.locator("#sb-new-name").fill("Writing desk")
        page.locator("#sb-new-price").fill("25.50")
        button(page, "List item").click()
        expect(page.locator("#sb-message")).to_contain_text("Item listed.")
        page.locator("#sb-stock-sku").select_option("DESK")
        page.locator("#sb-stock-delta").fill("3")
        page.locator("#sb-stock-reason").fill("Receiving three desks")
        button(page, "Record movement").click()
        expect(page.locator("#sb-message")).to_contain_text("Stock movement recorded.")
        reserve(page, {"DESK": 2, "MUG": 1})
        before = audit(page)
        assert before["orders"][0]["totalCents"] == 7500
        assert before["reconciliation"]["heldCents"] == 7500
        context.close()

        # A fresh Chromium process opens the same origin/profile and recovers the hold.
        context = pw.chromium.launch_persistent_context(**options)
        page = context.new_page()
        page.goto(url + "#sandbox")
        recovered = audit(page)
        assert before == recovered, "Audit was not identical after browser restart"
        button(page, "Operations").click()
        page.locator("#sb-price-sku").select_option("DESK")
        page.locator("#sb-price").fill("45.00")
        button(page, "Review price change").click()
        button(page, "Confirm price change").click()
        expect(page.locator("#sb-message")).to_contain_text("Catalog price updated.")
        advance(page, 1)
        button(page, "Shop").click()
        button(page, "Complete purchase").click()
        expect(page.locator("#sb-receipts")).to_contain_text("completed", ignore_case=True)
        reserve(page, {"TRAY": 1})
        button(page, "Operations").click()
        button(page, "Release reservation").click()
        expect(page.locator("#sb-message")).to_contain_text("Reservation released")
        reserve(page, {"ARC": 1})
        advance(page, 48)
        reserve(page, {"MUG": 2})
        button(page, "Cancel reservation").click()
        expect(page.locator("#sb-message")).to_contain_text("Reservation released")
        expect(page.locator("#sb-receipts")).to_contain_text("cancelled", ignore_case=True)
        report = audit(page)
        orders = report["orders"]
        assert sorted(o["status"] for o in orders) == ["cancelled","cancelled","completed","expired"]
        assert next(o for o in orders if o["status"] == "expired")["closedBy"] == "clock"
        assert next(o for o in orders if o["status"] == "completed")["totalCents"] == 7500
        assert report["reconciliation"] == dict(ok=True, fundedCents=34800, heldCents=0,
            paidCents=7500, refundedCents=27300, issues=[])
        desk = next(i for i in report["catalog"] if i["sku"] == "DESK")
        assert (desk["onHand"],desk["available"],desk["sold"],desk["priceCents"]) == (1,1,2,4500)
        assert report["journal"]["events"][:len(before["journal"]["events"])] == before["journal"]["events"]
        print("Packaged browser: catalog receiving and repricing, basket, durable process restart,"
              " completion, cancellation by both actors, expiry and exact 34800-cent reconciliation.")
        # Exercise the public JS store on separate connections against the same journal.
        pages = [context.new_page() for _ in range(2)]
        for tab in pages:
            tab.goto(base + "#sandbox")
            tab.evaluate("""async () => {window.merchant = await import('./ui/merchant-store.mjs')}""")
        # Begin both writes without awaiting either between tabs. Both review the same price and unit.
        now = report["now"]
        for index, tab in enumerate(pages):
            cmd = dict(type="checkout",requestId="race"+str(index),shopper="AB"[index],quotedAt=now,
                       lines=[dict(sku="ARC",quantity=1,priceCents=18000)],coolingHours=1)
            tab.evaluate("""cmd => {window.result = merchant.changeMerchant(cmd).then(() => 'ok', e => e.message)}""", cmd)
        results = [tab.evaluate("result") for tab in pages]
        assert results.count("ok") == 1 and any("stock" in m.lower() for m in results), results
        view = pages[0].evaluate("merchant.readMerchant()")
        assert view["reconciliation"]["heldCents"] == 18000
        # A competing write can arrive between displaying the price and committing
        # the jump. The store must check the reviewed journal inside the write.
        page.bring_to_front()
        button(page, "Operations").click()
        page.locator("#sb-advance").select_option("48")
        effect = page.locator("#sb-clock-impact")
        held = next(order for order in view["orders"] if order["status"] == "cooling")
        expect(effect).to_contain_text(held["id"])
        expect(effect).to_contain_text("180.00")
        assert pages[0].evaluate("merchant.readMerchant()") == view
        changed = pages[1].evaluate("""merchant.changeMerchant({
            type:'price',requestId:'later-price',sku:'ARC',priceCents:19900
        })""")
        refusal = pages[0].evaluate("""journal => merchant.changeReviewedAdvance(
            {type:'advance',requestId:'stale-clock',hours:48}, journal
        ).then(() => '', error => error.message)""", view["journal"])
        assert "shop changed" in refusal
        assert pages[0].evaluate("merchant.readMerchant()") == changed
        expect(page.locator("#sb-advance")).to_have_value("48")
        expect(effect).to_contain_text("180.00")
        page.locator("#sb-advance").select_option("1")
        expect(effect).to_contain_text("No reservations expire")
        print("Clock preview preserved the receipt price and refused a stale cross-tab write.")
        # Corrupt a synthetic record in this disposable profile and verify the app preserves it.
        tab = pages[0]
        tab.evaluate("""() => new Promise((res,rej) => {
          const req = indexedDB.open('delayedbuy.merchant.v2');
          req.onsuccess = () => {const db=req.result, tx=db.transaction('journal','readwrite');
            tx.objectStore('journal').add({bad:true}, 999); tx.oncomplete=()=>{db.close();res()}; tx.onabort=()=>rej(tx.error)};
        })""")
        for expr in ["merchant.readMerchant()", "merchant.changeMerchant({type:'advance',requestId:'after',hours:1})"]:
            error = tab.evaluate("async () => {try {await " + expr + ";return ''} catch(e){return e.message}}")
            assert "sequence" in error.lower(), error
        print("Contested last unit committed once across tabs. Damaged journal refused both read and mutation.")
        context.close()


if __name__ == "__main__":
    from browser_smoke import ROOT, static_site
    run(ROOT / "docs/index.html", static_site)
