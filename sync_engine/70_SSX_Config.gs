/************************************************************
 * APPS SCRIPT: 70_SSX_Config.gs
 * PROJECT: Shopify-Striven Bridge — Sync Engine (SSX)
 *
 * Purpose:
 * Central configuration for the queue/checkpoint sync engine.
 * Every setting is a Script Property with a safe default, so the
 * engine can be installed without changing live behaviour.
 *
 * Safety defaults:
 * - SSX_ORDER_MODE = SHADOW     (read + validate only, no Striven writes)
 * - SSX_INVENTORY_MODE = OFF
 * - SSX_ITEM_MAP_WRITE = false  (no Shopify metafield writes)
 * - Striven sales-order creation is refused until
 *   SSX_STRIVEN_SO_PAYLOAD_VERIFIED = true (see docs/SYNC_ENGINE.md).
 *
 * All SSX globals use the ssx / SSX_ prefix so they cannot collide
 * with functions in the existing (uncaptured) order-bridge files.
 ************************************************************/

const SSX = Object.freeze({
  VERSION: '1.0.0',

  STRIVEN_BASE_URL: 'https://api.striven.com',
  SHOPIFY_API_VERSION_DEFAULT: '2026-07',

  SHEETS: Object.freeze({
    ORDERS: 'SSX_Orders',
    ITEM_MAP: 'SSX_Item_Map',
    INVENTORY: 'SSX_Inventory_Plan',
    LOG: 'SSX_Log',
    // Existing snapshots maintained by 40. Report_Refresh.gs
    STRIVEN_ITEMS: 'Striven_Items',
    STRIVEN_CUSTOMERS: 'Striven_Customers'
  }),

  ORDER_MODES: Object.freeze(['OFF', 'SHADOW', 'APPROVAL', 'AUTO']),
  INVENTORY_MODES: Object.freeze(['OFF', 'PLAN', 'APPLY']),

  // Order lifecycle. Terminal states are never re-processed automatically.
  STATE: Object.freeze({
    NEW: 'NEW',
    WAITING: 'WAITING',                 // e.g. payment not yet captured
    NEEDS_REVIEW: 'NEEDS_REVIEW',       // business validation failed; operator action
    READY: 'READY',                     // valid; awaiting approval (APPROVAL mode)
    PUSHING: 'PUSHING',                 // create in flight (crash-safe: duplicate check first)
    CREATED: 'CREATED',                 // Striven SO exists, not yet read back
    VERIFIED: 'VERIFIED',               // read back from Striven, writeback pending
    DONE: 'DONE',                       // verified + Shopify writeback complete
    RETRY: 'RETRY',                     // transport failure; retried with backoff
    FAILED: 'FAILED',                   // max attempts or unrecoverable error
    SKIPPED: 'SKIPPED',                 // test / cancelled / excluded / pre-cutover
    CHANGED_AFTER_PUSH: 'CHANGED_AFTER_PUSH' // cancelled/refunded/edited after Striven SO exists
  }),

  TERMINAL_STATES: Object.freeze(['DONE', 'FAILED', 'SKIPPED', 'CHANGED_AFTER_PUSH']),

  ORDER_HEADERS: Object.freeze([
    'Shopify Order ID', 'Order', 'Created At', 'Updated At', 'Customer Email', 'Customer Name',
    'Total', 'Currency', 'Financial Status', 'State', 'Reason', 'Approve',
    'Override Customer ID', 'Override Contact ID',
    'Striven Customer ID', 'Striven Contact ID', 'Striven SO ID', 'Striven SO Number',
    'Attempts', 'Next Attempt At', 'Last Error', 'Fingerprint', 'Last Run At'
  ]),

  ITEM_MAP_HEADERS: Object.freeze([
    'Shopify Variant ID', 'SKU', 'Product Title', 'Product Status', 'Striven Item ID',
    'Striven Item Number', 'Match Source', 'Match Status', 'Metafield Value', 'Inventory Item ID', 'Checked At'
  ]),

  INVENTORY_HEADERS: Object.freeze([
    'Inventory Item ID', 'SKU', 'Striven Item ID', 'Striven On Hand', 'Shopify Available',
    'Delta', 'Action', 'Result', 'Planned At'
  ]),

  LOG_HEADERS: Object.freeze(['Time', 'Run', 'Level', 'Event', 'Order', 'Detail']),
  LOG_MAX_ROWS: 5000,

  // Header candidates for existing Striven report snapshots (report
  // column names vary). The first header present wins.
  COLUMNS: Object.freeze({
    ITEM_NUMBER: ['ItemNumber', 'Item Number', 'ItemsSKU', 'SKU'],
    ITEM_ID: ['ItemID', 'ItemId', 'Item ID', 'Id', 'ID'],
    ITEM_ON_HAND: ['QtyOnHand', 'Qty On Hand', 'OnHand', 'On Hand', 'QuantityOnHand', 'Quantity On Hand'],
    CUSTOMER_ID: ['Customer ID', 'CustomerID', 'CustomerId', 'Id', 'ID'],
    CUSTOMER_NAME: ['Customer Name', 'CustomerName', 'Name'],
    CUSTOMER_EMAIL: ['Email', 'Customer Email', 'Primary Email', 'EmailAddress', 'Email Address'],
    CUSTOMER_PHONE: ['Phone', 'Primary Phone', 'Phone Number', 'PhoneNumber', 'Mobile']
  }),

  // Field names for POST /v1/sales-orders. The names below are NOT yet
  // confirmed (Striven does not publish its reference publicly). Confirm
  // them against a real order with ssxCaptureStrivenOrderShape(), then
  // override with SSX_STRIVEN_SO_FIELDS_JSON if any differ.
  STRIVEN_SO_FIELDS_DEFAULT: Object.freeze({
    orderName: 'OrderName',
    customer: 'Customer',          // { Id }
    contact: 'Contact',            // { Id }
    status: 'Status',              // { Id }
    orderDate: 'OrderDate',
    poNumber: 'CustomerPONumber',
    notes: 'Notes',
    lineItems: 'LineItems',
    lineItem: 'Item',              // { Id }
    lineDescription: 'Description',
    lineQuantity: 'Qty',
    linePrice: 'Price',
    lineTaxable: 'IsTaxable',
    orderTotal: ['OrderTotal', 'Total', 'GrandTotal']
  }),

  TRIGGER_HANDLERS: Object.freeze(['ssxRunOrderCycle', 'ssxRunItemReconciliation', 'ssxRunHealthCheck', 'ssxRunInventoryCycle'])
});


