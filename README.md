# Shopify ↔ Striven Bridge

A small Google Apps Script project bound to a Google Sheet, for Classic Fireplace. It runs alongside the old "Shopify/Striven SYNC" project until we switch over.

| File | Purpose |
|---|---|
| `apps-script/Config.gs` | Settings (`CONFIG`) and shared Shopify, Striven, sheet and email helpers |
| `apps-script/PriceSync.gs` | Feature 1: price sync |
| `apps-script/OrderSync.gs` | Feature 2: order sync |
| `apps-script/Menu.gs` | Menu and one-click setup |
| `tests/bridge.test.cjs` | 19 offline tests (`node tests/bridge.test.cjs`) |

## Feature 1: Price sync

Everything comes from the Striven items data: **Manufacturer**, **Item Number / SKU**, **UPC**, **Price** and **MAPPricing**.

1. In **Manufacturer Sites**, add one row per manufacturer with its product-page pattern, e.g. `https://brand.com/products/{sku}`. You can use `{sku}`, `{itemnumber}` and `{upc}`. Add a **Price Pattern** only for sites that need one.
2. **Read manufacturer prices** builds the page for every Shopify product and reads its price into **Manufacturer Prices**.
3. **Run price check** compares Shopify, Striven and the manufacturer price. The manufacturer price is the website price, or Striven's **MAP** when no website price is found. Only the mismatches go into **Price Check**, and a summary is emailed.
4. Tick **Approve** on the rows you want changed, then run **Push approved prices to Shopify**. It re-checks each live price first and reads it back afterwards.

Prices are never changed without your approval. Striven prices are reported, not changed.

## Feature 2: Order sync

Every 15 minutes, newly paid Shopify orders are added to the **Orders** sheet. Each one is then processed:

- **Customer:** found in the Striven customer and location data by **email**, then **phone**, then **address** (street plus postal code).
  - No match: a new Striven customer is created and recorded in **Created Customers**, so the customer's next order matches it.
  - Several matches: the order is marked **NEEDS ATTENTION** and you're emailed. Type the right Striven Customer ID in the sheet and set the Status back to `NEW`.
- **Sales order:** each line is matched to a Striven item by SKU and a sales order is created. The Shopify order is then tagged `striven-so-<number>`.

`CONFIG.ORDER_MODE = 'TEST'` (the default) writes nothing. Instead, the sheet shows what *would* happen for each order.

## Setup

1. Create a new Google Sheet. Open **Extensions → Apps Script** and paste in the four `.gs` files.
2. In **Project Settings → Script Properties**, add the Shopify and Striven keys listed at the top of `Config.gs`.
3. Striven data is read from the existing Striven Items, Customers and Customer Locations tabs. No report links are needed. By default `CONFIG` points at the current Shopify/Striven SYNC sheet; change `STRIVEN_DATA_SPREADSHEET_ID` to move to the Data Hub later.
4. Reload the sheet and run **Shopify ↔ Striven → Setup**.
5. Before setting `ORDER_MODE` to `LIVE`, run **Order Sync → Check Striven field names**. Make sure `customerPayload_` and `salesOrderPayload_` in `OrderSync.gs` use the field names your Striven account returns; they haven't been confirmed against Striven yet.
