/************************************************************
 * APPS SCRIPT: 75_SSX_Ops.gs
 * PROJECT: Shopify-Striven Bridge — Sync Engine (SSX)
 *
 * Purpose:
 * Operations surface: triggers, health check, alerts, read-only
 * diagnostics, and the operator submenu (wired into 02. Menu.gs).
 ************************************************************/

/** Submenu added to the single onOpen() in 02. Menu.gs. */
function ssxBuildMenu_(ui) {
  return ui.createMenu('Sync Engine (SSX)')
    .addItem('Run Order Cycle Now', 'ssxRunOrderCycle')
    .addItem('Run Item Reconciliation', 'ssxRunItemReconciliation')
    .addItem('Run Inventory Cycle', 'ssxRunInventoryCycle')
    .addSeparator()
    .addItem('Health Check', 'ssxRunHealthCheck')
    .addItem('Validate Shopify Queries (read-only)', 'ssxValidateShopifyQueries')
    .addItem('Capture Striven SO Shape (read-only)', 'ssxCaptureStrivenOrderShapePrompt')
    .addSeparator()
    .addItem('Setup / Repair SSX Sheets', 'ssxSetupSheets')
    .addItem('Install Triggers', 'ssxInstallTriggers')
    .addItem('Remove Triggers', 'ssxRemoveTriggers');
}

function ssxSetupSheets() {
  ssxTable_(SSX.SHEETS.ORDERS, SSX.ORDER_HEADERS, 'Shopify Order ID');
  ssxTable_(SSX.SHEETS.ITEM_MAP, SSX.ITEM_MAP_HEADERS, 'Shopify Variant ID');
  ssxTable_(SSX.SHEETS.INVENTORY, SSX.INVENTORY_HEADERS, 'Inventory Item ID');
  ssxNewRun_('setup');
  ssxLog_('INFO', 'SHEETS_READY', '', SSX.VERSION);
  ssxFlushLog_();
}


/* ================= Triggers ================= */

/** Order cycle every 15 min, reconciliation daily, health hourly, inventory hourly (no-op while OFF). */
function ssxInstallTriggers() {
  ssxRemoveTriggers();
  ScriptApp.newTrigger('ssxRunOrderCycle').timeBased().everyMinutes(15).create();
  ScriptApp.newTrigger('ssxRunItemReconciliation').timeBased().everyDays(1).atHour(5).create();
  ScriptApp.newTrigger('ssxRunHealthCheck').timeBased().everyHours(1).create();
  ScriptApp.newTrigger('ssxRunInventoryCycle').timeBased().everyHours(1).create();
  return ssxListTriggers_();
}

/** Removes only SSX triggers; legacy bridge triggers are untouched. */
function ssxRemoveTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (SSX.TRIGGER_HANDLERS.indexOf(t.getHandlerFunction()) !== -1) ScriptApp.deleteTrigger(t);
  });
}

function ssxListTriggers_() {
  return ScriptApp.getProjectTriggers().map(function (t) { return t.getHandlerFunction(); })
    .filter(function (h) { return SSX.TRIGGER_HANDLERS.indexOf(h) !== -1; });
}


/* ================= Health ================= */

/**
 * Checks configuration, heartbeat, queue health and backlog.
 * Alerts on: stale heartbeat, FAILED/CHANGED_AFTER_PUSH rows, NEEDS_REVIEW
 * older than 24h, config warnings. Returns the report object.
 */
