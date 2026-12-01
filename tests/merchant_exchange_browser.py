"""Dispatch one physical replacement against a real 2.6 audit in disposable browser profiles."""
import json
import os
from pathlib import Path
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright

from merchant_browser import audit, button
from merchant_partial_browser import restore
from merchant_recovery_browser import download
from merchant_return_requests_browser import review_decision
from merchant_returns_browser import review as review_cash
from merchant_shortage_browser import change, connect, rejected


def request_replacement(page, sale):
    button(page, "Shop").click()
    receipt = page.locator(f'[data-receipt="{sale}"]')
    receipt.get_by_role("button", name="Request a return", exact=True).click()
    assert page.locator("#sb-request-remedy").input_value() == "refund"
    page.locator("#sb-request-remedy").select_option("replacement")
    selectable = page.locator("#sb-request-sku option").evaluate_all("opts=>opts.map(o=>o.value).filter(Boolean)")
    assert selectable == ["TRAY"]
    page.locator("#sb-request-sku").select_option("TRAY")
    page.locator("#sb-request-quantity").fill("1")
    page.locator("#sb-request-reason").fill("Replace the tray with the cracked handle")
    button(page, "Review return request").click()
    expect(page.locator("#sb-request-preview")).to_contain_text("replacement", ignore_case=True)


def exact_cents(current, prior):
    assert current["reconciliation"] == prior["reconciliation"]
    assert current["reconciliation"]["ok"]


def stock_row(view, sku="TRAY"):
    return next(p for p in view["catalog"] if p["sku"] == sku)


def revision(view):
    return next(p["seq"] for p in reversed(view["entries"]) if p["sku"] == "TRAY")


def check_issue(current, previous, claim):
    exact_cents(current, previous)
    before = stock_row(previous)
    after = stock_row(current)
    assert after["onHand"] == before["onHand"] - 1 and after["sold"] == before["sold"]
    assert after["reserved"] == before["reserved"]
    assert after["replacementIssuedQuantity"] == after["defectiveWrittenOffQuantity"] == 1
    linked = [p for p in current["entries"] if p.get("claimId") == claim]
    assert {r["kind"] for r in linked} == {"exchange write-off", "replacement issued"} and len(linked) == 2
    assert sum(r["deltaOnHand"] for r in linked) == -1
    assert all(r[k] == 0 for r in linked for k in ("paidCents", "heldCents", "fundedCents", "refundedCents"))
    assert current["orders"][0]["totalCents"] == previous["orders"][0]["totalCents"]
    assert current["orders"][0]["exchanges"][0]["claimId"] == claim


