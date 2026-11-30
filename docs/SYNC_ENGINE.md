# Sync Engine (SSX) — Shopify ↔ Striven

The Sync Engine is a queue-based replacement for the manual Order Bridge, plus item-ID matching and inventory sync. It lives in `sync_engine/` as six new Apps Script files for the existing bound project `Shopify/Striven SYNC`. It does not replace or change any existing file except `02. Menu.gs`, which gains one submenu line.

Every write is off by default. Once installed, the engine runs in **SHADOW** mode: it reads Shopify, checks every order, and reports what it would do, but it never writes to Striven or Shopify.

## What it fixes

| Gap (from the analysis) | How SSX handles it |
|---|---|
| Order code exists only in Apps Script | `.github/workflows/capture-live-source.yml` pulls the live project into the `live-capture` branch every day. It refuses to run on a public repo and scans for credentials before committing. |
| Orders only move when someone clicks a menu | A trigger runs `ssxRunOrderCycle` every 15 minutes. It reads orders by an `updated_at` cursor with a 5-minute overlap. |
| No queue or checkpoints (issue #65) | `SSX_Orders` holds one row per Shopify order, with an explicit state, attempts, next retry time, last error and fingerprint. |
| Duplicate risk / no durable ID | Before every create, SSX checks for the Shopify tag `striven-so-<n>`, then for a Striven SO whose name carries the marker `Shopify #<order>`. If that search can't be proven complete, nothing is created. |
| Can't mark Shopify with the Striven SO | After read-back verification, SSX adds the `striven-so-<number>` tag to the Shopify order (needs the `write_orders` scope). |
| Only 39% of SKUs match | `ssxRunItemReconciliation` reads **every** variant through the Admin API, including drafts and unlisted products, and classifies each one in `SSX_Item_Map`. It can optionally store the Striven Item ID in the variant metafield `striven.item_id`. |
| No inventory sync | `ssxRunInventoryCycle` copies Striven on-hand to Shopify "available". `PLAN` mode writes a report only; `APPLY` uses compare-and-set and is capped per run. |
| Stale customer copy → duplicate customers | Customers are matched by unique email (or by unique phone, which then needs approval), then confirmed live in Striven. SSX **never creates customers**. |
| Cancellations/refunds after push go unnoticed | The order moves to `CHANGED_AFTER_PUSH` and an alert email is sent. Striven is never changed automatically. |
| No failure alerts | Alerts go to `SSX_ALERT_EMAILS`, and an hourly health check runs. Identical alerts are suppressed for 6 hours. |

## Order states

```
NEW ──► WAITING (unpaid; rechecked each cycle)
  │
  ├──► SKIPPED (test, cancelled, skip tag, created before cutover)
  ├──► NEEDS_REVIEW (unknown/ambiguous SKU or customer, totals mismatch, shipping item missing,
  │                  stale snapshot, incomplete duplicate check)  ── operator fixes ──► re-evaluated
  └──► READY (valid; shadow mode, or awaiting Approve tick)
          │
          ▼
       PUSHING ──► duplicate found ──► CREATED (adopted)
          │                               │
          ├── Striven 4xx ──► FAILED      ▼
          ├── 429/5xx/network ──► RETRY (5, 10, 20… min, max SSX_MAX_ATTEMPTS)
          └── created ──► CREATED ──► VERIFIED (read back) ──► DONE (Shopify tagged)

Any pushed order later cancelled / refunded / edited ──► CHANGED_AFTER_PUSH (alert)
```

Operator columns in `SSX_Orders`:
- **Approve** — tick it to push (APPROVAL mode, or phone-only matches).
- **Override Customer ID** / **Override Contact ID** — resolve unknown or ambiguous customers.

To fix an item, set a row in `SSX_Item_Map` to `Match Status = MANUAL` with a `Striven Item ID`. Reconciliation keeps MANUAL rows when it reruns.

## Rollout

Each step is reversible. Don't skip the verification steps: two Striven details can't be confirmed from outside, because Striven doesn't publish its API reference.

1. **Make this repository private.** Then add the `CLASPRC_JSON` secret and run *Capture live Apps Script source*. The captured legacy files show how the current bridge builds sales orders.
2. **Install (no behaviour change).** On a computer with Node.js, from a checkout of this branch:
   ```bash
   npm install -g @google/clasp
   ```
   ```bash
   clasp login
   ```
   ```bash
   bash scripts/install_ssx.sh
   ```
   That is a dry run. If it looks right, run the installer again with `--apply`:
   ```bash
   bash scripts/install_ssx.sh --apply
   ```
   The installer:
   - pulls the live project and saves a private backup under `~/ssx-backups/`;
   - adds the six `sync_engine` files;
   - inserts one guarded submenu line into the **live** `02. Menu` file, keeping any live edits;
   - pushes, then pulls again and checks every file's hash.

   It stops without pushing if the live menu isn't in the expected shape. If you can't use clasp, paste the six files into the Apps Script editor by hand, and add the `ssxBuildMenu_` line shown in `live_replacements/02. Menu.gs`.

   Then reload the spreadsheet and run **Sync Engine (SSX) → Setup / Repair SSX Sheets**.
3. **Configure.** Set `SSX_ALERT_EMAILS`. Add an **Item ID** column to the Striven Items report; SSX needs it next to `ItemNumber`. Confirm that `Striven_Customers` has Customer ID and Email columns.
4. **Validate queries.** Run **Validate Shopify Queries (read-only)**. Every line must say `OK`. This checks the GraphQL fields against your live store and API version.
5. **Shadow run.** Run **Install Triggers** and leave it for 1–2 weeks. Compare `SSX_Orders` against what the legacy bridge actually pushed. Work down the `NEEDS_REVIEW` reasons; they are your real data-quality backlog.
6. **Item reconciliation.** Review `SSX_Item_Map` and fix UNMATCHED, AMBIGUOUS and CONFLICT rows. When the map is trusted, optionally set `SSX_ITEM_MAP_WRITE=true`.
7. **Verify the SO payload.** Run **Capture Striven SO Shape** on a sales order the legacy bridge created. Compare the field names with `SSX.STRIVEN_SO_FIELDS_DEFAULT` (or the legacy code from step 1). Fix any differences with `SSX_STRIVEN_SO_FIELDS_JSON`, then set `SSX_STRIVEN_SO_PAYLOAD_VERIFIED=true`.
8. **Shopify scopes.** Re-authorize the app with `write_orders`, for writeback tags. Without it, orders still complete, with a note.
9. **Cutover.** Stop the legacy bridge's push step. Set `SSX_CUTOVER_AT` to now (ISO time) and `SSX_ORDER_MODE=APPROVAL`. Approve the first orders one at a time and check each one in Striven.
10. **AUTO.** After a clean run of approved orders, set `SSX_ORDER_MODE=AUTO`. Phone-only customer matches still wait for approval.
11. **Inventory (optional).** Add an on-hand column to the Striven Items report. Set `SSX_SHOPIFY_LOCATION_ID`, then `SSX_INVENTORY_MODE=PLAN`. Review `SSX_Inventory_Plan`, then switch to `APPLY`.

To roll back, set `SSX_ORDER_MODE=OFF` (or run **Remove Triggers**). Removing the SSX triggers leaves the legacy triggers untouched.

## Script Properties

| Property | Default | Meaning |
|---|---|---|
| `SSX_ORDER_MODE` | `SHADOW` | `OFF`, `SHADOW` (validate only), `APPROVAL` (push ticked rows), `AUTO` |
| `SSX_CUTOVER_AT` | — | ISO time. Orders created earlier belong to the legacy bridge. **Required for any write.** |
| `SSX_STRIVEN_SO_PAYLOAD_VERIFIED` | `false` | Must be `true` before any SO create (rollout step 7) |
| `SSX_STRIVEN_SO_FIELDS_JSON` | — | Overrides SO field names, e.g. `{"lineQuantity":"Quantity"}` |
| `SSX_STRIVEN_SO_STATUS_ID` | `19` | Status for new SOs (19 = Quoted, 22 = Approved, per cf_taskmapping) |
| `SSX_SHIPPING_ITEM_ID` | — | Striven item used for Shopify shipping charges |
| `SSX_ALLOWED_FINANCIAL_STATUSES` | `PAID,PARTIALLY_PAID` | Other statuses wait |
| `SSX_SKIP_TAGS` | `no-striven,striven-skip` | Shopify tags that exclude an order |
| `SSX_CURRENCY` | `CAD` | Other currencies go to review |
| `SSX_TOTALS_TOLERANCE_CENTS` | `2` | Allowed rounding from discount allocation |
| `SSX_ORDER_LOOKBACK_DAYS` | `7` | First-run window and cursor floor |
| `SSX_MAX_ORDERS_PER_RUN` / `SSX_MAX_ATTEMPTS` / `SSX_TIME_BUDGET_MS` | 25 / 5 / 270000 | Run limits |
| `SSX_SOURCE_MAX_AGE_HOURS` | `24` | Maximum age of the Striven_Items snapshot |
| `SSX_WRITEBACK_TAGS` | `true` | Tag Shopify orders with `striven-so-<n>` |
| `SSX_ITEM_MAP_WRITE` | `false` | Write the `striven.item_id` variant metafield |
| `SSX_METAFIELD_NAMESPACE` / `SSX_METAFIELD_KEY` | `striven` / `item_id` | Metafield location |
| `SSX_INVENTORY_MODE` | `OFF` | `OFF`, `PLAN`, `APPLY` |
| `SSX_SHOPIFY_LOCATION_ID` | — | `gid://shopify/Location/...` for inventory |
| `SSX_INVENTORY_MAX_CHANGES` | `50` | Inventory writes per run |
| `SSX_INVENTORY_COMPARE_FIELD` | `changeFromQuantity` | Compare-and-set field name for your API version |
| `SSX_ALERT_EMAILS` | — | Comma-separated alert recipients |
| `SSX_SHOPIFY_API_VERSION` | `2026-07` | Admin API version |
| `SSX_STRIVEN_CLIENT_ID` / `SSX_STRIVEN_CLIENT_SECRET` | — | Optional: lets SSX refresh its own Striven token |

Existing properties are reused: `SHOPIFY_STORE_DOMAIN`, the Shopify OAuth token (via `getValidShopifyAdminAccessToken_`), the Striven token, and the price bridge's `PRICE_BRIDGE_SOURCE_STATE` / `PRICE_BRIDGE_SOURCE_COMPLETED_AT`.

## Not yet confirmed

- **Striven `POST /v1/sales-orders` field names.** Searching, reading orders, customers and contacts uses endpoints already proven in `cf_taskmapping`. The create body does not. Rollout step 7 closes this.
- **Shopify GraphQL fields** were written against the 2026-07 Admin API without live schema access. Rollout step 4 checks them read-only. The inventory compare field is configurable for the same reason.
- **Tax.** SSX sends lines as taxable or not and lets Striven calculate tax. Shopify's tax lines go into the SO notes. Read-back flags any difference over $0.05 between the Striven and Shopify totals.
- **Payments, refunds and deposits** are not posted to Striven. Refunds and cancellations after a push are flagged for manual handling.

## Tests

```bash
node tests/ssx_engine.test.cjs
```

39 isolated tests run against mocked Sheets, Shopify and Striven. They cover the safety gates, idempotency and crash recovery, the retry, review and failure classes, validation rules, customer and item resolution, reconciliation, inventory planning and compare-and-set, health checks, alerts, triggers and log redaction. `.github/workflows/tests.yml` runs this suite and the 40-test price bridge suite on every push.
