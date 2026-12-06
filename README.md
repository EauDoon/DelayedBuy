# DelayedBuy 2.9

[Open the merchant sandbox](https://eaudoon.github.io/DelayedBuy/#sandbox) to run a fictional shop in your browser. Receive stock, reserve a shopper’s basket through a cooling-off period, and match every unit and simulated SGD cent to a receipt. All prices, inventory and funds are local fixtures. Two shopper labels and one merchant share this browser’s database.

## Run a shop

1. Open **Merchant sandbox → Operations**. The shop starts with one Arc lamp, four trays and six mugs. List another SKU, record a delivery with its reason, or adjust a price.
2. Switch to **Shop**, choose Shopper A or B and enter quantities. **Review basket** shows the quoted terms. **Reserve basket** allocates every requested unit and the exact demo principal together. A changed price, insufficient stock or changed clock requires a fresh review.
3. Choose **Operations → Advance clock** to pass the cooling period. Return to **Shop → Complete purchase** to turn the held units into sold stock and pay the merchant. A shopper can cancel an open receipt. The merchant can release one from the queue. Both release the units and refund the principal.
4. Advance to the expiry deadline to test an unattended order. The clock starts at 12 January 2026, 02:00 UTC and moves only on an operator action. The shopper may complete from the end of cooling until 24 hours later. At that deadline, expiry wins.
5. Open **Journal** to reconcile stock and money, then **Download audit JSON** for all commands, postings and receipts. Close and reopen the same browser profile at the same origin to resume the shop.

From a checkout, run `python3 -m http.server 4173 --bind 127.0.0.1` and open [the local shop](http://127.0.0.1:4173/#sandbox). The [standalone HTML](https://github.com/EauDoon/DelayedBuy/raw/refs/heads/main/downloads/delayedbuy-demo.html) also bundles the sandbox. IndexedDB must be available for merchant writes. For consistent storage when using the download, serve the file at a fixed loopback address.

### Review a catalog price change

In **Operations → Reprice an item**, select a SKU and enter the proposed unit price. **Review price change** shows the current and proposed prices together. **Confirm price change** applies it to future baskets. Existing reservations retain their quoted prices.

If another tab reprices that SKU while you are typing or reviewing, re-enter the proposal against the refreshed price. This also applies if the price moves away and back. Changes to another SKU leave the review available. **Cancel price change** discards the proposal. A successful change uses the existing journal price record, so older readers can still restore the shop.

### Receive a delivery against its packing slips

Open **Merchant sandbox → Receiving** to track what the shop expects and what actually arrives. Use a fictional order reference and packing slips. The desk works entirely in this browser.

1. Enter a local order reference and the expected quantities for 1–12 catalog SKUs, up to 1,000 units per line. Choose **Review expected delivery** and confirm. The order appears in the receiving desk. Expected goods stay off the sellable shelf.
2. When goods arrive, select the open order and enter its packing-slip reference. Record the units accepted for sale and the units found damaged for each SKU on that slip. **Review packing slip** shows both quantities before confirmation. Each accepted unit adds one to stock. Damaged units count as delivered and stay out of stock. References are case-insensitive, with surrounding and repeated spaces normalized. A packing slip is unique within its delivery. A local order reference is unique across the shop.
3. Check the remaining lines before the next shipment. Over-receipt, a duplicate slip or a stock limit on any selected SKU blocks the entire receipt. If another operator posts against the same delivery, review its current outstanding quantities again. Receiving against another delivery can proceed. If accepted units arrive for a SKU with an open shortage case, the new stock is recorded and the case stays paused until the operator’s physical recount.
4. The delivery closes automatically when every expected unit has been accounted for. If the final shipment is short, enter the reason and **Review short close**. The history keeps the original order, all slips, the outstanding units and the closure reason. Closing short changes no shelf or money balance.

The browser acceptance starts from a genuine 2.7 exchange audit with two trays and six mugs on the books. Expect four trays and three mugs. On the first slip accept two trays and one mug and record one damaged tray. The shelf now holds four trays and seven mugs. One tray and two mugs remain outstanding. A second slip accepts one of each, and the operator closes the final missing mug short. SGD 45 paid, SGD 48 refunded and the earlier shopper receipts keep their values throughout.

Run `node --test tests/inbound.test.mjs` for journal and SKU reconciliation, and `python3 tests/merchant_receiving_browser.py` for the packaged workflow. **Operations → Adjust stock** remains available for corrections and movements that have no expected delivery.

### Correct a packing slip after inspection

In **Merchant sandbox → Receiving**, select the delivery and its posted packing slip. **Correct a packing slip** shows the original and current accepted and damaged quantities. You can correct a slip on a partial, fully received or short-closed delivery.

1. Focus the item’s **Corrected accepted** field when you start inspecting it. Enter the total units from this slip that should have been accepted for sale. Zero is valid. Leave every unaffected SKU blank. The shop assigns the remaining physical units on that row to damaged.
2. Enter an inspection reason and choose **Review classification correction**. Check the delivery reference, slip, changes in both classifications, and the effect on on-hand and reserved stock. **Back to entry** lets you amend the inspection.
3. **Confirm classification correction** posts the selected rows together. The history links each movement and its reason to the original slip. A second correction starts from the effective classification. If that slip or a selected SKU changed during inspection, choose **Start fresh correction** and inspect again. An unavailable unit, including one already reserved or sold, can block the entire correction.

The original physical quantity and packing slip remain on record. The order keeps its expected and outstanding units, closure status, time and short-close reason. Each change moves sellable units by exactly the recorded difference. Shopper receipts, allocations and funds keep their earlier values. A paused SKU still requires a separate physical recount to resume allocation.

For example, the 2.8 fixture has three trays on slip QC-10 (two accepted) and two lamps (both damaged). Inspecting this slip and recording one accepted tray and one accepted lamp moves the tray shelf from four to three and the lamp shelf from one to two. The original one-mug shortfall is still visible. Use a new packing slip for additional goods and **Operations → Adjust stock** for a later loss outside receiving.

Run `node --test tests/receipt-corrections.test.mjs` and `python3 tests/merchant_receipt_correction_browser.py` to reproduce the corrections, protected stock, and recovery in a fresh profile.

### Reconcile a physical shelf count

Use **Operations → Physical stocktake** to compare an actual count with the shop’s stock book. The older **Adjust stock** form records a known delivery or loss as a signed movement. A physical count records what was seen, including an observation that matched the book exactly.

1. **Select each SKU’s count field before counting its units.** Include sellable stock held for shoppers. Exclude written-off units. A blank skips that SKU. Enter zero when the shelf has none. One count covers 1–12 distinct SKUs.
2. Enter a note identifying the shelf or counting session, then **Review stocktake**. For each selected SKU the preview shows recorded on-hand stock, held units, observed count, variance and available stock after acceptance. Available stock equals the observed count minus held units.
3. If the observed count falls below a live reservation, the whole batch is blocked. Use **Open shortage desk** to review and explicitly report the exception. If the stock history changes while counting, use **Recount** for that SKU and take a new observation. A delivery followed by an equal write-down still invalidates the original count. Movements on uncounted SKUs can proceed.
4. **Confirm stocktake** appends the selected observations together. A zero-variance row remains in the record. Receipts, held units, paid balances and refunds keep their values. In **Journal → Stocktake history**, inspect the note, simulated time, covered SKUs and variances. The screen shows the latest 25 sessions. The audit download contains the full journal.

The browser acceptance starts from an actual V2.2 shop download. Six mugs minus three fulfilled plus one sellable return leave four mugs on hand. A second, damaged return went to write-off. Two of the four mugs are held. Observing three mugs records a variance of −1 and leaves one available; observing all three trays records zero variance. The money book stays at SGD 177 funded, with SGD 60 held, SGD 69 paid and SGD 48 refunded. Counting only one mug blocks the batch, including a valid tray row.

Reproduce with `node --test tests/stocktake.test.mjs` and `python3 tests/merchant_stocktake_browser.py`. The browser check also tests concurrent operators, an unchanged visible quantity after two opposing movements, restart, and a fresh-profile recovery from the count-bearing audit.

### Resolve a shortage against existing reservations

**Operations → Shortage desk** is for a physical count below the quantity already held for shoppers. Version 2.3 rejected that stocktake but continued to allocate against the old book balance. Version 2.4 lets an operator record the discrepancy and pause the affected SKU. Selecting or previewing a count makes no change to the shop.

1. Select the SKU, focus its count field before physically counting, and enter the observed sellable units and a reason. Choose **Review shortage**, read the affected receipts and deadlines, then **Confirm shortage**. If stock moved, **Start fresh count** clears the observation and captures the current stock revision.
2. The shop now offers zero units of that SKU. A new basket containing it cannot reserve. An existing basket containing it cannot complete in full until the case closes. Existing orders retain their original units, prices, cooling periods, expiry deadlines and demo funds. Separate goods can still reserve and complete. The original expiry rules still apply if the operator advances the clock.
3. Review the active receipts, investigate missing goods, or receive replacements through **Adjust stock**. A shopper can cancel, and a merchant can explicitly release a selected reservation. Each is a separate receipt decision. Lower reservations, a delivery or an expiry leave the case open.
4. Focus the count field and count again. When observed stock covers the remaining holds, enter the count and a resolution note, choose **Review resolution**, then **Confirm resolution**. This records the variance against the current book, closes the case and makes the remaining units available. Opening or closing the case moves zero cents. **Journal** shows the opening observation and the verified resolution linked by case ID.

The packaged test restores a genuine 2.3 audit with three mugs on the books and two reserved. The operator counts one. Reporting the shortage preserves SGD 177 funded, including SGD 60 held, SGD 69 paid and SGD 48 refunded. A mixed mug-and-tray checkout fails as a whole. After two replacement units arrive, the books show five mugs and a physical recount finds three. Closing the case posts a −2 unit adjustment, keeps both held units and makes one available. The shopper can then complete the original order. A separate test lets the shopper choose cancellation and verifies that the SGD 60 refund occurs only on that decision.

Run `node --test tests/shortage.test.mjs` and `python3 tests/merchant_shortage_browser.py`. These checks cover concurrent reports and resolutions, original expiry, exact retries, a fresh-profile recovery of an open case and reconciliation after closing.

### Buy the available items on a ready reservation

If a shortage affects part of a ready basket, open **Shop** as the shopper who reserved it. The original receipt offers three choices. Wait for a recount, cancel the whole reservation, or buy the available items before the original expiry deadline.

1. Choose **Review available items**. Each original line shows its locked price, quantity and whether it will be purchased or released. Paused lines link to the shortage evidence. Read the exact payment and refund totals. **Back to receipt** leaves the reservation intact.
2. **Confirm available items** buys every unit of every unpaused line and releases every unit of each paused line in one decision. The shopper cannot choose arbitrary quantities. The merchant cannot make this choice for the shopper. If all lines are paused, the shopper can wait or cancel. If a relevant case closes or is replaced after review, review the new terms before confirming.
3. The completed receipt keeps the original basket, split quantities, merchant payment and release refund. The shortage stays open for an operator recount. **Operations → Sale returns** offers only purchased quantities. A later sale return has its own refund entry. **Journal** shows the settlement and its postings.

The release check restores an actual 2.4 download with two held mugs at SGD 24 and a tray at SGD 45. After the mug shortage and a catalog price change, the shopper buys the tray at the original SGD 45 and releases both mugs for SGD 48. This settles the SGD 93 hold. Returning the tray later refunds the remaining SGD 45. Run `node --test tests/partial-settlement.test.mjs` and `python3 tests/merchant_partial_browser.py` to reproduce the decision, cross-tab conflicts and fresh-profile recovery.

### Ask the merchant to take back a purchased item

In **Shop**, select the shopper who owns the completed receipt. Choose **Request a return**, select the item and quantity, and enter the reason. **Review return request** shows the locked unit price and potential refund. **Submit return request** sends it to the simulated merchant in this browser. The receipt records its status. A pending request reserves that quantity for review. The stock book and money balances change only when the merchant accepts the return.

In **Operations**, select the pending request and inspect its original terms and shopper reason. To accept, choose the disposition for the received goods, enter a decision reason, then **Review decision → Confirm decision**. A restock adds the received units to on-hand stock. A write-off records damaged or unsellable units. Both refund exactly the requested quantity at the receipt price. To reject, enter the reason and confirm the rejection. The shopper can read that reason and request the quantity again. Each decision covers the entire request.

Only fulfilled units qualify. Items released during a shortage settlement never enter the return queue. A merchant can still record a direct sale return for units outside pending requests. The journal reserves space to resolve each pending request.

The browser test starts with an actual 2.5 receipt for two released mugs and one purchased tray. Of the original SGD 93 hold, SGD 48 was already refunded and SGD 45 was paid. Asking to return the tray and rejecting the first request keep those balances. Receiving the tray on a subsequent accepted request refunds its original SGD 45, even after a price increase. Run `node --test tests/return-requests.test.mjs` and `python3 tests/merchant_return_requests_browser.py` to exercise this workflow, competing decisions and recovery in a fresh browser profile.

### Replace a defective unit with the same item

Open **Shop** as the shopper who owns a completed receipt. Choose **Request a return**, select the replacement remedy, and enter the fulfilled item, quantity and reason. The review states that the merchant must receive the defective units and hand over the same number of identical items. **Submit return request** records that choice. A pending replacement protects the requested units against another claim on the receipt. The shop commits replacement stock only at dispatch.

In **Operations**, select that request and check the SKU, available stock and reason. Once the defective goods are at the counter, choose acceptance, enter a reason, then **Review decision → Confirm decision**. The shop records the defective units as written off and removes the new units from sellable stock. One dispatch updates the shelf and receipt together. A changed shelf count requires a new review. Another shopper’s reserved units and any SKU under an active shortage are unavailable for dispatch. The merchant can wait for stock, or reject the request with a reason.

The receipt and **Journal** record both physical movements. An exchange keeps the original funded, paid and refunded amounts, gross sale quantity and locked unit price. The replacement carries the outstanding return entitlement from the original unit. If that replacement is defective it can be presented at the counter again. A later cash return retires the entitlement. Different SKUs, upgrades and price differences fall outside this desk.

Run `node --test tests/exchange.test.mjs` and `python3 tests/merchant_exchange_browser.py` to follow a genuine 2.6 claim into 2.7. In the browser case, the original receipt has one paid tray and two released mugs. Dispatch changes the tray shelf from three to two and records one defective unit. SGD 45 paid and SGD 48 refunded stay fixed. A later cash return restores one tray and refunds its original SGD 45.

### Return part of a completed sale

Open **Merchant sandbox → Operations → Sale returns**. Select the completed receipt and purchased item, enter the returned quantity and a reason, then choose **Restock for sale** or **Write off as unsellable**. **Review return** displays the simulated refund at the unit price saved on that receipt. **Confirm return** appends the decision, updates inventory and reports the refund on the shopper’s receipt.

- Restocking makes the units available to other shoppers. A write-off records unsellable units and leaves availability unchanged.
- Each receipt line tracks units already returned. A second operator who reviewed that line before a return must review its new remaining quantity. A confirmed request can be retried without another refund.
- Gross sold records original fulfilment. Paid is net of post-sale refunds. The ledger preserves the sale price and principal, appends a negative paid movement and an equal positive refund, and tracks the disposition per SKU. The funding equation remains funded = held + paid + refunded.

For a reproducible example, the V2.1 browser fixture contains three mugs at SGD 24 and one tray at SGD 45. After a catalog change to SGD 30, each returned mug still refunds SGD 24. With two mugs restocked and one written off, the original SGD 117 sale reconciles to SGD 45 retained and SGD 72 refunded.

### Recover a shop from an audit

**Journal → Download audit JSON** saves the complete command history. V2.0 could reopen its IndexedDB journal in the same profile. Versions 2.1 and later also read the original V2.0 download, so you can resume in another browser profile or catch up an older copy of the shop.

1. On the destination, open **Merchant sandbox → Journal → Recover a journal** and choose your downloaded file. The app replays it and compares its catalog, receipts, stock and money postings, balances, currency and clock against the supplied report.
2. The preview shows the local command count, commands to append, resulting balances and next expiry. Select **Confirm restore** to apply it. **Cancel preview** leaves the shop as it was.
3. Open **Shop** or **Operations** to continue at the saved simulation time. An identical file requires no further write. A later backup can extend the local shop when every earlier command matches.

The entire append runs in one IndexedDB transaction. If another tab changes the shop, review the file again. Storage failures roll back the append. Older files and divergent histories cannot replace local decisions. If the original database is damaged, keep it intact and use a fresh browser profile with a prior export. A missing backup cannot reconstruct data lost with the browser profile.

Version 2.9 reads V2 through V10 merchant audits. Earlier histories retain their original format. Returns use V3, physical stocktakes use V4, and shortage cases use V5. A confirmed purchase of the available lines upgrades that history to `delayedbuy-merchant-audit/v6`, which requires version 2.5 or later to restore. Submitting a shopper cash-return request upgrades that history to `delayedbuy-merchant-audit/v7`, which requires version 2.6 or later to restore. Submitting a replacement request uses `delayedbuy-merchant-audit/v8`, which requires version 2.7 or later. Pending V7 requests retain their cash remedy. Opening an inbound delivery uses `delayedbuy-merchant-audit/v9` and adds the delivery history to the audit. Version 2.8 and later restore open deliveries and closed packing slips alongside shopper receipts, stock movements and balances. The first packing-slip correction uses `delayedbuy-merchant-audit/v10`. Version 2.9 restores the original slip, every correction, and the resulting effective counts. Refresh tabs running an older build before continuing.

Files stay on-device. Validation establishes internal consistency. A person can create a different, internally consistent fictional shop, so use a file you recognise. The input limit is 32 MiB. Recovery retains the existing 1,000-command capacity and clock rules. A full journal can be restored for inspection. The original V1 checkout and reservation records use their own stores.

Run `node --test tests/recovery.test.mjs` for validation and history compatibility. With Chromium available, `python3 tests/merchant_recovery_browser.py` verifies fresh recovery, suffix catch-up, interruption rollback, duplicate attempts, conflicting tabs, damaged local storage and continuation after restart. To exercise an older exporter, pass `--original /path/to/v2.0-demo.html`. The packaged returns check, `python3 tests/merchant_returns_browser.py`, imports a real 2.1 browser download, records partial returns, restarts the browser and continues in a second profile.

### V2 scope and acceptance

Previously, a one-unit reservation and a separate funded checkout demonstrated different halves of an order. The V2 shop combines basket, price terms, available inventory, deadlines, fulfilment and financial reconciliation in the same transaction history.

| Product change | Evidence in the automated release checks |
| --- | --- |
| SKU catalog and pricing | List and reprice a desk while an existing basket keeps the original unit price. |
| Stock receiving and write-downs | Receive three desks with a movement reason. Reject an adjustment that consumes reserved units. |
| Multi-item basket and quote review | Review two desks and one mug for S$75. Reject stale clock or price terms. |
| Atomic allocation across shoppers | Reject a short line without allocating any other line. Race separate tabs for the last lamp. |
| Cooling-off control | Reject early completion and permit the owning shopper to complete at the opening instant. |
| Unattended expiry | Sweep multiple deadlines in order and refund each hold once at its recorded deadline. |
| Simulated fulfilment and settlement | Convert reserved units to sold and post payment at the original basket total after repricing. |
| Customer and merchant resolution | Cancel from a shopper receipt or release from the operator queue and reconcile the refund. |
| Operator queue | Inspect open reservations ordered by expiry, control the shared clock and release a selected order. |
| Append-only audit and export | Download command history, unit movements and money postings with receipt and request identifiers. |
| Reconciliation | Check each receipt and SKU. Four browser orders reconcile S$348 funded to S$75 paid and S$273 refunded. |
| Restart and recovery | Close Chromium and recover the identical audit in a fresh process. Refuse invalid journal data and conflicting retried requests. |

`node --test tests/merchant.test.mjs` exercises the model and its bounds. `python3 tests/merchant_browser.py` exercises the packaged shop, restart, concurrency and corrupted storage. The standard Chromium release suite also runs this journey. Set `CHROMIUM_BIN` to the browser executable when needed.

### Migration and operating limits

V2 uses a separate IndexedDB database, `delayedbuy.merchant.v2`. Refresh once if your browser still shows the V1 navigation. The original customer, merchant, reservation, capacity and report routes still read their own data. Existing v1.1 and v1.2 saves keep their original terms. A new V2 shop starts from the three fictional SKUs. Unsubmitted baskets are transient. The persisted journal supports 100 catalog items, 12 distinct lines per basket and 1,000 accepted commands. It reserves a decision slot for each open order, shortage case, pending return request and open inbound delivery so the shop can finish those decisions near the limit. At that boundary, other activity can be blocked until an outstanding decision closes. At capacity, export the full journal for your records. A separate browser profile provides a fresh shop. Clearing site data also clears other demos on that origin.

## Earlier rehearsals

Rehearse a 24-hour reservation for **one fictional Arc table lamp**. Shopper A or B requests the displayed SGD price with S$0 due. A simulated merchant reviews the request and can agree to hold the unit at that price. The 24 hours start at acceptance. Returning records a decision and releases the unit. The rehearsal creates no purchase.

**Simulation only.** The two shopper labels, merchant decisions and unit are fixtures stored in this browser. No personal details, merchant agreement, live inventory, payment or external service is involved.

### Start the one-lamp rehearsal

DelayedBuy is a static browser demo of a shop holding one item at a fixed price for 24 hours while the shopper decides. It is for people who want to try that reservation flow, or read its state machine, without a server, an account or a payment.

- **Try it in the browser:** open the [24-hour reservation rehearsal](https://eaudoon.github.io/DelayedBuy/#reservation). Nothing to install.
- **Run it offline:** [download the single-file demo](https://github.com/EauDoon/DelayedBuy/raw/refs/heads/main/downloads/delayedbuy-demo.html) and open it in a browser.
- **Run it from a clone:** `python3 -m http.server 4173 --bind 127.0.0.1`, then open <http://127.0.0.1:4173/>. Any free port works.
- **Check it:** `node --test tests/*.test.mjs` runs the reservation and ledger rules in a few seconds, with no packages to install. The full list is under [Verify and package](#verify-and-package).

| To do this | Read |
| --- | --- |
| Walk through request, acceptance, return and expiry | [Rehearse the last unit](#rehearse-the-last-unit) |
| See how the modules connect | [Read the rehearsal map](#read-the-rehearsal-map) |
| Try the older checkout that sets aside demo funds | [Try the separate demo-funded checkout](#try-the-separate-demo-funded-checkout) |
| Compare the modeled cost of waiting | [The price of a pause](#the-price-of-a-pause) |
| Find a file or rebuild the published page | [What's here](#whats-here) and [Verify and package](#verify-and-package) |

The page under `docs/` and the file under `downloads/` are build outputs. Edit `index.html`, `ui/` or `core/`, then rebuild both with `python3 scripts/package_demo.py --standalone docs/index.html` and `cp docs/index.html downloads/delayedbuy-demo.html`.

## Rehearse the last unit

The browser separates pending and active requests from completed reservation outcomes. **Download current results (JSON)** captures the committed rehearsal at its displayed simulation time, without checkout data. The release check uses five simulated requests: three completed reservations, one return, and no sale.

Open the [24-hour reservation rehearsal](https://eaudoon.github.io/DelayedBuy/#reservation). On a local server or in the downloadable HTML, use **24-hour reservation**.

1. Request the S$180 lamp as Shopper A and Shopper B. Both requests can be pending. Only the merchant’s acceptance allocates the unit and starts the clock.
2. Accept A. Attempt to accept B while A holds the lamp. Only A can have the unit. Change the offer to S$200 and check A’s accepted price and deadline.
3. Record A’s return, cancel as the shopper, release as the merchant, or advance the rehearsal clock to expiry. Each outcome frees one unit exactly once. A merchant can decline a pending request or the shopper can withdraw it. A stale pending price requires a new request at the displayed price.
4. Open a second tab on the same origin to review the same rehearsal when shared browser storage is available. At the deadline the hold expires automatically. A later visit attributes held time through the deadline.

The results show how many accepted reservations ended in a return visit and how long the one unit was allocated. The request history distinguishes pending requests, declines, withdrawals, cancellations, merchant releases and expiries. These scripted outcomes provide no estimate of real demand. A live pilot would need two merchants to confirm a specific item and these terms.

A rehearsal holds at most 1,000 events and reserves room to finish open requests. If another request no longer fits, finish the open requests, then use **Start a new rehearsal** and confirm. This archives the previous reservation history and starts with the original S$180 offer and no clock adjustment. **Download archived histories (JSON)** exports all prior rehearsals. Archives use the same storage as the reservation demo (browser, tab, or memory) and do not touch demo-funded checkout. If storage cannot keep the archive, the current rehearsal is retained.

The browser suite below writes the rehearsal evidence to `evidence/browser-tests.json`. The five-request script exercises three acceptances, one shopper return, one cancellation and one merchant release, with one hour of total unit-time. Two other scripts race two merchant tabs for the last unit and leave an accepted request unanswered through its deadline. The expired reservation accounts for exactly 24 hours, even after a later reload.

## Read the rehearsal map

Open the [rehearsal map](https://eaudoon.github.io/DelayedBuy/#map) or choose **Rehearsal map** in the downloadable demo. Follow a connection from the reservation desk to the store that commits a request, then to the policy that fixes its price and expiry. The funded checkout and scenario report each have a separate path.

Use the module buttons to inspect source paths and dependencies. Each module has a shareable link, a link into its demo view, and a local JSON representation. Drag the diagram or use the rotation buttons to change the view. Motion is entirely user-controlled. A checkout update in another tab preserves the selected module and view angle. The entry page and the downloaded HTML include the three paths as text whenever the interactive view cannot start.

An active shopper card shows the time remaining on the simulated clock, rounded up to a minute. **Request history** can filter by outcome, including an empty result. Counts and JSON exports still cover all requests. Direct links into Report and Rehearsal map open independently of the saved checkout. Previously, loading the read-only report could initialize the funded demo store.

## Try the separate demo-funded checkout

The earlier checkout fixes a fictional price using demo funds. It reserves no stock and has no automatic expiry. Its waiting period sets the earliest purchase time. **Complete purchase** followed by **Confirm purchase** records a simulated purchase in its separate ledger.

1. From this directory, run `python3 -m http.server 4173 --bind 127.0.0.1` and open [the local demo](http://127.0.0.1:4173/).
2. In checkout, switch between the SGD card and USDC wallet, then choose a waiting period. Review the fixed price and earliest purchase time in SGT above **Create demo hold**. Open the customer view to see the terms saved for that hold.
3. In merchant view, compare funded, held, paid and refunded amounts. Card principal returns to the original simulated card; USDC returns to its original simulated wallet. The two units are never added together.

Alternatively, [download the single-file demo](https://github.com/EauDoon/DelayedBuy/raw/refs/heads/main/downloads/delayedbuy-demo.html). If the browser prevents opening local HTML, serve it over local HTTP as above.

## The price of a pause

Open **Report** from the top navigation or visit `/#report` on a local server. Pick a basket, invested time and annual rate to compare 64 card-funded scenarios. A separate fixed example compares card funding with an already-funded wallet at S$100 equivalent, seven days and 4% simple APR. The charts distinguish gross interest, refundable principal, a cancellation reward and the modeled cost of prepayment. If deploying under a repository subpath, add `#report` to the repository’s Pages root URL instead.

## Demo-funded checkout comparison

Three fictional shoppers each start both paths with the same S$180 Arc table lamp on 12 January 2026 at 10:00 SGT. DelayedBuy uses the demo SGD card and a one-day wait. Both paths are observed through 14 January at 10:00 SGT. Chromium drives the DelayedBuy checkout. Ordinary checkout is a scripted reference inside the test fixture.

| Case | Ordinary checkout | DelayedBuy |
| --- | --- | --- |
| Buy at the first opportunity | Explicitly confirms at entry on 12 January. | Creates the hold at entry and confirms the purchase on 13 January at 10:00 SGT. |
| Explicitly decline | Leaves checkout at entry on 12 January. | Creates the hold, then cancels at entry while the wait is still running. |
| Leave without returning | No order by the cutoff. | Creates the hold at entry. It remains open at the cutoff, with no sale or refund. |

Only an explicit confirmation counts as a purchase. The three new DelayedBuy holds must reconcile to **S$540 funded = S$180 completed + S$180 refunded + S$180 still held**. The fixture excludes seeded orders and checks that ordinary checkout produces zero ledger movements. These scripted cases supply no estimate of conversion lift.

Run the verification commands below to reproduce the rehearsal. In `evidence/browser-tests.json`, the **Paired merchant rehearsal** case records each path’s start, decision time if any, observation cutoff, outcome and supporting fixture step or ledger request IDs.

## What's here

- `index.html`, `ui/` and `core/`: the static app, original fictional lamp illustration, interfaces and ledger. No server, external telemetry or payment integrations.
- `economics/`: a separate illustrative scenario model, fixtures and tests. Its rates and costs are hypothetical inputs, not available returns, provider approvals or investment recommendations. None of these rates are paid by this demo.
- `tests/`: ledger and Chromium browser checks. `scripts/package_demo.py` builds standalone HTML or a minimal static site.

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

The browser suite uses Python Playwright (CI pins `playwright==1.62.0`) and Chromium. Set `CHROMIUM_BIN` if your Chromium executable is outside the usual path. The app and other checks require no package installation beyond standard Node and Python runtimes. Site packaging expects a new or empty destination. Refreshing or clearing this browser’s storage affects only its demo state. Browser storage is not an authentication boundary or a settlement system.

On first open, v1.2 imports a shared v1.1 save into IndexedDB with its original clock and ledger. Existing tab-only saves stay in their tab. Shared tabs check the latest saved hold inside a single transaction before recording a decision. If another tab changes the demo clock while checkout is waiting to save, the shopper reviews the revised purchase time before creating the hold.

The offline report uses `economics/sensitivity.csv` for its 64 card cases and `economics/scenarios.csv` for the fixed funding comparison. The downloadable sensitivity CSV stores APRs as fractions (0.04 means 4%). Its break-even APRs are continuous estimates before whole-cent settlement rounding. Browser tests cover the report and the checkout, including Back navigation during a confirmation, keyboard focus restoration and a queued checkout that must not override later navigation.

GitHub Pages serves the prebuilt standalone from `main` at `/docs`. The release checks compare that file with the downloadable demo byte for byte.

[Read the v1.0 baseline](https://github.com/EauDoon/DelayedBuy/tree/818fedf9ec625a8cb9513f318a713c38789df7e7).

## Capacity lab: compare two reservation policies

Open **Capacity lab** from navigation (or append `#capacity` to the local or published demo). This read-only study is separate from the actual one-unit, 24-hour rehearsal; editing it never changes reservations, inventory or checkout.

1. Load rush, staggered, or expiry-heavy demand presets.
2. Edit up to 200 request arrivals in a minute-based trace; input order breaks ties.
3. Vary stock from 1 to 20 units.
4. Vary the hold window from one minute to one week.
5. Set each request's time to return after admission; a visit at the deadline is too late.
6. Model individual queue patience, including zero-wait shoppers.
7. Rehearse strict FIFO against rejecting new requests while all units are allocated.
8. Inspect each request's unit, wait, allocation, final decision time and simulated outcome.
9. Compare returns, expired holds, unserved requests, mean admitted wait and utilization, with explicit denominators.
10. Compare shorter and longer hold windows on the same trace and export the full reproducible JSON study.

Use **Open a saved study** to replay a downloaded Capacity lab JSON (version 1, up to 512 KiB). The lab checks both policies, every request, and hold-window sensitivity against the saved trace before replacing the displayed study. You can edit the reopened inputs and compare again. If the file is incomplete or the results disagree, your current study stays open.

These are deterministic fictional scenarios, not conversion estimates. The reservation clock also stops offering advance steps that exceed the supported date range.
