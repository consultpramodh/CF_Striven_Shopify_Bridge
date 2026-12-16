/**
 * Config.gs — settings and shared helpers for the Shopify ↔ Striven bridge.
 *
 * Edit CONFIG below for normal settings.
 * Secrets go in Project Settings → Script Properties (never in code). The names your other
 * projects use are accepted (any one name per line is enough):
 *   Shopify store      SHOPIFY_STORE_DOMAIN | SHOPIFY_SHOP_DOMAIN       (xxx.myshopify.com)
 *   Shopify token      SHOPIFY_ADMIN_ACCESS_TOKEN | SHOPIFY_ADMIN_TOKEN
 *                      and/or SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET (used if the token is missing or rejected)
 *   Striven client     Striven_CLIENT_ID | STRIVEN_CLIENT_ID | CLIENT_ID
 *                      Striven_CLIENT_SECRET | STRIVEN_CLIENT_SECRET | CLIENT_SECRET
 *   Striven fallback   STRIVEN_ACCESS_TOKEN (used only if no client ID/secret)
 *   Striven base URL   STRIVEN_BASE_URL (optional; default https://api.striven.com)
 */

const SECRET_NAMES = {
  SHOPIFY_DOMAIN: ['SHOPIFY_STORE_DOMAIN', 'SHOPIFY_SHOP_DOMAIN'],
  SHOPIFY_TOKEN: ['SHOPIFY_ADMIN_ACCESS_TOKEN', 'SHOPIFY_ADMIN_TOKEN'],
  SHOPIFY_CLIENT_ID: ['SHOPIFY_CLIENT_ID'],
  SHOPIFY_CLIENT_SECRET: ['SHOPIFY_CLIENT_SECRET'],
  STRIVEN_CLIENT_ID: ['Striven_CLIENT_ID', 'STRIVEN_CLIENT_ID', 'CLIENT_ID'],
  STRIVEN_CLIENT_SECRET: ['Striven_CLIENT_SECRET', 'STRIVEN_CLIENT_SECRET', 'CLIENT_SECRET'],
  STRIVEN_ACCESS_TOKEN: ['STRIVEN_ACCESS_TOKEN'],
  STRIVEN_BASE_URL: ['STRIVEN_BASE_URL'],
  STRIVEN_ITEMS_REPORT: ['ItemsReport_API_KEY', 'ITEMS_REPORT_API_KEY', 'ItemsReport_API_URL'],   // full report URL (active items)
  ANTHROPIC_API_KEY: ['ANTHROPIC_API_KEY', 'CLAUDE_API_KEY']
};

