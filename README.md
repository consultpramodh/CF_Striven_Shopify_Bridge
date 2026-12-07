# Shopify ↔ Striven Bridge

A small Google Apps Script project bound to a Google Sheet, for Classic Fireplace. It runs alongside the old "Shopify/Striven SYNC" project until we switch over.

| File | Purpose |
|---|---|
| `apps-script/Config.gs` | Settings (`CONFIG`) and shared Shopify, Striven, sheet and email helpers |
| `apps-script/PriceSync.gs` | Feature 1: price sync |
| `apps-script/OrderSync.gs` | Feature 2: order sync |
| `apps-script/Menu.gs` | Menu and one-click setup |
| `tests/bridge.test.cjs` | 46 offline tests (`node tests/bridge.test.cjs`) |

## Feature 1: Price sync

**Sync: Striven → Shopify.** This uses the same rules as the existing, live-verified variance code.

- **Build variance** lists active Shopify products priced more than $0.01 *below* Striven's target. The target is **MAPPricing** when set, otherwise **Price**.
- Prices are only raised, never lowered. Sale items, zero targets and SKUs on more than one Striven item are skipped.
- Tick **Update Shopify?** on the rows you want changed, then run **Push ticked prices to Shopify**. Each push re-checks the live SKU, status, sale and price, changes only the price, and reads it back. At most 50 rows are pushed per run.

**Notify: manufacturer websites.** This only reports; it changes nothing.

- In **Manufacturer Sites**, add one row per manufacturer with its product-page pattern, e.g. `https://brand.com/products/{sku}`. You can use `{itemnumber}`, `{mpn}` (Striven ManufacturePart), `{upc}` or `{sku}`.
- Each page is built from the item's Manufacturer and SKU in the Striven data, then read weekly.
- Prices that differ from Striven's target or Shopify are emailed and listed in **Manufacturer Prices**.

## Feature 2: Order sync

Every hour, newly paid Shopify orders are added to the **Orders** sheet. Each one is then processed:

- **Customer:** found in the Striven customer and location data by **email**, then **phone**, then **address** (street plus postal code).
  - No match: a new Striven customer is created and recorded in **Created Customers**, so the customer's next order matches it.
  - Several matches: the order is marked **NEEDS ATTENTION** and you're emailed. Type the right Striven Customer ID in the sheet and set the Status back to `NEW`.
- **New customers** get marketing consent (custom field 694) = **Yes**, so they receive order notifications. Region is left blank.
- **Sales order:** named "Online Order #<number>", with each line matched to a Striven item by SKU. A SKU listing alternatives, such as "F60/CF60", is looked up whole and then part by part; it matches when the parts point to one Striven item. A line with no SKU (or one not in Striven) is matched by **Striven Item Name**, ignoring case, ™/®, the brand prefix and a trailing "(CODE)". It is used only when exactly one item matches, and is flagged "matched by name — please check" in the sheet and the email.
- **Shipping** goes on the delivery item for the order's type (`CONFIG.SHIPPING_ITEM_BY_TYPE`: Fireplace → FIREPLACE DELIVERY, BBQ → BBQ Delivery; an Item Number from the items tab, or an Item Id). Other types use `SHIPPING_ITEM_ID`.
- **Tax check:** after creating the order, the Striven total is read back and compared with the Shopify total. The email shows ✓ when they match within $0.05, or ! with the difference.
- **Never twice:** before creating, Striven is searched for sales orders created since 2 days before the Shopify order.
  - A sales order whose name contains the order number (e.g. "Online Order #1342", "Shopify 1342") means it is already in Striven: the row is linked to it (DONE) and nothing is created.
  - Any other recent sales order for the same customer holds the order as **NEEDS ATTENTION**. Type that SO number in **Striven SO** and set Status to `NEW` to link it, or set Status to `CREATE` to create a new one anyway.
  - A row that already has a Striven SO is never created again.
- Cancellations and refunds after an order is in Striven are handled by hand. The order type follows the highest-value line's ItemCategory (Hearth uses example SO 28153, BBQ uses example SO 25232). The Shopify order is then tagged `striven-so-<number>`.

`CONFIG.ORDER_MODE = 'TEST'` (the default) writes nothing. Instead, the sheet shows what *would* happen for each order.

## Setup

1. Create a new Google Sheet. Open **Extensions → Apps Script** and paste in the four `.gs` files.
2. In **Project Settings → Script Properties**, add the Shopify and Striven keys listed at the top of `Config.gs`.
3. Striven data is read from the existing Striven Items, Customers and Customer Locations tabs. No report links are needed. By default `CONFIG` points at the current Shopify/Striven SYNC sheet; change `STRIVEN_DATA_SPREADSHEET_ID` to move to the Data Hub later.
4. Reload the sheet and run **Shopify ↔ Striven → Self-test (read-only)**. Every line should be ✅. Then run **Setup**.
5. Before setting `ORDER_MODE` to `LIVE`, run **Order Sync → Check Striven field names**. Make sure `customerPayload_` and `salesOrderPayload_` in `OrderSync.gs` use the field names your Striven account returns; they were confirmed against Striven on 2026-11-30.

