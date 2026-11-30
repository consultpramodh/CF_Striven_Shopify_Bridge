/**
 * Config.gs — settings and shared helpers for the Shopify ↔ Striven bridge.
 *
 * Edit CONFIG below for normal settings.
 * Secrets go in Project Settings → Script Properties (never in code):
 *   SHOPIFY_STORE_DOMAIN      e.g. classic-fireplace.myshopify.com
 *   SHOPIFY_ADMIN_TOKEN       Admin API access token  (or SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET)
 *   STRIVEN_CLIENT_ID         Striven API client ID
 *   STRIVEN_CLIENT_SECRET     Striven API client secret
 *   STRIVEN_ITEMS_REPORT_URL      Striven report API URL: items (needs Item ID, Item Number, Price)
 *   STRIVEN_CUSTOMERS_REPORT_URL  Striven report API URL: customers (Customer ID, Name, Email, Phone)
 *   STRIVEN_LOCATIONS_REPORT_URL  Striven report API URL: customer locations (Customer ID, Address 1, Postal Code)
 */

const CONFIG = {
  NOTIFY_EMAILS: '',                 // comma-separated; blank = only the Log sheet
  SHOPIFY_API_VERSION: '2026-07',

  // Feature 1 — price sync
  PRICE_TOLERANCE: 0.01,             // differences at or below this are ignored
  MFR_RECHECK_DAYS: 7,               // re-read a manufacturer page after this many days
  MFR_PAGES_PER_RUN: 80,
  MAX_PRICE_PUSHES_PER_RUN: 50,

  // Feature 2 — order sync
  ORDER_MODE: 'TEST',                // TEST = show what would happen, write nothing. LIVE = create in Striven.
  ORDER_START_DATE: '',              // ISO date; orders created before this are ignored (set at switch-over)
  ORDERS_PER_RUN: 10,
  SALES_ORDER_STATUS_ID: 19,         // Striven status for new sales orders (19 = Quoted)
  SHIPPING_ITEM_ID: 0,               // Striven item used for Shopify shipping charges (0 = none)
  TAG_SHOPIFY_ORDERS: true           // add "striven-so-<number>" to the Shopify order (needs write_orders)
};

const SHEETS = {
  ITEMS: 'Striven Items',
  CUSTOMERS: 'Striven Customers',
  LOCATIONS: 'Striven Locations',
  MFR: 'Manufacturer Links',
  PRICES: 'Price Check',
  ORDERS: 'Orders',
  LOG: 'Log'
};


/* ---------------- Shopify ---------------- */

function shopify_(query, variables) {
  const domain = prop_('SHOPIFY_STORE_DOMAIN', true).replace(/^https?:\/\//, '').replace(/\/$/, '');
  const url = 'https://' + domain + '/admin/api/' + CONFIG.SHOPIFY_API_VERSION + '/graphql.json';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = UrlFetchApp.fetch(url, {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'X-Shopify-Access-Token': shopifyToken_(domain) },
      payload: JSON.stringify({ query: query, variables: variables || {} })
    });
    const code = res.getResponseCode();
    let body = {};
    try { body = JSON.parse(res.getContentText()); } catch (e) { /* handled below */ }
    const throttled = code === 429 || (body.errors || []).some(function (e) { return e.extensions && e.extensions.code === 'THROTTLED'; });
    if ((throttled || code >= 500) && attempt < 3) { Utilities.sleep(2000 * attempt); continue; }
    if (code !== 200 || body.errors || !body.data) throw new Error('Shopify error ' + code + ': ' + JSON.stringify(body.errors || body).slice(0, 300));
    return body.data;
  }
}

function shopifyToken_(domain) {
  const p = PropertiesService.getScriptProperties();
  if (p.getProperty('SHOPIFY_ADMIN_TOKEN')) return p.getProperty('SHOPIFY_ADMIN_TOKEN');
  // Apps created in the Shopify Dev Dashboard: client-credentials token, cached until it expires.
  const cached = p.getProperty('SHOPIFY_TOKEN_CACHE');
  if (cached && Number(p.getProperty('SHOPIFY_TOKEN_EXPIRES')) > Date.now() + 60000) return cached;
  const res = UrlFetchApp.fetch('https://' + domain + '/admin/oauth/access_token', {
    method: 'post', muteHttpExceptions: true,
    payload: { grant_type: 'client_credentials', client_id: prop_('SHOPIFY_CLIENT_ID', true), client_secret: prop_('SHOPIFY_CLIENT_SECRET', true) }
  });
  const body = JSON.parse(res.getContentText() || '{}');
  if (!body.access_token) throw new Error('Shopify token request failed (' + res.getResponseCode() + '). Set SHOPIFY_ADMIN_TOKEN instead.');
  p.setProperty('SHOPIFY_TOKEN_CACHE', body.access_token);
  p.setProperty('SHOPIFY_TOKEN_EXPIRES', String(Date.now() + Number(body.expires_in || 3600) * 1000));
  return body.access_token;
}


