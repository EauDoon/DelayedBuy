"""Receive a split delivery and recover its open and short-closed balances in fresh shops."""
import json
import os
from pathlib import Path
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright

from merchant_browser import audit, button, reserve
from merchant_partial_browser import restore
from merchant_recovery_browser import download


def receiving(page, delivery_id=None):
    button(page, "Receiving").click()
    if delivery_id:
        page.locator("#sb-inbound-select").select_option(delivery_id)


def review_slip(page, delivery_id, slip, quantities):
    receiving(page, delivery_id)
    page.locator("#sb-inbound-slip").fill(slip)
    for sku, (accepted, damaged) in quantities.items():
        page.locator("#sb-accepted-" + sku).fill(str(accepted))
        page.locator("#sb-damaged-" + sku).fill(str(damaged))
    button(page, "Review packing slip").click()


def commit_review(page):
    confirm = page.locator("#sb-inbound-confirm")
    expect(confirm).to_be_enabled()
    confirm.click()
    expect(confirm).to_have_count(0)


def attempt_confirmation(page):
    # A refused command can be stopped during entry, review or the final journal append.
    confirm = page.locator("#sb-inbound-confirm")
    if confirm.is_visible() and confirm.is_enabled():
        confirm.click()


def stock(view):
    return {item["sku"]: (item["onHand"], item["available"]) for item in view["catalog"]}


def balances(delivery):
    return {line["sku"]: (line["accepted"], line["damaged"], line["remaining"])
            for line in delivery["lines"]}


def run(standalone, static_site):
    chrome = os.environ.get("CHROMIUM_BIN") or shutil.which("google-chrome") or shutil.which("chromium")
    fixture = Path(__file__).parent / "fixtures/merchant-audit-v2.7-exchanged.json"
    original = json.loads(fixture.read_text())
    assert original["schema"] == "delayedbuy-merchant-audit/v8"
    with tempfile.TemporaryDirectory() as scratch, static_site(standalone) as base, sync_playwright() as pw:
        root = Path(scratch)
        url = base + "delayedbuy-demo.html#sandbox"
        browser = pw.chromium.launch(executable_path=chrome, headless=True, args=["--disable-background-networking"])
        ctx = browser.new_context()
        page = ctx.new_page()
        restore(page, url, fixture)
        assert audit(page) == original
        receiving(page)
        page.locator("#sb-inbound-ref").fill("Dock 17")
        for sku, qty in {"TRAY": 4, "MUG": 3}.items():
            page.locator("#sb-expected-" + sku).fill(str(qty))
        button(page, "Review expected delivery").click()
        commit_review(page)
        opened = audit(page)
        assert opened["schema"] == "delayedbuy-merchant-audit/v9"
        assert opened["catalog"] == original["catalog"] and opened["entries"] == original["entries"]
        delivery = opened["deliveries"][0]
        ident = delivery["id"]
        assert delivery["reference"] == "DOCK 17" and delivery["status"] == "open"
        assert balances(delivery) == {"TRAY": (0, 0, 4), "MUG": (0, 0, 3)}

        review_slip(page, ident, "PS-17", {"TRAY": (2, 1), "MUG": (1, 0)})
        commit_review(page)
        partial = audit(page)
        assert stock(partial) == {"ARC": (1, 1), "TRAY": (4, 4), "MUG": (7, 0)}
        assert balances(partial["deliveries"][0]) == {"TRAY": (2, 1, 1), "MUG": (1, 0, 2)}
        assert partial["reconciliation"] == original["reconciliation"] and partial["orders"] == original["orders"]
        pending_file = download(page, root, "partial.json")
        ctx.close()

        ctx = browser.new_context()
        page = ctx.new_page()
        restore(page, url, pending_file)
        assert audit(page) == partial
        review_slip(page, ident, " ps-17 ", {"TRAY": (1, 0)})
        attempt_confirmation(page)
        assert audit(page) == partial, "A second entry of the same slip changed the shop"
        review_slip(page, ident, "OVER", {"TRAY": (1, 1), "MUG": (1, 0)})
        attempt_confirmation(page)
        assert audit(page) == partial, "A partially invalid multi-SKU slip changed the shop"

        receiving(page, ident)
        page.locator("#sb-inbound-reason").fill("Original dock review")
        button(page, "Review short close").click()
        expect(page.locator("#sb-inbound-confirm")).to_be_enabled()
        peer = ctx.new_page()
        peer.goto(url)
        review_slip(peer, ident, "PS-18", {"TRAY": (1, 0), "MUG": (1, 0)})
        commit_review(peer)
        current = audit(peer)
        assert current["deliveries"][0]["status"] == "open"
        assert balances(current["deliveries"][0]) == {"TRAY": (3, 1, 0), "MUG": (2, 0, 1)}
        page.bring_to_front()
        attempt_confirmation(page)
        assert audit(page) == current, "A decision predating the second slip closed the delivery"

        receiving(page, ident)
        reason = "Carrier confirmed final carton was short one mug"
        page.locator("#sb-inbound-reason").fill(reason)
        button(page, "Review short close").click()
        commit_review(page)
        closed = audit(page)
        finished = closed["deliveries"][0]
        assert finished["status"] == "closed-short" and finished["closeReason"] == reason
        assert balances(finished) == balances(current["deliveries"][0])
        assert [r["slip"] for r in finished["receipts"]] == ["PS-17", "PS-18"]
        assert closed["entries"] == current["entries"]
        assert closed["reconciliation"] == original["reconciliation"] and closed["orders"] == original["orders"]
        assert stock(closed) == {"ARC": (1, 1), "TRAY": (5, 5), "MUG": (8, 0)}
        closed_file = download(page, root, "short-closed.json")
        ctx.close()

        ctx = browser.new_context()
        page = ctx.new_page()
        restore(page, url, closed_file)
        assert audit(page) == closed
        receiving(page)
        history = page.locator("#sb-inbound-history")
        for witness in ("DOCK 17", "PS-17", "PS-18", reason):
            expect(history).to_contain_text(witness)
        reserve(page, {"TRAY": 5})
        reserved = audit(page)
        assert stock(reserved)["TRAY"] == (5, 0)
        assert reserved["reconciliation"]["heldCents"] == 22500
        browser.close()
        print("Receiving: recovered a V8 exchange, received three good trays and two mugs in two slips, "
              "excluded one damaged tray and kept the mug shortage paused. Duplicate, excess and stale "
              "actions left the audit intact. Recovered the partial and short-closed delivery, then reserved five trays.")


if __name__ == "__main__":
    from browser_smoke import ROOT, static_site
    run(ROOT / "docs/index.html", static_site)
