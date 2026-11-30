"""Physical shelf count acceptance against a V2.2 browser audit in disposable profiles."""
import json
import os
import shutil
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from merchant_browser import audit, button
from merchant_recovery_browser import confirm, download, select_backup


def enter(page, sku, count):
    field = page.locator("#sb-count-" + sku)
    field.focus()
    field.fill(str(count))


def review(page, note):
    page.locator("#sb-stocktake-note").fill(note)
    button(page, "Review stocktake").click()


def move(tab, sku, delta, request):
    return tab.evaluate("cmd => merchant.changeMerchant(cmd)", dict(type="stock", requestId=request,
                        sku=sku, delta=delta, reason="Separate stock movement"))


def inventory(book):
    return {p["sku"]: (p["onHand"], p["reserved"], p["available"]) for p in book["catalog"]}


def run(standalone, static_site):
    chrome = os.environ.get("CHROMIUM_BIN") or shutil.which("google-chrome") or shutil.which("chromium")
    old = Path(__file__).parent / "fixtures/merchant-audit-v2.2-stocktake.json"
    original = json.loads(old.read_text())
    with tempfile.TemporaryDirectory() as scratch, static_site(standalone) as base, sync_playwright() as pw:
        root = Path(scratch)
        opts = dict(executable_path=chrome, headless=True,
                    args=["--disable-background-networking", "--disable-component-update"])
        start = dict(user_data_dir=root / "stockroom", **opts)
        url = base + "delayedbuy-demo.html#sandbox"
        ctx = pw.chromium.launch_persistent_context(**start)
        page = ctx.new_page()
        page.goto(url)
        select_backup(page, old)
        confirm(page)
        assert audit(page) == original
        # Independent physical book: six mugs minus three fulfilled plus one
        # sellable return. The damaged return adds no unit. Two mugs are held.
        assert inventory(original) == {"ARC":(1,0,1), "TRAY":(3,0,3), "MUG":(4,2,2)}
        button(page, "Operations").click()
        enter(page, "TRAY", 2)
        enter(page, "MUG", 1)
        review(page, "Shelf A count")
        expect(page.locator("#sb-message")).to_contain_text("below reserved")
        expect(page.locator("#sb-stocktake-confirm")).to_have_count(0)
        assert audit(page) == original, "Held-unit conflict partially adjusted the tray"

        button(page, "Operations").click()
        enter(page, "MUG", 3)
        enter(page, "TRAY", 3)
        review(page, "Shelf A opening count")
        expect(page.locator("#sb-stocktake-confirm")).to_be_enabled()
        button(page, "Cancel stocktake preview").click()
        assert audit(page) == original

        # A movement on an uncounted SKU may commit without invalidating the
        # reviewed mug and tray numbers.
        button(page, "Operations").click()
        enter(page, "MUG", 3)
        enter(page, "TRAY", 3)
        review(page, "Shelf A opening count")
        peer = ctx.new_page()
        peer.goto(base + "#sandbox")
        peer.evaluate("""async () => {window.merchant = await import('./ui/merchant-store.mjs')}""")
        move(peer, "ARC", 1, "lamp-delivery")
        page.bring_to_front()
        page.locator("#sb-stocktake-confirm").click()
        expect(page.locator("#sb-message")).to_contain_text("Stocktake recorded")
        after = audit(page)
        assert inventory(after) == {"ARC":(2,0,2), "TRAY":(3,0,3), "MUG":(3,2,1)}
        assert after["schema"] == "delayedbuy-merchant-audit/v4"
        assert after["orders"] == original["orders"]
        assert after["reconciliation"] == original["reconciliation"]
        assert after["entries"][:len(original["entries"])] == original["entries"]
        counts = {p["sku"]:p for p in after["entries"] if p["kind"] == "stocktake"}
        assert set(counts) == {"TRAY","MUG"}
        assert (counts["MUG"]["recorded"],counts["MUG"]["counted"],counts["MUG"]["reservedAtCount"],
                counts["MUG"]["deltaOnHand"]) == (4,3,2,-1)
        assert counts["TRAY"]["deltaOnHand"] == 0
        assert all(p[k] == 0 for p in counts.values() for k in ("fundedCents","heldCents","paidCents","refundedCents"))
        expect(page.locator("#sb-stocktake-history")).to_contain_text("Shelf A opening count")
        evidence = download(page, root, "counted-shop.json")

        # Focus begins the count, before the operator types a number. A peer
        # receives then removes one unit, returning all visible quantities to
        # their old values. The prior observation must still be rejected.
        button(page, "Operations").click()
        page.locator("#sb-count-MUG").focus()
        move(peer, "MUG", 1, "mug-delivery")
        move(peer, "MUG", -1, "mug-transfer")
        page.bring_to_front()
        enter(page, "MUG", 3)
        review(page, "Count started before movement")
        expect(page.locator("#sb-message")).to_contain_text("Recount")
        expect(page.locator("#sb-stocktake-confirm")).to_have_count(0)
        page.locator("#sb-recount-MUG").click()
        expect(page.locator("#sb-count-MUG")).to_have_value("")
        enter(page, "MUG", 3)
        review(page, "Fresh recount")
        expect(page.locator("#sb-stocktake-confirm")).to_be_enabled()
        move(peer, "MUG", 1, "mug-arrival")
        page.bring_to_front()
        expect(page.locator("#sb-stocktake-confirm")).to_have_count(0)
        latest = audit(page)
        assert sum(x["type"] == "stocktake" for x in latest["journal"]["events"]) == 1
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(**start)
        page = ctx.new_page()
        page.goto(url)
        assert audit(page) == latest
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(root / "fresh", **opts)
        page = ctx.new_page()
        page.goto(url)
        select_backup(page, evidence)
        confirm(page)
        assert audit(page) == after, "V4 recovery changed a stock count, receipt or cent"
        # The recovered shop may release the original two reserved units normally.
        button(page,"Shop").click()
        button(page,"Cancel reservation").click()
        expect(page.locator("#sb-message")).to_contain_text("Reservation released")
        released = audit(page)
        assert inventory(released)["MUG"] == (3,0,3)
        assert released["reconciliation"]["ok"]

        # Both operators reviewed the same mug and tray posting sequences. One
        # transaction must win for the complete batch, with no mixed result.
        tabs = [ctx.new_page(), ctx.new_page()]
        rev = {p["sku"]:p["seq"] for p in released["entries"] if p["sku"]}
        commands = []
        for i, tab in enumerate(tabs):
            tab.goto(base + "#sandbox")
            tab.evaluate("""async () => {window.merchant = await import('./ui/merchant-store.mjs')}""")
            commands.append(dict(type="stocktake", requestId="counter"+str(i), reason="Independent recount",
                                 lines=[dict(sku=s, counted=c, expectedSeq=rev[s]) for s,c in
                                        [("MUG",2+i),("TRAY",1+i)]]))
        for tab, cmd in zip(tabs,commands):
            tab.evaluate("""cmd => {window.outcome = merchant.changeMerchant(cmd).then(()=>'ok',e=>e.message)}""", cmd)
        outcomes = [tab.evaluate("outcome") for tab in tabs]
        assert outcomes.count("ok") == 1 and any("Inventory changed" in x for x in outcomes), outcomes
        winner = outcomes.index("ok")
        book = tabs[winner].evaluate("cmd => merchant.changeMerchant(cmd)",commands[winner])
        assert len(book["journal"]["events"]) == len(released["journal"]["events"]) + 1
        assert inventory(book)["MUG"][0] == 2+winner and inventory(book)["TRAY"][0] == 1+winner
        assert book["orders"] == released["orders"] and book["reconciliation"] == released["reconciliation"]
        ctx.close()
        print("Stocktake: restored post-return V3 shop; held-unit conflict and cancelled preview wrote nothing. "
              "Observed 3 vs 4 mugs, retained 2 held and 1 available; exact-match tray posted zero. "
              "SGD 177 remained SGD 60 held + SGD 69 paid + SGD 48 refunded. Pre-entry ABA and stale "
              "confirmation refused. V4 cross-profile recovery and original hold release passed.")


if __name__ == "__main__":
    from browser_smoke import ROOT, static_site
    run(ROOT / "docs/index.html", static_site)
