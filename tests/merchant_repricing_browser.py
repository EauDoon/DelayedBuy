"""Two operators reprice a catalog item while a shopper holds the original price."""
import json
import os
from pathlib import Path
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright

from merchant_browser import audit, button, reserve
from merchant_partial_browser import restore
from merchant_recovery_browser import download


def draft(page, sku, new_price):
    button(page, "Operations").click()
    page.locator("#sb-price-sku").select_option(sku)
    page.locator("#sb-price").fill(new_price)


def review(page):
    button(page, "Review price change").click()
    expect(button(page, "Confirm price change")).to_be_enabled()


def confirm(page):
    button(page, "Confirm price change").click()
    expect(page.locator("#sb-message")).to_contain_text("Catalog price updated")


def set_price(page, sku, new_price):
    draft(page, sku, new_price)
    review(page)
    confirm(page)


def run(standalone, static_site, previous=None):
    chrome = os.environ.get("CHROMIUM_BIN") or shutil.which("google-chrome") or shutil.which("chromium")
    fixture = Path(__file__).parent / "fixtures/merchant-audit-v2.8-closed-slip.json"
    original = json.loads(fixture.read_text())
    with tempfile.TemporaryDirectory() as scratch, static_site(standalone) as base, sync_playwright() as pw:
        root = Path(scratch)
        browser = pw.chromium.launch(executable_path=chrome, headless=True)
        ctx = browser.new_context()
        page = ctx.new_page()
        url = base + "delayedbuy-demo.html#sandbox"
        restore(page, url, fixture)
        assert audit(page) == original
        reserve(page, {"TRAY": 1})
        held = audit(page)
        peer = ctx.new_page()
        peer.goto(url)

        draft(page, "TRAY", "49.00")
        set_price(peer, "TRAY", "55.00")
        page.bring_to_front()
        expect(page.locator("#sb-current-price")).to_contain_text("55.00")
        expect(page.locator("#sb-price")).to_have_value("")
        expect(button(page, "Confirm price change")).to_have_count(0)

        draft(page, "TRAY", "49.00")
        review(page)
        set_price(peer, "TRAY", "60.00")
        set_price(peer, "TRAY", "55.00")
        page.bring_to_front()
        expect(page.locator("#sb-price")).to_have_value("")
        expect(button(page, "Confirm price change")).to_have_count(0)
        current = audit(peer)
        prices = [e["priceCents"] for e in current["journal"]["events"][len(held["journal"]["events"]):]]
        assert prices == [5500, 6000, 5500]
        assert current["orders"] == held["orders"] and current["reconciliation"] == held["reconciliation"]

        draft(page, "TRAY", "49.00")
        review(page)
        button(page, "Cancel price change").click()
        assert audit(peer) == current
        draft(page, "TRAY", "49.00")
        review(page)
        set_price(peer, "ARC", "195.00")
        page.bring_to_front()
        expect(page.locator("#sb-price-preview")).to_contain_text("55.00")
        expect(page.locator("#sb-price-preview")).to_contain_text("49.00")
        confirm(page)
        updated = audit(page)
        assert updated["orders"] == held["orders"] and updated["reconciliation"] == held["reconciliation"]
        button(page, "Shop").click()
        page.locator("#sb-shopper").select_option("B")
        reserve(page, {"TRAY": 1})
        final = audit(page)
        assert final["schema"] == original["schema"]
        holds = {o["shopper"]: o["totalCents"] for o in final["orders"] if o["status"] == "cooling"}
        assert holds == {"A": 4500, "B": 4900}
        backup = download(page, root, "priced-shop.json")
        ctx.close()
        ctx = browser.new_context()
        restored = ctx.new_page()
        with static_site(previous or standalone) as recovery_site:
            restore(restored, recovery_site + "delayedbuy-demo.html#sandbox", backup)
            assert audit(restored) == final
        browser.close()
        print("Repricing: a 55 SGD update and a 55→60→55 round trip invalidated the 49 SGD draft. "
              "An ARC reprice preserved the TRAY review. Two restored TRAY holds kept their 45 and 49 SGD prices.")
