/** Menu.gs — the spreadsheet menu and one-time setup. */

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Shopify ↔ Striven')
    .addSubMenu(SpreadsheetApp.getUi().createMenu('Price Sync')
      .addItem('Read manufacturer prices', 'refreshManufacturerPrices')
      .addItem('Run price check', 'runPriceCheck')
      .addItem('Push approved prices to Shopify', 'pushApprovedPrices'))
    .addSubMenu(SpreadsheetApp.getUi().createMenu('Order Sync')
      .addItem('Sync orders now', 'syncOrders')
      .addItem('Check Striven field names (read-only)', 'checkStrivenFieldNames'))
    .addSeparator()
    .addItem('Refresh Striven data', 'refreshStrivenData')
    .addItem('Setup (sheets + schedule)', 'setup')
    .addToUi();
}

/**
 * Creates the sheets and the schedule:
 *   Striven data   daily 4–5am      Manufacturer prices  daily 5–6am
 *   Price check    daily 6–7am      Order sync           every 15 minutes
 */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss.getSheetByName(SHEETS.MFR)) writeSheet_(SHEETS.MFR, ['SKU', 'URL', 'Price Pattern', 'Manufacturer Price', 'Checked At', 'Status'], []);
  if (!ss.getSheetByName(SHEETS.ORDERS)) writeSheet_(SHEETS.ORDERS, ORDER_HEADERS, []);
  const handlers = ['refreshStrivenData', 'refreshManufacturerPrices', 'runPriceCheck', 'syncOrders'];
  ScriptApp.getProjectTriggers().forEach(function (t) { if (handlers.indexOf(t.getHandlerFunction()) !== -1) ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('refreshStrivenData').timeBased().everyDays(1).atHour(4).create();
  ScriptApp.newTrigger('refreshManufacturerPrices').timeBased().everyDays(1).atHour(5).create();
  ScriptApp.newTrigger('runPriceCheck').timeBased().everyDays(1).atHour(6).create();
  ScriptApp.newTrigger('syncOrders').timeBased().everyMinutes(15).create();
  log_('Setup complete. Order mode: ' + CONFIG.ORDER_MODE);
}
