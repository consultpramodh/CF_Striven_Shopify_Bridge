/** Menu.gs — the spreadsheet menu and one-time setup. */

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Shopify ↔ Striven')
    .addSubMenu(SpreadsheetApp.getUi().createMenu('Price Sync')
      .addItem('Build variance (Shopify below Striven)', 'buildVariance')
      .addItem('Push ticked prices to Shopify', 'pushApprovedPrices')
      .addSeparator()
      .addItem('Check manufacturer websites (notify only)', 'checkManufacturerPrices')
      .addItem('Web price check: send / collect now (Claude web search)', 'webPriceCheckNow'))
    .addSubMenu(SpreadsheetApp.getUi().createMenu('Order Sync')
      .addItem('Sync orders now', 'syncOrders')
      .addItem('Re-apply contact & addresses (selected DONE row)', 'reapplyContactAndAddresses')
      .addItem('Send test email (selected DONE row)', 'sendTestOrderEmail')
      .addItem('Check Striven field names (read-only)', 'checkStrivenFieldNames')
      .addSeparator()
      .addItem('Suggest SKUs for products without one (read-only)', 'suggestSkus')
      .addItem('Suggest SKUs for one vendor (read-only)', 'suggestSkusForVendor')
      .addItem('Set ticked SKUs in Shopify', 'pushSkus'))
    .addSeparator()
    .addItem('Self-test (read-only)', 'selfTest')
    .addItem('Setup (sheets + schedule)', 'setup')
    .addToUi();
}

/**
 * Creates the sheets and the schedule:
 *   Variance  daily 6–7am    Manufacturer websites  weekly, Monday 5–6am    Order sync  every hour
 *   Web price check  hourly (sends one batch a day, collects results) — only when ANTHROPIC_API_KEY is set
 */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss.getSheetByName(SHEETS.MFR_SITES)) writeSheet_(SHEETS.MFR_SITES, MFR_SITE_HEADERS, []);
  if (!ss.getSheetByName(SHEETS.ORDERS)) writeSheet_(SHEETS.ORDERS, ORDER_HEADERS, []);
  const handlers = ['buildVariance', 'checkManufacturerPrices', 'syncOrders', 'webPriceCheck'];
  ScriptApp.getProjectTriggers().forEach(function (t) { if (handlers.indexOf(t.getHandlerFunction()) !== -1) ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('buildVariance').timeBased().everyDays(1).atHour(6).create();
  ScriptApp.newTrigger('checkManufacturerPrices').timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(5).create();
  ScriptApp.newTrigger('syncOrders').timeBased().everyHours(1).create();
  if (secret_('ANTHROPIC_API_KEY')) ScriptApp.newTrigger('webPriceCheck').timeBased().everyHours(1).create();
  log_('Setup complete. Order mode: ' + CONFIG.ORDER_MODE);
}

/**
 * Read-only check of everything the two features need. Writes nothing to Shopify or Striven.
 * Shows a pass/fail list and records it in the Log sheet.
 */
function selfTest() {
  const results = [];
  const check = function (name, fn) {
    try { results.push('✅ ' + name + (function (r) { return r ? ': ' + r : ''; })(fn())); }
    catch (e) { results.push('❌ ' + name + ': ' + e.message); }
  };
  const p = PropertiesService.getScriptProperties();
  check('Script Properties', function () {
    const missing = [];
    if (!secret_('SHOPIFY_DOMAIN')) missing.push('SHOPIFY_STORE_DOMAIN');
    if (!secret_('SHOPIFY_TOKEN') && !(secret_('SHOPIFY_CLIENT_ID') && secret_('SHOPIFY_CLIENT_SECRET'))) missing.push('SHOPIFY_ADMIN_ACCESS_TOKEN');
    if (!(secret_('STRIVEN_CLIENT_ID') && secret_('STRIVEN_CLIENT_SECRET')) && !secret_('STRIVEN_ACCESS_TOKEN')) missing.push('Striven_CLIENT_ID + Striven_CLIENT_SECRET');
    if (missing.length) throw new Error('missing ' + missing.join(', '));
    return 'all set';
  });
  check('Shopify connection', function () {
    const d = shopify_('{ shop { name } productVariants(first: 1) { nodes { id } } }');
    return 'connected to "' + d.shop.name + '"';
  });
  check('Striven connection', function () {
    strivenToken_(true);
    return secret_('STRIVEN_CLIENT_ID') ? 'token received using Striven_CLIENT_ID' : 'using saved STRIVEN_ACCESS_TOKEN (may expire)';
  });
  const columns = function (tab, needed) {
    const rows = readStriven_(tab);
    const missing = needed.filter(function (names) { return !names.some(function (n) { return rows[0][n] !== undefined; }); }).map(function (n) { return n[0]; });
    if (missing.length) throw new Error(rows.length + ' rows, but missing column(s): ' + missing.join(', ') + '. Columns found: ' + Object.keys(rows[0]).join(', '));
    return rows.length + ' rows';
  };
  check('Striven items tab "' + CONFIG.STRIVEN_ITEMS_TAB + '"', function () {
    return columns(CONFIG.STRIVEN_ITEMS_TAB, [['Id', 'ItemId', 'ItemID', 'Item ID'], ['ItemNumber', 'Item Number'], ['Price', 'ItemPrice', 'Item Price'],
      ['MAPPricing', 'MAP Pricing', 'MAPPrice', 'MAP Price'], ['Manufacturer', 'ManufacturerName', 'Manufacturer Name']]);
  });
  check('Striven customers tab "' + CONFIG.STRIVEN_CUSTOMERS_TAB + '"', function () {
    return columns(CONFIG.STRIVEN_CUSTOMERS_TAB, [['CustomerId', 'Customer ID'], ['Number', 'CustomerNumber'], ['PrimaryContactPrimaryEmail', 'Email'],
      ['PrimaryPhone', 'Phone'], ['AddressFullAddress', 'Address 1']]);
  });
  check('Striven locations tab "' + CONFIG.STRIVEN_LOCATIONS_TAB + '"', function () {
    return columns(CONFIG.STRIVEN_LOCATIONS_TAB, [['CustomerNumber', 'Customer Number', 'CustomerId'], ['AddressFullAddress', 'Address 1'], ['AddressZip', 'Postal Code']]);
  });
  check('Claude API key (web price check)', function () {
    if (!secret_('ANTHROPIC_API_KEY')) return 'not set — web price check is off';
    claude_('get', '/v1/models/' + CONFIG.WEB_PRICE_MODEL);
    return 'works (' + CONFIG.WEB_PRICE_MODEL + ')';
  });
  check('Order mode', function () { return CONFIG.ORDER_MODE + (CONFIG.ORDER_MODE === 'LIVE' ? ' (creates customers and sales orders!)' : ' (writes nothing)'); });

  log_('Self-test:\n' + results.join('\n'));
  try { SpreadsheetApp.getUi().alert('Self-test', results.join('\n\n'), SpreadsheetApp.getUi().ButtonSet.OK); } catch (e) { /* run from editor/trigger */ }
  return results;
}
