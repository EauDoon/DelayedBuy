"""Correct an actual closed V9 packing slip and check its effects through Shop and recovery."""
import json
import os
from pathlib import Path
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright

from merchant_browser import advance, audit, button, reserve
from merchant_partial_browser import restore
from merchant_receiving_browser import receiving, stock
from merchant_recovery_browser import download


def review(page, delivery, receipt, accepted, reason):
    receiving(page, delivery)
    page.locator("#sb-correction-slip").select_option(receipt)
    for sku, value in accepted.items():
        page.locator("#sb-corrected-" + sku).fill(str(value))
    page.locator("#sb-correction-reason").fill(reason)
    button(page, "Review classification correction").click()


def commit(page):
    confirm = page.locator("#sb-correction-confirm")
    expect(confirm).to_be_enabled()
    confirm.click()
    expect(confirm).to_have_count(0)


def attempt(page):
    confirm = page.locator("#sb-correction-confirm")
    if confirm.is_visible() and confirm.is_enabled():
        confirm.click()


def line_changes(entry):
    return {line["sku"]: (line["beforeAccepted"], line["beforeDamaged"], line["accepted"],
                          line["damaged"], line["deltaOnHand"]) for line in entry["lines"]}


def run(standalone, static_site):
    fixture = Path(__file__).parent / "fixtures/merchant-audit-v2.8-closed-slip.json"
    original = json.loads(fixture.read_text())
    old = next(d for d in original["deliveries"] if any(r["slip"] == "QC-10" for r in d["receipts"]))
    receipt = next(r["requestId"] for r in old["receipts"] if r["slip"] == "QC-10")
    delivery = old["id"]
    assert old["status"] == "closed-short" and original["schema"] == "delayedbuy-merchant-audit/v9"
    chrome = os.environ.get("CHROMIUM_BIN") or shutil.which("google-chrome") or shutil.which("chromium")
    with tempfile.TemporaryDirectory() as scratch, static_site(standalone) as base, sync_playwright() as pw:
        root = Path(scratch)
        url = base + "delayedbuy-demo.html#sandbox"
        browser = pw.chromium.launch(executable_path=chrome, headless=True, args=["--disable-background-networking"])
        ctx = browser.new_context()
        page = ctx.new_page()
        restore(page, url, fixture)
        assert audit(page) == original
        reason = "Bench inspection found a damaged tray and a sellable lamp"
        review(page, delivery, receipt, {"TRAY": 1, "ARC": 1}, reason)
        page.locator("#sb-correction-back").click()
        assert audit(page) == original
        review(page, delivery, receipt, {"TRAY": 1, "ARC": 1}, reason)
        commit(page)
        first = audit(page)
        assert first["schema"] == "delayedbuy-merchant-audit/v10"
        assert first["orders"] == original["orders"] and first["reconciliation"] == original["reconciliation"]
        assert first["entries"][:len(original["entries"])] == original["entries"]
        assert stock(first) == {"ARC": (2, 2), "TRAY": (3, 3), "MUG": (7, 0)}
        corrected = next(d for d in first["deliveries"] if d["id"] == delivery)
        assert corrected["receipts"] == old["receipts"]
        for key in ("status", "closedAt", "closeReason"):
            assert corrected[key] == old[key]
        assert [(l["sku"], l["remaining"]) for l in corrected["lines"]] == [(l["sku"], l["remaining"]) for l in old["lines"]]
        assert line_changes(corrected["corrections"][0]) == {"TRAY": (2, 1, 1, 2, -1), "ARC": (0, 2, 1, 1, 1)}
        first_file = download(page, root, "corrected.json")
        ctx.close()

        ctx = browser.new_context()
        page = ctx.new_page()
        restore(page, url, first_file)
        assert audit(page) == first
        review(page, delivery, receipt, {"TRAY": 2, "ARC": 0}, "Second inspection")
        expect(page.locator("#sb-correction-confirm")).to_be_enabled()
        peer = ctx.new_page()
        peer.goto(url)
        button(peer, "Shop").click()
        peer.locator("#sb-shopper").select_option("B")
        reserve(peer, {"ARC": 2})
        held = audit(peer)
        assert stock(held)["ARC"] == (2, 0)
        page.bring_to_front()
        attempt(page)
        assert audit(page) == held, "A stale correction took reserved stock or credited just the tray"
        advance(peer, 1)
        button(peer, "Shop").click()
        button(peer, "Complete purchase").click()
        sold = audit(peer)
        assert stock(sold)["ARC"] == (0, 0) and sold["reconciliation"]["paidCents"] == first["reconciliation"]["paidCents"] + 36000
        review(page, delivery, receipt, {"TRAY": 2, "ARC": 0}, "Proposed after both lamps left the shelf")
        attempt(page)
        assert audit(page) == sold, "A fresh correction removed sold stock or applied only one SKU"

        final_reason = "Inspection cleared both previously damaged trays"
        review(page, delivery, receipt, {"TRAY": 3}, final_reason)
        commit(page)
        final = audit(page)
        updated = next(d for d in final["deliveries"] if d["id"] == delivery)
        assert updated["corrections"][:-1] == corrected["corrections"] and updated["receipts"] == old["receipts"]
        assert line_changes(updated["corrections"][-1]) == {"TRAY": (1, 2, 3, 0, 2)}
        assert stock(final) == {"ARC": (0, 0), "TRAY": (5, 5), "MUG": (7, 0)}
        assert final["orders"] == sold["orders"] and final["reconciliation"] == sold["reconciliation"]
        final_file = download(page, root, "twice-corrected.json")
        ctx.close()
        ctx = browser.new_context()
        page = ctx.new_page()
        restore(page, url, final_file)
        assert audit(page) == final
        receiving(page, delivery)
        history = page.locator("#sb-correction-history")
        expect(history).to_contain_text(reason)
        expect(history).to_contain_text(final_reason)
        browser.close()
        print("Packing-slip correction: the old closed slip, shortage and cash survived. Two SKU reclassifications "
              "changed shelf counts independently. Reserved and sold lamps blocked both lines of a proposed "
              "correction. A later tray correction used its effective count, and two fresh restores matched exactly.")


if __name__ == "__main__":
    from browser_smoke import ROOT, static_site
    run(ROOT / "docs/index.html", static_site)
