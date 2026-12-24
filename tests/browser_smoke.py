"""Local end-to-end checks. Run `python tests/browser_smoke.py` with Playwright and Chromium."""
import argparse
import hashlib
import io
import json
import re
import os
import platform
import shutil
import sys
import threading
import time
import traceback
from concurrent.futures import ProcessPoolExecutor
from contextlib import contextmanager, nullcontext, redirect_stdout
from datetime import datetime, timezone
from decimal import Decimal
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from importlib import import_module
from importlib.metadata import version
from multiprocessing import get_context
from pathlib import Path
from urllib.parse import unquote, urlsplit
from zoneinfo import ZoneInfo

from playwright.sync_api import expect, sync_playwright
from reservation_browser import (FAIL_FIRST_OPEN, reservation_history_restart, reservation_journey,
                                 reservation_keyboard, reservation_recovery)
from reservation_concurrency import reservation_expiry, reservation_race


ROOT = Path(__file__).resolve().parents[1]
PREFIX = '/qa/preview/delayedbuy/'
OUTPUT = ROOT / 'evidence' / 'browser-tests.json'


class SiteFiles(SimpleHTTPRequestHandler):
    """Only the non-root demo mount exists, so broken absolute asset paths cannot pass."""

    def translate_path(self, path):
        route = unquote(urlsplit(path).path)
        if not route.startswith(PREFIX) or '..' in route.split('/'):
            return str(ROOT / '__unmounted__')
        if route == PREFIX + 'delayedbuy-demo.html' and self.server.standalone_file:
            return str(self.server.standalone_file)
        return str(ROOT / route.removeprefix(PREFIX))

    def log_message(self, *args):
        pass


@contextmanager
def static_site(standalone_file=None):
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(SiteFiles, directory=str(ROOT)))
    server.standalone_file = standalone_file
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f'http://127.0.0.1:{server.server_port}{PREFIX}'
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def build_hashes():
    files = [ROOT / 'index.html', *sorted((ROOT / 'core').rglob('*.mjs')),
             *sorted(p for p in (ROOT / 'ui').rglob('*') if p.is_file()), *sorted((ROOT / 'tests').glob('*.py'))]
    return {str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest() for p in files}


class Run:
    def __init__(self, browser, url):
        self.browser = browser
        self.url = url
        self.cases = []
        self.attempts = []
        self.local_paths = set()

    def case(self, name, fn, width=1280, height=850, mobile=False, javascript=True, legacy_raw=None,
             init_script=None, start_route=None):
        record = {'case': name, 'viewport': [width, height], 'status': 'failed'}
        before = time.monotonic()
        alerts = []
        storage_state = None
        if legacy_raw is not None:
            url = urlsplit(self.url)
            storage_state = {'cookies': [], 'origins': [{'origin': f'{url.scheme}://{url.netloc}',
                             'localStorage': [{'name': KEY, 'value': legacy_raw}]}]}
        context = self.browser.new_context(viewport={'width': width, 'height': height},
                                           is_mobile=mobile, has_touch=mobile, java_script_enabled=javascript,
                                           storage_state=storage_state,
                                           timezone_id='Asia/Singapore', service_workers='block')
        if init_script:
            context.add_init_script(init_script)
        context.set_default_timeout(4500)
        context.expose_binding('recordPaymentAttempt', lambda _, name: alerts.append(f'Unexpected payment API: {name}'))
        # An isolated, inert provider catches unexpected signing/account requests in a wallet-enabled browser.
        context.add_init_script('''(() => {
          window.__paymentAttempts = [];
          const guard = name => () => {
            window.__paymentAttempts.push(name);
            window.recordPaymentAttempt(name);
            return Promise.reject(new Error('Unexpected live payment API: ' + name));
          };
          Object.defineProperty(window, 'ethereum', {value: {request: guard('ethereum.request')}});
          if (window.PaymentRequest) window.PaymentRequest.prototype.show = guard('PaymentRequest.show');
        })()''')

        def permit_local(route):
            request = route.request
            parsed = urlsplit(request.url)
            if parsed.scheme == 'data':
                route.continue_()
                return
            matches = (parsed.scheme == 'file' and parsed.path == urlsplit(self.url).path) if self.url.startswith('file:') else request.url.startswith(self.url)
            allowed = matches and request.method == 'GET' and not parsed.query
            if not allowed:
                self.attempts.append({'method': request.method, 'url': request.url, 'case': name})
                alerts.append(f'Unexpected request {request.method} {request.url}')
                route.abort()
                return
            self.local_paths.add(parsed.path.removeprefix(PREFIX) or 'index.html')
            route.continue_()

        def websocket(ws):
            alerts.append(f'WebSocket attempted: {ws.url}')
            self.attempts.append({'method': 'WebSocket', 'url': ws.url, 'case': name})
            ws.close()

        context.route('**/*', permit_local)
        context.route_web_socket('**/*', websocket)
        def observe(tab):
            tab.on('pageerror', lambda e: alerts.append(f'Uncaught JS: {e}'))
            tab.on('console', lambda m: alerts.append(f'{m.type}: {m.text}') if m.type == 'error' else None)
            tab.on('response', lambda r: alerts.append(f'HTTP {r.status}: {r.url}') if r.status >= 400 else None)
            tab.on('popup', lambda p: alerts.append(f'Unexpected popup {p.url}'))
        context.on('page', observe)
        page = context.new_page()
        try:
            page.goto(self.url + ('#' + start_route if start_route else ''), wait_until='networkidle')
            record['observed'] = fn(page, self.url)
            if javascript:
                assert page.evaluate('window.__paymentAttempts') == [], 'A real payment API was invoked'
            assert not alerts, ' | '.join(alerts)
            record['status'] = 'passed'
        except Exception as exc:
            if self.url.startswith('file:') and 'ERR_BLOCKED_BY_ADMINISTRATOR' in str(exc):
                record.update(status='blocked', reason='Local Chromium administrative URL policy blocks file:// navigation (ERR_BLOCKED_BY_ADMINISTRATOR).')
            else:
                record['failure'] = traceback.format_exc(limit=3)
        finally:
            record['browser_errors'] = list(alerts)
            record['seconds'] = round(time.monotonic() - before, 2)
            context.close()
        self.cases.append(record)
        print(f"{record['status'].upper():6} {name}", flush=True)
        if 'failure' in record:
            print(record['failure'], file=sys.stderr, flush=True)

KEY = 'delayedbuy.sandbox.v1'
ROUTES = ['map', 'report', 'home', 'how', 'checkout', 'customer', 'merchant', 'reservation']
DAY_MS = 86_400_000


def sgt(timestamp):
    return datetime.fromtimestamp(timestamp / 1000, ZoneInfo('Asia/Singapore')).strftime('%d-%m-%Y · %H:%M SGT')


