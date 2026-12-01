"""Shopper consent, unavailable units, exact locked-price settlement and return recovery."""
import json
import os
import shutil
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from merchant_browser import audit, button
from merchant_recovery_browser import confirm, download, select_backup
from merchant_returns_browser import review as review_return
from merchant_shortage_browser import change, connect, rejected


def review(page):
    button(page,"Shop").click()
    button(page,"Review available items").click()
    expect(page.locator("#sb-available-confirm")).to_be_enabled()


def items(book):
    return {p["sku"]:p for p in book["catalog"]}


def restore(page, url, file):
    page.goto(url)
    select_backup(page,file)
    confirm(page)


def run(standalone,static_site):
    chrome = os.environ.get("CHROMIUM_BIN") or shutil.which("google-chrome") or shutil.which("chromium")
    old = Path(__file__).parent / "fixtures/merchant-audit-v2.4-mixed-ready.json"
    original = json.loads(old.read_text())
    order = original["orders"][0]
    order_id = order["id"]
    with tempfile.TemporaryDirectory() as directory, static_site(standalone) as base, sync_playwright() as pw:
        root = Path(directory)
        opts = dict(executable_path=chrome,headless=True,args=["--disable-background-networking","--disable-component-update"])
        profile = dict(user_data_dir=root/"customer",**opts)
        url = base + "delayedbuy-demo.html#sandbox"
        ctx = pw.chromium.launch_persistent_context(**profile)
        page = ctx.new_page()
        restore(page,url,old)
        assert audit(page) == original

        button(page,"Operations").click()
        expect(button(page,"Review available items")).to_have_count(0)
        button(page,"Shop").click()
        page.locator("#sb-shopper").select_option("B")
        expect(button(page,"Review available items")).to_have_count(0)
        page.locator("#sb-shopper").select_option("A")
        peer = ctx.new_page()
        connect(peer,base)
        change(peer,dict(type="price",requestId="tray-promo",sku="TRAY",priceCents=7200))
        before = peer.evaluate("shop.readMerchant()")
        page.bring_to_front()
        review(page)
        summary = page.locator("#sb-available-preview")
        for fragment in ("TRAY","MUG","45.00","48.00"):
            expect(summary).to_contain_text(fragment)
        button(page,"Back to receipt").click()
        expect(page.locator("#sb-available-confirm")).to_have_count(0)
        assert peer.evaluate("shop.readMerchant()") == before
        review(page)
        button(page,"Confirm available items").click()
        expect(page.locator("#sb-receipts .sb-settlement")).to_be_visible()
        settled = audit(page)
        assert settled["schema"] == "delayedbuy-merchant-audit/v6"
        assert settled["reconciliation"] == dict(ok=True,fundedCents=9300,heldCents=0,paidCents=4500,refundedCents=4800,issues=[])
        assert settled["entries"][:len(before["entries"])] == before["entries"]
        sale = settled["orders"][0]
        assert sale["id"]==order_id and sale["totalCents"]==9300 and sale["closedBy"]=="A"
        lines = {line["sku"]:line for line in sale["lines"]}
        assert (lines["TRAY"]["fulfilledQuantity"],lines["TRAY"]["releasedQuantity"])==(1,0)
        assert (lines["MUG"]["fulfilledQuantity"],lines["MUG"]["releasedQuantity"])==(0,2)
        assert (items(settled)["MUG"]["onHand"], items(settled)["MUG"]["reserved"],items(settled)["MUG"]["sold"]) == (6,0,0)
        assert items(settled)["MUG"]["shortageCaseId"] == items(original)["MUG"]["shortageCaseId"]
        assert (items(settled)["TRAY"]["onHand"],items(settled)["TRAY"]["sold"]) == (3,1)
        expect(page.locator("#sb-settlement-history")).to_contain_text(order_id)
        backup = download(page,root,"shopper-choice.json")
        ctx.close()
        ctx = pw.chromium.launch_persistent_context(**profile)
        page = ctx.new_page()
        page.goto(url)
        assert audit(page)==settled
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(root/"restored",**opts)
        page = ctx.new_page()
        restore(page,url,backup)
        assert audit(page)==settled
        button(page,"Operations").click()
        page.locator("#sb-return-order").select_option(order_id)
        assert page.locator("#sb-return-sku option:enabled").evaluate_all("options => options.map(o=>o.value)") == ["TRAY"]
        peer = ctx.new_page()
        connect(peer,base)
        assert rejected(peer,dict(type="return",requestId="invalid-mug-return",actor="merchant",orderId=order_id,sku="MUG",
                                  quantity=1,expectedReturned=0,disposition="restock",reason="Unfulfilled unit"))
        review_return(page,order_id,"TRAY",1,"restock","Tray unopened")
        page.locator("#sb-return-confirm").click()
        expect(page.locator("#sb-message")).to_contain_text("Sale return recorded")
        returned = audit(page)
        assert returned["reconciliation"] == dict(ok=True,fundedCents=9300,heldCents=0,paidCents=0,refundedCents=9300,issues=[])
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(root/"concurrent",**opts)
        page = ctx.new_page()
        restore(page,url,old)
        review(page)
        other = ctx.new_page()
        connect(other,base)
        terms = other.evaluate("""async id => {
          const {partialSettlementReview} = await import('./core/merchant.mjs');
          return partialSettlementReview(await shop.readMerchant(),id,'A');
        }""",order_id)
        original_consent = dict(type="settlePartial",requestId="reviewed",orderId=order_id,actor="A",**terms)
        case = items(original)["MUG"]["shortageCaseId"]
        seq = next(p["seq"] for p in reversed(original["entries"]) if p["sku"]=="MUG")
        cleared = change(other,dict(type="resolveShortage",requestId="found",caseId=case,sku="MUG",expectedSeq=seq,
                                    counted=2,reason="Recounted two mugs"))
        change(other,dict(type="shortage",requestId="new-case",sku="MUG",expectedSeq=cleared["entries"][-1]["seq"],
                          counted=1,reason="Short again on later count"))
        page.bring_to_front()
        expect(page.locator("#sb-available-confirm")).to_have_count(0)
        assert rejected(other,original_consent), "Retired case IDs cannot authorize a later purchase"
        reopened = other.evaluate("shop.readMerchant()")
        assert reopened["orders"] == original["orders"] and reopened["reconciliation"] == original["reconciliation"]
        terms = other.evaluate("""async id => (await import('./core/merchant.mjs')).partialSettlementReview(
                                      await shop.readMerchant(),id,'A')""",order_id)
        # A stale second tab attempts to cancel just as a shopper confirms. Only one terminal decision can commit.
        second = ctx.new_page()
        connect(second,base)
        choices = [dict(type="settlePartial",requestId="settle-race",orderId=order_id,actor="A",**terms),
                   dict(type="cancel",requestId="cancel-race",orderId=order_id,actor="A")]
        for tab,command in zip((other,second),choices):
            tab.evaluate("c=>{window.result=shop.changeMerchant(c).then(()=>'ok',err=>err.message)}",command)
        outcomes = [tab.evaluate("result") for tab in (other,second)]
        assert outcomes.count("ok")==1, outcomes
        winner = outcomes.index("ok")
        final = change(other,choices[winner])
        assert len(final["journal"]["events"]) == len(reopened["journal"]["events"])+1
        assert final["reconciliation"]["ok"] and final["reconciliation"]["heldCents"]==0
        assert (final["reconciliation"]["paidCents"],final["reconciliation"]["refundedCents"])==[(4500,4800),(0,9300)][winner]
        ctx.close()
        print("Partial settlement: genuine V5 mixed hold; explicit owner review at original prices, "
              "SGD 93 funded = SGD 45 sold + SGD 48 released. Preview/back inert; case stayed open. "
              "Restart and V6 recovery preserved quantities; only the sold tray could be returned. "
              "Replaced case invalidated consent and a racing full cancellation could not post twice.")


if __name__ == "__main__":
    from browser_smoke import ROOT,static_site
    run(ROOT/"docs/index.html",static_site)
