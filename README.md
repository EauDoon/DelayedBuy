# DelayedBuy

**Rehearse a cooling-off period before you build one.** Reserve a shopper's basket at today's price, move the clock, and follow every unit and cent through purchase, cancellation or expiry. Then work out how much stock the pause needs.

[**Open the live demo**](https://eaudoon.github.io/DelayedBuy/#sandbox) · [Capacity lab](https://eaudoon.github.io/DelayedBuy/#capacity) · [Command line](#use-it-on-your-own-data) · [Guides](#guides)

[![Merchant sandbox after a reservation: SGD 270.00 is held, the lamp shows none available, and the next step is to move time forward](.github/assets/sandbox.png)](https://eaudoon.github.io/DelayedBuy/#sandbox)

It runs in your browser with fictional goods and demo funds. There is no account, payment integration or telemetry, and your shop stays in your browser's own database.

## What you can do with it

- **Show a team how a hold behaves.** Two shoppers and one merchant share a shop, so you can watch the last unit get reserved, released and sold.
- **Test the awkward cases.** Price changes during a hold, short deliveries, damaged goods, stocktake shortages, returns and replacements all post to one journal that has to balance.
- **Size the stock.** Load your own list of requests and see how many shoppers you turn away at each stock level, with and without a queue.

## Two-minute tour

1. Open the [merchant sandbox](https://eaudoon.github.io/DelayedBuy/#sandbox). The panel at the top always names the next step and takes you there.
2. **Fill a basket**, review it, then reserve it. The units and the demo funds are held together at the quoted price.
3. **Move time forward** past the cooling-off period. Complete the purchase, or cancel to release the goods and refund the hold. A reservation left open past its deadline expires.
4. **Check the books.** Journal lists each posting and confirms that funded = held + paid + refunded. Download the audit JSON to keep a copy.

## Size the stock

![Capacity lab charts for eight requests: two units serve six shoppers without a queue and seven with one; four units serve everyone](.github/assets/capacity-lab.png)

The [Capacity lab](https://eaudoon.github.io/DelayedBuy/#capacity) replays a list of requests twice: once turning shoppers away when stock runs out, once letting them queue. Each request is three whole numbers of minutes.

| Column | Meaning |
| --- | --- |
| Arrival | When the shopper asks for a unit |
| Visit delay | How long after getting a unit they come back to decide |
| Maximum wait | How long they will queue for a unit |

Paste rows, load a CSV, or start from [examples/weekend-requests.csv](examples/weekend-requests.csv). The [Capacity lab guide](guides/capacity-lab.md) covers minimum stock, baselines and sharing a study.

## Use it on your own data

The same engine runs from a terminal. You need [Node.js](https://nodejs.org) 20 or later. There is nothing to install.

```sh
git clone https://github.com/EauDoon/DelayedBuy.git
cd DelayedBuy
node bin/delayedbuy.mjs capacity examples/weekend-requests.csv --stock 2 --hold 1440
```

```text
8 requests, 2 units in stock, 1440 minute hold

Policy               Allocated  Returned  Expired  Unserved  Mean wait (min)  Utilization
Turn away when full          6         6        0         2              0.0        66.4%
Shoppers may queue           7         7        0         1             12.9        68.0%
```

The full output adds a table by stock level and the fewest units that serve everyone. Other commands:

```sh
node bin/delayedbuy.mjs capacity requests.csv --exceptions
node bin/delayedbuy.mjs capacity requests.csv --json > baseline.json
node bin/delayedbuy.mjs capacity requests.csv --stock 2 --compare baseline.json
node bin/delayedbuy.mjs audit shop-audit.json           # replay a sandbox audit and check that it balances
```

Use `--pressure` to see when immediate allocation would require extra stock. It includes turned-away requests. The right end of each interval is excluded, so a unit released at minute 5 is available at minute 5. The extra unit-minutes measure the total shortage across those intervals.

Use `--service 95 --within 10` to find the smallest stock from 1 to 20 that lets at least 95% of **all requests** return after waiting at most ten minutes for allocation. Original patience and the hold deadline still apply. Check the best count if the target is unattainable. Both reports support `--json` for analysis.

`--exceptions` groups missed returns by policy. Request numbers follow input order, excluding the header. Arrival and decision times are minutes from the start of the trace. Add `--json` for a list of failures, which is a data extract.

`--compare` replays a saved study and checks that requests match in input order. Its table includes timing and unit changes even when the outcome is the same. Add `--json` to save both plans together for the Capacity lab.

`audit` exits with 0 when the books balance, 1 when the file does not replay or balance, and 2 for a usage error, so it works in a script.

From JavaScript, import the modules directly. They are pure functions with no dependencies.

```js
import { compareCapacity, capacityPlan } from './core/capacity.mjs';

const study = compareCapacity('0,120,0\n0,60,180\n15,600,30', 1, 1440); // requests, stock, hold
study.fifo.returns;    // 2 shoppers come back in time when they may queue
capacityPlan(study);   // fewest units that serve everyone: 3
```

## Run it offline

Fetch the single-file build and open it. Everything is inside it, fonts and images included.

```sh
curl -L -o delayedbuy.html https://github.com/EauDoon/DelayedBuy/raw/refs/heads/main/downloads/delayedbuy-demo.html
```

The merchant sandbox saves to IndexedDB, which browsers tie to an address. For a shop you want to come back to, serve a checkout at a fixed one with `npm start` and open <http://127.0.0.1:4173/#sandbox>.

## Guides

- [Run the merchant shop](guides/merchant-shop.md): prices, deliveries, stocktakes, shortages, returns, and recovery from an audit file.
- [Capacity lab](guides/capacity-lab.md): minimum stock, baselines, comparisons and shared studies.
- [Earlier rehearsals](guides/rehearsals.md): the one-lamp reservation, the demo-funded checkout, the rehearsal map and the cost report.
- [Changelog](CHANGELOG.md)

## Limits

This is a rehearsal. It does not take payments, settle funds or measure customer demand, and the cost report uses illustrative assumptions. A shop holds up to 100 catalog items, 12 lines per basket and 1,000 commands. The Capacity lab takes up to 200 requests, 20 units and a hold of up to 10,080 minutes (seven days). Clearing browser data erases a shop you have not exported.

## Develop

```sh
npm start              # serve the app at http://127.0.0.1:4173
npm test               # core, packaging and economics tests
npm run build          # rebuild docs/index.html and the offline download
npm run test:browser   # drive the built page in Chromium
```

The app is plain HTML, CSS and ES modules. The tests need Node.js and Python 3. The browser tests also need [Playwright for Python](https://playwright.dev/python/); set `CHROMIUM_BIN` to use a browser you already have.

| Path | Contents |
| --- | --- |
| `core/` | Ledgers, reservation rules and the capacity engine, as pure functions |
| `ui/`, `index.html` | The app |
| `bin/` | Command line tool |
| `economics/` | Assumptions, fixtures and tests behind the report |
| `tests/`, `scripts/` | Unit and browser tests, and the packager |
| `docs/`, `downloads/` | Built output. GitHub Pages serves `docs/`. Run `npm run build` instead of editing it. |

## Licence

[MIT](LICENSE). Use, change and share the code, and keep the copyright notice. The bundled typefaces have their own [SIL Open Font Licence terms](ui/assets/FONT-LICENSES.txt).
