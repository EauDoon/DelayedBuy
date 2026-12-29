# Changelog

## Unreleased

The Capacity lab and the command line tool now open files saved as UTF-16. Windows PowerShell 5.1 writes these when you save a study with `>`, and Excel writes them as Unicode Text. Request files with quotes around every cell now load too.

The capacity CLI locates immediate demand shortages by minute and finds the minimum stock for a target share of timely returns.

The capacity CLI can list missed returns with decision times and compare a new plan against a saved study. Open the JSON comparison in the Capacity lab.

DelayedBuy is now available under the [MIT licence](LICENSE).

## 2.10.0 · 23 December 2026

The merchant sandbox now names the next step at the top of the page and takes you to it. A bar shows held, paid and refunded funds as they move. The catalog uses item cards with quantity steppers and a running basket total. On phones, the old table hid the quantity column off screen.

The Capacity lab draws each request as a timeline and charts the return visits at every stock level. Choose a stock column to run it. It accepts CSV files, including one header row.

The new command line tool replays capacity requests and merchant audits from a terminal: `node bin/delayedbuy.mjs --help`. The `core/` modules can be imported by path or package name.

The typefaces named in the design now ship with the app, so every device shows the same pages, offline too. The desktop menu fits on one line. The README is shorter, with the operator manuals in [guides](guides/).

### Also in this release

Trace a receipt or SKU across commands in Journal. The exact lookup includes older postings without moving the history page.

Find a merchant command by its exact request ID across the entire journal and see the associated postings together.

Capacity lab can set the shortest hold and fewest units for every FIFO request to return. It explains when the trace exceeds the hold or stock limit.

Compare stock or hold settings in Capacity lab without first downloading and reopening a file.

Capacity lab finds the fewest units that serve every request within its queue wait limit. Check the longest wait and rerun with that stock.

Capacity lab calculates the minimum stock needed for immediate allocation and can rerun the trace at that level.

Capacity lab lists the requests that gain or lose a return visit under FIFO, even when the totals tie.

Paste three spreadsheet columns directly into the Capacity lab. Saved studies keep the comma format.

The merchant Journal opens earlier commands and postings in separate pages, including records restored from a full audit.

The Capacity lab can replay mismatched saved requests with the open stock and hold settings in one step. Undo restores the previous trace before the next change.

The Capacity lab retains the earlier study through unfinished trace edits and formatting changes. A rerun with different requests or a different order clears the comparison and explains why.

The Capacity lab shows stock utilization and service totals for both studies side by side, even when every request has the same outcome.

The Capacity lab keeps the earlier study when a planner reruns a saved comparison or revises stock and hold settings. The revised comparison can be downloaded for another planner.

Capacity lab comparisons can be downloaded and reopened in one file. Both studies are replayed before the lab restores the current inputs and displays the differences.

Choosing a new comparison file in the Capacity lab clears the previous comparison immediately. If the file cannot be compared, the current study remains available to download.

The Capacity lab compares a saved study against the current study, showing each request whose allocation, waiting time or outcome changed. Existing version 1 studies can be opened and compared offline. The standalone packager uses fixed media types for the bundled assets and writes UTF-8 consistently across operating systems.

