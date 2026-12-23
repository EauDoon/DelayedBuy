# DelayedBuy 2.9

[Open the merchant sandbox](https://eaudoon.github.io/DelayedBuy/#sandbox) to try a cooling-off period for a fictional shop. Reserve a basket, advance the clock, then follow each unit and simulated SGD cent through purchase, cancellation or expiry. Two shoppers and one merchant share this browser’s database. No real money, customer details or orders are involved.

## Quick start

1. Open **Merchant sandbox → Operations**. The shop starts with one lamp, four trays and six mugs.
2. In **Shop**, pick a shopper and quantities. **Review basket → Reserve basket** holds the units and demo funds together at the quoted prices.
3. In **Operations**, advance the simulated clock past cooling. Return to **Shop → Complete purchase**, or cancel to release the goods and refund the hold. If left open until the deadline, the reservation expires.
4. Open **Journal** to check stock, payments and refunds. Use **Download audit JSON** to keep a backup.

For offline use, [download the standalone HTML](https://github.com/EauDoon/DelayedBuy/raw/refs/heads/main/downloads/delayedbuy-demo.html). For reliable merchant storage, serve it or a checkout at a fixed loopback address:

```sh
python3 -m http.server 4173 --bind 127.0.0.1
```

Open [the local shop](http://127.0.0.1:4173/#sandbox). Merchant writes need IndexedDB. Reopen the same browser profile at the same origin to resume.

## Run a shop

| When you want to… | Where to go and what changes |
| --- | --- |
| Change a price | **Operations → Reprice an item.** Review, then confirm. Existing reservations keep their quote. |
| Receive a delivery | **Receiving.** Record the expected SKUs, then each packing slip. Accepted units enter stock; damaged units do not. A short-close records the reason without changing money or shelf balances. |
| Correct a packing slip | **Receiving → Correct a packing slip.** Reclassify accepted and damaged units with a reason. The original slip and cash ledger remain intact; already sold or reserved units are protected. |
| Count a shelf | **Operations → Physical stocktake.** Count sellable stock including reserved units. If an observation is below existing holds, open the shortage desk rather than posting the count. |
| Resolve a shortage | **Operations → Shortage desk.** Report the count to pause the SKU; recount before reopening it. A shopper can wait, cancel, or buy the unpaused lines of a ready basket before expiry. |
| Return or replace an item | **Shop → Request a return.** The merchant reviews each request in **Operations**. Accepted cash returns refund the receipt price. A same-SKU exchange writes off the defective item and issues a replacement without changing payment. |

The shopper can complete a reservation from the end of cooling until 24 hours later; at the deadline, expiry wins. In **Operations → Simulation clock**, choose 1, 24 or 48 hours to see which receipts would expire, what stock would be released and each refund at the original basket price. Only **Advance clock** changes the time. If another tab changes the journal before the jump is saved, review the updated preview and try again. The journal reconciles funded = held + paid + refunded.

In **Journal**, enter an exact, case-sensitive request ID to see its command and all associated postings without changing pages. Choose **Receipt ID** or **SKU** under **Find by** to see postings across commands, including the originating request IDs. Matching uses the exact case. Use **Older commands** or **Older postings** to inspect earlier activity. Each table moves independently. **Newer** returns toward the latest records. Reopening Journal shows the newest 50 commands and 100 postings. The JSON download always includes the entire history.

### Recover a shop from an audit

In a fresh profile, open **Journal → Recover a journal** and select a known audit file. Review the proposed balances before **Confirm restore**. A later backup can extend a matching history; an older or divergent one cannot replace local decisions. Validation proves consistency, not the author’s identity.

The 2.9 sandbox reads merchant audit formats V2–V10 (up to 32 MiB). Each shop supports 100 catalog items, 12 lines per basket and 1,000 accepted commands. Earlier rehearsal and checkout saves remain in separate stores. Clearing the browser can erase a shop that was never exported.

## Earlier rehearsals

- [Rehearse the last unit](#rehearse-the-last-unit): one lamp, two shoppers and a 24-hour hold with nothing due.
- [Read the rehearsal map](#read-the-rehearsal-map): trace the code behind each decision.
- [Try the separate demo-funded checkout](#try-the-separate-demo-funded-checkout) or [compare the cost of waiting](#the-price-of-a-pause).

### Rehearse the last unit

Open the [one-lamp rehearsal](https://eaudoon.github.io/DelayedBuy/#reservation). Request the S$180 lamp as both shoppers. The merchant can accept only one at a time. Acceptance locks the price for 24 hours; a return visit, shopper cancellation, merchant release or expiry frees the unit. No purchase is created.

### Read the rehearsal map

The [interactive map](https://eaudoon.github.io/DelayedBuy/#map) links each module to its source, dependencies and demo view. Use the buttons to rotate or inspect the text view.

### Try the separate demo-funded checkout

In the [local demo](http://127.0.0.1:4173/), switch between the SGD card and USDC wallet, choose a waiting period, and create a demo hold. This older workflow reserves no stock and does not expire automatically. Only confirmation records a simulated purchase. Refunds return to the original funding source; SGD and USDC are not added together.

### The price of a pause

**Report** compares 64 modeled card-funded scenarios and a separate fixed card-versus-wallet example. **Capacity lab** compares FIFO queueing with rejecting arrivals when stock is allocated. Change the trace or hold window, then export or reopen the study; it does not affect the shop. Neither model estimates actual conversion or offers an investment return.

Choose **Run with minimum stock** to replay the trace with enough units to allocate every request on arrival. This counts overlapping holds until return or expiry. A unit freed at the arrival minute is available immediately. If more than 20 units are needed, the lab shows the count without offering a run.

When shoppers can wait, **Run with FIFO minimum** tries the smallest stock that allocates every request within its own wait limit. The lab shows the longest wait at that stock. If the two minimums match, use the immediate allocation button. If no stock up to 20 works, the lab says so. Allocation still allows a hold to expire.

Choose **Run with minimum hold and stock for all returns** to see every FIFO visit return before expiry. The shortest hold is one minute longer than the longest visit delay. The lab finds the fewest units that also meet every wait limit. For example, a visit after ten minutes expires on a ten-minute hold and returns on an eleven-minute hold. If the plan needs more than 10,080 minutes or 20 units, the lab explains the limit. Set a baseline first to compare the changes.

In **Policy comparison**, check which requests gain or lose a return visit with FIFO. The totals can be identical even when different requests get the unit. Use the request numbers in the audit to check the wait and allocation times.

In **Capacity lab**, enter one request per line or paste three spreadsheet columns without a header. Use whole minutes for arrival, visit delay after allocation and maximum queue wait, in that order. Separate values with commas or tabs. The editor keeps your pasted rows, while downloaded studies use commas so earlier versions can reopen them.

To compare two settings, choose **Use current as baseline**. Change the stock or hold window and choose **Compare policies**. The Saved column keeps the first setting in memory until you replace or clear it, change the requests, or leave the lab. Download the comparison to keep both studies.

If you already have a study file, keep its request lines in order, run the second setting, then choose **Compare against a saved study or comparison** and select the file. For each policy, compare saved and current stock utilization, occupied and available unit-minutes, service counts and mean wait. Extra stock can lower utilization even when every request has the same outcome. The request table lists changes to outcomes, waits, units, allocation times and decision times. Choose a changed request or an audit request and press **Show in trace** to scroll to its current input line and select it. Request numbers follow input order even when another request arrives first. If two studies have different requests, the lab identifies the first mismatch and shows both values or which study is missing a request. If the saved study has that request, the message includes its complete input line. When just one mismatch remains, use **Show request … in trace** to select its current line. If a line is missing, you can append it manually. After manual edits, run **Compare policies** again and reselect the saved file.

When several positions differ, expand **Review mismatched request positions** to see every saved and current line side by side. Choose a **Mismatched request** and press **Show in trace** to select its current line. The list omits requests missing from the current study. For long lists, scroll inside the table to keep the column labels in view. With the table focused, use End to reach the last row and Tab to move to the saved requests. An insertion or deletion can shift several later requests. You can still copy individual lines from **Saved requests in input order**.

For one or more mismatches, **Use saved requests and compare** replaces the whole trace and reruns it with your current stock and hold window. A comparison file lets you choose Saved or Current as the baseline. **Undo trace replacement** brings back your original study until the next edit, rerun, file choice or clearing of the comparison.

To compare two older exports, open one as the current study and select the other for comparison.

Choose **Download comparison JSON** to give another planner both settings in one file. In a fresh Capacity lab, **Open a saved study or comparison** replays both studies and restores the request-by-request comparison. An incomplete or inconsistent file leaves the open study in place.

To keep your own study open, use **Compare against a saved study or comparison** with the file you received. Both studies must replay and match your ordered requests. Choose **Saved** or **Current** by its stock and hold window. Your next comparison download pairs that choice with your own study.

To try another setting against the same earlier study, change the stock or hold window and choose **Compare policies**. The table and the next comparison download use the revised settings. **Clear comparison** keeps the current study open. Spacing changes and corrected typos keep the earlier study when the requests and their order still match. Invalid inputs hide the results and disable export. Running a changed request list or choosing a preset clears the comparison.

## What's here

- `index.html`, `ui/` and `core/`: static app, interfaces, lamp illustration and ledgers. No external telemetry or payment integrations.
- `economics/`: illustrative assumptions, fixtures and tests.
- `tests/` and `scripts/package_demo.py`: browser checks and packaging. GitHub Pages uses `docs/index.html`; the download is the same standalone build.

## Verify and package

```sh
node --test tests/*.test.mjs
python3 -m unittest discover -s economics -v
python3 scripts/build_report_data.py
git diff --exit-code -- ui/report-data.mjs
stage=$(mktemp -d)
python3 scripts/package_demo.py --standalone "$stage/delayedbuy-demo.html" --pages "$stage/site"
cmp "$stage/delayedbuy-demo.html" docs/index.html
cmp "$stage/delayedbuy-demo.html" downloads/delayedbuy-demo.html
node tests/ui-events.cjs "$stage/delayedbuy-demo.html"
python3 tests/browser_smoke.py --standalone "$stage/delayedbuy-demo.html"
```

Browser checks use Python Playwright and Chromium. Set `CHROMIUM_BIN` if necessary. The app and core tests need only standard Node and Python. See the [v1.0 baseline](https://github.com/EauDoon/DelayedBuy/tree/818fedf9ec625a8cb9513f318a713c38789df7e7) or the [versioned operator examples and test commands](https://github.com/EauDoon/DelayedBuy/blob/c5b23c34bc5b69dbedbd1a08d1ef06a67becbcf4/README.md#run-a-shop) for the detailed fixture walkthroughs. These are rehearsals, not evidence of payment settlement or customer demand.