function ssxRunHealthCheck() {
  const cfg = ssxConfig_();
  ssxNewRun_('health');
  const props = PropertiesService.getScriptProperties();
  const problems = cfg.warnings.slice();
  const report = { mode: cfg.orderMode, canWrite: ssxCanWriteOrders_(cfg), inventoryMode: cfg.inventoryMode, triggers: ssxListTriggers_(), states: {} };

  const last = Date.parse(props.getProperty('SSX_LAST_ORDER_SUCCESS_AT') || '');
  report.lastOrderCycle = Number.isFinite(last) ? new Date(last).toISOString() : 'never';
  if (cfg.orderMode !== 'OFF' && report.triggers.indexOf('ssxRunOrderCycle') !== -1 &&
      (!Number.isFinite(last) || Date.now() - last > cfg.heartbeatStaleMinutes * 60000)) {
    problems.push('Order cycle has not completed for over ' + cfg.heartbeatStaleMinutes + ' minutes.');
  }
  if ((cfg.orderMode === 'APPROVAL' || cfg.orderMode === 'AUTO') && !report.canWrite) {
    problems.push('SSX_ORDER_MODE=' + cfg.orderMode + ' but writes are blocked (' +
      (!cfg.soPayloadVerified ? 'SSX_STRIVEN_SO_PAYLOAD_VERIFIED not true' : 'SSX_CUTOVER_AT not set') + ').');
  }
  if (!cfg.alertEmails.length) problems.push('SSX_ALERT_EMAILS is empty; alerts only reach the execution log.');

  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SSX.SHEETS.ORDERS);
  if (sh && sh.getLastRow() > 1) {
    const t = ssxTable_(SSX.SHEETS.ORDERS, SSX.ORDER_HEADERS, 'Shopify Order ID');
    const stale = [];
    t.all().forEach(function (r) {
      const s = String(r['State'] || 'BLANK');
      report.states[s] = (report.states[s] || 0) + 1;
      if (s === 'NEEDS_REVIEW' && r['Created At'] && Date.now() - Date.parse(r['Created At']) > 86400000) stale.push(r['Order']);
    });
    if (report.states.FAILED) problems.push(report.states.FAILED + ' order(s) FAILED.');
    if (report.states.CHANGED_AFTER_PUSH) problems.push(report.states.CHANGED_AFTER_PUSH + ' order(s) changed in Shopify after their Striven SO was created.');
    if (stale.length) problems.push(stale.length + ' order(s) in NEEDS_REVIEW for over 24h: ' + stale.slice(0, 10).join(', '));
  }

  report.problems = problems;
  ssxLog_(problems.length ? 'WARN' : 'INFO', 'HEALTH', '', report);
  ssxFlushLog_();
  if (problems.length) ssxAlert_('Health check', problems);
  return report;
}


/* ================= Alerts ================= */

/**
 * Emails SSX_ALERT_EMAILS. Identical alert text is sent at most once per
 * 6 hours so a persistent problem doesn't flood the inbox.
 */
function ssxAlert_(source, messages) {
  const cfg = ssxConfig_();
  const body = messages.map(function (m) { return '- ' + ssxRedact_(m); }).join('\n');
  const key = 'SSX_ALERT_' + ssxHash_(source + body);
  const props = PropertiesService.getScriptProperties();
  const lastSent = Number(props.getProperty(key) || 0);
  if (Date.now() - lastSent < 6 * 3600000) return false;
  if (!cfg.alertEmails.length || typeof MailApp === 'undefined') {
    if (typeof Logger !== 'undefined') Logger.log('SSX ALERT (' + source + '):\n' + body);
    return false;
  }
  const url = SpreadsheetApp.getActiveSpreadsheet().getUrl ? SpreadsheetApp.getActiveSpreadsheet().getUrl() : '';
  MailApp.sendEmail(cfg.alertEmails.join(','), '[Shopify-Striven Bridge] ' + source + ' needs attention',
    body + '\n\nMode: ' + cfg.orderMode + '\nSheet: ' + url + '\n(Repeated alerts are suppressed for 6 hours.)');
  props.setProperty(key, String(Date.now()));
  return true;
}


/* ================= Read-only diagnostics ================= */

/**
 * Executes each SSX read query against the live store with tiny page sizes.
 * Shopify validates the whole document, so a schema mismatch surfaces here
 * before any trigger is installed. No writes are made.
 */