/**
 * Reads the live configuration. Invalid values fall back to the safe default
 * and are reported in `warnings` (surfaced by the health check).
 */
function ssxConfig_() {
  const p = PropertiesService.getScriptProperties();
  const get = function (k, d) { const v = p.getProperty(k); return v === null || v === undefined || v === '' ? d : String(v); };
  const num = function (k, d, min, max) {
    const n = Number(get(k, d));
    return Number.isFinite(n) && n >= min && n <= max ? n : d;
  };
  const bool = function (k) { return /^(true|yes|1)$/i.test(get(k, 'false')); };
  const list = function (k, d) { return get(k, d).split(',').map(function (s) { return s.trim(); }).filter(Boolean); };
  const warnings = [];

  let orderMode = get('SSX_ORDER_MODE', 'SHADOW').toUpperCase();
  if (SSX.ORDER_MODES.indexOf(orderMode) === -1) { warnings.push('Invalid SSX_ORDER_MODE; using SHADOW.'); orderMode = 'SHADOW'; }
  let inventoryMode = get('SSX_INVENTORY_MODE', 'OFF').toUpperCase();
  if (SSX.INVENTORY_MODES.indexOf(inventoryMode) === -1) { warnings.push('Invalid SSX_INVENTORY_MODE; using OFF.'); inventoryMode = 'OFF'; }

  let soFields = Object.assign({}, SSX.STRIVEN_SO_FIELDS_DEFAULT);
  const override = get('SSX_STRIVEN_SO_FIELDS_JSON', '');
  if (override) {
    try { soFields = Object.assign(soFields, JSON.parse(override)); }
    catch (e) { warnings.push('SSX_STRIVEN_SO_FIELDS_JSON is not valid JSON; defaults used.'); }
  }

  const cutover = get('SSX_CUTOVER_AT', '');
  if (cutover && isNaN(Date.parse(cutover))) warnings.push('SSX_CUTOVER_AT is not an ISO date.');

  const shopifyVersion = get('SSX_SHOPIFY_API_VERSION', SSX.SHOPIFY_API_VERSION_DEFAULT);
  if (!/^\d{4}-(01|04|07|10)$/.test(shopifyVersion)) warnings.push('Invalid SSX_SHOPIFY_API_VERSION.');

  return {
    orderMode: orderMode,
    inventoryMode: inventoryMode,
    shopifyApiVersion: shopifyVersion,
    lookbackDays: num('SSX_ORDER_LOOKBACK_DAYS', 7, 1, 60),
    maxOrdersPerRun: num('SSX_MAX_ORDERS_PER_RUN', 25, 1, 100),
    maxAttempts: num('SSX_MAX_ATTEMPTS', 5, 1, 20),
    timeBudgetMs: num('SSX_TIME_BUDGET_MS', 270000, 30000, 330000),
    heartbeatStaleMinutes: num('SSX_HEARTBEAT_STALE_MINUTES', 120, 15, 1440),
    totalsToleranceCents: num('SSX_TOTALS_TOLERANCE_CENTS', 2, 0, 500),
    sourceMaxAgeHours: num('SSX_SOURCE_MAX_AGE_HOURS', 24, 1, 168),
    // Orders created before cutover belong to the legacy bridge.
    cutoverAt: cutover && !isNaN(Date.parse(cutover)) ? new Date(cutover).toISOString() : '',
    currency: get('SSX_CURRENCY', 'CAD').toUpperCase(),
    allowedFinancial: list('SSX_ALLOWED_FINANCIAL_STATUSES', 'PAID,PARTIALLY_PAID').map(function (s) { return s.toUpperCase(); }),
    skipTags: list('SSX_SKIP_TAGS', 'no-striven,striven-skip').map(function (s) { return s.toLowerCase(); }),
    soPayloadVerified: bool('SSX_STRIVEN_SO_PAYLOAD_VERIFIED'),
    soFields: soFields,
    soStatusId: num('SSX_STRIVEN_SO_STATUS_ID', 19, 1, 1e9), // 19 = Quoted (from cf_taskmapping)
    shippingItemId: num('SSX_SHIPPING_ITEM_ID', 0, 0, 1e12),
    writebackTags: get('SSX_WRITEBACK_TAGS', 'true') !== 'false',
    itemMapWrite: bool('SSX_ITEM_MAP_WRITE'),
    metafieldNamespace: get('SSX_METAFIELD_NAMESPACE', 'striven'),
    metafieldKey: get('SSX_METAFIELD_KEY', 'item_id'),
    shopifyLocationId: get('SSX_SHOPIFY_LOCATION_ID', ''),
    inventoryMaxChangesPerRun: num('SSX_INVENTORY_MAX_CHANGES', 50, 1, 250),
    alertEmails: list('SSX_ALERT_EMAILS', ''),
    warnings: warnings
  };
}


/** True when an order may be written to Striven in the current mode. */
function ssxCanWriteOrders_(cfg) {
  return (cfg.orderMode === 'APPROVAL' || cfg.orderMode === 'AUTO') && cfg.soPayloadVerified && !!cfg.cutoverAt;
}