const CONFIG = {
  NOTIFY_EMAILS: '',                 // comma-separated; order summaries and problems are emailed here (blank = Log sheet only)
  STRIVEN_WEB_URL: '',               // e.g. https://yourcompany.striven.com — adds Striven links to emails
  STRIVEN_SO_PATH: '/next/crm#/sales-orders/{id}',   // page paths under STRIVEN_WEB_URL
  STRIVEN_CUSTOMER_PATH: '/next/crm#/customers/{id}',
  STRIVEN_ITEM_PATH: '/Inventory/ItemInfo.aspx?ItemID={id}',   // item page; open one item in Striven and copy its address here with {id} for the Item Id

  // Where the Striven data already lives (read only). Blank ID = this spreadsheet.
  // Defaults: the tabs kept up to date in the "Shopify/Striven SYNC" sheet.
  STRIVEN_DATA_SPREADSHEET_ID: '1U7dhJmUDUStamzy9qE7keWNlgmlDM-7wBxxsLPgkibU',
  STRIVEN_ITEMS_TAB: 'Striven_Items',
  STRIVEN_CUSTOMERS_TAB: 'Striven_Customers',
  STRIVEN_LOCATIONS_TAB: 'Striven Customer Locations',
  SHOPIFY_API_VERSION: '2026-07',

  // Feature 1 — price sync
  PRICE_TOLERANCE: 0.01,             // Shopify is raised only when more than this below Striven
  MFR_RECHECK_DAYS: 7,               // re-read a manufacturer page after this many days
  MFR_PAGES_PER_RUN: 80,
  MFR_LIST_PAGES_MAX: 60,
  // Web price check (Claude + web search): official Canadian page and competitor prices, per product.
  WEB_PRICE_MANUFACTURERS: ['Wolf Steel Ltd.'],   // Striven Manufacturer names to check (Wolf Steel = Napoleon); only products published on the online store
  WEB_PRICE_ONLY_AVAILABLE: false,   // true = only products that can be bought now (in stock or sold when out of stock)
  WEB_PRICE_PER_RUN: 100,            // products per batch, most expensive first; the next batch is sent as soon as one is collected
  WEB_PRICE_RECHECK_DAYS: 30,        // re-check a product after this many days
  WEB_PRICE_UNDERCUT_PCT: 2,         // flag when a competitor is this % or more below our Shopify price
  WEB_PRICE_MODEL: 'claude-opus-5-5',
  WEB_PRICE_EFFORT: 'medium',
  WEB_PRICE_MAX_SEARCHES: 8,         // web searches per product (US$10 per 1,000 searches)
  WEB_PRICE_MAX_FETCHES: 6,          // pages Claude may open per product
  // Plain web search/fetch. (The *_20260209 versions filter results with code first; that step failed on most products.)
  WEB_PRICE_SEARCH_TOOL: 'web_search_20250305', WEB_PRICE_FETCH_TOOL: 'web_fetch_20250910',
  WEB_PRICE_EXCLUDE_DOMAINS: ['classicfireplace.ca'],  // our own sites are not competitors            // "find:" sites: most listing pages read per source (page=0,1,2… until no new products)
  MAX_PRICE_PUSHES_PER_RUN: 50,

  // Feature 2 — order sync
  ORDER_MODE: 'TEST',                // TEST = show what would happen, write nothing. LIVE = create in Striven.
  ORDER_START_DATE: '',              // ISO date; orders created before this are ignored (set at switch-over)
  ORDERS_PER_RUN: 10,
  SALES_ORDER_STATUS_ID: 22,         // Striven status for new sales orders: 22 = Approved (19 = Quoted, 25 = In Progress). Never invoiced.
  // Sales order type follows what is ordered: the ItemCategory of the highest-value line is matched
  // against these prefixes, and the order copies the type of that example sales order (Id from its URL).
  SALES_ORDER_TYPE_BY_CATEGORY: [
    { categoryStartsWith: 'Hearth', exampleSalesOrderId: 28153 },
    { categoryStartsWith: 'BBQ', exampleSalesOrderId: 25232 }
  ],
  DEFAULT_EXAMPLE_SALES_ORDER_ID: 25232, // used when no line's category matches
  SALES_REP_EMAIL: '',               // Striven employee (by email) set as sales rep on every web order; blank = the example order's rep
  TEMPLATE_CUSTOMER_ID: 61836,       // web customer staff created; new customers copy its status
  PHONE_TYPE_ID: 1,                  // Striven phone type for new customers and contacts: 1 Mobile, 2 Work, 3 Home, 4 Fax
  PHONE_TYPE_NAME: 'Mobile',         // used only when PHONE_TYPE_ID is 0 (looked up by name)
  // Delivery item for the Shopify shipping charge, by sales order type (type name starts with the key).
  // Values: a Striven Item Number (looked up in the items tab) or an Item Id (from .../items/<Id>, checked live).
  SHIPPING_ITEM_BY_TYPE: { 'Fireplace': 'FIREPLACE DELIVERY', 'BBQ': 'BBQ Delivery' },
  SHIPPING_ITEM_ID: 1,               // fallback delivery item (Id) for other types; 0 = none
  // Custom fields set on every new customer: field Id and the answer (list choice name, or the value).
  NEW_CUSTOMER_CUSTOM_FIELDS: [{ id: 694, answer: 'Yes' }],   // 694 = consent for marketing emails (needed for order notifications)
  TAX_TOLERANCE: 0.05,               // Striven vs Shopify total difference allowed before the email flags it
  TAG_SHOPIFY_ORDERS: true           // add "striven-so-<number>" to the Shopify order (needs write_orders)
};

const SHEETS = {
  MFR_SITES: 'Manufacturer Sites',
  MFR_PRICES: 'Manufacturer Prices',
  MFR_LINKS: 'Manufacturer Links',
  WEB_PRICES: 'Web Prices',
  NEW_CUSTOMERS: 'Created Customers',
  VARIANCE: 'Variance',
  ORDERS: 'Orders',
  SKUS: 'SKU Suggestions',
  LOG: 'Log'
};


/* ---------------- Shopify ---------------- */

function shopify_(query, variables) {
  const domain = secret_('SHOPIFY_DOMAIN', true).replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const url = 'https://' + domain + '/admin/api/' + CONFIG.SHOPIFY_API_VERSION + '/graphql.json';
  let useClientToken = false;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = UrlFetchApp.fetch(url, {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'X-Shopify-Access-Token': shopifyToken_(domain, useClientToken) },
      payload: JSON.stringify({ query: query, variables: variables || {} })
    });
    const code = res.getResponseCode();
    let body = {};
    try { body = JSON.parse(res.getContentText()); } catch (e) { /* handled below */ }
    // A rejected saved token: try the app's client credentials once, if they are set.
    if (code === 401 && !useClientToken && secret_('SHOPIFY_CLIENT_ID') && secret_('SHOPIFY_CLIENT_SECRET')) { useClientToken = true; continue; }
    const throttled = code === 429 || [].concat(body.errors || []).some(function (e) { return e && e.extensions && e.extensions.code === 'THROTTLED'; });
    if ((throttled || code >= 500) && attempt < 3) { Utilities.sleep(2000 * attempt); continue; }
    if (code === 401) throw new Error('Shopify rejected the access token (401). The token may have expired; check SHOPIFY_ADMIN_ACCESS_TOKEN.');
    if (code !== 200 || body.errors || !body.data) throw new Error('Shopify error ' + code + ': ' + JSON.stringify(body.errors || body).slice(0, 300));
    return body.data;
  }
}