Operations now previews the current and proposed price before confirmation. A competing price update for the same SKU invalidates the draft. Existing receipts keep their quoted prices, and successful changes keep the previous audit format. [Review a catalog price change](guides/merchant-shop.md#daily-work).

## 2.9.0 · 1 December 2026

A merchant can correct a posted packing slip after checking which units were sellable or damaged. The desk links the inspection reason and before-and-after counts to the original slip. Confirmation records every selected SKU together and moves only the resulting shelf difference. The shop protects reservations, refuses moved stock or competing corrections, and preserves shortfalls and closure history.

The first classification correction produces a V10 audit. Histories through V9 retain their original format. The release checks start from a 2.8 short-closed packing slip and recover both the original receipt and successive corrected classifications in a fresh browser profile.

## 2.8.0 · 1 December 2026

Merchants can now record expected deliveries and receive them by packing slip. A single receipt records sellable and damaged quantities for multiple SKUs. A duplicate packing slip, stale review or invalid line preserves the entire previous delivery and shelf. The shop closes a fully received order automatically. When the shipment is short, the merchant can close it explicitly and leave the missing quantities and reason on record.

V9 audits carry the expected quantities, each posted slip, remaining units and closure history. V2 through V8 exports retain their original format until a delivery is opened. The release checks restore a genuine 2.7 replacement receipt and verify that receiving stock preserves shopper funds, entitlements and the original shortage pause.

## 2.7.0 · 1 December 2026

Shoppers can request an identical replacement for defective fulfilled units. Merchant acceptance records the damaged units received and written off, and issues the same quantity from available shelf stock. Reserved units and SKUs with an open shortage are protected. Confirmation checks the SKU revision from review, including intervening movements that bring the shelf back to its earlier count.

The original price, paid balance and remaining cash-return entitlement carry over to the replacement. Cash and exchange claims share the unclaimed quantity. The shopper’s selected remedy is binding. V8 journals restore pending requests and completed exchanges. Existing V2–V7 journals keep their format until an exchange request is submitted.

## 2.6.0 · 1 December 2026

A shopper can request a return from their completed receipt. The merchant reviews the quantity, original price and reason, then accepts the received goods for restock or write-off, or rejects the request with an explanation. A pending request protects those units against overlapping claims and direct counter returns. Acceptance links one refund to that request. Rejection restores its return eligibility and records the reason on the receipt.

Requests and decisions travel in V7 audits. Earlier histories retain their existing format. The migration regression starts from an actual 2.5 mixed settlement, restores a pending request in another profile and verifies the closed receipt and money postings after the merchant’s decision.

## 2.5.0 · 1 December 2026

The owning shopper can settle a ready reservation affected by a shortage. The review shows which lines will be purchased at their original prices and which will be released for a refund. Confirmation settles the original hold atomically. The receipt retains every original line, records the fulfilled and released quantities, and limits later returns to units actually sold. A changed shortage case, an expired hold or a competing cancellation invalidates a pending confirmation.

Purchasing available items creates a V6 audit. V2 through V5 histories keep their earlier formats until a new event requires an upgrade. The packaged regression restores a genuine 2.4 browser download, exercises the shopper decision, recovers the V6 record in another profile and returns the purchased tray.

## 2.4.0 · 30 November 2026

A verified physical count below held units can now open a shortage case. The operator confirms the observation, and the shop pauses allocation and fulfilment only for baskets containing the affected SKU. The original reservations retain their terms. Receipts can be cancelled explicitly or expire normally. A delivery alone leaves the case open. An explicit fresh recount covering the remaining holds closes the case and records its stock adjustment. Neither case decision moves money.

The shortage desk lists affected receipts and original deadlines. The Journal records both decisions. V5 exports recover the complete case history, including open cases across browser profiles. Previous V2, V3 and V4 audits retain their format when no shortage has been recorded.

## 2.3.0 · 30 November 2026

The Operations desk records physical counts for up to 12 selected SKUs against the stock book. Each row preserves what the operator counted, the previous book quantity and held allocation, the accepted variance and the reason. A stale or below-allocation row blocks the batch. Equal counts remain visible in the audit. Stocktake postings carry zero money movement.

Version 2.3 reads the earlier V2 and V3 audit formats. Count-bearing shops use V4 for portable recovery. Previous releases could record signed stock adjustments and post-sale returns. They had no record of a physical count and no per-SKU check tying an adjustment to the observation.

## 2.2.0 · 30 November 2026

Operators can record partial returns against a completed sale. Each return refunds the receipt’s locked unit price and records how many units went back into stock or were written off. The sale, return reason, inventory movement and net payment remain traceable by receipt and SKU. Repeated confirmations and competing tabs cannot refund the same units twice.

Histories with returns export V3 audits. Existing V2 saves and downloads still replay at their original terms, including completed sales that can now receive returns. A browser regression starts from a genuine 2.1 download, restores a return-bearing shop in another profile and verifies the remaining refundable quantity.

## 2.1.0 · 30 November 2026

Merchant audits downloaded by V2.0 and V2.1 can now restore an empty browser shop or extend an exact prefix of its saved journal. The Journal desk validates the report against replayed commands and previews the resulting balances, receipts and deadlines before confirmation. All missing commands commit together. Identical files require zero writes. Older files, divergent histories and damaged reports preserve the current shop.

The recovery acceptance uses separate browser profiles and a simulated interrupted write. Same-profile restart was already working in 2.0. Portable recovery was previously unavailable.

## 2.0.0 · 30 November 2026

The local merchant sandbox joins catalog management, physical inventory, cooling-off checkout, order fulfilment and reconciliation in one simulated shop. Each accepted command is appended in an IndexedDB transaction. Resuming a saved shop replays the same receipt, unit and money history. The downloadable standalone includes the full shop.

V1 saves keep their existing stores. The V2 shop starts with a new fictional catalog and simulated clock. See the README for migration, limits and acceptance evidence.