def iso_time(timestamp):
    return datetime.fromtimestamp(timestamp / 1000, timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def checkout_answers(page, price, unlock):
    terms = page.locator('#checkout-form #checkout-terms')
    expected = [
        ('Is one set aside for me?', 'This demo reserves no stock.'),
        ('Can my price change?', f'Your demo price stays {price} until you buy or cancel.'),
        ('When does the hold expire?', f'No automatic expiry. You can buy from {sgt(unlock)} or cancel any time before buying.'),
        ('When do I commit?', 'Creating the hold sets aside demo funds. After the wait, choose Complete purchase, then Confirm purchase to buy.'),
    ]
    submit = page.get_by_role('button', name='Create demo hold')
    terms.evaluate('el => el.scrollIntoView({block: "center", behavior: "instant"})')
    for question, answer in expected:
        row = terms.locator('.summary-line').filter(has=page.get_by_text(question, exact=True))
        expect(row).to_have_text(question + ' ' + answer, use_inner_text=True)
        expect(row).to_be_visible()
        expect(row).to_be_in_viewport(ratio=1)
    assert terms.evaluate('(el) => el.nextElementSibling === el.closest("form").querySelector("[type=submit]")')
    expect(submit).to_have_accessible_description(re.compile('This demo reserves no stock'))
    expect(terms.locator('time')).to_have_attribute('datetime', iso_time(unlock))


def saved_terms(page, opened, price):
    detail = page.locator('#order-detail')
    expect(detail.get_by_role('heading', name=opened['item'], exact=True)).to_be_visible()
    expect(detail.locator('dd.money')).to_have_text(price)
    expect(detail.get_by_text('Earliest purchase · SGT', exact=True)).to_be_visible()
    unlock = opened['at'] + opened['holdMs']
    purchase_time = detail.locator('dl time')
    expect(purchase_time).to_have_text(sgt(unlock).removesuffix(' SGT'))
    expect(purchase_time).to_have_attribute('datetime', iso_time(unlock))
    for term in ('reserves no stock', 'price stays fixed until you buy or cancel', 'No automatic expiry',
                 'choose Complete purchase, then Confirm purchase to buy', 'cancel any time before buying'):
        expect(detail).to_contain_text(term)


def visit(page, base, route):
    page.goto(f'{base}#{route}', wait_until='load')
    expect(page.locator('main .boot')).to_have_count(0)
    expect(page.locator('main h1')).to_be_visible()
    if route in ('merchant', 'checkout', 'customer'):
        selector = {'merchant': '#rail-filter', 'checkout': '#checkout-form', 'customer': '.order-list'}[route]
        expect(page.locator(selector)).to_be_visible()


def option(page, name, value):
    radio = page.locator(f'#checkout-form input[name="{name}"][value="{value}"]')
    radio.locator('xpath=ancestor::label').click()
    expect(radio).to_be_checked()


def reserve(page, base, rail, days=2):
    visit(page, base, 'checkout')
    option(page, 'rail', rail)
    option(page, 'days', str(days))
    page.locator('#checkout-form button[type=submit]').click()
    expect(page.locator('[data-action=cancel]')).to_be_visible()
    expect(page.locator('[data-action=complete]')).to_be_disabled()
    return stored(page)


def act(page, choice):
    page.locator(f'[data-action={choice}]').click()
    dialog = page.locator('#confirm-dialog')
    expect(dialog).to_be_visible()
    confirmation = 'Confirm cancellation' if choice == 'cancel' else 'Confirm purchase'
    dialog.get_by_role('button', name=confirmation, exact=True).click()
    expect(dialog).not_to_be_visible()
    expect(page.locator('#order-detail .status')).to_have_text('Refunded' if choice == 'cancel' else 'Completed')


def clock_unlock(page):
    page.locator('[data-action=unlock]').click()
    expect(page.locator('[data-action=complete]')).to_be_enabled()


READ_ONLY = object()


def saved_raw(page, replacement=READ_ONLY):
    """Read committed state or install an explicit fixture in this isolated browser context."""
    read_only = replacement is READ_ONLY
    return page.evaluate("""([name, readOnly, replacement]) => new Promise((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onupgradeneeded = () => open.transaction.abort();
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result;
            if (!db.objectStoreNames.contains('simulation')) {
                db.close();
                reject(new Error('Missing simulator object store'));
                return;
            }
            const tx = db.transaction('simulation', readOnly ? 'readonly' : 'readwrite');
            const store = tx.objectStore('simulation');
            const req = readOnly ? store.get('state') : store.put(replacement, 'state');
            tx.oncomplete = () => { db.close(); resolve(req.result); };
            tx.onabort = () => { db.close(); reject(tx.error); };
        };
    })""", [KEY, read_only, None if read_only else replacement])


def stored(page):
    return json.loads(saved_raw(page))


def actions(snapshot):
    if 'ledger' in snapshot:
        return snapshot['ledger']['actions']
    return snapshot['actions']


def rail_flow(rail, decision):
    def exercise(page, base):
        initial = reserve(page, base, rail)
        opened = actions(initial)[-1]
        assert opened['type'] == 'hold' and opened['rail'] == rail, opened
        assert opened['source'] == {'card': 'card_demo', 'usdc': 'wallet_demo'}[rail], opened
        assert opened['holdMs'] == 2 * 86400000, opened
        if decision == 'complete':
            page.locator('[data-action=advance]').click()
            expect(page.locator('[data-action=complete]')).to_be_disabled()
            clock_unlock(page)
            assert actions(stored(page)) == actions(initial), 'Advancing time moved funds'
        act(page, decision)
        final_actions = actions(stored(page))
        assert len(final_actions) == len(actions(initial)) + 1
        closed = final_actions[-1]
        assert (closed['type'], closed['orderId']) == (decision, opened['orderId'])
        timeline = page.locator('.timeline')
        expect(timeline).to_be_visible()
        terminal_text = timeline.inner_text().lower()
        assert ('principal returned' if decision == 'cancel' else 'purchase completed') in terminal_text, terminal_text
        page.reload(wait_until='load')
        expect(page.locator('.timeline')).to_be_visible()
        assert actions(stored(page)) == final_actions, 'Refresh changed the event history'
        return {'rail': rail, 'source': opened['source'], 'amount_minor_units': opened['amount'],
                'hold_days': 2, 'closed_by': closed['type'], 'persisted_actions': len(final_actions)}
    return exercise


def viewport_check(page, base, screenshots=None):
    measurements = {}
    for route in ROUTES:
        visit(page, base, route)
        badge = page.locator('.sim-badge')
        expect(badge).to_be_visible()
        expect(badge).to_contain_text('Simulation')
        if route == 'checkout':
            forbidden = page.locator('input:not([type=radio]):not([type=checkbox]):not([type=hidden]), textarea, iframe, [contenteditable=true]')
            expect(forbidden).to_have_count(0)
            if page.viewport_size['width'] == 320:
                checkout_answers(page, 'S$180.00', stored(page)['now'] + 2 * DAY_MS)
        if route == 'home':
            expect(page.locator('.product-shot').first).to_be_visible()
            page.wait_for_function('document.querySelector(".product-shot").naturalWidth > 0')
            if screenshots and page.viewport_size['width'] in (390, 1280):
                viewport = 'mobile' if page.viewport_size['width'] == 390 else 'desktop'
                page.screenshot(path=str(screenshots / f'delayedbuy-{viewport}.png'), full_page=True)
        sizes = page.evaluate('''() => ({viewport: window.innerWidth,
          content: document.documentElement.scrollWidth, body: document.body.scrollWidth,
          client: document.documentElement.clientWidth})''')
        expected_width = page.viewport_size['width']
        assert sizes['content'] <= expected_width + 1 and sizes['viewport'] <= expected_width + 1, sizes
        assert sizes['client'] == expected_width, sizes
        measurements[route] = sizes
    return measurements


def landing_to_hold(page, base):
    visit(page, base, 'home')
    wait = page.get_by_label('Waiting period', exact=True)
    wait.select_option('7')
    setup = page.get_by_role('link', name='Set up my hold')
    expect(setup).to_be_in_viewport()
    setup.focus()
    page.keyboard.press('Enter')
    expect(page.locator('input[name=days][value="7"]')).to_be_checked()
    before = len(actions(stored(page)))
    submit = page.get_by_role('button', name='Create demo hold')
    submit.focus()
    page.keyboard.press('Enter')
    detail = page.locator('#order-detail')
    expect(detail).to_be_focused()
    expect(detail.locator('.status')).to_be_in_viewport()
    expect(detail).to_contain_text('7 days left')
    cancel = detail.get_by_role('button', name='Cancel hold')
    cancel.focus()
    page.keyboard.press('Enter')
    dialog = page.get_by_role('dialog', name='Cancel this hold?')
    expect(dialog).to_have_accessible_description(re.compile(r'S\$180\.00.*demo card'))
    expect(dialog.get_by_role('button', name='Go back')).to_be_focused()
    page.keyboard.press('Escape')
    expect(cancel).to_be_focused()
    assert len(actions(stored(page))) == before + 1
    page.go_back()
    expect(page.locator('input[name=days][value="7"]')).to_be_checked()
    page.go_back()
    expect(wait).to_have_value('7')
    assert len(actions(stored(page))) == before + 1
    return {'wait_days': 7, 'new_holds': 1, 'dismissed_without_refund': True}


def rehearsal_map(page, base):
    page.emulate_media(reduced_motion='reduce')
    expect(page.get_by_role('heading', name='One-unit policy')).to_be_visible()
    before = page.locator('.map-svg').inner_html()
    page.get_by_role('button', name='Rotate right').press('Enter')
    assert before != page.locator('.map-svg').inner_html()
    page.get_by_role('button', name='Reset view').click()
    assert before == page.locator('.map-svg').inner_html()
    page.get_by_role('button', name='Reservation store').press('Space')
    expect(page.locator('.map-note h2')).to_have_text('Reservation store')
    page.locator('.map-data summary').click()
    module = json.loads(page.locator('.map-data pre').inner_text())['data']['module']
    assert [node['id'] for node in module['dependencies']] == ['policy']
    assert page.locator('.map-note a').last.get_attribute('href') == '#map/store'
    visit(page, base, 'report')
    assert page.evaluate('indexedDB.databases().then(x => x.length)') == 0
    return module


def narrow_map_labels(page, base):
    plot = page.locator('.map-svg')
    labels = plot.locator('text')
    expect(labels).to_have_count(7)
    for _ in range(16):
        boxes = labels.evaluate_all("""elements => elements.map(el => {
            const {x, y, width, height} = el.getBBox();
            return {x, y, width, height, size: parseFloat(getComputedStyle(el).fontSize)};
        })""")
        bounds = plot.bounding_box()
        for index, box in enumerate(boxes):
            assert box['size'] >= 14
            assert 0 <= box['x'] <= bounds['width'] - box['width']
            assert 0 <= box['y'] <= bounds['height'] - box['height']
            for other in boxes[index+1:]:
                dx = min(box['x'] + box['width'], other['x'] + other['width']) - max(box['x'], other['x'])
                dy = min(box['y'] + box['height'], other['y'] + other['height']) - max(box['y'], other['y'])
                assert dx <= 1 or dy <= 1, 'Module labels overlap'
        page.get_by_role('button', name='Rotate right').press('Enter')
    page.get_by_role('button', name='Reset view').tap()
    plot.locator('text[data-module="ledger"]').tap()
    expect(page.locator('.map-note h2')).to_have_text('Demo ledger')
    return {'orientations': 16, 'visible_labels': 7, 'touch_selected': 'ledger'}


def map_swipe_and_first_tap(page, base):
    plot = page.locator('.map-svg')
    plot.scroll_into_view_if_needed()
    box = plot.bounding_box()
    x, y = box['x'] + box['width'] * .32, box['y'] + box['height'] * .65
    cdp = page.context.new_cdp_session(page)

    def touch(kind, at_x=0, at_y=0):
        points = [] if kind == 'touchEnd' else [{'x': at_x, 'y': at_y}]
        cdp.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': points})

    def swipe(dx, dy):
        touch('touchStart', x, y)
        for step in range(1, 6):
            time.sleep(.018)
            touch('touchMove', x + dx * step / 5, y + dy * step / 5)
        touch('touchEnd')

    page.evaluate("""() => {
        window.resetTaps = 0;
        document.querySelector('[data-reset]').addEventListener('click', () => { window.resetTaps++; });
    }""")
    initial = plot.inner_html()
    button = page.get_by_role('button', name='Reset view').bounding_box()
    swipe(80, 2)
    assert plot.inner_html() != initial
    time.sleep(.05)
    touch('touchStart', button['x'] + button['width']/2, button['y'] + button['height']/2)
    time.sleep(.065)
    touch('touchEnd')
    page.wait_for_function('() => window.resetTaps === 1')
    assert plot.inner_html() == initial
    expect(page.locator('.map-note h2')).to_have_text('Reservation store')
    scroll_y = page.evaluate('scrollY')
    swipe(1, -125)
    page.wait_for_function('start => scrollY > start + 30', arg=scroll_y)
    cdp.detach()
    return {'first_tap_reset': True, 'vertical_scroll': True}


def map_during_checkout_update(page, base):
    visit(page, base, 'customer')
    before = stored(page)['now']
    visit(page, base, 'map/policy')
    page.get_by_role('button', name='Scenario report').click()
    page.get_by_role('button', name='Rotate right').click()
    drawing = page.locator('.map-svg').inner_html()
    page.locator('.map-data summary').click()

    # The app subscribed first. Wait for its queued store transaction to finish
    # after the other tab broadcasts, then inspect the graph before navigating.
    page.evaluate("""key => {
        const observer = new BroadcastChannel(key);
        observer.onmessage = () => {
            observer.close();
            navigator.locks.request(key, () => { window.clockRefreshObserved = true; });
        };
    }""", KEY)
    merchant = page.context.new_page()
    visit(merchant, base, 'merchant')
    merchant.locator('[data-action=advance]').click()
    expect(merchant.locator('#feedback')).to_contain_text('Demo clock advanced')
    page.wait_for_function('() => window.clockRefreshObserved === true')
    expect(page.locator('.map-note h2')).to_have_text('Scenario report')
    assert page.locator('.map-svg').inner_html() == drawing
    expect(page.locator('.map-data pre')).to_be_visible()
    visit(page, base, 'checkout')
    checkout_answers(page, 'S$180.00', before + 3 * DAY_MS)
    return {'selected_module': 'report', 'orientation_preserved': True, 'checkout_clock_updated': True}


def report_shortcut(page, base):
    visit(page, base, 'report')
    button = page.get_by_role('button', name='Explore the scenarios')
    button.focus()
    page.keyboard.press('Enter')
    expect(page.get_by_role('combobox', name='Basket', exact=True)).to_be_focused()
    expect(page.locator('.r-comparison')).to_contain_text('−S$0.0950')
    page.get_by_role('combobox', name='Basket', exact=True).select_option('25')
    expect(page.locator('.r-comparison')).to_contain_text('S$100 equivalent basket')
    page.get_by_text('Read the assumptions and limits', exact=True).click()
    with page.expect_download() as saved:
        page.get_by_role('link', name='Download the 64 card-funded cases (CSV)').click()
    assert saved.value.suggested_filename == 'sensitivity.csv'
    assert Path(saved.value.path()).read_text() == (ROOT / 'economics/sensitivity.csv').read_text()
    return {'keyboard_shortcut': True, 'fixed_wallet_example': True, 'offline_csv_matched': True}


def mobile_navigation(page, base):
    visit(page, base, 'home')
    menu = page.get_by_role('button', name='Open menu')
    expect(menu).to_be_visible()
    menu.focus()
    page.keyboard.press('Enter')
    page.keyboard.press('Tab')
    expect(page.locator('#primary-nav a').first).to_be_focused()
    page.keyboard.press('Escape')
    expect(menu).to_be_focused()
    page.keyboard.press('Enter')
    toggler = page.locator('button[aria-controls="primary-nav"]')
    expect(toggler).to_have_attribute('aria-expanded', 'true')
    page.locator('#primary-nav').get_by_role('link', name='Merchant view').click()
    expect(page.locator('#rail-filter')).to_be_visible()
    expect(toggler).to_have_attribute('aria-expanded', 'false')
    return {'opened_menu': True, 'navigated_to': 'merchant', 'auto_closed': True}


def keyboard_flow(page, base):
    visit(page, base, 'checkout')
    page.locator('#main').evaluate('(el) => el.blur()')
    # Reliable first Tab from a fresh document, independent of prior SPA focus.
    page.reload(wait_until='load')
    expect(page.locator('#checkout-form')).to_be_visible()
    page.keyboard.press('Tab')
    focus = page.evaluate('document.activeElement.outerHTML')
    assert 'Skip to content' in focus, f'First Tab: {focus}'
    page.keyboard.press('Enter')
    expect(page.locator('#main')).to_be_focused()
    expect(page.locator('#checkout-form')).to_be_visible()
    now = stored(page)['now']
    checkout_answers(page, 'S$180.00', now + 2 * DAY_MS)
    card = page.get_by_role('radio', name='SGD card')
    for _ in range(25):
        page.keyboard.press('Tab')
        if card.evaluate('(el) => document.activeElement === el'):
            break
    expect(card).to_be_focused()
    page.keyboard.press('ArrowRight')
    expect(page.get_by_role('radio', name='USDC wallet')).to_be_checked()
    checkout_answers(page, '135.00 USDC', now + 2 * DAY_MS)
    page.keyboard.press('Tab')
    expect(page.get_by_role('radio', name='2 days')).to_be_focused()
    page.keyboard.press('ArrowRight')
    expect(page.get_by_role('radio', name='7 days')).to_be_checked()
    checkout_answers(page, '135.00 USDC', now + 7 * DAY_MS)
    page.keyboard.press('Tab')
    submit = page.get_by_role('button', name='Create demo hold')
    expect(submit).to_be_focused()
    page.keyboard.press('Enter')
    cancel = page.locator('[data-action=cancel]')
    expect(cancel).to_be_visible()
    opened = actions(stored(page))[-1]
    assert (opened['item'], opened['rail'], opened['amount']) == ('Arc table lamp', 'usdc', 135_000_000)
    assert (opened['at'], opened['holdMs']) == (now, 7 * DAY_MS)
    saved_terms(page, opened, '135.00 USDC')
    cancel.focus()
    page.keyboard.press('Enter')
    dialog = page.locator('#confirm-dialog')
    expect(dialog).to_be_visible()
    assert dialog.evaluate('(el) => el.contains(document.activeElement)')
    before = actions(stored(page))
    page.keyboard.press('Escape')
    expect(dialog).not_to_be_visible()
    assert actions(stored(page)) == before, 'Escape confirmed a payment decision'
    expect(cancel).to_be_focused()
    return {'first_tab': 'Skip to content', 'submit': 'Enter', 'dismiss_dialog': 'Escape', 'focus_restored': True,
            'four_answers_before_submit': True, 'saved_price': '135.00 USDC', 'buy_from_sgt': sgt(now + 7 * DAY_MS)}


def v11_snapshot():
    # Original v1.1 demoLedger seed (10f2354), including its stable request IDs and storage envelope.
    now = 1_700_000_000_000
    history = [
        dict(type='hold', requestId='req_daypack_hold', orderId='ord_daypack', item='Canvas daypack',
             rail='card', amount=8_500, source='card_demo', at=now - 4 * DAY_MS, holdMs=2 * DAY_MS),
        dict(type='hold', requestId='req_studio_hold', orderId='ord_studio', item='Studio headphones',
             rail='usdc', amount=120_000_000, source='wallet_demo', at=now - 3 * DAY_MS, holdMs=2 * DAY_MS),
        dict(type='complete', requestId='req_daypack_complete', orderId='ord_daypack', at=now - DAY_MS),
        dict(type='hold', requestId='req_arc_hold', orderId='ord_arc', item='Arc table lamp',
             rail='card', amount=18_000, source='card_demo', at=now - DAY_MS, holdMs=3 * DAY_MS),
    ]
    return dict(version=1, now=now, ledger=dict(version=1, actions=history))


def saved_v11_decisions(page, base):
    snapshot = v11_snapshot()
    history = actions(snapshot)
    unlock = history[3]['at'] + history[3]['holdMs']
    visit(page, base, 'customer/ord_arc')
    original_raw = page.evaluate('key => localStorage.getItem(key)', KEY)
    assert saved_raw(page) == original_raw and stored(page) == snapshot
    # Place only the test clock one millisecond before unlock, after checking the genuine v1.1 import.
    before_unlock = dict(snapshot, now=unlock - 1)
    saved_raw(page, replacement=json.dumps(before_unlock))
    page.reload(wait_until='load')
    expect(page.locator('[data-action=complete]')).to_be_disabled()
    expect(page.locator('[data-action=cancel]')).to_be_enabled()
    assert stored(page) == before_unlock
    clock_unlock(page)
    assert stored(page)['now'] == unlock
    assert actions(stored(page)) == history
    page.locator('[data-action=advance]').click()
    expect(page.locator('.clock-label')).to_contain_text(sgt(unlock + DAY_MS))
    page.reload(wait_until='load')
    assert actions(stored(page)) == history, 'Clock advance or reload moved principal'
    for opened, price in [(history[3], 'S$180.00'), (history[1], '120.00 USDC')]:
        visit(page, base, 'customer/' + opened['orderId'])
        detail = page.locator('#order-detail')
        expect(detail.locator('.status')).to_have_text('Ready to decide')
        saved_terms(page, opened, price)
        purchase = detail.get_by_role('button', name='Complete purchase')
        purchase.focus()
        before = actions(stored(page))
        page.keyboard.press('Enter')
        dialog = page.get_by_role('dialog', name='Complete this purchase?')
        expect(dialog).to_have_accessible_description(re.compile(re.escape(price) + '.*' + re.escape(opened['item'])))
        expect(dialog.get_by_role('button', name='Go back')).to_be_focused()
        assert actions(stored(page)) == before
        page.keyboard.press('Enter')
        expect(dialog).not_to_be_visible()
        expect(purchase).to_be_focused()
        expect(detail.get_by_role('button', name='Cancel hold')).to_be_enabled()
        assert actions(stored(page)) == before
        act(page, 'cancel')
        final = actions(stored(page))
        assert final[:-1] == before
        assert (final[-1]['type'], final[-1]['orderId']) == ('cancel', opened['orderId'])
    page.reload(wait_until='load')
    expect(page.locator('#order-detail .status')).to_have_text('Refunded')
    assert actions(stored(page)) == final
    return {'v1_1_openings': [history[3]['requestId'], history[1]['requestId']],
            'one_ms_before': 'waiting', 'at_unlock': 'open', 'after_advance_and_reload': 'open',
            'purchase_dialog_dismissed_without_movement': True, 'canceled_after_unlock': ['card', 'usdc']}


BROKEN_SAVE = '{unreadable-demo-state'


def corrupted_store(page, base, legacy=False, damaged=BROKEN_SAVE):
    if not legacy:
        visit(page, base, 'customer')
        saved_raw(page, replacement=damaged)
    else:
        page.goto(base + '#customer')
    def damaged_bytes():
        if legacy:
            return page.evaluate('key => localStorage.getItem(key)', KEY)
        return saved_raw(page)

    page.reload(wait_until='load')
    panel = page.locator('.error-panel')
    expect(panel).to_be_visible()
    assert damaged_bytes() == damaged, 'Unreadable history overwritten'
    expect(page.locator('[data-action=complete], [data-action=cancel]')).to_have_count(0)
    title = panel.locator('h1').inner_text()
    panel.locator('[data-action=reset]').click()
    page.locator('[data-dismiss]').click()
    assert damaged_bytes() == damaged
    panel.locator('[data-action=reset]').click()
    page.locator('[data-confirm]').click()
    expect(page.locator('.order-list .order-btn')).to_have_count(3)
    assert len(actions(stored(page))) == 4
    page.reload(wait_until='load')
    expect(page.locator('.order-list .order-btn')).to_have_count(3)
    return {'corrupt_data_preserved_until_confirmation': True, 'payments_unavailable_while_corrupt': True,
            'confirmed_reset_recovers_sample_orders': 3, 'message': title}


def legacy_session_fallback(page, base):
    # Without IndexedDB, a v1.1 snapshot remains usable in a tab-local session.
    snapshot = v11_snapshot()
    visit(page, base, 'customer/ord_studio')
    saved_terms(page, actions(snapshot)[1], '120.00 USDC')
    act(page, 'cancel')
    page.reload(wait_until='load')
    expect(page.locator('#order-detail .status')).to_have_text('Refunded')
    own = json.loads(page.evaluate('key => sessionStorage.getItem(key)', KEY))
    assert actions(own)[:-1] == actions(snapshot)
    assert (actions(own)[-1]['type'], actions(own)[-1]['orderId']) == ('cancel', 'ord_studio')
    assert json.loads(page.evaluate('key => localStorage.getItem(key)', KEY)) == snapshot
    other = page.context.new_page()
    visit(other, base, 'customer/ord_studio')
    expect(other.locator('#order-detail .status')).to_have_text('Ready to decide')
    return {'legacy_hold_refunded': True, 'survived_reload': True, 'independent_second_tab': True}


def report_interaction(page, base):
    visit(page, base, 'home')
    page.get_by_role('link', name='Explore the illustrated report').click()
    expect(page.locator('.r-cover h1')).to_contain_text('pause.')
    expect(page.locator('[data-net]')).to_have_text('−S$1.1700')
    page.get_by_role('combobox', name='Annual rate', exact=True).focus()
    page.get_by_role('combobox', name='Annual rate', exact=True).select_option('0')
    expect(page.locator('.r-gross b')).to_have_text('S$0.0000')
    expect(page.get_by_role('combobox', name='Annual rate', exact=True)).to_be_focused()
    page.get_by_role('combobox', name='Basket', exact=True).select_option('1000')
    page.get_by_role('combobox', name='Invested time', exact=True).select_option('30')
    page.get_by_role('combobox', name='Annual rate', exact=True).select_option('8')
    expect(page.locator('.r-gross b')).to_have_text('S$6.5753')
    expect(page.locator('.r-share b')).to_have_text('S$5.26')
    expect(page.locator('.r-active')).to_contain_text('30d')
    return {'default': '−S$1.1700', 'zero_rate': True, 'upper_case': 'S$6.5753'}


def stale_confirmation(page, base):
    snapshot = reserve(page, base, 'card')
    page.locator('[data-action=cancel]').click()
    expect(page.locator('dialog')).to_be_visible()
    page.go_back()
    expect(page.locator('#checkout-form')).to_be_visible()
    expect(page.locator('dialog')).not_to_be_visible()
    assert actions(stored(page)) == actions(snapshot)
    return {'back_closed_dialog': True, 'ledger_unchanged': True}


def reset_focus(page, base):
    visit(page, base, 'merchant')
    page.locator('[data-action=reset]').focus()
    page.keyboard.press('Enter')
    page.locator('[data-confirm]').click()
    expect(page.locator('#main')).to_be_focused()
    expect(page.locator('#rail-filter')).to_be_visible()
    return {'workspace_focus_restored': True}


def queued_checkout_navigation(page, base):
    visit(page, base, 'checkout')
    old_count = len(actions(stored(page)))
    page.evaluate("() => { window.testLockHeld = false; navigator.locks.request('delayedbuy.sandbox.v1', () => new Promise(r => { window.testRelease = r; window.testLockHeld = true; })); }")
    page.wait_for_function('window.testLockHeld === true')
    page.locator('#checkout-form button[type=submit]').click()
    page.locator('.foot-nav a[href="#merchant"]').click()
    expect(page.locator('#rail-filter')).to_be_visible()
    page.evaluate('() => window.testRelease()')
    expect(page.locator('#rail-filter')).to_be_visible()
    assert page.url.endswith('#merchant')
    expect(page.locator('[data-totals="card"] .big')).to_have_text('S$360.00')
    assert len(actions(stored(page))) == old_count + 1
    return {'exactly_one_new_hold': True, 'newer_route_preserved': True}


def hold_queue(page):
    page.evaluate("""key => new Promise(acquired => {
        navigator.locks.request(key, () => new Promise(resolve => {
            window.releaseQueue = resolve;
            acquired();
        }));
    })""", KEY)


def wait_for_pending(page, count):
    # Poll from the test process; the page's CSP also applies under the fixed clock.
    deadline = time.monotonic() + 4
    while time.monotonic() < deadline:
        pending = page.evaluate("""async key =>
            (await navigator.locks.query()).pending.filter(lock => lock.name === key).length""", KEY)
        if pending == count:
            return
        time.sleep(0.01)
    raise AssertionError(f'Expected {count} queued demo locks, found {pending}')


def clock_change_during_checkout(page, base):
    visit(page, base, 'checkout')
    option(page, 'days', '1')
    before = stored(page)
    unlock = before['now'] + DAY_MS
    checkout_answers(page, 'S$180.00', unlock)
    merchant = page.context.new_page()
    visit(merchant, base, 'merchant')
    hold_queue(merchant)
    merchant.locator('[data-action=advance]').click()
    wait_for_pending(page, 1)
    submit = page.get_by_role('button', name='Create demo hold')
    submit.click()
    wait_for_pending(page, 2)
    merchant.evaluate('() => window.releaseQueue()')
    expect(page.locator('#feedback')).to_contain_text('Review the new purchase time')
    checkout_answers(page, 'S$180.00', unlock + DAY_MS)
    assert actions(stored(page)) == actions(before)
    submit.click()
    expect(page.locator('#order-detail .status')).to_have_text('Waiting')
    final = actions(stored(page))
    assert final[:-1] == actions(before)
    opened = final[-1]
    assert (opened['type'], opened['at'], opened['holdMs']) == ('hold', before['now'] + DAY_MS, DAY_MS)
    saved_terms(page, opened, 'S$180.00')
    return {'earlier_preview_funded': False, 'new_preview_funded_once': True}


def reset_during_confirmation(page, base):
    visit(page, base, 'customer/ord_arc')
    before = stored(page)
    merchant = page.context.new_page()
    visit(merchant, base, 'merchant')

    # Model a reset in the same clock tick. The replacement has the same date and order URL.
    merchant.clock.set_fixed_time(datetime.fromtimestamp(before['now'] / 1000, timezone.utc))
    page.locator('[data-action=cancel]').click()
    # A renderer can retain its pre-reset localStorage snapshot while another tab holds the lock.
    page.evaluate("""([key, snapshot]) => {
        const read = Storage.prototype.getItem;
        Storage.prototype.getItem = function(name) {
            if (this === localStorage && name === key) return snapshot;
            return read.call(this, name);
        };
    }""", [KEY, json.dumps(before)])
    merchant.locator('[data-action=reset]').click()

    # Queue the reset ahead of the already-reviewed decision using the real cross-tab lock.
    hold_queue(merchant)

    merchant.locator('[data-confirm]').click()
    wait_for_pending(page, 1)
    page.locator('[data-confirm]').click()
    wait_for_pending(page, 2)
    merchant.evaluate('() => window.releaseQueue()')

    expect(page.locator('#feedback')).to_contain_text('Review the current order')
    expect(page.locator('#order-detail .status')).to_have_text('Waiting')
    after = stored(page)
    def opening(snapshot):
        return next(a for a in actions(snapshot) if a['type'] == 'hold' and a['orderId'] == 'ord_arc')

    original, replacement = opening(before), opening(after)
    assert original['at'] == replacement['at']
    assert original['requestId'] != replacement['requestId']
    assert len(actions(after)) == len(actions(before))
    act(page, 'cancel')
    final = actions(stored(page))
    assert final[:-1] == actions(after)
    assert (final[-1]['type'], final[-1]['orderId']) == ('cancel', 'ord_arc')
    return {'replacement_stayed_open': True, 'new_confirmation_closed_it_once': True}


MERCHANT_JOURNEYS = ['merchant', 'merchant_recovery', 'merchant_returns', 'merchant_stocktake', 'merchant_shortage',
                     'merchant_partial', 'merchant_return_requests', 'merchant_exchange', 'merchant_receiving',
                     'merchant_receipt_correction', 'merchant_repricing', 'merchant_guide']


def merchant_journey(name, standalone_path):
    """Run one journey in its own process and hand back its output, so parallel logs stay readable."""
    output, failure = io.StringIO(), None
    with redirect_stdout(output):
        try:
            import_module(name + '_browser').run(standalone_path, static_site)
        except Exception:
            failure = traceback.format_exc(limit=6)
    return name, output.getvalue(), failure


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--standalone', type=Path, help='Also exercise the downloaded single HTML file.')
    parser.add_argument('--screenshots', type=Path, help='Optionally save mobile and desktop home screenshots in this directory.')
    parser.add_argument('--jobs', type=int, default=2, help='Merchant journeys to run at the same time (default 2).')
    args = parser.parse_args()
    if args.screenshots:
        args.screenshots.mkdir(exist_ok=True, parents=True)
    executable = os.environ.get('CHROMIUM_BIN') or shutil.which('chromium') or shutil.which('google-chrome')
    if not executable:
        raise SystemExit('Install Chromium or set CHROMIUM_BIN to its local executable.')
    standalone_path = args.standalone.resolve(strict=True) if args.standalone else None
    # The merchant journeys each own a browser profile and server, so they can share the wait with the cases below.
    workers = ProcessPoolExecutor(args.jobs, mp_context=get_context('spawn')) if standalone_path else nullcontext()
    with workers, static_site(standalone_path) as base, sync_playwright() as playwright:
        pending = [workers.submit(merchant_journey, name, standalone_path) for name in MERCHANT_JOURNEYS] if standalone_path else []
        browser = playwright.chromium.launch(executable_path=executable, headless=True,
                args=['--disable-background-networking', '--disable-component-update'])
        run = Run(browser, base)
        for rail in ('card', 'usdc'):
            for decision in ('cancel', 'complete'):
                run.case(f'{rail} reserve, {decision}, refresh', rail_flow(rail, decision))
        run.case('Merchant totals and event filters reconcile across rails', merchant_reconciliation)
        run.case('Paired merchant rehearsal', merchant_rehearsal)
        run.case('Capacity comparison, audit and export stay offline', capacity_journey, start_route='capacity')
        run.case('Capacity charts agree with the audit, and a CSV file replaces the trace', capacity_charts, start_route='capacity')
        run.case('Keyboard navigation through checkout and confirmation', keyboard_flow)
        legacy_raw = json.dumps(v11_snapshot(), separators=(',', ':'))
        run.case('Saved v1.1 holds stay open across unlock and allow cancellation on both rails', saved_v11_decisions,
                 legacy_raw=legacy_raw)
        run.case('Unreadable saved data is preserved with safe recovery options', corrupted_store)
        run.case('A damaged null record requires explicit reset', partial(corrupted_store, damaged=None))
        run.case('Unreadable v1.1 data survives first open until explicit reset', partial(corrupted_store, legacy=True),
                 legacy_raw=BROKEN_SAVE)
        run.case('A saved v1.1 hold works per tab when IndexedDB is unavailable', legacy_session_fallback,
                 legacy_raw=legacy_raw,
                 init_script="Object.defineProperty(window, 'indexedDB', {value: undefined})")
        for w, h in [(320, 740), (390, 844), (768, 1024), (1280, 850)]:
            run.case(f'Route fit, labels and checkout fields at {w}px', partial(viewport_check, screenshots=args.screenshots), w, h, w < 600)
        run.case('Mobile hold setup, confirmation and Back', landing_to_hold, 390, 844, True)
        run.case('Offline rehearsal map and independent report', rehearsal_map, start_route='map/policy')
        run.case('Graph labels stay readable through all rotations at 320px', narrow_map_labels,
                 320, 740, True, start_route='map')
        run.case('First control tap follows a fast horizontal orbit while vertical swipes scroll the page',
                 map_swipe_and_first_tap, 360, 800, True, start_route='map/store')
        run.case('Static rehearsal paths remain readable if the app fails to start', map_without_app_startup, start_route='map')
        run.case('Rehearsal map preserves selection and orientation when another tab updates checkout', map_during_checkout_update)
        run.case('Keyboard scenario shortcut and offline CSV', report_shortcut)
        run.case('Mobile menu opens, navigates and closes', mobile_navigation, 390, 844, True)
        run.case('Scenario report thresholds and accessible controls', report_interaction)
        run.case('Back closes an obsolete confirmation', stale_confirmation)
        run.case('Reset preserves meaningful keyboard focus', reset_focus)
        run.case('Queued checkout respects newer navigation', queued_checkout_navigation)
        run.case('Queued checkout requires review if another tab changes the clock', clock_change_during_checkout)
        run.case('Another tab resets a hold before its queued confirmation', reset_during_confirmation)
        run.case('Reservation lifecycle preserves an existing funded ledger', partial(reservation_journey, funded_raw=saved_raw))
        run.case('Reservation expires exactly 24 hours after acceptance', reservation_expiry, start_route='reservation')
        run.case('Two merchant tabs can reserve the last unit only once', reservation_race, start_route='reservation')
        run.case('Keyboard reservation request and cancellation at 320px', reservation_keyboard,
                 320, 740, True, start_route='reservation')
        run.case('Reservation retries a failed open and preserves a damaged record', reservation_recovery,
                 init_script=FAIL_FIRST_OPEN, start_route='reservation')
        run.case('Full reservation history restarts only with confirmation and preserves funded checkout',
                 partial(reservation_history_restart, funded_raw=saved_raw))
        run.case('Archived reservation history survives a session-only restart',
                 partial(reservation_history_restart, session=True),
                 init_script="Object.defineProperty(window, 'indexedDB', {value: undefined})", start_route='reservation')
        passed = sum(c['status'] == 'passed' for c in run.cases)
        report = {'executed_at_utc': datetime.now(timezone.utc).isoformat(),
                  'suite': 'Playwright local Chromium browser smoke checks', 'served_at': PREFIX,
                  'chromium': browser.version, 'playwright': version('playwright'),
                  'python': platform.python_version(), 'passed': passed, 'total': len(run.cases),
                  'snapshot_sha256': build_hashes(), 'unexpected_request_attempts': run.attempts,
                  'local_paths_requested': sorted(run.local_paths), 'cases': run.cases}
        if standalone_path:
            file_mode = Run(browser, standalone_path.as_uri())
            file_mode.case('Standalone HTML opened directly as file://', standalone_check)
            file_mode.case('Standalone file reservation lifecycle', reservation_journey, start_route='reservation')
            file_mode.case('Static rehearsal map from disk without JavaScript', no_script_explanation,
                           javascript=False, start_route='map')
            loopback = Run(browser, base + 'delayedbuy-demo.html')
            loopback.case('Identical standalone HTML served alone on loopback', standalone_check)
            loopback.case('Standalone hold with browser storage unavailable', standalone_without_storage)
            loopback.case('Standalone explanation without JavaScript', no_script_explanation, javascript=False)
            loopback.case('Standalone scenario shortcut and offline CSV', report_shortcut)
            loopback.case('Standalone reservation lifecycle with no funded ledger', reservation_journey, start_route='reservation')
            loopback.case('Portable rehearsal map and independent report', rehearsal_map, start_route='map/policy')
            loopback.case('Portable capacity lab', capacity_journey, start_route='capacity')
            report['standalone'] = {
                'capacity_lab': loopback.cases[-1],
                'file': standalone_path.name, 'sha256': hashlib.sha256(standalone_path.read_bytes()).hexdigest(),
                'unexpected_request_attempts': file_mode.attempts + loopback.attempts,
                'direct_file': file_mode.cases[0], 'loopback': loopback.cases[0],
                'without_storage': loopback.cases[1], 'without_javascript': loopback.cases[2],
                'scenario_download': loopback.cases[3], 'direct_file_reservation': file_mode.cases[1],
                'reservation': loopback.cases[4], 'map': loopback.cases[5], 'file_static_map': file_mode.cases[2]}
        browser.close()
        journeys = [job.result() for job in pending]
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(json.dumps(report, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    print(f'{passed}/{len(run.cases)} passed. Receipt: {OUTPUT}')
    failed = False
    for name, output, failure in journeys:
        print(output, end='', flush=True)
        if failure:
            failed = True
            print(f'FAILED {name}\n{failure}', file=sys.stderr, flush=True)
    if failed:
        return 1
    if args.standalone:
        standalone = report['standalone']
        required = ('loopback', 'without_storage', 'without_javascript', 'scenario_download', 'reservation', 'map', 'capacity_lab')
        direct = ('direct_file', 'direct_file_reservation', 'file_static_map')
        if any(standalone[key]['status'] == 'failed' for key in direct) or any(standalone[key]['status'] != 'passed' for key in required):
            return 1
    return 0 if passed == len(run.cases) else 1


def merchant_reconciliation(page, base):
    held = {'card': 180, 'usdc': 120}
    funded = {'card': 265, 'usdc': 120}
    paid = {'card': 85, 'usdc': 0}
    refunded = {'card': 0, 'usdc': 0}
    expected = {'card': 'S$180.00', 'usdc': '135.00 USDC'}
    order_ids = {}
    for rail, outcome in [('card', 'cancel'), ('usdc', 'complete')]:
        snapshot = reserve(page, base, rail)
        order_ids[rail] = actions(snapshot)[-1]['orderId']
        expect(page.locator('#order-detail dd.money')).to_have_text(expected[rail])
        if outcome == 'complete':
            clock_unlock(page)
        act(page, outcome)
        expect(page.locator('#order-detail .status')).to_have_text('Refunded' if outcome == 'cancel' else 'Completed')
    funded['card'] += 180
    funded['usdc'] += 135
    refunded['card'] += 180
    paid['usdc'] += 135
    visit(page, base, 'merchant')
    result = {}
    for rail, source in [('card', 'Demo card'), ('usdc', 'Demo wallet')]:
        section = page.locator(f'[data-totals="{rail}"]')
        labels = section.locator('.balance-mini div').all_text_contents()
        assert all(name in value for name, value in zip(('Gross funded', 'Paid to merchant', 'Returned to source'), labels, strict=True))
        values = section.locator('.big, .balance-mini b').all_text_contents()
        expected_values = [held[rail], funded[rail], paid[rail], refunded[rail]]
        numeric = [Decimal(re.search(r'[\d,]+(?:\.\d+)?', val).group().replace(',', '')) for val in values]
        assert numeric == expected_values and numeric[1] == numeric[0] + numeric[2] + numeric[3], values
        assert all(('S$' in val) if rail == 'card' else ('USDC' in val) for val in values), values
        page.locator('#rail-filter').select_option(rail)
        rows = page.locator('#ledger-rows tr')
        assert rows.count() == (5 if rail == 'card' else 3)
        for row in rows.all():
            assert ('S$' if rail == 'card' else 'USDC') in row.locator('td').last.inner_text()
        own = rows.filter(has_text=order_ids[rail])
        expect(own).to_have_count(2)
        assert any(f'{source} → Order hold' in t for t in own.all_text_contents())
        terminal = 'Order hold → Demo card' if rail == 'card' else 'Order hold → Demo merchant'
        assert any(terminal in t for t in own.all_text_contents())
        result[rail] = {'held': values[0], 'gross_funded': values[1], 'paid': values[2], 'refunded': values[3], 'movements': rows.count()}
    page.locator('#rail-filter').select_option('all')
    expect(page.locator('#ledger-rows tr')).to_have_count(8)
    return result


def merchant_rehearsal(page, base):
    day = 86_400_000
    entry = datetime(2026, 1, 12, 2, tzinfo=timezone.utc)  # 10:00 SGT
    start = int(entry.timestamp() * 1000)
    cutoff = start + 2 * day

    def timestamp(ms):
        return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat()

    def card_totals():
        values = page.locator('[data-totals="card"] .big, [data-totals="card"] .balance-mini b').all_text_contents()
        assert all(value.startswith('S$') for value in values), values
        cents = [int(Decimal(value[2:].replace(',', '')) * 100) for value in values]
        return dict(zip(('held', 'funded', 'completed', 'refunded'), cents, strict=True))

    # Reset this isolated browser context through the UI to seed both paths at a repeatable time.
    visit(page, base, 'merchant')
    page.clock.set_fixed_time(entry)
    page.get_by_role('button', name='Reset demo data').click()
    page.get_by_role('dialog').get_by_role('button', name='Reset demo').click()
    expect(page.locator('#feedback')).to_contain_text('Sample orders and demo clock restored')
    seeded = stored(page)
    assert seeded['now'] == start
    baseline_totals = card_totals()
    shared = {'start': timestamp(start), 'cutoff': timestamp(cutoff),
              'item': 'Arc table lamp', 'amount_sgd_cents': 18_000}

    # Ordinary checkout exists only in this fixture. Entering never purchases the lamp.
    rows = []
    scripts = {'buy': 'confirm_purchase', 'decline': 'leave_checkout', 'leave': None}
    for case_id, decision in scripts.items():
        outcome = {'confirm_purchase': 'purchased', 'leave_checkout': 'declined', None: 'no_order'}[decision]
        rows.append({**shared, 'case_id': case_id, 'path': 'ordinary_scripted_reference',
                     'decision_at': timestamp(start) if decision else None, 'outcome': outcome,
                     'fixture_step': decision or 'observe_cutoff_without_return'})
    assert actions(stored(page)) == actions(seeded), 'Ordinary fixture moved demo funds'

    order_ids = {}
    for case_id in scripts:
        snapshot = reserve(page, base, 'card', days=1)
        opening = actions(snapshot)[-1]
        assert (opening['type'], opening['at'], opening['holdMs'], opening['item'],
                opening['rail'], opening['amount']) == ('hold', start, day, shared['item'], 'card', 18_000)
        order_ids[case_id] = opening['orderId']
        if case_id == 'decline':
            act(page, 'cancel')
    assert len(set(order_ids.values())) == 3
    visit(page, base, 'customer/' + order_ids['buy'])
    clock_unlock(page)
    act(page, 'complete')
    visit(page, base, 'merchant')
    page.locator('[data-action=advance]').click()
    expect(page.locator('#feedback')).to_contain_text('Demo clock advanced by one day')
    final = stored(page)
    assert final['now'] == cutoff
    history = actions(final)
    seed_count = len(actions(seeded))
    assert history[:seed_count] == actions(seeded)
    movements = history[seed_count:]
    assert len(movements) == 5
    expected = {
        'buy': [('hold', start), ('complete', start + day)],
        'decline': [('hold', start), ('cancel', start)],
        'leave': [('hold', start)],
    }
    for case_id, order_id in order_ids.items():
        events = [event for event in movements if event['orderId'] == order_id]
        assert [(event['type'], event['at']) for event in events] == expected[case_id], events
        last = events[-1]
        outcome = {'complete': 'purchased', 'cancel': 'refunded', 'hold': 'hold_open'}[last['type']]
        rows.append({**shared, 'case_id': case_id, 'path': 'delayedbuy',
                     'decision_at': None if outcome == 'hold_open' else timestamp(last['at']),
                     'outcome': outcome, 'order_id': order_id,
                     'ledger_request_ids': [event['requestId'] for event in events]})

    assert [(row['case_id'], row['outcome']) for row in rows] == [
        ('buy', 'purchased'), ('decline', 'declined'), ('leave', 'no_order'),
        ('buy', 'purchased'), ('decline', 'refunded'), ('leave', 'hold_open')]
    observed_totals = {key: value - baseline_totals[key] for key, value in card_totals().items()}
    assert observed_totals == {'held': 18_000, 'funded': 54_000, 'completed': 18_000, 'refunded': 18_000}
    assert observed_totals['funded'] == sum(observed_totals[key] for key in ('completed', 'refunded', 'held'))
    paths = {}
    for path in ('ordinary_scripted_reference', 'delayedbuy'):
        cohort = [row for row in rows if row['path'] == path]
        paths[path] = {'starts': len(cohort), 'purchases': sum(row['outcome'] == 'purchased' for row in cohort)}
        assert paths[path] == {'starts': 3, 'purchases': 1}
    return {'rows': rows, 'paths': paths, 'ordinary_ledger_movements': 0,
            'delayedbuy_ledger_movements': len(movements), 'delayedbuy_sgd_cents': observed_totals}


def no_script_explanation(page, base):
    for path in ('Reservation desk → Reservation store → One-unit policy',
                 'Funded checkout → Demo ledger', 'Scenario report → Model fixtures'):
        expect(page.get_by_text(path, exact=True)).to_be_visible()
    expect(page.locator('main .boot-help p').first).to_be_visible()
    expect(page.locator('main')).to_contain_text('Enable JavaScript to choose a waiting period')
    expect(page.locator('main')).to_contain_text('The checkout simulation pays no interest')
    for term in ('sets aside demo funds and fixes your price', 'This demo reserves no stock.',
                 'no automatic expiry', 'Complete purchase, then Confirm purchase', 'cancel any time before buying'):
        expect(page.locator('main')).to_contain_text(term)
    expect(page.locator('main')).not_to_contain_text('Loading')
    expect(page.locator('#checkout-form')).to_have_count(0)
    return {'static_explanation_visible': True, 'architecture_paths_visible': 3}


def map_without_app_startup(page, base):
    page.route('**/ui/app.js', lambda route: route.fulfill(content_type='text/javascript', body=''))
    page.reload()
    return no_script_explanation(page, base)


def standalone_without_storage(page, base):
    page.add_init_script("""for (const name of ['indexedDB', 'localStorage', 'sessionStorage']) {
        Object.defineProperty(window, name, {get() { throw new DOMException('Storage unavailable', 'SecurityError'); }});
    }""")
    page.reload(wait_until='load')
    visit(page, base, 'checkout')
    option(page, 'rail', 'usdc')
    page.get_by_role('button', name='Create demo hold').click()
    expect(page.locator('#order-detail dd.money')).to_have_text('135.00 USDC')
    act(page, 'cancel')
    expect(page.locator('#order-detail .action-help')).to_contain_text('original demo wallet')
    return {'in_memory_hold_and_refund': True}


def reopen_capacity_study(page):
    fixture_path = ROOT / 'tests/fixtures/capacity-study-v1.json'
    previous = json.loads(fixture_path.read_text())
    picker = page.get_by_label('Open a saved study')
    message = page.locator('#cap-message')
    download = page.locator('#cap-download')
    picker.set_input_files(fixture_path)
    expect(message).to_contain_text('Saved study verified and opened')
    expect(page.locator('#cap-trace')).to_have_value(previous['trace'])
    expect(page.locator('#cap-window')).to_have_value('10')
    expect(page.locator('#cap-stock')).to_have_value('1')
    expect(page.locator('#cap-preset')).to_have_value('custom')
    original_results = page.locator('#cap-results').inner_text()
    with page.expect_download() as saved:
        download.click()
    assert json.loads(Path(saved.value.path()).read_text()) == previous

    changed = {**previous, 'fifo': {**previous['fifo'], 'rows': list(reversed(previous['fifo']['rows']))}}
    picker.set_input_files({'name': 'changed.json', 'mimeType': 'application/json',
                            'buffer': json.dumps(changed).encode()})
    expect(message).to_contain_text('Saved results differ')
    expect(download).to_be_enabled()
    assert page.locator('#cap-results').inner_text() == original_results
    expect(page.locator('#cap-trace')).to_have_value(previous['trace'])

    # Windows PowerShell 5.1 saves the command line study as UTF-16.
    picker.set_input_files({'name': 'powershell.json', 'mimeType': 'application/json',
                            'buffer': fixture_path.read_text(encoding='utf-8').replace('\n', '\r\n').encode('utf-16')})
    expect(message).to_contain_text('Saved study verified and opened')

    # Complete an older file read after the planner has changed the trace.
    page.evaluate("""() => {
        const read = File.prototype.arrayBuffer;
        File.prototype.arrayBuffer = function () {
            if (this.name !== 'delayed.json') return read.call(this);
            return new Promise(resolve => { window.finishCapacityRead = () => resolve(read.call(this)); });
        };
        const input = document.querySelector('#cap-open');
        const change = input.onchange;
        input.onchange = function (event) {
            const delayed = this.files[0]?.name === 'delayed.json';
            const result = change.call(this, event);
            if (delayed) window.pendingCapacityOpen = result;
            return result;
        };
    }""")
    delayed = {'name': 'delayed.json', 'mimeType': 'application/json', 'buffer': fixture_path.read_bytes()}
    picker.set_input_files(delayed)
    expect(message).to_have_text('Checking saved study…')
    page.locator('#cap-trace').fill('0,2,0')
    page.evaluate('async () => { window.finishCapacityRead(); await window.pendingCapacityOpen; }')
    expect(page.locator('#cap-trace')).to_have_value('0,2,0')
    expect(download).to_be_disabled()
    expect(message).to_contain_text('Inputs changed')

    # A newer file selection takes precedence, including when that file is invalid.
    picker.set_input_files(delayed)
    expect(message).to_have_text('Checking saved study…')
    picker.set_input_files({'name': 'incomplete.json', 'mimeType': 'application/json', 'buffer': b'{}'})
    expect(message).to_contain_text('Study could not be opened')
    page.evaluate('async () => { window.finishCapacityRead(); await window.pendingCapacityOpen; }')
    expect(message).to_contain_text('Study could not be opened')
    expect(page.locator('#cap-trace')).to_have_value('0,2,0')
    expect(download).to_be_disabled()
    page.get_by_role('button', name='Compare policies').click()
    expect(message).to_have_text('1 simulated request compared.')
    expect(download).to_be_enabled()


def compare_unchanged_requests(page):
    # Identical returns at minute 5 use the same five unit-minutes of different stock.
    page.locator('#cap-stock').fill('1')
    page.locator('#cap-window').fill('10')
    page.locator('#cap-trace').fill('0,5,0')
    page.locator('#cap-run').click()
    with page.expect_download() as saved:
        page.locator('#cap-download').click()
    page.locator('#cap-stock').fill('2')
    page.locator('#cap-run').click()
    page.locator('#cap-compare').set_input_files(saved.value.path())
    differences = page.locator('#cap-differences')
    expect(differences).to_contain_text('0 of 1 requests changed')
    for policy in ('Reject when full', 'FIFO with patience'):
        rows = differences.get_by_role('region', name=policy + ' comparison').locator('tbody tr')
        expect(rows.nth(0).locator('td')).to_have_text(['Stock utilization', '100.0%', '50.0%'])
        expect(rows.nth(1).locator('td')).to_have_text(['Occupied unit-minutes', '5', '5'])
        expect(rows.nth(2).locator('td')).to_have_text(['Available unit-minutes', '5', '10'])
    with page.expect_download() as received:
        page.locator('#cap-download-comparison').click()
    # A partial edit cannot be exported. Correcting it keeps the verified study.
    pasted = '\n \n0,5,0\n1,,0'
    page.locator('#cap-trace').fill(pasted)
    page.locator('#cap-run').click()
    expect(page.locator('#cap-message')).to_contain_text('Line 4: expected')
    expect(page.locator('#cap-trace')).to_have_value(pasted)
    expect(differences).to_be_empty()
    expect(page.locator('#cap-download')).to_be_disabled()
    page.locator('#cap-trace').fill('0, 5, 0\n')
    page.locator('#cap-stock').fill('4')
    expect(differences).to_be_empty()
    page.locator('#cap-run').click()
    with page.expect_download() as revised:
        page.locator('#cap-download-comparison').click()
    page.reload()
    pair = json.loads(Path(revised.value.path()).read_bytes())
    assert pair['previous'] == json.loads(Path(saved.value.path()).read_bytes())
    assert pair['current']['trace'] == '0, 5, 0\n'
    page.locator('#cap-open').set_input_files(revised.value.path())
    expect(differences.get_by_text('25.0%', exact=True)).to_have_count(2)
    expect(differences.get_by_text('100.0%', exact=True)).to_have_count(2)

    # Keep this third study open while choosing either side of the received pair.
    compare = page.locator('#cap-compare')
    incoming = json.loads(Path(received.value.path()).read_bytes())
    compare.set_input_files(received.value.path())
    expect(page.locator('#cap-use-previous')).to_contain_text('1 stock, 10 min hold')
    expect(page.locator('#cap-use-current')).to_contain_text('2 stock, 10 min hold')
    original_size = page.viewport_size
    for width in (320, 390):
        page.set_viewport_size({'width': width, 'height': 850})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), width
    page.set_viewport_size(original_size)
    page.locator('#cap-cancel-choice').click()
    expect(differences.get_by_text('100.0%', exact=True)).to_have_count(2)
    # A second file replaces the first offer, not the comparison to restore.
    compare.set_input_files(revised.value.path())
    expect(page.locator('#cap-use-current')).to_contain_text('4 stock')
    compare.set_input_files(received.value.path())
    expect(page.locator('#cap-use-current')).to_contain_text('2 stock')
    page.locator('#cap-cancel-choice').click()
    expect(differences.get_by_text('25.0%', exact=True)).to_have_count(2)
    with page.expect_download() as restored:
        page.locator('#cap-download-comparison').click()
    assert Path(restored.value.path()).read_bytes() == Path(revised.value.path()).read_bytes()

    # Rerunning unchanged inputs ends the offer and preserves the verified pair.
    compare.set_input_files(received.value.path())
    expect(page.locator('#cap-use-current')).to_contain_text('2 stock')
    page.locator('#cap-run').click()
    expect(page.locator('#cap-choice')).to_be_empty()
    expect(differences.get_by_text('25.0%', exact=True)).to_have_count(2)
    with page.expect_download() as rerun:
        page.locator('#cap-download-comparison').click()
    assert Path(rerun.value.path()).read_bytes() == Path(revised.value.path()).read_bytes()

    # Loading a CSV also abandons the offer and keeps the confirmed baseline.
    compare.set_input_files(received.value.path())
    expect(page.locator('#cap-use-current')).to_contain_text('2 stock')
    page.locator('#cap-load').set_input_files({'name': 'bad.csv', 'mimeType': 'text/csv', 'buffer': b'0,30'})
    expect(page.locator('#cap-message')).to_contain_text('The file was not loaded. Line 1')
    expect(page.locator('#cap-choice')).to_be_empty()
    expect(differences.get_by_text('25.0%', exact=True)).to_have_count(2)
    page.locator('#cap-run').click()
    expect(page.locator('#cap-message')).to_contain_text('Comparison updated')
    expect(differences.get_by_text('25.0%', exact=True)).to_have_count(2)

    # Switching from Compare to Open abandons the offer. A rejected Open
    # must leave the last confirmed comparison available for download.
    compare.set_input_files(received.value.path())
    expect(page.locator('#cap-use-current')).to_contain_text('2 stock')
    page.locator('#cap-open').set_input_files({'name': 'incomplete.json', 'mimeType': 'application/json',
                                              'buffer': b'{}'})
    expect(page.locator('#cap-message')).to_contain_text('could not be opened')
    expect(page.locator('#cap-choice')).to_be_empty()
    expect(differences.get_by_text('100.0%', exact=True)).to_have_count(2)
    expect(differences.get_by_text('25.0%', exact=True)).to_have_count(2)
    with page.expect_download() as retained:
        page.locator('#cap-download-comparison').click()
    assert Path(retained.value.path()).read_bytes() == Path(revised.value.path()).read_bytes()

    for key, util in [('previous', '100.0%'), ('current', '50.0%')]:
        compare.set_input_files(received.value.path())
        page.locator('#cap-use-' + key).click()
        expect(differences.get_by_text(util, exact=True)).to_have_count(2)
        expect(differences.get_by_text('25.0%', exact=True)).to_have_count(2)
        with page.expect_download() as combined:
            page.locator('#cap-download-comparison').click()
        assert json.loads(Path(combined.value.path()).read_bytes()) == {**pair, 'previous': incoming[key]}

    compare.set_input_files(received.value.path())
    expect(page.locator('#cap-use-current')).to_be_visible()
    page.locator('#cap-window').fill('8')
    expect(page.locator('#cap-choice')).to_be_empty()
    page.locator('#cap-run').click()
    expect(differences).to_be_empty()
    incoming['current']['units'] = 3
    compare.set_input_files({'name': 'partial.json', 'mimeType': 'application/json',
                             'buffer': json.dumps(incoming).encode()})
    expect(page.locator('#cap-message')).to_contain_text('Saved results differ')
    expect(page.locator('#cap-choice')).to_be_empty()
    expect(page.locator('#cap-stock')).to_have_value('4')
    page.locator('#cap-open').set_input_files(revised.value.path())
    page.locator('#cap-clear-comparison').click()
    expect(differences).to_be_empty()


def check_partial_utilization(page):
    # Leave one of 5,001 unit-minutes free, then compare with actual full use.
    page.locator('#cap-stock').fill('1')
    page.locator('#cap-trace').fill('0,5000,0\n5000,1,0')
    page.locator('#cap-window').fill('5001')
    page.locator('#cap-run').click()
    rates = page.locator('#cap-results table').first.locator('tbody tr td:last-child')
    expect(rates).to_have_text(['100.0%', '100.0%'])
    with page.expect_download() as full:
        page.locator('#cap-download').click()
    page.locator('#cap-window').fill('4999')
    page.locator('#cap-run').click()
    expect(rates).to_have_text(['>99.9%', '>99.9%'])
    page.locator('#cap-compare').set_input_files(full.value.path())
    rows = page.locator('#cap-differences tr').filter(has_text='Stock utilization')
    expect(rows).to_have_count(2)
    for row in rows.all():
        expect(row.locator('td')).to_have_text(['Stock utilization', '100.0%', '>99.9%'])
    page.locator('#cap-clear-comparison').click()
    page.locator('#cap-trace').fill('0,1,0\n5000,1,0')
    page.locator('#cap-run').click()
    expect(rates).to_have_text(['<0.1%', '<0.1%'])


def check_small_mean_wait(page):
    # With one unit, just the second of 21 allocations waits a minute.
    trace = ['0,2,0', '1,1,1'] + [f'{i},1,0' for i in range(3, 22)]
    page.locator('#cap-stock').fill('2')
    page.locator('#cap-window').fill('10')
    page.locator('#cap-trace').fill('\n'.join(trace))
    page.locator('#cap-run').click()
    means = page.locator('#cap-results table').first.locator('tbody tr td:nth-child(6)')
    expect(means).to_have_text(['0.0', '0.0'])
    with page.expect_download() as immediate:
        page.locator('#cap-download').click()
    page.locator('#cap-stock').fill('1')
    page.locator('#cap-run').click()
    expect(means).to_have_text(['0.0', '<0.1'])
    page.locator('#cap-compare').set_input_files(immediate.value.path())
    rows = page.locator('#cap-differences tr').filter(has_text='Mean wait of allocated')
    expect(rows.last.locator('td')).to_have_text(['Mean wait of allocated (min)', '0.0', '<0.1'])
    page.locator('#cap-clear-comparison').click()


def check_request_locator(page):
    # Request 1 arrives second. Its line differs between the two editors.
    trace = page.locator('#cap-trace')
    source = '1,1,1\n0,2,0'
    trace.fill(source)
    page.locator('#cap-window').fill('10')
    page.locator('#cap-stock').fill('1')
    page.locator('#cap-run').click()
    with page.expect_download() as saved:
        page.locator('#cap-download').click()
    trace.fill('1,8,9')
    page.locator('#cap-run').click()
    page.locator('#cap-compare').set_input_files(saved.value.path())
    review = page.locator('#cap-choice')
    expect(review.locator('summary')).to_have_text('Review 2 mismatched request positions')
    review.locator('summary').press('Enter')
    expect(review.locator('tbody td')).to_have_text(['1', '1,1,1', '1,8,9', '2', '0,2,0', 'Missing'])
    # Missing requests cannot be selected in the current trace.
    mismatch = review.get_by_role('combobox', name='Mismatched request')
    expect(mismatch.locator('option')).to_have_text(['Request 1 · line 1'])
    review.get_by_role('button', name='Show in trace').press('Enter')
    expect(trace).to_be_focused()
    assert trace.evaluate('e => e.value.slice(e.selectionStart, e.selectionEnd)') == '1,8,9'
    saved_trace = review.get_by_label('Saved requests in input order')
    expect(saved_trace).to_have_value(source)
    expect(saved_trace).not_to_be_editable()
    expect(trace).to_have_value('1,8,9')
    expect(page.locator('#cap-differences')).to_be_empty()
    trace.fill(saved_trace.input_value())
    expect(review).to_be_empty()
    expect(page.locator('#cap-compare')).to_be_disabled()

    trace.fill('1\t1\t1')
    page.locator('#cap-run').click()
    page.locator('#cap-compare').set_input_files(saved.value.path())
    expect(page.locator('#cap-message')).to_contain_text(
        'Request 2 is missing from the current study. The saved input line is 0,2,0.')
    expect(trace).to_have_value('1\t1\t1')
    expect(page.locator('#cap-differences')).to_be_empty()
    expect(review.get_by_role('button', name='Show request', exact=False)).to_have_count(0)
    page.locator('#cap-stock').fill('2')
    expect(review).to_be_empty()
    page.locator('#cap-run').click()
    page.locator('#cap-compare').set_input_files(saved.value.path())
    page.locator('#cap-use-trace').press('Enter')
    expect(trace).to_have_value(source)
    expect(page.locator('#cap-stock')).to_have_value('2')
    expect(page.locator('#cap-differences')).to_contain_text('1 of 2 requests changed')
    undo = page.locator('#cap-undo-trace')
    expect(undo).to_be_focused()
    with page.expect_download() as recovered:
        page.locator('#cap-download-comparison').click()
    pair = json.loads(Path(recovered.value.path()).read_bytes())
    assert pair['previous']['direct']['accepted'] == 1
    assert pair['current']['direct']['accepted'] == 2
    undo.press('Enter')
    expect(trace).to_have_value('1\t1\t1')
    expect(page.locator('#cap-differences')).to_be_empty()
    page.locator('#cap-compare').set_input_files(recovered.value.path())
    page.locator('#cap-use-current-trace').click()
    expect(page.locator('#cap-differences')).to_contain_text('Saved: 2 stock')
    expect(trace).to_have_value(source)
    page.locator('#cap-stock').fill('1')
    expect(undo).to_have_count(0)
    trace.fill('\n \n1,1,4\n0,2,0')
    page.locator('#cap-run').click()
    page.locator('#cap-compare').set_input_files(saved.value.path())
    expect(page.locator('#cap-message')).to_contain_text(
        'Request 1 differs in maximum queue wait (saved 1 min, current 4 min).')
    expect(page.locator('#cap-differences')).to_be_empty()
    expect(page.locator('#cap-download')).to_be_enabled()
    # Direct navigation must still work after only one mismatch remains.
    review.get_by_role('button', name='Show request 1 in trace').press('Enter')
    expect(trace).to_be_focused()
    assert trace.evaluate('e => e.value.slice(e.selectionStart, e.selectionEnd)') == '1,1,4'
    page.locator('#cap-find-request button').click()
    assert trace.evaluate('e => e.value.slice(e.selectionStart, e.selectionEnd)') == '1,1,4'
    page.keyboard.insert_text('1,1,1')
    expect(trace).to_have_value('\n \n' + source)
    page.locator('#cap-stock').fill('2')
    page.locator('#cap-run').click()
    page.locator('#cap-compare').set_input_files(saved.value.path())
    changed = page.locator('#cap-find-change')
    expect(changed.locator('option')).to_have_text(['Request 1 · line 3'])
    changed.get_by_role('button', name='Show in trace').press('Enter')
    expect(trace).to_be_focused()
    assert trace.evaluate('e => e.value.slice(e.selectionStart, e.selectionEnd)') == '1,1,1'
    audit = page.locator('#cap-find-request')
    audit.locator('select').select_option('2')
    audit.get_by_role('button', name='Show in trace').click()
    expect(trace).to_be_focused()
    assert trace.evaluate('e => e.value.slice(e.selectionStart, e.selectionEnd)') == '0,2,0'
    page.locator('#cap-clear-comparison').click()
    expect(changed).to_have_count(0)

    # At the end of a long review the saved and current values still need labels.
    trace.fill('\n'.join(f'{100800-n},10080,10080' for n in range(200)))
    page.locator('#cap-run').click()
    page.locator('#cap-compare').set_input_files(saved.value.path())
    review.locator('summary').press('Enter')
    table = review.get_by_role('region', name='Mismatched request inputs in minutes')
    expect(table.locator('tbody tr')).to_have_count(200)
    mismatch.select_option('200')
    review.get_by_role('button', name='Show in trace').press('Enter')
    expect(trace).to_be_focused()
    assert trace.evaluate('e => e.value.slice(e.selectionStart, e.selectionEnd)') == '100601,10080,10080'
    viewport = page.viewport_size
    page.set_viewport_size({'width': 320, 'height': 850})
    expect(table.locator('tbody tr').last.locator('td')).to_have_text(['200', 'Missing', '100601,10080,10080'])
    assert table.evaluate('el => el.scrollWidth <= el.clientWidth')
    table.evaluate("el => el.scrollIntoView({block: 'center'})")
    table.press('End')
    expect(table.locator('tbody tr').last).to_be_in_viewport()
    for heading in ('Saved', 'Current'):
        expect(table.get_by_role('columnheader', name=heading)).to_be_in_viewport()
    table.press('Tab')
    expect(saved_trace).to_be_focused()
    expect(saved_trace).to_have_value(source)

    # Selecting text alone can leave the previous request in view.
    for number in (200, 1, 200):
        audit.locator('select').select_option(str(number))
        audit.get_by_role('button', name='Show in trace').press('Enter')
        expect(trace).to_be_focused()
        selected = trace.evaluate('e => e.value.slice(e.selectionStart, e.selectionEnd)')
        assert selected == f'{100801-number},10080,10080'
        if number == 1:
            assert trace.evaluate('e => e.scrollTop === 0')
        else:
            assert trace.evaluate('e => e.scrollHeight - e.clientHeight - e.scrollTop <= 1')
    page.set_viewport_size(viewport)

    trace.fill(source)
    expect(audit).to_have_count(0)
    page.locator('#cap-run').click()


def capacity_journey(page, base):
    trace = page.locator('#cap-trace')
    pin = page.locator('#cap-pin')
    trace.fill('0,10,0\n0,1,9')
    page.locator('#cap-window').fill('10')
    page.locator('#cap-run').click()
    pin.click()
    page.locator('#cap-use-returns').press('Enter')
    expect(page.locator('#cap-stock')).to_have_value('2')
    expect(page.locator('#cap-window')).to_have_value('11')
    expect(page.locator('#cap-window')).to_be_focused()
    expect(page.locator('#cap-use-returns')).to_have_count(0)
    with page.expect_download() as planned:
        page.locator('#cap-download-comparison').click()
    plans = json.loads(Path(planned.value.path()).read_bytes())
    assert [plans[key]['fifo']['returns'] for key in ('previous', 'current')] == [0, 2]
    page.locator('#cap-clear-comparison').click()
    page.locator('#cap-stock').fill('1')
    trace.fill('0,4,0\n1,6,3\n4,1,0')
    page.locator('#cap-window').fill('30')
    expect(pin).to_be_disabled()
    page.locator('#cap-run').click()
    pin.press('Enter')
    expect(page.locator('#cap-stock')).to_be_focused()
    page.locator('#cap-use-peak').click()
    expect(page.locator('#cap-message')).to_contain_text('2 of 3 requests changed')
    with page.expect_download() as comparison:
        page.locator('#cap-download-comparison').click()
    pair = json.loads(Path(comparison.value.path()).read_bytes())
    assert [pair[key]['units'] for key in ('previous', 'current')] == [1, 2]
    assert [pair[key]['fifo']['returns'] for key in ('previous', 'current')] == [2, 3]
    trace.fill('0,4')
    page.locator('#cap-run').click()
    expect(pin).to_be_disabled()
    trace.fill('0,4,2')
    page.locator('#cap-run').click()
    expect(page.locator('#cap-download-comparison')).to_have_count(0)
    reopen_capacity_study(page)
    check_partial_utilization(page)
    check_small_mean_wait(page)
    check_request_locator(page)
    expect(page.locator('#cap-results')).to_contain_text('FIFO with patience')
    # Request 2 gets the released unit only with FIFO, leaving request 3
    # without a unit there even though it can return under the other policy.
    page.locator('#cap-stock').fill('1')
    page.locator('#cap-window').fill('30')
    trace = page.locator('#cap-trace')
    for malformed in ('0\t10\t0\t', '\t0\t10\t0', '0\t\t0'):
        trace.fill(malformed)
        page.locator('#cap-run').click()
        expect(page.locator('#cap-message')).to_contain_text('Line 1:')
        expect(page.locator('#cap-download')).to_be_disabled()
        expect(page.locator('#cap-results')).to_be_empty()
    trace.fill('\n'.join(['0,1,0'] * 21))
    page.locator('#cap-run').click()
    expect(page.locator('#cap-peak')).to_contain_text('21 units')
    expect(page.locator('#cap-use-peak')).to_have_count(0)
    expect(page.locator('#cap-fifo-stock')).to_contain_text('no stock from 1 to 20')
    expect(page.locator('#cap-use-fifo')).to_have_count(0)
    trace.fill('\n'.join(['0,4,8'] * 21))
    page.locator('#cap-run').click()
    expect(page.locator('#cap-fifo-stock')).to_contain_text('7 units. Longest wait: 8 min.')
    page.locator('#cap-use-fifo').press('Enter')
    expect(page.locator('#cap-stock')).to_have_value('7')
    expect(page.locator('#cap-stock')).to_be_focused()
    expect(page.locator('#cap-fifo-stock')).to_contain_text('current stock')
    expect(page.locator('#cap-results tr').nth(2).locator('td').nth(1)).to_have_text('21')
    page.locator('#cap-stock').fill('1')
    expect(page.locator('#cap-fifo-stock')).to_have_count(0)
    trace.fill('0,4,0\n1,6,3\n4,1,0')
    page.locator('#cap-run').click()
    page.locator('#cap-use-peak').press('Enter')
    expect(page.locator('#cap-stock')).to_have_value('2')
    expect(page.locator('#cap-stock')).to_be_focused()
    expect(page.locator('#cap-peak')).to_contain_text('current stock')
    page.locator('#cap-stock').fill('1')
    impact = page.locator('#cap-impact')
    trace.fill('4,1,0\n0,4,0\n1,6,3')
    page.locator('#cap-run').click()
    expect(impact).to_have_text('FIFO adds 1 return (request 3) and loses 1 return (request 1).')
    trace.fill('4,1,0\n0,4,0\n1,6,2')
    expect(impact).to_have_count(0)
    page.locator('#cap-run').click()
    expect(impact).to_have_text('The same requests return under both policies.')
    pasted = '0\t10\t0\n1\t5\t20\n11\t5\t0'
    trace.fill(pasted)
    page.locator('#cap-run').click()
    audit = page.get_by_role('region', name='Request comparison', exact=True)
    expected = [
        ['1', '0', 'No queue', 'return', '0', '1', '0', '10'],
        ['1', '0', 'FIFO', 'return', '0', '1', '0', '10'],
        ['2', '1', 'No queue', 'no stock', '0', '—', '—', '1'],
        ['2', '1', 'FIFO', 'return', '9', '1', '10', '15'],
        ['3', '11', 'No queue', 'return', '0', '1', '11', '16'],
        ['3', '11', 'FIFO', 'wait expired', '0', '—', '—', '11'],
    ]
    expect(audit.locator('th')).to_have_text(
        ['Request', 'Arrival', 'Policy', 'Outcome', 'Wait', 'Unit', 'Allocated at', 'Decision at'])
    assert [tr.locator('td').all_text_contents() for tr in audit.locator('tbody tr').all()] == expected
    with page.expect_download() as study:
        page.locator('#cap-download').click()
    expect(trace).to_have_value(pasted)
    assert json.loads(Path(study.value.path()).read_bytes())['trace'] == pasted.replace('\t', ',')
    page.locator('#cap-preset').select_option('rush')
    page.locator('#cap-open').set_input_files(study.value.path())
    expect(page.locator('#cap-message')).to_contain_text('Saved study verified and opened.')
    expect(page.locator('#cap-window')).to_have_value('30')
    assert [tr.locator('td').all_text_contents() for tr in audit.locator('tbody tr').all()] == expected
    page.locator('#cap-preset').select_option('expiry')
    page.locator('#cap-trace').fill('0,10,0\n1,1,3\n3,1,20')
    expect(page.locator('#cap-download')).to_be_disabled()
    page.locator('#cap-window').fill('10')
    page.locator('#cap-run').click()
    expect(page.locator('#cap-message')).to_have_text('3 simulated requests compared.')
    with page.expect_download() as saved:
        page.locator('#cap-download').click()
    packet = json.loads(Path(saved.value.path()).read_text())
    assert packet['simulationOnly'] and packet['delta']['accepted'] == 1
    assert [r['status'] for r in packet['fifo']['rows']] == ['expired', 'wait expired', 'return']
    page.locator('#cap-window').fill('5')
    page.locator('#cap-run').click()
    compare = page.get_by_label('Compare against a saved study')
    previous = {'name': 'previous.json', 'mimeType': 'application/json', 'buffer': json.dumps(packet).encode()}
    compare.set_input_files(previous)
    differences = page.locator('#cap-differences')
    expect(differences).to_contain_text('2 of 3 requests changed')
    changes = page.get_by_role('region', name='Saved and current request changes', exact=True)
    expect(audit).to_have_count(1)
    expect(changes).to_have_count(1)
    changed_fifo = changes.get_by_role('row').filter(has=page.get_by_role('cell', name='FIFO', exact=True))
    expect(changed_fifo).to_have_count(2)
    # The queued third request gets a unit. The same arrival is unserved without a queue.
    for policy, allocated in [('Reject when full', '1'), ('FIFO with patience', '2')]:
        summary = differences.get_by_role('region', name=policy + ' comparison')
        expect(summary.get_by_role('row').filter(has_text='Allocated').first.locator('td')).to_have_text(
            ['Allocated', allocated, allocated])
    assert [row.locator('td').nth(0).inner_text() for row in changed_fifo.all()] == ['1', '3']
    current_results = page.locator('#cap-results').inner_text()
    compare.set_input_files({'name': 'incomplete.json', 'mimeType': 'application/json', 'buffer': b'{}'})
    expect(page.locator('#cap-message')).to_contain_text('Study could not be compared')
    expect(differences).to_be_empty()
    assert page.locator('#cap-results').inner_text() == current_results
    expect(page.locator('#cap-download')).to_be_enabled()
    page.locator('#cap-run').click()
    expect(differences).to_be_empty()
    compare.set_input_files(previous)
    expect(differences).to_contain_text('2 of 3 requests changed')

    # Use the delayed file read from reopen_capacity_study to inspect the pending view.
    compare.set_input_files({**previous, 'name': 'delayed.json'})
    expect(page.locator('#cap-message')).to_have_text('Checking saved study…')
    expect(differences).to_be_empty()
    page.evaluate('window.finishCapacityRead()')
    expect(differences).to_contain_text('2 of 3 requests changed')
    comparison_download = page.get_by_role('button', name='Download comparison JSON')
    with page.expect_download() as download:
        comparison_download.click()
    assert download.value.suggested_filename == 'delayedbuy-capacity-comparison.json'
    raw = Path(download.value.path()).read_bytes()
    pair = json.loads(raw)
    assert pair['previous'] == packet and pair['current']['window'] == 5

    compare.set_input_files({**previous, 'name': 'delayed.json', 'buffer': raw})
    expect(page.locator('#cap-message')).to_have_text('Checking saved study…')
    page.locator('#cap-run').click()
    page.evaluate('window.finishCapacityRead()')
    expect(page.locator('#cap-choice')).to_be_empty()
    with page.expect_download() as rerun:
        comparison_download.click()
    assert Path(rerun.value.path()).read_bytes() == raw

    # A delayed first read must also leave Cancel bound to the original pair.
    compare.set_input_files({**previous, 'name': 'delayed.json', 'buffer': raw})
    expect(page.locator('#cap-message')).to_have_text('Checking saved study…')
    compare.set_input_files({**previous, 'buffer': raw})
    page.locator('#cap-cancel-choice').click()
    page.evaluate('window.finishCapacityRead()')
    expect(differences).to_contain_text('2 of 3 requests changed')
    with page.expect_download() as restored:
        comparison_download.click()
    assert Path(restored.value.path()).read_bytes() == raw

    compare.set_input_files({**previous, 'name': 'delayed.json', 'buffer': raw})
    expect(page.locator('#cap-message')).to_have_text('Checking saved study…')
    compare.set_input_files(previous)
    expect(differences).to_contain_text('2 of 3 requests changed')
    page.evaluate('window.finishCapacityRead()')
    expect(page.locator('#cap-choice')).to_be_empty()
    expect(differences).to_contain_text('2 of 3 requests changed')
    page.reload()
    expect(differences).to_be_empty()
    picker = page.get_by_label('Open a saved study')
    picker.set_input_files({'name': 'comparison.json', 'mimeType': 'application/json', 'buffer': raw})
    expect(page.locator('#cap-window')).to_have_value('5')
    expect(differences).to_contain_text('Saved: 1 stock, 10 min hold. Current: 1 stock, 5 min hold.')
    expect(differences).to_contain_text('2 of 3 requests changed')
    assert [row.locator('td').nth(0).inner_text() for row in changed_fifo.all()] == ['1', '3']

    # A valid current study must not be applied if the other half is inconsistent.
    bad = {**pair, 'current': packet, 'previous': {**packet, 'window': 12}}
    picker.set_input_files({'name': 'inconsistent.json', 'mimeType': 'application/json',
                            'buffer': json.dumps(bad).encode()})
    expect(page.locator('#cap-message')).to_contain_text('Study could not be opened')
    expect(page.locator('#cap-window')).to_have_value('5')
    with page.expect_download() as retained:
        comparison_download.click()
    assert Path(retained.value.path()).read_bytes() == raw

    page.locator('#cap-run').click()
    expect(differences).to_contain_text('2 of 3 requests changed')
    page.locator('#cap-stock').fill('0')
    page.locator('#cap-run').click()
    expect(differences).to_be_empty()
    expect(page.locator('#cap-download')).to_be_disabled()
    page.locator('#cap-stock').fill('2')
    page.locator('#cap-run').click()
    expect(differences).to_contain_text('Saved: 1 stock, 10 min hold. Current: 2 stock, 5 min hold.')
    expect(differences).to_contain_text('3 of 3 requests changed')
    assert [[row.locator('td').nth(i).inner_text() for i in (0, 2, 3, 10, 11)]
            for row in changed_fifo.all()] == [
                ['1', 'expired', 'expired', '10', '5'],
                ['2', 'wait expired', 'return', '4', '2'],
                ['3', 'return', 'return', '11', '4'],
            ]
    with page.expect_download() as revised:
        comparison_download.click()
    revised_bytes = Path(revised.value.path()).read_bytes()
    revised_pair = json.loads(revised_bytes)
    assert revised_pair['previous'] == pair['previous']
    assert revised_pair['current']['units'] == 2 and revised_pair['current']['window'] == 5
    page.reload()
    picker.set_input_files({'name': 'revised.json', 'mimeType': 'application/json', 'buffer': revised_bytes})
    expect(differences).to_contain_text('3 of 3 requests changed')
    expect(audit.locator('tbody tr')).to_have_count(6)
    expect(changes.locator('thead')).to_contain_text('Saved outcome')
    changes.focus()
    expect(changes).to_be_focused()
    page.locator('#cap-window').fill('10')
    page.locator('#cap-run').click()
    expect(differences).to_contain_text('Saved: 1 stock, 10 min hold. Current: 2 stock, 10 min hold.')
    differences.get_by_role('button', name='Clear comparison').click()
    expect(changes).to_have_count(0)
    expect(audit).to_have_count(1)
    page.locator('#cap-run').click()
    expect(differences).to_be_empty()
    expect(page.locator('#cap-download')).to_be_enabled()

    compare.set_input_files(previous)
    expect(comparison_download).to_be_visible()
    page.locator('#cap-trace').fill('0,1,0')
    page.locator('#cap-run').click()
    expect(differences).to_be_empty()
    expect(page.locator('#cap-download')).to_be_enabled()
    compare_unchanged_requests(page)
    # Once a genuinely different demand is run, retyping the old one cannot revive it.
    page.locator('#cap-open').set_input_files({'name': 'study-pair.json', 'mimeType': 'application/json', 'buffer': raw})
    expect(differences).to_contain_text('2 of 3 requests changed')
    page.locator('#cap-trace').fill('1,1,3\n0,10,0\n3,1,20')
    page.locator('#cap-run').click()
    expect(page.locator('#cap-message')).to_contain_text('Requests changed. Comparison cleared.')
    expect(differences).to_be_empty()
    expect(page.locator('#cap-download')).to_be_enabled()
    page.locator('#cap-trace').fill(packet['trace'])
    page.locator('#cap-run').click()
    expect(differences).to_be_empty()
    page.locator('#cap-trace').fill('0,,1')
    expect(compare).to_be_disabled()
    expect(differences).to_be_empty()
    expect(comparison_download).to_have_count(0)
    page.locator('#cap-run').click()
    expect(page.locator('#cap-results')).to_be_empty()
    expect(page.locator('#cap-download')).to_be_disabled()
    return {'simulated_requests': 3, 'admission_delta': 1, 'invalid_input_export_blocked': True}


def capacity_charts(page, base):
    expect(page.locator('.cap-plot').nth(1).locator('h3')).to_contain_text('3 of 5 returned in time')
    column = page.locator('.cap-curve button').nth(1)
    expect(column).to_have_attribute('aria-label', re.compile('4 of 5 return .* 4 with a queue'))
    column.click()
    expect(page.locator('#cap-stock')).to_have_value('2')
    expect(page.locator('.cap-curve button').nth(1)).to_be_focused()
    csv = 'arrival,delay,wait\n0,30,0\n5,30,40\n'
    page.locator('#cap-load').set_input_files({'name': 'demand.csv', 'mimeType': 'text/csv', 'buffer': csv.encode()})
    expect(page.locator('#cap-trace')).to_have_value('0,30,0\n5,30,40')
    expect(page.locator('#cap-preset')).to_have_value('custom')
    expect(page.locator('.cap-plot').first.locator('li')).to_have_count(2)
    page.locator('#cap-load').set_input_files({'name': 'bad.csv', 'mimeType': 'text/csv', 'buffer': b'0,30'})
    expect(page.locator('#cap-message')).to_contain_text('The file was not loaded. Line 1')
    expect(page.locator('#cap-trace')).to_have_value('0,30,0\n5,30,40')
    expect(page.locator('.cap-plot').first.locator('li')).to_have_count(2)
    return {'csv_requests': 2, 'refused_file_kept_study': True}


def standalone_check(page, base):
    expect(page.locator('.hero h1')).to_be_visible()
    image = page.locator('.hero .product-shot')
    expect(image).to_be_visible()
    page.wait_for_function('document.querySelector(".hero .product-shot").naturalWidth > 0')
    assert image.get_attribute('src').startswith('data:image/')
    expect(page.locator('.sim-badge')).to_have_text('Simulation')
    visit(page, base, 'checkout')
    checkout_answers(page, 'S$180.00', stored(page)['now'] + 2 * DAY_MS)
    outcome = rail_flow('card', 'cancel')(page, base)
    return {'location': urlsplit(base).scheme, 'embedded_image_decoded': True, 'hold_and_cancel': outcome}


if __name__ == '__main__':
    raise SystemExit(main())