/** Saved Admin token; or, when missing/rejected, a client-credentials token cached until it expires. */
function shopifyToken_(domain, useClientToken) {
  const p = PropertiesService.getScriptProperties();
  if (!useClientToken && secret_('SHOPIFY_TOKEN')) return secret_('SHOPIFY_TOKEN');
  const cached = p.getProperty('SHOPIFY_TOKEN_CACHE');
  if (cached && Number(p.getProperty('SHOPIFY_TOKEN_EXPIRES')) > Date.now() + 60000) return cached;
  const res = UrlFetchApp.fetch('https://' + domain + '/admin/oauth/access_token', {
    method: 'post', muteHttpExceptions: true,
    payload: { grant_type: 'client_credentials', client_id: secret_('SHOPIFY_CLIENT_ID', true), client_secret: secret_('SHOPIFY_CLIENT_SECRET', true) }
  });
  let body = {};
  try { body = JSON.parse(res.getContentText() || '{}'); } catch (e) { /* handled below */ }
  if (!body.access_token) throw new Error('Shopify token request with client ID/secret failed (' + res.getResponseCode() + '). Check SHOPIFY_ADMIN_ACCESS_TOKEN.');
  p.setProperty('SHOPIFY_TOKEN_CACHE', body.access_token);
  p.setProperty('SHOPIFY_TOKEN_EXPIRES', String(Date.now() + Number(body.expires_in || 3600) * 1000));
  return body.access_token;
}


/* ---------------- Striven ---------------- */

function strivenBase_() {
  return (secret_('STRIVEN_BASE_URL') || 'https://api.striven.com').replace(/\/+$/, '').replace(/\/v\d+$/i, '');
}

function striven_(method, path, body) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const options = { method: method, contentType: 'application/json', muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + strivenToken_(attempt > 1) } };
    if (body !== undefined) options.payload = JSON.stringify(body);
    const res = UrlFetchApp.fetch(path.indexOf('http') === 0 ? path : strivenBase_() + path, options);
    const code = res.getResponseCode(), text = res.getContentText();
    if ((code === 401 || code === 429 || code >= 500) && attempt < 3) { Utilities.sleep(1500 * attempt); continue; }
    if (code < 200 || code > 299) throw new Error('Striven ' + method.toUpperCase() + ' ' + path.split('?')[0] + ' failed (' + code + '): ' + String(text).slice(0, 300));
    return text ? JSON.parse(text) : null;
  }
}

/**
 * Striven token from the client ID/secret, in the same form ENTERNEWPART uses in production
 * (form fields to https://api.striven.com/accesstoken), cached until shortly before it expires.
 * Without a client ID/secret, falls back to a saved STRIVEN_ACCESS_TOKEN.
 */
function strivenToken_(forceRefresh) {
  const p = PropertiesService.getScriptProperties();
  const id = secret_('STRIVEN_CLIENT_ID'), secret = secret_('STRIVEN_CLIENT_SECRET');
  if (!id || !secret) {
    const saved = secret_('STRIVEN_ACCESS_TOKEN');
    if (!saved) throw new Error('Set Striven_CLIENT_ID and Striven_CLIENT_SECRET in Script Properties.');
    return saved;
  }
  const cached = p.getProperty('STRIVEN_TOKEN_CACHE');
  if (!forceRefresh && cached && Number(p.getProperty('STRIVEN_TOKEN_EXPIRES')) > Date.now() + 300000) return cached;
  const res = UrlFetchApp.fetch('https://api.striven.com/accesstoken', {
    method: 'post', muteHttpExceptions: true,
    payload: { grant_type: 'client_credentials', client_id: id, client_secret: secret, scope: 'api' }
  });
  let body = {};
  try { body = JSON.parse(res.getContentText() || '{}'); } catch (e) { /* handled below */ }
  if (!body.access_token) throw new Error('Striven token request failed (' + res.getResponseCode() + '). Check Striven_CLIENT_ID and Striven_CLIENT_SECRET.');
  p.setProperty('STRIVEN_TOKEN_CACHE', body.access_token);
  p.setProperty('STRIVEN_TOKEN_EXPIRES', String(Date.now() + Number(body.expires_in || 3600) * 1000));
  return body.access_token;
}

