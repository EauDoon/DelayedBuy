# Earlier rehearsals

These smaller demos came before the merchant sandbox. Each keeps its own data.

## Rehearse the last unit

[24-hour reservation](https://eaudoon.github.io/DelayedBuy/#reservation). Request the S$180 lamp as both shoppers. The merchant can accept only one at a time. Acceptance locks the price for 24 hours. A return visit, shopper cancellation, merchant release or expiry frees the unit. No purchase is created.

## Read the rehearsal map

[Rehearsal map](https://eaudoon.github.io/DelayedBuy/#map). Each block is a module, linked to its source, dependencies and demo view. Rotate it with the buttons, or read the text view.

## Try the demo-funded checkout

[Checkout](https://eaudoon.github.io/DelayedBuy/#checkout). Switch between the SGD card and the USDC wallet, choose a waiting period and create a demo hold. This older workflow reserves no stock and does not expire on its own. Only confirmation records a simulated purchase. Refunds return to the original funding source, and SGD and USDC are never added together.

## Compare the cost of waiting

[Report](https://eaudoon.github.io/DelayedBuy/#report). The report compares 64 modeled card-funded scenarios and a separate fixed card-versus-wallet example. The assumptions are in [`economics/`](../economics/). It does not estimate actual conversion or offer an investment return.
