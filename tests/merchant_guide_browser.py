"""Follow only the guide from an empty phone-sized shop to balanced books."""
import os
import shutil

from playwright.sync_api import expect, sync_playwright


def run(standalone, static_site):
    chrome = os.environ.get("CHROMIUM_BIN") or shutil.which("google-chrome") or shutil.which("chromium")
    with static_site(standalone) as base, sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=chrome, headless=True)
        page = browser.new_context(viewport={"width": 320, "height": 640}, has_touch=True, is_mobile=True).new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(base + "delayedbuy-demo.html#sandbox")
        guide = page.locator("#sb-guide")
        go = guide.get_by_role("button")
        expect(guide).to_contain_text("Start as Shopper A")

        # Every quantity control is reachable without a sideways scroll at 320px.
        for control in page.locator(".sb-stepper").all():
            box = control.bounding_box()
            assert box["x"] >= 0 and box["x"] + box["width"] <= 320, box
        go.click()
        expect(page.locator("#sb-qty-ARC")).to_be_focused()
        total = page.locator("#sb-basket-total")
        add = page.get_by_role("button", name="Add one Arc table lamp")
        add.click()
        add.click()  # One lamp exists, so the second tap changes nothing.
        expect(total).to_contain_text("1 unit in this basket")
        page.get_by_role("button", name="Add one Desk tray").click()
        page.get_by_role("button", name="Add one Desk tray").click()
        page.get_by_role("button", name="Remove one Desk tray").click()
        expect(total).to_contain_text("225.00")
        page.get_by_role("button", name="Review basket").click()
        page.get_by_role("button", name="Reserve basket").click()

        expect(guide).to_contain_text("is cooling off")
        expect(page.locator("#sb-funds .held-key")).to_contain_text("225.00")
        go.click()
        expect(page.locator("#sb-advance")).to_have_value("24")
        expect(page.locator("#sb-time-desk")).to_be_in_viewport()
        expect(page.locator("#sb-now")).to_contain_text("12 Jan 2026")  # The guide never moves time itself.
        page.get_by_role("button", name="Advance clock").click()

        expect(guide).to_contain_text("can now buy the basket")
        go.click()
        page.get_by_role("button", name="Complete purchase").click()
        expect(page.locator("#sb-funds .paid-key")).to_contain_text("225.00")
        expect(page.locator("#sb-funds .held-key")).to_contain_text("0.00")
        go.click()
        expect(page.locator("#sb-reconcile")).to_contain_text("Balanced")
        expect(page.locator("#sb-reconcile")).to_contain_text("1 receipt,")

        # Fonts ship with the file, so the page looks the same offline.
        page.goto(base + "delayedbuy-demo.html#home")
        page.reload()
        faces = page.evaluate("document.fonts.ready.then(() => [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family.replaceAll('\"', '')))")
        assert {"Baskervville", "DM Sans", "IBM Plex Mono"} <= set(faces), faces
        assert not errors, errors
        browser.close()
    print("Guide: a 320px shop went from empty to balanced books using the guide, with SGD 225 held and then paid.")