/**
 * Reads a tab of Striven data (items, customers, locations) as row objects.
 * The data is maintained elsewhere; this project never writes to it.
 */
function readStriven_(tab) {
  const ss = CONFIG.STRIVEN_DATA_SPREADSHEET_ID ? SpreadsheetApp.openById(CONFIG.STRIVEN_DATA_SPREADSHEET_ID) : SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(tab);
  if (!sh || sh.getLastRow() < 2) throw new Error('Striven data tab "' + tab + '" is missing or empty.');
  const values = sh.getDataRange().getValues();
  const headers = values[0].map(String);
  return values.slice(1).map(function (v) { const o = {}; headers.forEach(function (h, j) { o[h] = v[j]; }); return o; });
}

/**
 * Striven item rows. Read live from the active-items report when Script Property ItemsReport_API_KEY
 * (the report URL) is set, following nextPage; otherwise, or if the report cannot be read, from the
 * Striven_Items tab. Read once per run.
 */
var STRIVEN_ITEM_ROWS_ = null;   // cache for one run
function strivenItemRows_() {
  if (STRIVEN_ITEM_ROWS_) return STRIVEN_ITEM_ROWS_;
  const url = secret_('STRIVEN_ITEMS_REPORT');
  if (url) {
    try {
      const rows = [];
      let next = url, pages = 0;
      while (next && pages++ < 20) {
        const res = UrlFetchApp.fetch(next, { muteHttpExceptions: true });
        if (res.getResponseCode() !== 200) throw new Error('HTTP ' + res.getResponseCode());
        const body = JSON.parse(res.getContentText());
        (body.data || []).forEach(function (r) { const o = {}; Object.keys(r).forEach(function (k) { o[k] = r[k] === null ? '' : r[k]; }); rows.push(o); });
        next = body.nextPage || '';
        if (body.totalRecords && rows.length >= body.totalRecords) next = '';
      }
      if (!rows.length) throw new Error('report returned no items');
      return (STRIVEN_ITEM_ROWS_ = rows);
    } catch (e) {
      log_('Striven items report could not be read (' + e.message + '); using the ' + CONFIG.STRIVEN_ITEMS_TAB + ' tab.');
    }
  }
  return (STRIVEN_ITEM_ROWS_ = readStriven_(CONFIG.STRIVEN_ITEMS_TAB));
}

/** All Striven items (including those with a blank Item Number). */
function strivenItems_() {
  return strivenItemRows_().map(function (r) {
    return {
      id: Number(pick_(r, ['Id', 'ItemId', 'ItemID', 'Item ID'])), number: String(pick_(r, ['ItemNumber', 'Item Number'])),
      name: String(pick_(r, ['ItemName', 'Item Name', 'Name'])), category: String(pick_(r, ['ItemCategory', 'Item Category', 'Category'])).trim(),
      price: money_(pick_(r, ['Price', 'ItemPrice', 'Item Price'])), map: money_(pick_(r, ['MAPPricing', 'MAP Pricing', 'MAPPrice', 'MAP Price'])),
      manufacturer: String(pick_(r, ['Manufacturer', 'ManufacturerName', 'Manufacturer Name'])).trim(),
      sku: String(pick_(r, ['ItemsSKU', 'ItemSKU', 'Item SKU', 'SKU'])).trim(), upc: String(pick_(r, ['ItemsUPC', 'ItemUPC', 'Item UPC', 'UPC'])).trim(),
      mpn: String(pick_(r, ['ManufacturePart', 'ManufacturerPart', 'Manufacturer Part', 'MPN'])).trim(),
      description: String(pick_(r, ['ItemDescription', 'Item Description', 'Description', 'SalesDescription', 'Sales Description'])).trim()
    };
  });
}

/** Striven items keyed by SKU (Item Number, plus the separate SKU field when it differs). */
function strivenItemsBySku_(all) {
  const out = {};
  (all || strivenItems_()).forEach(function (item) {
    [sku_(item.number), sku_(item.sku)].filter(function (k, i, a) { return k && a.indexOf(k) === i; }).forEach(function (k) { (out[k] = out[k] || []).push(item); });
  });
  return out;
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

/** Reads a secret by any of its accepted Script Property names (see SECRET_NAMES). */
function secret_(key, required) {
  const p = PropertiesService.getScriptProperties();
  const names = SECRET_NAMES[key];
  for (let i = 0; i < names.length; i++) { const v = p.getProperty(names[i]); if (v) return String(v).trim(); }
  if (required) throw new Error('Missing Script Property ' + names.join(' or ') + ' (Project Settings → Script Properties).');
  return '';
}

function money_(v) {
  const n = Number(String(v === null || v === undefined ? '' : v).replace(/[^0-9.\-]/g, ''));
  return v !== null && v !== undefined && /[0-9]/.test(String(v)) && Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function sku_(v) { return String(v || '').trim().toUpperCase(); }
