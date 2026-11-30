/** Menu.gs — the spreadsheet menu and one-time setup. */

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Shopify ↔ Striven')
    .addSubMenu(SpreadsheetApp.getUi().createMenu('Price Sync')
      .addItem('Build variance (Shopify below Striven)', 'buildVariance')
      .addItem('Push ticked prices to Shopify', 'pushApprovedPrices')
      .addSeparator()
      .addItem('Check manufacturer websites (notify only)', 'checkManufacturerPrices'))
    .addSubMenu(SpreadsheetApp.getUi().createMenu('Order Sync')
      .addItem('Sync orders now', 'syncOrders')
      .addItem('Check Striven field names (read-only)', 'checkStrivenFieldNames'))
    .addSeparator()
    .addItem('Setup (sheets + schedule)', 'setup')
    .addToUi();
}

/**
 * Creates the sheets and the schedule:
 *   Variance  daily 6–7am    Manufacturer websites  weekly, Monday 5–6am    Order sync  every 15 minutes
 */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss.getSheetByName(SHEETS.MFR_SITES)) writeSheet_(SHEETS.MFR_SITES, MFR_SITE_HEADERS, []);
  if (!ss.getSheetByName(SHEETS.ORDERS)) writeSheet_(SHEETS.ORDERS, ORDER_HEADERS, []);
  const handlers = ['buildVariance', 'checkManufacturerPrices', 'syncOrders'];
  ScriptApp.getProjectTriggers().forEach(function (t) { if (handlers.indexOf(t.getHandlerFunction()) !== -1) ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('buildVariance').timeBased().everyDays(1).atHour(6).create();
  ScriptApp.newTrigger('checkManufacturerPrices').timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(5).create();
  ScriptApp.newTrigger('syncOrders').timeBased().everyMinutes(15).create();
  log_('Setup complete. Order mode: ' + CONFIG.ORDER_MODE);
}
