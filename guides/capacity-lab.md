# Capacity lab

The [Capacity lab](https://eaudoon.github.io/DelayedBuy/#capacity) answers one question: how many units does a cooling-off period need? It replays your requests under two policies.

- **Turn away when full.** A shopper who arrives when every unit is held leaves at once.
- **Shoppers may queue.** Shoppers wait in arrival order (first in, first out, or FIFO) until a unit is free or their patience runs out.

Studies stay in the open tab. They do not change the merchant shop, and they do not estimate real demand.

## Enter requests

Write one request per line, as three whole numbers of minutes: arrival, visit delay after allocation, maximum queue wait. Separate them with commas, or paste three spreadsheet columns. **Or load a CSV file** also accepts one header row; [weekend-requests.csv](../examples/weekend-requests.csv) is a working example.

| Limit | Value |
| --- | --- |
| Requests | 200 |
| Stock | 20 units |
| Hold window | 10,080 minutes (seven days) |

Request numbers follow input order, even when a later line arrives first. A visit exactly at the hold deadline is too late.

## Read the results

- **What happened to each request** draws one row per request: time in the queue, time holding a unit, and how it ended. Both policies share one time scale.
- **What another unit buys** shows return visits at each stock level. Choose a column to run the study at that stock.
- **Policy comparison** names the requests that gain or lose a return visit with a queue. The totals can match even when different shoppers get the unit.
- **Request-by-request audit** lists every wait, allocation and decision time. Choose a request and press **Show in trace** to select its input line.

## Find the minimum stock

| Button | What it finds |
| --- | --- |
| **Run with minimum stock** | Enough units to allocate every request on arrival. A unit freed at the arrival minute counts as available. |
| **Run with FIFO minimum** | The fewest units that allocate every request within its own wait limit, and the longest wait at that stock. |
| **Run with minimum hold and stock for all returns** | The shortest hold that lets every visit return before expiry, then the fewest units that also meet every wait limit. |

The first two only guarantee a unit; the hold can still expire. The third hold is one minute longer than the longest visit delay: a visit after ten minutes expires on a ten-minute hold and returns on an eleven-minute hold. When a plan needs more than 20 units or 10,080 minutes, the lab says so.

## Compare two settings

1. Choose **Use current as baseline**.
2. Change the stock or the hold window, then choose **Compare policies**.
3. Read the Saved and Current columns. Extra stock can lower utilization even when every request has the same outcome.

The baseline stays until you replace it, clear it, change the requests or leave the lab. Spacing changes and corrected typos keep it. **Download comparison JSON** saves both studies in one file.

## Share a study

- **Download study JSON** saves the open study. **Open a saved study or comparison** replays it in a fresh lab.
- **Compare against a saved study or comparison** keeps your study open and sets the file beside it. From a comparison file, choose **Saved** or **Current** by its stock and hold window.
- An incomplete or inconsistent file leaves the open study in place.

## When the requests do not match

A comparison needs the same requests in the same order. If they differ, the lab names the first mismatch and shows both values, or says which study is missing a request.

- With one mismatch, **Show request … in trace** selects its line.
- With several, expand **Review mismatched request positions** to see saved and current lines side by side. One insertion or deletion can shift every later request.
- **Use saved requests and compare** replaces your list with the saved one and reruns it at your stock and hold window. **Undo trace replacement** restores your list until your next edit, run or file choice.

After a manual edit, run **Compare policies** and select the saved file again.

## From a terminal

```sh
node bin/delayedbuy.mjs capacity requests.csv --stock 2 --hold 1440
node bin/delayedbuy.mjs capacity requests.csv --json > study.json
```

The JSON output opens in the lab.