### Manufacturer Sites: starter rows

These came from searching the manufacturers' own Canadian sites (2026-11-30). The Manufacturer cell must match the Striven **Manufacturer** column exactly. `{mpn}` is Striven's ManufacturePart (falls back to the Item Number). After **Check manufacturer websites** runs, **Manufacturer Prices → Status** shows which rows work: `OK`, `No price found on page` or `Page error`.

| Manufacturer | Product URL | Price Pattern | Notes |
|---|---|---|---|
| GOZNEY INC - US | `https://ca.gozney.com/search/suggest.json?q={mpn}&resources[type]=product&resources[limit]=1&resources[options][fields]=variants.sku` | `"price":"([0-9.]+)"` | Shopify store with CAD prices, searched by SKU. Likely the most reliable row (not yet tested live). |
| Wolf Steel Ltd. | `find:https://www.napoleon.com/en/ca/ https://www.napoleon.com/en/ca/barbecues/view-all?page={page} https://www.napoleon.com/en/ca/fireplaces/view-all?page={page} https://www.napoleon.com/sitemap.xml` | `(?:MSRP\|Starting at)[^0-9$]{0,10}\$\s*([0-9,]+(?:\.[0-9]{2})?)\*?\s*CAD` | Napoleon (main vendor). Its CA URLs end in the model code (`…/oakville-x4-gdix4n-1` = GDIX4N-1), so the script collects the CA product links from the barbecue and fireplace listings and the sitemap (kept in **Manufacturer Links** for a week), matches each Striven ManufacturePart / Item Number / Shopify SKU to the end of a link, and reads the first `MSRP $… CAD` or `Starting at $…*CAD`. USD accessory prices are ignored. Products with no CA page show `Product page not found on site`. |
| ~~TRAEGER PELLET GRILLS CANADA INC~~ | removed | | The search page showed the same $179.99 for every product; not usable. |

Other high-volume manufacturers in Striven (The Foundry, National Energy Equipment, Valor, Powrmatic, Ortal, Crown Verity, Urban Hearth, Lynx, Stûv, Solas, Dimplex, Eno) don't publish online prices on their own sites; they sell through dealers. Leave them out; the variance check against Striven MAP still covers them.

### Web price check (Claude + web search)

Napoleon's site can't be read reliably page by page, so for each product the script asks Claude (`claude-opus-5-5` with the web search and web fetch tools) to find:
- the **official Canadian price** on the manufacturer's site, and
- up to five **Canadian competitors'** prices (classicfireplace.ca is excluded).

Claude must use the exact model code and read every price from a page it found; it answers `null` when no price is shown.

- **Which products:** only products **published on the online store** (shop.classicfireplace.ca) whose Striven Manufacturer is in `CONFIG.WEB_PRICE_MANUFACTURERS` (default `Wolf Steel Ltd.`), most expensive first. Set `WEB_PRICE_ONLY_AVAILABLE: true` to also skip products that cannot be bought right now. Each product is re-checked every 30 days (`WEB_PRICE_RECHECK_DAYS`).
- **When:** `webPriceCheck` runs hourly. It sends 100 products (`WEB_PRICE_PER_RUN`) as one Message Batch (half the token price, no timeouts); the next hourly run collects the answers and immediately sends the next 100, until every product has a price. Products with no price found are retried. **Price Sync → Web price check: send / collect now** does the same on demand.
- **Results:** the **Web Prices** tab holds the official price and link, the lowest competitor (and the others), confidence and notes. **Flag** lists any Shopify or Striven price that differs from the official price, and any competitor at least 2% below our Shopify price. Flagged products are emailed. It never changes prices.
- **Setup:** add Script Property `ANTHROPIC_API_KEY` (an Anthropic API key from console.anthropic.com), then run **Setup** again to add the hourly trigger. **Self-test** checks the key.
- **Cost (estimate):** about US$0.10–0.15 per product (up to 5 searches at US$10 per 1,000, plus tokens at batch prices), so roughly US$2.50–4 a day at 25 products. Lower `WEB_PRICE_PER_RUN` or `WEB_PRICE_MAX_SEARCHES`, or set `WEB_PRICE_EFFORT: 'low'`, to spend less.
- Products Claude couldn't answer (error, declined, or no JSON) show `Not checked: …` and are retried next time.