def run(standalone, static_site):
    chrome = os.environ.get("CHROMIUM_BIN") or shutil.which("google-chrome") or shutil.which("chromium")
    fixture = Path(__file__).parent / "fixtures/merchant-audit-v2.6-pending.json"
    original = json.loads(fixture.read_text())
    sale = original["orders"][0]["id"]
    old_claim = original["orders"][0]["returnRequests"][0]["id"]
    with tempfile.TemporaryDirectory() as scratch, static_site(standalone) as base, sync_playwright() as pw:
        root = Path(scratch)
        url = base + "delayedbuy-demo.html#sandbox"
        launch = dict(executable_path=chrome, headless=True, args=["--disable-background-networking"])
        ctx = pw.chromium.launch_persistent_context(root/"shop", **launch)
        page = ctx.new_page()
        restore(page, url, fixture)
        assert audit(page) == original
        peer = ctx.new_page()
        connect(peer, base)
        proposed = dict(type="decideExchange", requestId="dispatch", actor="merchant", decision="accept",
                        reason="Defective unit received", claimId=old_claim, expectedSeq=revision(original))
        assert rejected(peer, proposed), "2.6 cash claim became an exchange"
        review_decision(page, old_claim, "reject", "Shopper will request a replacement")
        page.locator("#sb-decision-confirm").click()
        expect(page.locator("#sb-decision-confirm")).to_have_count(0)
        change(peer, dict(type="price", requestId="repriced", sku="TRAY", priceCents=8100))
        before = audit(page)
        assert before["schema"] == original["schema"]
        request_replacement(page, sale)
        button(page, "Back to request").click()
        assert audit(page) == before
        request_replacement(page, sale)
        page.locator("#sb-request-confirm").click()
        expect(page.locator("#sb-request-confirm")).to_have_count(0)
        pending = audit(page)
        claim = pending["journal"]["events"][-1]["requestId"]
        proposed.update(claimId=claim, expectedSeq=revision(pending))
        assert pending["schema"] == "delayedbuy-merchant-audit/v8"
        exact_cents(pending, before)
        assert pending["catalog"] == before["catalog"]
        assert rejected(peer, dict(type="decideReturn", requestId="wrong-remedy", actor="merchant", claimId=claim,
                                   decision="accept", disposition="restock", reason="Cash override"))
        assert rejected(peer, dict(type="return", requestId="duplicate-units", actor="merchant", orderId=sale,
                                   sku="TRAY", quantity=1, expectedReturned=0, disposition="restock", reason="Already claimed"))
        pending_file = download(page, root, "pending-exchange.json")
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(root/"recovered", **launch)
        page = ctx.new_page()
        restore(page, url, pending_file)
        assert audit(page) == pending
        peer = ctx.new_page()
        connect(peer, base)
        review_decision(page, claim, "accept", "Defective tray received at counter")
        expect(page.locator("#sb-decision-disposition")).to_have_count(0)
        for n in (1, -1):
            change(peer, dict(type="stock", requestId="in" if n == 1 else "out", sku="TRAY", delta=n, reason="Shelf movement"))
        page.bring_to_front()
        expect(page.locator("#sb-decision-confirm")).to_have_count(0)
        assert rejected(peer, proposed), "Old preview survived a same-SKU round trip"
        candidate = audit(page)
        review_decision(page, claim, "accept", "Received cracked unit and handed over one tray")
        page.locator("#sb-decision-confirm").click()
        expect(page.locator("#sb-decision-confirm")).to_have_count(0)
        issued = audit(page)
        check_issue(issued, candidate, claim)
        expect(page.locator("#sb-exchange-history")).to_contain_text("TRAY")
        closed_file = download(page, root, "completed-exchange.json")
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(root/"after-dispatch", **launch)
        page = ctx.new_page()
        restore(page, url, closed_file)
        assert audit(page) == issued
        button(page, "Shop").click()
        expect(page.locator(".sb-exchange-history")).to_contain_text("TRAY")
        review_cash(page, sale, "TRAY", 1, "restock", "Replacement returned unopened")
        expect(page.locator("#sb-return-preview")).to_contain_text("45.00")
        page.locator("#sb-return-confirm").click()
        expect(page.locator("#sb-return-confirm")).to_have_count(0)
        refunded = audit(page)
        assert refunded["reconciliation"] == dict(ok=True, fundedCents=9300, heldCents=0, paidCents=0, refundedCents=9300, issues=[])
        assert stock_row(refunded)["onHand"] == 3
        button(page, "Shop").click()
        expect(button(page, "Request a return")).to_have_count(0)
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(root/"last-stock", **launch)
        page = ctx.new_page()
        restore(page, url, pending_file)
        peer = ctx.new_page()
        connect(peer, base)
        held = change(peer, dict(type="checkout", requestId="other-basket", shopper="B", quotedAt=pending["now"],
                                 coolingHours=1, lines=[dict(sku="TRAY", quantity=3, priceCents=8100)]))
        assert rejected(peer, dict(proposed, expectedSeq=revision(held))), "Replacement consumed another shopper's hold"
        paused = change(peer, dict(type="shortage", requestId="missing-tray", sku="TRAY", counted=2,
                                   expectedSeq=revision(held), reason="Two units present for three held"))
        released = change(peer, dict(type="cancel", requestId="b-cancels", orderId="other-basket", actor="B"))
        assert stock_row(released)["reserved"] == 0
        assert rejected(peer, dict(proposed, expectedSeq=revision(released))), "Open shortage allowed dispatch"
        assert released["orders"][0]["returnRequests"][-1]["status"] == "pending"
        cleared = change(peer, dict(type="resolveShortage", requestId="recount", caseId="missing-tray", sku="TRAY",
                                    counted=2, expectedSeq=revision(released), reason="Confirmed two trays"))
        assert stock_row(paused)["available"] == 0
        decided = change(peer, dict(proposed, expectedSeq=revision(cleared)))
        check_issue(decided, cleared, claim)
        assert change(peer, dict(proposed, expectedSeq=revision(cleared))) == decided
        ctx.close()
        print("Exchanges: V7 cash request stayed cash. A V8 replacement used one available tray and wrote off one "
              "defective unit. SGD 45 paid / 48 refunded stayed fixed; the later return refunded only SGD 45. "
              "Pending and dispatched claims recovered exactly; reservations, active shortage and stale stock blocked dispatch.")


if __name__ == "__main__":
    from browser_smoke import ROOT, static_site
    run(ROOT/"docs/index.html", static_site)