/* ---------------- Striven ---------------- */

function striven_(method, path, body) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const options = { method: method, contentType: 'application/json', muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + strivenToken_(attempt > 1) } };
    if (body !== undefined) options.payload = JSON.stringify(body);
    const res = UrlFetchApp.fetch(path.indexOf('http') === 0 ? path : 'https://api.striven.com' + path, options);
    const code = res.getResponseCode(), text = res.getContentText();
    if ((code === 401 || code === 429 || code >= 500) && attempt < 3) { Utilities.sleep(1500 * attempt); continue; }
    if (code < 200 || code > 299) throw new Error('Striven ' + method.toUpperCase() + ' ' + path.split('?')[0] + ' failed (' + code + '): ' + String(text).slice(0, 300));
    return text ? JSON.parse(text) : null;
  }
}

/** Client-credentials token (api.striven.com/Help), cached until shortly before it expires. */
function strivenToken_(forceRefresh) {
  const p = PropertiesService.getScriptProperties();
  const cached = p.getProperty('STRIVEN_TOKEN_CACHE');
  if (!forceRefresh && cached && Number(p.getProperty('STRIVEN_TOKEN_EXPIRES')) > Date.now() + 300000) return cached;
  const id = prop_('STRIVEN_CLIENT_ID', true);
  const res = UrlFetchApp.fetch('https://api.striven.com/accesstoken', {
    method: 'post', muteHttpExceptions: true,
    headers: { Authorization: 'Basic ' + Utilities.base64Encode(id + ':' + prop_('STRIVEN_CLIENT_SECRET', true)) },
    payload: { grant_type: 'client_credentials', ClientId: id }
  });
  const body = JSON.parse(res.getContentText() || '{}');
  if (!body.access_token) throw new Error('Striven token request failed (' + res.getResponseCode() + ').');
  p.setProperty('STRIVEN_TOKEN_CACHE', body.access_token);
  p.setProperty('STRIVEN_TOKEN_EXPIRES', String(Date.now() + Number(body.expires_in || 3600) * 1000));
  return body.access_token;
}

/**
 * Copies a Striven custom report into a sheet. Large reports continue across runs:
 * pages go to a hidden "(loading)" sheet, which replaces the real one only when the
 * last page (nextPage = null) arrives, so a half-loaded report is never used.
 * Returns true when the sheet is complete.
 */
function refreshStrivenReport_(urlProperty, sheetName) {
  const p = PropertiesService.getScriptProperties();
  const url = prop_(urlProperty, true).replace(/([?&])page(index|size)=[^&]*/ig, '$1').replace(/[?&]+$/, '');
  const pageKey = 'REPORT_PAGE_' + sheetName;
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const loadingName = sheetName + ' (loading)';
  let page = Number(p.getProperty(pageKey) || 0);
  let loading = ss.getSheetByName(loadingName);
  if (page === 0 || !loading) { if (loading) ss.deleteSheet(loading); loading = ss.insertSheet(loadingName); loading.hideSheet(); page = 0; }
  const started = Date.now();

  while (Date.now() - started < 240000) {
    const json = striven_('get', url + (url.indexOf('?') === -1 ? '?' : '&') + 'pageindex=' + page + '&pagesize=1000');
    const rows = Array.isArray(json) ? json : (json && (json.data || json.Data || json.rows || json.Rows)) || [];
    if (rows.length) {
      const headers = loading.getLastRow() ? loading.getRange(1, 1, 1, loading.getLastColumn()).getValues()[0] : Object.keys(rows[0]);
      if (!loading.getLastRow()) loading.getRange(1, 1, 1, headers.length).setValues([headers]);
      loading.getRange(loading.getLastRow() + 1, 1, rows.length, headers.length)
        .setValues(rows.map(function (r) { return headers.map(function (h) { return r[h] === null || r[h] === undefined ? '' : r[h]; }); }));
    }
    const last = !json || Array.isArray(json) ? rows.length === 0 : json.nextPage === null || json.nextPage === undefined;
    if (last) {
      const old = ss.getSheetByName(sheetName);
      if (old) ss.deleteSheet(old);
      loading.setName(sheetName).showSheet();
      p.deleteProperty(pageKey);
      log_('Refreshed ' + sheetName + ': ' + Math.max(0, loading.getLastRow() - 1) + ' rows.');
      return true;
    }
    page++;
    p.setProperty(pageKey, String(page));
  }
  return false;
}

