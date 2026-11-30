"""Black-box shortage resolution with an actual V2.3 shop in disposable browser profiles."""
import json
import os
import shutil
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from merchant_browser import advance, audit, button
from merchant_recovery_browser import confirm, download, select_backup
from merchant_stocktake_browser import enter, review


def sku(book, value):
    return next(item for item in book["catalog"] if item["sku"] == value)


def case_review(page, count, note, resolve=False):
    button(page, "Operations").click()
    page.locator("#sb-shortage-sku").select_option("MUG")
    field = page.locator("#sb-shortage-count")
    field.focus()
    field.fill(str(count))
    page.locator("#sb-shortage-reason").fill(note)
    button(page, "Review resolution" if resolve else "Review shortage").click()


def case_confirm(page, resolve=False):
    button(page, "Confirm resolution" if resolve else "Confirm shortage").click()
    expect(page.locator("#sb-shortage-confirm")).to_have_count(0)


def connect(page, base):
    page.goto(base + "#sandbox")
    page.evaluate("""async () => {window.shop = await import('./ui/merchant-store.mjs')}""")


def change(page, command):
    return page.evaluate("c => shop.changeMerchant(c)", command)


def rejected(page, command):
    return page.evaluate("c => shop.changeMerchant(c).then(()=>'', e=>e.message)", command)


def race(tabs, commands):
    for tab, command in zip(tabs, commands):
        tab.evaluate("""cmd => {window.outcome = shop.changeMerchant(cmd).then(()=>'ok',e=>e.message)}""", command)
    outcomes = [tab.evaluate("outcome") for tab in tabs]
    assert outcomes.count("ok") == 1, outcomes
    winner = outcomes.index("ok")
    fresh = change(tabs[winner],commands[winner])
    return commands[winner], fresh