function ssxValidateShopifyQueries() {
  const cfg = ssxConfig_();
  ssxNewRun_('validate');
  const results = [];
  const run = function (label, query, vars) {
    try { ssxShopifyGraphql_(query, vars, cfg); results.push(label + ': OK'); }
    catch (e) { results.push(label + ': ' + ssxErrorKind_(e) + ' ' + e.message); }
  };
  const ns = { ns: cfg.metafieldNamespace, key: cfg.metafieldKey };
  run('orders', SSX_ORDERS_QUERY_, Object.assign({ first: 1, after: null, q: "updated_at:>='" + new Date(Date.now() - 86400000).toISOString() + "'" }, ns));
  run('productVariants', ssxVariantsQuery_(false), Object.assign({ first: 1, after: null }, ns));
  if (cfg.shopifyLocationId) run('productVariants+inventory', ssxVariantsQuery_(true), Object.assign({ first: 1, after: null, loc: cfg.shopifyLocationId }, ns));
  else results.push('productVariants+inventory: skipped (SSX_SHOPIFY_LOCATION_ID not set)');
  results.forEach(function (r) { ssxLog_(/: OK$/.test(r) ? 'INFO' : 'ERROR', 'QUERY_VALIDATION', '', r); });
  ssxFlushLog_();
  ssxToast_(results.join('\n'));
  return results;
}

function ssxCaptureStrivenOrderShapePrompt() {
  const ui = SpreadsheetApp.getUi();
  const res = ui.prompt('Capture Striven SO shape', 'Enter the Striven sales order ID of an order the legacy bridge created from Shopify:', ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return;
  ui.alert(ssxCaptureStrivenOrderShape(res.getResponseText()));
}

/**
 * GETs an existing SO and logs its field NAMES and value TYPES (never values),
 * so the create payload field names in SSX.STRIVEN_SO_FIELDS_DEFAULT can be
 * confirmed before SSX_STRIVEN_SO_PAYLOAD_VERIFIED is set to true.
 */
function ssxCaptureStrivenOrderShape(salesOrderId) {
  const id = String(salesOrderId || '').trim();
  if (!/^\d+$/.test(id)) throw new Error('Sales order ID must be numeric.');
  ssxNewRun_('shape');
  const so = ssxStriven_('GET', '/v1/sales-orders/' + id);
  const shape = ssxShape_(so, 0);
  const cfg = ssxConfig_();
  const top = Object.keys(so || {});
  const missing = ['orderName', 'customer', 'contact', 'status', 'orderDate', 'poNumber', 'notes', 'lineItems']
    .filter(function (k) { return top.map(function (t) { return t.toLowerCase(); }).indexOf(String(cfg.soFields[k]).toLowerCase()) === -1; })
    .map(function (k) { return k + '=' + cfg.soFields[k]; });
  ssxLog_('INFO', 'SO_SHAPE', id, shape);
  ssxFlushLog_();
  return 'Fields: ' + JSON.stringify(shape).slice(0, 1500) +
    '\n\nConfigured names not present on this order: ' + (missing.length ? missing.join(', ') : 'none') +
    '\nFix with SSX_STRIVEN_SO_FIELDS_JSON, then test one APPROVAL-mode order before AUTO.';
}

function ssxShape_(v, depth) {
  if (Array.isArray(v)) return v.length ? [ssxShape_(v[0], depth + 1)] : [];
  if (v && typeof v === 'object') {
    if (depth > 2) return 'object';
    const o = {};
    Object.keys(v).forEach(function (k) { o[k] = ssxShape_(v[k], depth + 1); });
    return o;
  }
  return v === null ? 'null' : typeof v;
}

function ssxToast_(msg) {
  try { SpreadsheetApp.getActiveSpreadsheet().toast(String(msg).slice(0, 400), 'Sync Engine', 15); } catch (e) { /* trigger context */ }
}