/** Refreshes all three Striven reports; if time runs out, continues in a minute. */
function refreshStrivenData() {
  const done = refreshStrivenReport_('STRIVEN_ITEMS_REPORT_URL', SHEETS.ITEMS) &&
    refreshStrivenReport_('STRIVEN_CUSTOMERS_REPORT_URL', SHEETS.CUSTOMERS) &&
    refreshStrivenReport_('STRIVEN_LOCATIONS_REPORT_URL', SHEETS.LOCATIONS);
  if (!done) ScriptApp.newTrigger('continueStrivenRefresh').timeBased().after(60 * 1000).create();
  return done;
}

/** One-off continuation: removes its own trigger, then carries on. */
function continueStrivenRefresh() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'continueStrivenRefresh') ScriptApp.deleteTrigger(t); });
  refreshStrivenData();
}


/* ---------------- Sheets, log, email ---------------- */

/** Reads a sheet into { headers, rows: [objects with a .row number] }. */
function readSheet_(name) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh || sh.getLastRow() < 1) return { sheet: sh, headers: [], rows: [] };
  const values = sh.getDataRange().getValues();
  const headers = values[0].map(String);
  return {
    sheet: sh, headers: headers,
    rows: values.slice(1).map(function (v, i) { const o = { row: i + 2 }; headers.forEach(function (h, j) { o[h] = v[j]; }); return o; })
  };
}

/** Replaces a sheet's contents with headers + rows (array of objects). */
function writeSheet_(name, headers, rows) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  sh.clearContents();
  sh.getRange(1, 1, 1, headers.length).setValues([headers]);
  if (rows.length) sh.getRange(2, 1, rows.length, headers.length).setValues(rows.map(function (r) { return headers.map(function (h) { return r[h] === undefined ? '' : r[h]; }); }));
  sh.setFrozenRows(1);
  return sh;
}

/** Writes the given fields of one row object back to its sheet row. */
function updateRow_(table, rowObj, fields) {
  Object.keys(fields).forEach(function (h) {
    const c = table.headers.indexOf(h);
    if (c === -1) throw new Error('Column "' + h + '" missing in ' + table.sheet.getName());
    table.sheet.getRange(rowObj.row, c + 1).setValue(fields[h]);
    rowObj[h] = fields[h];
  });
}

/** First value among candidate column names (report column names vary). */
function pick_(obj, names) {
  for (let i = 0; i < names.length; i++) if (obj[names[i]] !== undefined && obj[names[i]] !== '') return obj[names[i]];
  return '';
}

function log_(message) {
  Logger.log(message);
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEETS.LOG) || ss.insertSheet(SHEETS.LOG);
  sh.appendRow([new Date(), String(message).slice(0, 2000)]);
  if (sh.getLastRow() > 2000) sh.deleteRows(1, sh.getLastRow() - 2000);
}

function notify_(subject, lines) {
  log_(subject + ': ' + lines.join(' | '));
  if (!CONFIG.NOTIFY_EMAILS || !lines.length) return;
  MailApp.sendEmail(CONFIG.NOTIFY_EMAILS, '[Shopify-Striven] ' + subject,
    lines.join('\n') + '\n\n' + SpreadsheetApp.getActiveSpreadsheet().getUrl());
}

function prop_(key, required) {
  const v = PropertiesService.getScriptProperties().getProperty(key);
  if (required && !v) throw new Error('Missing Script Property ' + key + ' (Project Settings → Script Properties).');
  return v || '';
}

function money_(v) {
  const n = Number(String(v === null || v === undefined ? '' : v).replace(/[^0-9.\-]/g, ''));
  return String(v).trim() !== '' && Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function sku_(v) { return String(v || '').trim().toUpperCase(); }