def run(standalone, static_site):
    chrome = os.environ.get("CHROMIUM_BIN") or shutil.which("google-chrome") or shutil.which("chromium")
    old = Path(__file__).parent / "fixtures/merchant-audit-v2.3-shortage.json"
    starting = json.loads(old.read_text())
    held_order = next(order for order in starting["orders"] if order["status"] == "cooling")
    with tempfile.TemporaryDirectory() as directory, static_site(standalone) as base, sync_playwright() as pw:
        root = Path(directory)
        opts = dict(executable_path=chrome, headless=True,
                    args=["--disable-background-networking", "--disable-component-update"])
        fresh = dict(user_data_dir=root / "report", **opts)
        url = base + "delayedbuy-demo.html#sandbox"
        ctx = pw.chromium.launch_persistent_context(**fresh)
        page = ctx.new_page()
        page.goto(url)
        select_backup(page, old)
        confirm(page)
        assert audit(page) == starting
        # The ordinary count still refuses; merely observing the exception is not a case decision.
        button(page,"Operations").click()
        enter(page,"MUG",1)
        review(page,"Only one physical mug")
        expect(page.locator("#sb-message")).to_contain_text("below")
        button(page, "Open shortage desk").click()
        case_review(page,1,"Missing from shelf")
        button(page,"Cancel case preview").click()
        assert audit(page) == starting
        case_review(page,1,"Counted the shelf and the pickup tray")
        case_confirm(page)
        opened = audit(page)
        mug = sku(opened,"MUG")
        case = mug["shortageCaseId"]
        assert (mug["onHand"],mug["reserved"],mug["available"]) == (3,2,0)
        assert opened["orders"] == starting["orders"] and opened["reconciliation"] == starting["reconciliation"]
        assert opened["entries"][:-1] == starting["entries"]
        assert opened["schema"] == "delayedbuy-merchant-audit/v5"
        report = opened["entries"][-1]
        assert report["kind"] == "shortage opened" and report["caseId"] == case and report["counted"] == 1
        button(page,"Operations").click()
        expect(page.locator("#sb-shortage-active")).to_contain_text(held_order["id"])
        checkpoint = download(page,root,"open-shortage.json")
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(**fresh)
        page = ctx.new_page()
        page.goto(url)
        assert audit(page) == opened
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(root/"recovered",**opts)
        page = ctx.new_page()
        page.goto(url)
        select_backup(page,checkpoint)
        confirm(page)
        assert audit(page) == opened, "Open shortage did not recover exactly"
        peer = ctx.new_page()
        connect(peer,base)
        mixed = dict(type="checkout", requestId="mixed", shopper="B", quotedAt=opened["now"], coolingHours=1,
                     lines=[dict(sku="TRAY",quantity=1,priceCents=4500), dict(sku="MUG",quantity=1,priceCents=3000)])
        assert rejected(peer,mixed)
        assert peer.evaluate("shop.readMerchant()")["journal"] == opened["journal"]
        # Unrelated allocation remains usable. It creates its own independent financial movements.
        change(peer,{**mixed,"requestId":"unrelated","lines":mixed["lines"][:1]})
        change(peer,dict(type="cancel",requestId="unrelated-cancel",actor="B",orderId="unrelated"))
        advance(page,1)
        assert rejected(peer,dict(type="complete",requestId="premature-sale",actor="A",orderId=held_order["id"]))
        blocked = peer.evaluate("shop.readMerchant()")
        assert next(o for o in blocked["orders"] if o["id"] == held_order["id"])["status"] == "ready"
        assert rejected(peer,dict(type="resolveShortage",requestId="short",caseId=case,sku="MUG",counted=1,
                    expectedSeq=report["seq"], reason="Still one physical unit"))
        # Two replacement units physically arrive; the shop book still contains the unresolved discrepancy.
        change(peer,dict(type="stock",requestId="replacement",sku="MUG",delta=2,reason="Two replacement units received"))
        before_close = peer.evaluate("shop.readMerchant()")
        assert sku(before_close,"MUG")["available"] == 0
        page.reload()
        case_review(page,3,"Recounted three with replacement units",resolve=True)
        case_confirm(page,resolve=True)
        done = audit(page)
        mug = sku(done,"MUG")
        assert (mug["onHand"],mug["reserved"],mug["available"]) == (3,2,1) and "shortageCaseId" not in mug
        assert done["orders"] == before_close["orders"] and done["reconciliation"] == before_close["reconciliation"]
        record = done["entries"][-1]
        assert record["kind"] == "shortage resolved" and record["caseId"] == case and record["deltaOnHand"] == -2
        assert all(post[key] == 0 for post in (report,record) for key in
                   ("fundedCents","heldCents","paidCents","refundedCents","deltaReserved"))
        expect(page.locator("#sb-shortage-history")).to_contain_text(case)
        # Reinstated shopper can now complete the original two-unit order.
        button(page,"Shop").click()
        button(page,"Complete purchase").click()
        expect(page.locator("#sb-message")).to_contain_text("Purchase completed")
        completed = audit(page)
        assert next(o for o in completed["orders"] if o["id"] == held_order["id"])["status"] == "completed"
        assert sku(completed,"MUG")["onHand"] == 1 and completed["reconciliation"]["ok"]
        ctx.close()

        # A shopper can instead cancel explicitly. The policy stays paused until recount.
        ctx = pw.chromium.launch_persistent_context(root/"cancel",**opts)
        page = ctx.new_page()
        page.goto(url)
        select_backup(page,checkpoint)
        confirm(page)
        button(page,"Shop").click()
        button(page,"Cancel reservation").click()
        expect(page.locator("#sb-message")).to_contain_text("Reservation released")
        cancelled = audit(page)
        assert sku(cancelled,"MUG")["reserved"] == 0 and sku(cancelled,"MUG")["available"] == 0
        assert cancelled["reconciliation"]["heldCents"] == 0
        assert cancelled["reconciliation"]["refundedCents"] == 10800
        case_review(page,1,"Verified the one remaining unit after shopper cancellation",resolve=True)
        case_confirm(page,resolve=True)
        recounted = audit(page)
        assert recounted["reconciliation"] == cancelled["reconciliation"] and recounted["orders"] == cancelled["orders"]
        assert sku(recounted,"MUG")["available"] == 1
        ctx.close()
        ctx = pw.chromium.launch_persistent_context(root/"race",**opts)
        page = ctx.new_page()
        page.goto(url)
        select_backup(page,old)
        confirm(page)
        tabs = [ctx.new_page(),ctx.new_page()]
        for tab in tabs:
            connect(tab,base)
        seq = next(row["seq"] for row in reversed(starting["entries"]) if row["sku"]=="MUG")
        reports = [dict(type="shortage",requestId="case-"+str(i),sku="MUG",counted=1,expectedSeq=seq,
                        reason="One unit at the pickup shelf") for i in range(2)]
        winner, active = race(tabs,reports)
        assert len(active["journal"]["events"]) == len(starting["journal"]["events"])+1
        assert active["reconciliation"] == starting["reconciliation"] and active["orders"] == starting["orders"]
        closes = [dict(type="resolveShortage",requestId="resolution-"+str(i),sku="MUG",caseId=winner["requestId"],
                       counted=2+i,expectedSeq=active["entries"][-1]["seq"],reason="Independent recount") for i in range(2)]
        winner, closed = race(tabs,closes)
        assert len(closed["journal"]["events"]) == len(active["journal"]["events"])+1
        assert sku(closed,"MUG")["onHand"] == winner["counted"]
        assert closed["reconciliation"] == starting["reconciliation"] and closed["orders"] == starting["orders"]
        ctx.close()
        print("Shortage: actual V4 book 3, held 2, counted 1. Explicit case preserved SGD 177 funded, "
              "60 held, 69 paid, 48 refunded. Mixed checkout and affected completion blocked; unrelated checkout "
              "worked. Restart and V5 recovery kept the pause. Replacement plus recount reopened 3/2/1, "
              "and the original order completed. Separate shopper cancellation refunded SGD 60 only on request.")


if __name__ == "__main__":
    from browser_smoke import ROOT,static_site
    run(ROOT / "docs/index.html",static_site)
