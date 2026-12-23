# Run the merchant shop

The [merchant sandbox](https://eaudoon.github.io/DelayedBuy/#sandbox) starts with one lamp, four trays and six mugs. Two shoppers and one merchant share it. All goods and funds are fictional.

## The life of a reservation

1. In **Shop**, pick a shopper, a cooling-off period and quantities. **Review basket**, then **Reserve basket**. The units and the demo funds are held together at the quoted prices.
2. In **Operations → Simulation clock**, choose 1, 24 or 48 hours. The preview shows which receipts would expire, what stock would be released and each refund. Only **Advance clock** changes the time.
3. From the end of cooling, the shopper has 24 hours to **Complete purchase**. At the deadline, expiry wins and the hold is refunded.

A shopper can cancel an open receipt, and the merchant can release one. Both return the goods to the shelf and refund the hold. If another tab changes the shop before a jump is saved, review the updated preview and try again.

## Daily work

| When you want to… | Where to go and what changes |
| --- | --- |
| Change a price | **Operations → Reprice an item.** Review, then confirm. Existing reservations keep their quote. |
| Receive a delivery | **Receiving.** Record the expected SKUs, then each packing slip. Accepted units enter stock; damaged units do not. A short-close records the reason without changing money or shelf balances. |
| Correct a packing slip | **Receiving → Correct a packing slip.** Reclassify accepted and damaged units with a reason. The original slip and cash ledger stay intact, and units already sold or reserved are protected. |
| Count a shelf | **Operations → Physical stocktake.** Count sellable stock, including reserved units. If a count is below existing holds, open the shortage desk instead of posting it. |
| Resolve a shortage | **Operations → Shortage desk.** Report the count to pause the SKU, then recount before reopening it. A shopper can wait, cancel, or buy the unpaused lines of a ready basket before expiry. |
| Return or replace an item | **Shop → Request a return.** The merchant reviews each request in **Operations**. An accepted cash return refunds the receipt price. A same-SKU exchange writes off the defective item and issues a replacement without changing payment. |

## Check the books

**Journal** reconciles funded = held + paid + refunded.

- **Find by** takes an exact, case-sensitive request ID, receipt ID or SKU and shows every matching posting, however old.
- **Older commands** and **Older postings** page back through history. Each table moves on its own.
- **Download audit JSON** always contains the entire history.

Check a downloaded audit without a browser:

```sh
node bin/delayedbuy.mjs audit delayedbuy-merchant-audit.json
```

## Recover a shop from an audit

In a fresh browser profile, open **Journal → Recover a journal** and choose the audit file. Review the proposed balances, then **Confirm restore**. A later backup can extend a matching history. An older or divergent one cannot replace local decisions. Validation proves that the file is consistent, not who wrote it.

The sandbox reads merchant audit formats V2 to V10, up to 32 MiB. Clearing browser data erases a shop that was never exported.
