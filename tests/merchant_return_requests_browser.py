"""Exercise shopper-originated return requests against a genuine released 2.5 sale."""
import json
import os
from pathlib import Path
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright

from merchant_browser import audit, button
from merchant_partial_browser import restore
from merchant_recovery_browser import download
from merchant_shortage_browser import change, connect, race, rejected


def open_request(page, order_id, reason):
    button(page, "Shop").click()
    receipt = page.locator(f'[data-receipt="{order_id}"]')
    receipt.get_by_role("button", name="Request a return", exact=True).click()
    select = page.locator("#sb-request-sku")
    eligible = select.locator("option").evaluate_all("opts => opts.map(o => o.value).filter(Boolean)")
    assert eligible == ["TRAY"], eligible
    select.select_option("TRAY")
    page.locator("#sb-request-quantity").fill("1")
    page.locator("#sb-request-reason").fill(reason)
    button(page, "Review return request").click()
    expect(page.locator("#sb-request-preview")).to_contain_text("45.00")


def review_decision(page, claim_id, action, reason, disposition=None):
    button(page, "Operations").click()
    page.locator("#sb-decision-request").select_option(claim_id)
    page.locator("#sb-decision-action").select_option(action)
    if disposition:
        page.locator("#sb-decision-disposition").select_option(disposition)
    page.locator("#sb-decision-reason").fill(reason)
    button(page, "Review decision").click()
    expect(page.locator("#sb-decision-confirm")).to_be_enabled()


def without_movement(current, previous):
    assert current["catalog"] == previous["catalog"]
    assert current["reconciliation"] == previous["reconciliation"]
    assert current["entries"][:len(previous["entries"])] == previous["entries"]
    for row in current["entries"][len(previous["entries"]):]:
        assert all(row[key] == 0 for key in (
            "heldCents", "fundedCents", "paidCents", "refundedCents", "deltaOnHand", "deltaReserved"))


def run(standalone, static_site):
    chrome = os.environ.get("CHROMIUM_BIN") or shutil.which("google-chrome") or shutil.which("chromium")
    fixture = Path(__file__).parent / "fixtures/merchant-audit-v2.5-settled.json"
    original = json.loads(fixture.read_text())
    sale = original["orders"][0]["id"]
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
        change(peer, dict(type="price", requestId="repriced-tray", sku="TRAY", priceCents=8100))
        baseline = audit(page)
        button(page, "Shop").click()
        page.locator("#sb-shopper").select_option("B")
        expect(button(page, "Request a return")).to_have_count(0)
        page.locator("#sb-shopper").select_option("A")
        open_request(page, sale, "Handle cracked")
        button(page, "Back to request").click()
        assert audit(page) == baseline
        open_request(page, sale, "Handle cracked")
        page.locator("#sb-request-confirm").click()
        expect(page.locator(".sb-request-history")).to_contain_text("Handle cracked")
        pending = audit(page)
        assert pending["schema"] == "delayedbuy-merchant-audit/v7"
        without_movement(pending, baseline)
        claim = pending["journal"]["events"][-1]
        assert claim["type"] == "requestReturn" and claim["quantity"] == 1
        claim_id = claim["requestId"]
        duplicate = dict(claim, requestId="new-claim")
        assert rejected(peer, duplicate)
        assert rejected(peer, dict(duplicate, sku="MUG"))
        assert rejected(peer, dict(type="return", requestId="stale-counter", orderId=sale, actor="merchant",
                                   sku="TRAY", quantity=1, expectedReturned=0, disposition="restock", reason="Counter"))
        locked = download(page, root, "pending.json")
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(root/"recovered", **launch)
        page = ctx.new_page()
        restore(page, url, locked)
        assert audit(page) == pending
        review_decision(page, claim_id, "reject", "Item still with shopper")
        button(page, "Back to decision").click()
        assert audit(page) == pending
        review_decision(page, claim_id, "reject", "Item still with shopper")
        page.locator("#sb-decision-confirm").click()
        expect(page.locator("#sb-decision-confirm")).to_have_count(0)
        declined = audit(page)
        without_movement(declined, pending)
        button(page, "Shop").click()
        expect(page.locator(".sb-request-history")).to_contain_text("Item still with shopper")
        open_request(page, sale, "Tray now at the counter")
        page.locator("#sb-request-confirm").click()
        expect(page.locator(".sb-request-history")).to_contain_text("Tray now at the counter")
        next_claim = audit(page)["journal"]["events"][-1]["requestId"]
        review_decision(page, next_claim, "accept", "Received damaged tray", "write-off")
        expect(page.locator("#sb-decision-preview")).to_contain_text("45.00")
        page.locator("#sb-decision-confirm").click()
        expect(page.locator("#sb-decision-confirm")).to_have_count(0)
        accepted = audit(page)
        assert accepted["reconciliation"] == dict(ok=True, fundedCents=9300, heldCents=0, paidCents=0,
                                                  refundedCents=9300, issues=[])
        tray = next(p for p in accepted["catalog"] if p["sku"] == "TRAY")
        assert tray["onHand"] == 3 and tray["writtenOff"] == 1
        refund = accepted["orders"][0]["returns"]
        assert len(refund) == 1 and refund[0]["claimId"] == next_claim and refund[0]["refundCents"] == 4500
        finished = download(page, root, "accepted.json")
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(root/"finished", **launch)
        page = ctx.new_page()
        restore(page, url, finished)
        assert audit(page) == accepted
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(root/"competing", **launch)
        page = ctx.new_page()
        restore(page, url, locked)
        peers = [ctx.new_page(), ctx.new_page()]
        for tab in peers:
            connect(tab, base)
        choice = dict(type="decideReturn", claimId=claim_id, actor="merchant")
        commands = [dict(choice, requestId="received", decision="accept", disposition="restock", reason="Received"),
                    dict(choice, requestId="missing", decision="reject", disposition=None, reason="No arrival")]
        winner, result = race(peers, commands)
        assert len(result["journal"]["events"]) == len(pending["journal"]["events"]) + 1
        approved = winner["decision"] == "accept"
        assert result["reconciliation"]["refundedCents"] == (9300 if approved else 4800)
        assert result["reconciliation"]["paidCents"] == (0 if approved else 4500)
        assert result["reconciliation"]["ok"]
        ctx.close()
        print("Return requests: actual V6 sale; pending and rejected left SGD 45 paid / 48 refunded. "
              "Merchant acceptance after receipt refunded the locked SGD 45 and wrote off one tray. "
              "Pending and closed V7 files restored exactly; a competing decision committed once.")


if __name__ == "__main__":
    from browser_smoke import ROOT, static_site
    run(ROOT/"docs/index.html", static_site)
