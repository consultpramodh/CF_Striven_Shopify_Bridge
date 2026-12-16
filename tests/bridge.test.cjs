// Tests for apps-script/*.gs with simulated Sheets, Shopify, Striven and manufacturer pages.
// Run: node tests/bridge.test.cjs   (no network, no live writes)
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
let passed = 0;
function test(name, fn) { reset(); fn(); passed++; console.log('PASS ' + name); }

/* ---------- Sheets ---------- */
class Sheet {
  constructor(name, data = []) { this.name = name; this.data = data; this.hidden = false; }
  getName() { return this.name; } setName(n) { delete book[this.name]; this.name = n; book[n] = this; return this; }
  hideSheet() { this.hidden = true; } showSheet() { this.hidden = false; return this; }
  getLastRow() { return this.data.length; } getLastColumn() { return Math.max(0, ...this.data.map(r => r.length)); }
  getDataRange() { return this.getRange(1, 1, this.getLastRow(), this.getLastColumn()); }
  getRange(r, c, n = 1, m = 1) { const sh = this; return {
    getValues: () => Array.from({ length: n }, (_, i) => Array.from({ length: m }, (_, j) => sh.data[r - 1 + i]?.[c - 1 + j] ?? '')),
    setValues: v => { v.forEach((row, i) => { sh.data[r - 1 + i] ??= []; row.forEach((x, j) => sh.data[r - 1 + i][c - 1 + j] = x); }); },
    setValue: x => { sh.data[r - 1] ??= []; sh.data[r - 1][c - 1] = x; },
    insertCheckboxes: () => {} }; }
  clearContents() { this.data = []; } setFrozenRows() {} appendRow(v) { this.data.push(v.slice()); } deleteRows(s, n) { this.data.splice(s - 1, n); }
}
let book = {}, strivenBook = {};
const strivenSs = { getSheetByName: n => strivenBook[n] || null };
const ss = { getSheetByName: n => book[n] || null, insertSheet: n => (book[n] = new Sheet(n)), deleteSheet: s => { delete book[s.name]; }, getUrl: () => 'https://sheet' };
const rows = n => { const d = book[n].data; return d.slice(1).map(r => Object.fromEntries(d[0].map((h, i) => [h, r[i]]))); };
const setCell = (n, rowIdx, h, v) => { const d = book[n].data; d[rowIdx + 1][d[0].indexOf(h)] = v; };

/* ---------- External services ---------- */
let props, shop, striven, pages, calls, mails, triggers, tokenRequests, shopTokensUsed, hourly = [];
function reset() {
  if (typeof ctx !== 'undefined') ctx.STRIVEN_ITEM_ROWS_ = null;
  book = {};
  strivenBook = {
    Striven_Items: new Sheet('Striven_Items', [['ItemNumber', 'Id', 'ItemName', 'ItemCategory', 'Price', 'MAPPricing', 'Manufacturer', 'ManufacturePart', 'ItemsUPC'],
      ['FP-100', 501, 'Fireplace', 'Hearth - Gas Fireplaces', 2000, 2199, 'Napoleon', 'NZ-100', '0123'], ['LOG-1', 502, 'Logs', 'BBQ - Accessories', 50, 0, 'Napoleon', '', ''],
      ['DUP', 601, 'D1', '', 1, 0, '', '', ''], ['DUP', 602, 'D2', '', 1, 0, '', '', ''], ['', 900, ' Shopify Delivery', '', 0, 0, '', '', ''], ['FIREPLACE DELIVERY', 950, 'FIREPLACE DELIVERY', '', 0, 0, '', '', ''], ['', 960, 'Grill Cover® (GC-1)', 'BBQ - Accessories', 0, 0, '', '', ''], ['TFB-7', 503, 'Grill', 'BBQ - Pellet', 900, 0, 'Traeger', 'TFB07', '']]),
    Striven_Customers: new Sheet('Striven_Customers', [['CustomerId', 'Number', 'Name', 'PrimaryPhone', 'CreatedOn', 'AddressFullAddress', 'PrimaryContactFullName', 'PrimaryContactPrimaryEmail'],
      [7001, '7001', 'Ann Smith', '416-555-0100', '', '1 King St, Toronto, ON M5H 1A1, CANADA', 'Ann Smith', 'ann@example.com'],
      [7002, '7002', 'Twin A', '', '', '', '', 'twin@example.com'], [7003, '7003', 'Twin B', '', '', '', '', 'twin@example.com'],
      [7004, 'C-88', 'Maple Home', '', '', '402 Frontier Crt., Pickering, ON', '', '']]),
    'Striven Customer Locations': new Sheet('Striven Customer Locations', [['CreatedOn', 'CustomerNumber', 'CustomerName', 'LocationId', 'LocationName', 'PrimaryPhone', 'AddressFullAddress', 'AddressCity', 'AddressZip'],
      ['', 'C-88', 'Maple Home', 1, 'Home', '', '12 Maple Street, Richmond Hill, ON L4C 1A1', 'Richmond Hill', '']])
  };
  props = { SHOPIFY_STORE_DOMAIN: 'cf.myshopify.com', SHOPIFY_ADMIN_TOKEN: 'shpat_x', STRIVEN_CLIENT_ID: 'id', STRIVEN_CLIENT_SECRET: 'sec' };
  shop = { variants: [], orders: {}, priceUpdates: [], tags: [], discounts: [], collections: {} };
  striven = { customersCreated: [], salesOrders: [], next: 30001, failSO: false, reportPages: null,
    seedExisting: true, soRecords: {}, soUpdates: [], soIgnoresPartiesOnCreate: false,
    contactRecords: {}, locations: {}, contactsCreated: [], locationsCreated: [], customerUpdates: [], contactUpdates: [], associations: [], customerRecords: {}, failLocation: false };
  pages = {}; calls = []; mails = []; triggers = []; tokenRequests = []; shopTokensUsed = [];
  // Existing Striven customers have a default bill-to/ship-to location at their address.
  [[7001, '1 King St', 'M5H 1A1'], [7002, '', ''], [7003, '', ''], [7004, '12 Maple Street', 'L4C 1A1'], [4444, '691 Maclean Drive', 'P4N 7W6']].forEach(([id, a1, pc], i) => {
    striven.customerRecords[id] = { id, name: 'Customer ' + id, primaryContact: { id: 300 + i }, billToLocation: { id: 100 + i }, shipToLocation: { id: 100 + i } };
    striven.locations[id] = [{ id: 100 + i, name: 'Main', isPrimary: true, address: { address1: a1, postalCode: pc } }];
  });
  ctx.CONFIG.ORDER_MODE = 'TEST'; ctx.CONFIG.SHIPPING_ITEM_ID = 0; ctx.CONFIG.SHIPPING_ITEM_BY_TYPE = {}; ctx.CONFIG.NEW_CUSTOMER_CUSTOM_FIELDS = []; ctx.CONFIG.DEFAULT_EXAMPLE_SALES_ORDER_ID = 25232; ctx.CONFIG.SALES_REP_EMAIL = ''; ctx.CONFIG.PHONE_TYPE_ID = 0; ctx.CONFIG.NOTIFY_EMAILS = 'ops@example.com';
}
const res = (code, body) => ({ getResponseCode: () => code, getContentText: () => typeof body === 'string' ? body : JSON.stringify(body) });

function fetch(url, opt = {}) {
  calls.push(url);
  if (url.endsWith('/graphql.json')) {
    shopTokensUsed.push(opt.headers['X-Shopify-Access-Token']);
    if (opt.headers['X-Shopify-Access-Token'] === 'expired') return res(401, { errors: '[API] Invalid API key or access token' });
    return res(200, shopifyApi(JSON.parse(opt.payload)));
  }
  if (url === 'https://api.striven.com/accesstoken') {
    tokenRequests.push(opt.payload);
    return opt.payload.client_secret === 'wrong' ? res(400, { error: 'invalid_client' }) : res(200, { access_token: 'tok', expires_in: 3600 });
  }
  if (url.endsWith('/admin/oauth/access_token')) { tokenRequests.push(opt.payload); return res(200, { access_token: 'client-token', expires_in: 86399 }); }
  if (url.startsWith('https://api.striven.com/v2/reports/')) {
    const page = Number((url.match(/pageIndex=(\d+)/) || [0, 0])[1]), all = striven.report || [];
    if (striven.reportDown) return res(500, 'down');
    return res(200, { totalRecords: all.length, pageSize: 2, pageIndex: page, nextPage: (page + 1) * 2 < all.length ? 'https://api.striven.com/v2/reports/KEY?pageIndex=' + (page + 1) : null, data: all.slice(page * 2, page * 2 + 2) });
  }
  if (url.startsWith('https://api.striven.com') || url.startsWith('https://report.')) return strivenApi(opt.method, url, opt.payload && JSON.parse(opt.payload));
  if (url.startsWith('https://api.anthropic.com') || url.startsWith('https://results.anthropic.test')) return claudeApi(opt.method || 'get', url, opt.payload && JSON.parse(opt.payload), opt.headers || {});
  if (pages[url]) return res(200, pages[url]);
  return res(404, 'not found');
}
let claude = { batches: [], status: 'in_progress', answers: {} };
function claudeApi(method, url, body, headers) {
  if (headers['x-api-key'] !== 'sk-test' || !headers['anthropic-version']) return res(401, { error: { type: 'authentication_error' } });
  if (method === 'post' && url.endsWith('/v1/messages/batches')) { claude.batches.push(body); return res(200, { id: 'msgbatch_1', processing_status: 'in_progress' }); }
  if (url.endsWith('/v1/messages/batches/msgbatch_1')) return res(200, { id: 'msgbatch_1', processing_status: claude.status, results_url: 'https://results.anthropic.test/msgbatch_1' });
  if (url === 'https://results.anthropic.test/msgbatch_1') return res(200, Object.keys(claude.answers).map(k => JSON.stringify({ custom_id: k, result: claude.answers[k] })).join('\n'));
  return res(404, { error: { type: 'not_found_error' } });
}
function shopifyApi({ query, variables: v }) {
  if (query.includes('discountNodes(')) {
    if (shop.discountError) return { errors: [{ message: shop.discountError }] };
    return { data: { discountNodes: { nodes: shop.discounts, pageInfo: { hasNextPage: false } } } };
  }
  if (query.includes('collection(id:')) return { data: { collection: { products: { nodes: (shop.collections[v.id] || []).map(id => ({ id })), pageInfo: { hasNextPage: false } } } } };
  if (query.includes('shop { name }')) return { data: { shop: { name: 'Classic Fireplace' }, productVariants: { nodes: [] } } };
  if (query.includes('productVariants(')) return { data: { productVariants: { nodes: shop.variants, pageInfo: { hasNextPage: false } } } };
  if (query.includes('productVariant(')) { const x = shop.variants.find(s => s.id === v.id); return { data: { productVariant: x && { id: x.id, sku: x.sku, price: x.price, compareAtPrice: x.compareAtPrice, product: { id: x.product.id || 'P', status: x.product.status } } } }; }
  if (query.includes('productVariantsBulkUpdate')) { v.v.forEach(u => { const x = shop.variants.find(s => s.id === u.id); if (u.price !== undefined) x.price = u.price; if (u.inventoryItem) x.sku = u.inventoryItem.sku; shop.priceUpdates.push(u); }); return { data: { productVariantsBulkUpdate: { userErrors: [] } } }; }
  if (query.includes('orders(')) return { data: { orders: { nodes: Object.values(shop.orders).filter(o => o.updatedAt >= v.q.match(/'(.+)'/)[1]), pageInfo: { hasNextPage: false } } } };
  if (query.includes('order(')) return { data: { order: shop.orders[v.id] || null } };
  if (query.includes('tagsAdd')) { shop.tags.push(v.t[0]); return { data: { tagsAdd: { userErrors: [] } } }; }
  throw Error('unmocked Shopify query');
}
function strivenApi(method, url, body) {
  if (url.startsWith('https://report.')) { const i = Number(url.match(/pageindex=(\d+)/)[1]); return res(200, striven.reportPages[i]); }
  const st = striven, path = url.replace(/^https:\/\/api\.striven\.com/, '');
  let m;
  const dupEmail = email => Object.values(st.contactRecords).find(c => (c.emails || []).some(e => e.email.toLowerCase() === String(email).toLowerCase()));
  const dupError = c => res(400, { message: '[{"ErrorMessage":"Duplicate contact has been found in the system based on EmailAddress submitted for Primary Contact.","ErrorDetails":["ContactID: ' + c.id + '"]}]' });
  if (method === 'get' && /^\/v1\/items\/\d+$/.test(path)) { const id = Number(path.split('/').pop()); return id === 1 ? res(200, { id: 1, name: 'Delivery Charge' }) : res(404, 'not found'); }
  if (method === 'get' && path === '/v1/customers/61836') { st.templateReads = (st.templateReads || 0) + 1; return res(200, { id: 61836, status: { id: 2, name: 'Active' }, phones: [{ id: 5, phoneType: { id: 3, name: 'Work' }, number: '(519) 555-0100' }] }); }
  if (method === 'get' && path === '/v1/phone-types') return st.noPhoneTypes ? res(404, '') : res(200, [{ id: 3, name: 'Work' }, { id: 4, name: 'Mobile' }, { id: 5, name: 'Home' }]);
  if (method === 'get' && path === '/v1/employees') { st.employeeReads = (st.employeeReads || 0) + 1; return res(200, [{ id: 31, name: 'Spencer Bambek', email: 'spencer@example.com' }, { id: 42, name: 'Owner Person', email: 'Owner@Example.com' }]); }
  // Contacts
  if (method === 'post' && path === '/v1/contacts/search') {
    st.contactSearches = (st.contactSearches || 0) + 1;
    const hits = Object.values(st.contactRecords).filter(c => (c.emails || []).some(e => e.email.toLowerCase() === String(body.Email).toLowerCase()));
    return res(200, { totalCount: hits.length, data: hits.map(c => ({ id: c.id, firstName: c.firstName, active: true })) });
  }
  if ((m = path.match(/^\/v1\/contacts\/(\d+)$/)) && method === 'get') return res(200, JSON.parse(JSON.stringify(st.contactRecords[m[1]] || { id: Number(m[1]) })));
  if ((m = path.match(/^\/v1\/contacts\/(\d+)\/associate-customer$/)) && method === 'post') {
    const c = st.contactRecords[m[1]]; (c.customerAssociations = c.customerAssociations || []).push({ customer: { id: body.Customer.Id }, isPrimary: body.IsPrimary, active: body.Active });
    st.associations.push([Number(m[1]), body.Customer.Id]);
    const cust = st.customerRecords[body.Customer.Id]; if (cust && body.IsPrimary) cust.primaryContact = { id: Number(m[1]) };
    return res(200, '');
  }
  if (method === 'post' && path === '/v1/contacts') {
    const id = body.id || body.Id;
    if (id) { st.contactUpdates.push(body); st.contactRecords[id] = Object.assign(st.contactRecords[id] || {}, body); return res(200, { id }); }
    const email = body.Emails && body.Emails[0] && body.Emails[0].Email, dup = email && dupEmail(email);
    if (dup) return dupError(dup);
    const nid = 5000 + Object.keys(st.contactRecords).length;
    st.contactRecords[nid] = { id: nid, firstName: body.FirstName, lastName: body.LastName, emails: (body.Emails || []).map(e => ({ email: e.Email })),
      phones: (body.Phones || []).map(p => ({ phoneType: { id: p.PhoneType.Id }, number: p.Number })), customerAssociations: [] };
    st.contactsCreated.push(body);
    return res(200, { id: nid });
  }
  // Customers
  if (method === 'post' && path === '/v1/customers/create') {
    if (!body.Status) return res(400, { message: 'Customer Status is required' });
    const dup = body.Email && dupEmail(body.Email);
    if (dup) return dupError(dup);
    st.customersCreated.push(body);
    const id = 8001 + st.customersCreated.length - 1;
    const rec = { id, name: body.CustomerName || (body.FirstName + ' ' + body.LastName).trim(), status: { id: body.Status.Id }, phones: body.Phone ? [{ id: 1, phoneType: { id: 2, name: 'Work' }, number: body.Phone }] : [] };
    if (body.Email || body.FirstName) {
      const cid = 5000 + Object.keys(st.contactRecords).length;
      st.contactRecords[cid] = { id: cid, firstName: body.FirstName, lastName: body.LastName, emails: body.Email ? [{ email: body.Email }] : [],
        phones: body.Phone ? [{ id: 2, phoneType: { id: 2, name: 'Work' }, number: body.Phone }] : [], customerAssociations: [{ customer: { id }, isPrimary: true, active: true }] };
      if (body.Email) rec.primaryContact = { id: cid };
    }
    const locs = st.locations[id] = [];
    const addLoc = l => { const lid = 9000 + Object.values(st.locations).flat().length; locs.push({ id: lid, name: l.LocationName, address: { address1: l.Address1, postalCode: l.PostalCode } }); return lid; };
    if (body.BillToLocation) rec.billToLocation = { id: addLoc(body.BillToLocation) };
    if (body.ShipToLocation) rec.shipToLocation = { id: addLoc(body.ShipToLocation) };
    else if (body.ShipToSameAsBillTo) rec.shipToLocation = rec.billToLocation;
    st.customerRecords[id] = rec;
    return res(200, JSON.parse(JSON.stringify(rec)));
  }
  if ((m = path.match(/^\/v1\/customers\/(\d+)\/contacts$/)) && method === 'get') {
    const id = Number(m[1]);
    return res(200, Object.values(st.contactRecords).filter(c => (c.customerAssociations || []).some(a => a.customer.id === id)).map(c => ({ id: c.id, name: c.firstName })));
  }
  if ((m = path.match(/^\/v1\/customers\/(\d+)\/locations$/)) && method === 'get') { const list = st.locations[m[1]] || []; return res(200, { totalCount: list.length, data: list }); }
  if ((m = path.match(/^\/v1\/customers\/(\d+)\/location$/)) && method === 'post') {
    if (st.failLocation) return res(400, { message: 'Location rejected' });
    const list = st.locations[m[1]] = st.locations[m[1]] || [];
    const lid = 9000 + Object.values(st.locations).flat().length;
    list.push({ id: lid, name: body.Name, isPrimary: body.IsPrimary, address: { address1: body.Address.Address1, postalCode: body.Address.PostalCode } });
    st.locationsCreated.push(body);
    return res(200, { id: lid, name: body.Name });
  }
  if ((m = path.match(/^\/v1\/customers\/(\d+)$/)) && method === 'get') return res(200, JSON.parse(JSON.stringify(st.customerRecords[m[1]] || { id: Number(m[1]) })));
  if (method === 'post' && path === '/v1/customers') { st.customerUpdates.push(body); st.customerRecords[body.id] = body; return res(200, { id: body.id }); }
  // Sales orders
  if (method === 'get' && /^\/v1\/sales-orders\/(25232|28153)$/.test(path)) {
    st.soTemplateReads = (st.soTemplateReads || 0) + 1;
    const common = { paymentTerm: { id: 4, name: 'Paid in Full' }, salesRep: { id: 12, name: 'Spencer Bambek' }, lineItemsClass: { id: 3, name: 'Online' },
      invoiceFormat: { id: 1, name: 'Standard' }, format: null, arglAccount: { id: 1200, name: 'Accounts Receivable' }, customerNotes: { notesText: 'Ignore me' },
      lineItems: [{ item: { id: 1 }, inventoryLocation: null, class: null }, { item: { id: 501 }, inventoryLocation: { id: 60, name: '60 - WAREHOUSE (Ajax)' }, class: { id: 3, name: 'Online' } }],
      customFields: [{ id: 775, name: 'Is Pre-Inspection needed??', fieldType: { id: 5, name: 'Custom List' }, sourceId: 40, value: st.preInspectionValue === undefined ? '401' : st.preInspectionValue, valueText: 'No', isRequired: true },
        { id: 831, name: 'Pickup or Delivery or Install?', fieldType: { id: 5, name: 'Custom List' }, sourceId: 41, value: '412', valueText: 'Install', isRequired: true },
        { id: 900, name: 'Optional note', value: 'x', isRequired: false }] };
    return res(200, Object.assign({}, common, path.endsWith('25232') ? { id: 25232, type: { id: 7, name: 'BBQ Sale' } } : { id: 28153, type: { id: 8, name: 'Fireplace' } }));
  }
  if ((m = path.match(/^\/v1\/customers\/(\d+)\/custom-fields$/)) && method === 'get') {
    st.cfReads = (st.cfReads || 0) + 1;
    return res(200, [{ id: 693, name: 'Region', fieldType: { id: 5 }, sourceId: 41, value: null, isRequired: false },
      { id: 694, name: 'Consent for marketing emails', fieldType: { id: 5 }, sourceId: 40, value: '400', isRequired: true }]);
  }
  if ((m = path.match(/^\/v1\/custom-lists\/(\d+)\/list-items$/)) && method === 'get') {
    st.listReads = (st.listReads || 0) + 1;
    return res(200, { totalCount: 3, data: m[1] === '41' ? [{ id: 410, name: 'Pickup', active: true }, { id: 411, name: 'Delivery', active: true }, { id: 412, name: 'Install', active: true }] : [{ id: 400, name: 'Yes', active: true }, { id: 401, name: 'No', active: true }] });
  }
  if ((m = path.match(/^\/v1\/sales-orders\/(\d+)$/)) && method === 'get' && st.soRecords[m[1]]) return res(200, JSON.parse(JSON.stringify(st.soRecords[m[1]])));
  if (method === 'post' && path === '/v1/sales-orders/search') {
    st.soSearches = (st.soSearches || []).concat([body]);
    const all = Object.values(st.soRecords).concat(st.staffOrders || []);
    const hits = all.filter(r => (body.Number === undefined || r.orderNumber === String(body.Number)) && (body.Name === undefined || String(r.orderName || '').toLowerCase().includes(String(body.Name).toLowerCase())) &&
      (body.CustomerId === undefined || (r.customer && r.customer.id) === body.CustomerId));
    return res(200, { totalCount: hits.length, data: hits.map(h => ({ id: h.id, number: h.orderNumber, name: h.orderName, customer: h.customer, status: h.status })) });
  }
  if (method === 'post' && path === '/v1/sales-orders') {
    if (!body.type) return res(400, { message: 'Type is required' });
    const cf = body.customFields || [];
    if (!cf.some(f => f.id === 775 && f.value) || !cf.some(f => f.id === 831 && f.value)) return res(400, { message: 'Custom Field Id 775 (Is Pre-Inspection needed??) is required.' });
    if (typeof body.internalNotes === 'string' || typeof body.customerNotes === 'string') return res(400, { message: 'Please ensure the data type is valid for salesOrder.internalNotes' });
    if (st.failSO) return res(400, 'bad');
    if (body.id) { st.soUpdates.push(body); st.soRecords[body.id] = JSON.parse(JSON.stringify(body)); return res(200, { id: body.id, orderNumber: body.orderNumber }); }
    st.salesOrders.push(body);
    const id = 70000 + st.salesOrders.length, rec = JSON.parse(JSON.stringify(body));
    rec.id = id; rec.orderNumber = String(st.next++);
    if (st.soIgnoresPartiesOnCreate) { delete rec.contact; delete rec.billToLocation; delete rec.shipToLocation; }
    rec.orderTotal = Math.round((body.lineItems || []).reduce((t, l) => t + l.qty * l.price * (l.taxable === false ? 1 : 1 + (st.taxRate === undefined ? 0.13 : st.taxRate)), 0) * 100) / 100;
    st.soRecords[id] = rec;
    return res(200, { id, orderNumber: rec.orderNumber });
  }
  throw Error('unmocked Striven ' + method + ' ' + url);
}

/* ---------- Apps Script runtime ---------- */
const ctx = {
  console, Logger: { log() {} }, Session: { getScriptTimeZone: () => 'America/Toronto' },
  Utilities_: null, Date, Math, JSON, Number, String, Object, Array, RegExp, Error,
  PropertiesService: { getScriptProperties: () => ({ getProperty: k => props[k] ?? null, setProperty: (k, v) => { props[k] = String(v); }, deleteProperty: k => { delete props[k]; } }) },
  SpreadsheetApp: { getActiveSpreadsheet: () => ss, openById: id => { assert.equal(id, '1U7dhJmUDUStamzy9qE7keWNlgmlDM-7wBxxsLPgkibU'); return strivenSs; } },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
  Utilities: { sleep() {}, base64Encode: s => Buffer.from(s).toString('base64'),
    formatDate: (d, tz, f) => {
      if (f === 'MMM d, yyyy') return new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short', day: 'numeric', year: 'numeric' }).format(d);
      const p = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); return f.replace("yyyy-MM-dd", p).replace(/'/g, ''); } },
  UrlFetchApp: { fetch, fetchAll: reqs => reqs.map(r => fetch(r.url, r)) },
  MailApp: { sendEmail: (to, subject, body) => mails.push(typeof to === 'object' ? to : { to, subject, body }) },
  ScriptApp: { WeekDay: { MONDAY: 'MONDAY' }, getProjectTriggers: () => triggers.map(h => ({ getHandlerFunction: () => h })), deleteTrigger: t => { triggers = triggers.filter(h => h !== t.getHandlerFunction()); },
    newTrigger: h => { const b = { timeBased: () => b, after: () => b, everyDays: () => b, atHour: () => b, everyMinutes: () => b, everyHours: () => { hourly.push(h); return b; }, onWeekDay: () => b, create: () => triggers.push(h) }; return b; } }
};
vm.createContext(ctx);
for (const f of ['Config.gs', 'PriceSync.gs', 'OrderSync.gs', 'Menu.gs']) vm.runInContext(fs.readFileSync(path.join(__dirname, '../apps-script', f), 'utf8').replace(/^const (CONFIG|SHEETS)\b/m, 'var $1'), ctx, { filename: f });

/* ================= Feature 1: price sync ================= */
const variant = (id, sku, price, compareAtPrice = null) => ({ id: 'gid://shopify/ProductVariant/' + id, sku, price: String(price), compareAtPrice, product: { id: 'gid://shopify/Product/' + id, title: 'Product ' + sku, status: 'ACTIVE', onlineStoreUrl: 'https://shop.test/products/' + sku.toLowerCase() } });

test('Reads price from JSON-LD, meta tags, and a custom pattern', () => {
  assert.equal(ctx.extractPrice_('<script type="application/ld+json">{"@type":"Product","offers":{"price":"1,299.00"}}</script>'), 1299);
  assert.equal(ctx.extractPrice_('<script type="application/ld+json">{"@graph":[{"@type":"WebPage"},{"offers":[{"lowPrice":45.5}]}]}</script>'), 45.5);
  assert.equal(ctx.extractPrice_('<meta property="product:price:amount" content="899.99">'), 899.99);
  assert.equal(ctx.extractPrice_('<span class="msrp">MSRP: $2,149</span>', 'MSRP:\\s*\\$([\\d,.]+)'), 2149);
  assert.equal(ctx.extractPrice_('<p>Call for price</p>'), null);
});

test('Variance follows the existing rules: MAP first, raise only, skip sale/duplicates/zero', () => {
  strivenBook.Striven_Items.data.push(['BASE-1', 504, 'No MAP', '', 300, '', 'Napoleon', '', ''], ['ZERO-1', 505, 'Zero MAP', '', 300, 0, '', '', ''], ['TR-7', 506, 'Smoker', '', 900, '', '', '', '']);
  shop.variants = [
    variant(1, 'FP-100', 1999),       // MAP 2199 → raise
    variant(2, 'LOG-1', 50),          // MAP 0 → target 0 → skipped
    variant(3, 'TR-7', 950),          // above Striven 900 → never lowered
    variant(4, 'DUP', 0.5),           // two Striven items → skipped
    variant(5, 'BASE-1', 250),        // no MAP → Price 300 → raise
    variant(6, 'FP-100', 1500, '2500'), // on sale → skipped
    variant(7, 'ZERO-1', 100),        // MAP 0 → skipped
    variant(8, 'TFB-7', 100)          // MAP 0 → target 0 → skipped
  ];
  assert.equal(ctx.buildVariance(), 2);
  assert.deepEqual(rows('Variance').map(r => [r.SKU, r['Shopify Price'], r['Target Price'], r['Delta (Shopify - Striven)'], r['Update Shopify?']]),
    [['FP-100', 1999, 2199, -200, false], ['BASE-1', 250, 300, -50, false]]);
  assert.match(mails[0].subject, /2 Shopify price/);
});

test('Push updates ticked rows only, raise only, with read-back', () => {
  shop.variants = [variant(1, 'FP-100', 1999), variant(2, 'FP-100', 2100)];
  ctx.buildVariance(); setCell('Variance', 0, 'Update Shopify?', true);
  assert.equal(ctx.pushApprovedPrices(), 1);
  assert.deepEqual(shop.priceUpdates, [{ id: 'gid://shopify/ProductVariant/1', price: '2199.00' }]);
  assert.equal(rows('Variance')[0]['Update Status'], 'Updated 1999.00 → 2199.00');
  assert.equal(ctx.pushApprovedPrices(), 0, 'already-updated rows are not pushed twice');
});

test('Push refuses changed price, changed SKU, inactive or sale variants', () => {
  shop.variants = [variant(1, 'FP-100', 1999), variant(2, 'FP-100', 1900), variant(3, 'FP-100', 1800), variant(4, 'FP-100', 1700)];
  ctx.buildVariance();
  for (let i = 0; i < 4; i++) setCell('Variance', i, 'Update Shopify?', true);
  const byId = id => shop.variants.find(v => v.id.endsWith('/' + id));
  byId(1).price = '2050'; byId(2).sku = 'OTHER'; byId(3).product.status = 'DRAFT'; byId(4).compareAtPrice = '2500';
  ctx.pushApprovedPrices();
  assert.deepEqual(rows('Variance').map(r => r['Update Status'].split(';')[0]).sort(),
    ['Skipped: Shopify SKU changed', 'Skipped: Shopify price changed to 2050.00', 'Skipped: on sale', 'Skipped: product not active'].sort());
  assert.equal(shop.priceUpdates.length, 0);
});

test('Variance reads Shopify discounts first: discounted rows are marked and never pushed; store-wide and app discounts reported', () => {
  const basic = (title, items, type = 'DiscountAutomaticBasic') => ({ discount: { __typename: type, title, summary: '10% off', customerGets: { items } } });
  shop.variants = [variant(1, 'FP-100', 1999), variant(2, 'FP-100', 1900), variant(3, 'FP-100', 1800), variant(4, 'FP-100', 1700)];
  shop.collections = { 'gid://shopify/Collection/9': ['gid://shopify/Product/3'] };
  shop.discounts = [
    basic('Boxing Day', { __typename: 'DiscountProducts', products: { nodes: [{ id: 'gid://shopify/Product/1' }] }, productVariants: { nodes: [] } }),
    basic('VIP', { __typename: 'DiscountProducts', products: { nodes: [] }, productVariants: { nodes: [{ id: 'gid://shopify/ProductVariant/2' }] } }, 'DiscountCodeBasic'),
    basic('Fireplace Month', { __typename: 'DiscountCollections', collections: { nodes: [{ id: 'gid://shopify/Collection/9' }] } }),
    basic('Sitewide 5%', { __typename: 'AllDiscountItems', allItems: true }),
    { discount: { __typename: 'DiscountAutomaticApp', title: 'Bundle app' } },
    { discount: { __typename: 'DiscountAutomaticFreeShipping', title: 'Free shipping' } }];
  assert.equal(ctx.buildVariance(), 4);
  const byId = Object.fromEntries(rows('Variance').map(r => [r['Shopify Variant ID'].split('/').pop(), r['Shopify Discount']]));
  assert.deepEqual(byId, { 1: 'Boxing Day', 2: 'VIP (code)', 3: 'Fireplace Month', 4: '' });
  assert.match(mails[0].body, /3 of these are in an active Shopify discount/);
  assert.match(mails[0].body, /Store-wide discounts running.*Sitewide 5%: 10% off/);
  assert.match(mails[0].body, /App discounts running.*Bundle app/);
  for (let i = 0; i < 4; i++) setCell('Variance', i, 'Update Shopify?', true);
  assert.equal(ctx.pushApprovedPrices(), 1, 'only the undiscounted variant');
  assert.deepEqual(shop.priceUpdates.map(u => u.id), ['gid://shopify/ProductVariant/4']);
  assert.match(rows('Variance').find(r => r['Shopify Variant ID'].endsWith('/1'))['Update Status'], /^Skipped: in Shopify discount Boxing Day/);
});

test('If Shopify discounts cannot be read, variance says so and nothing is pushed', () => {
  shop.variants = [variant(1, 'FP-100', 1999)];
  shop.discountError = 'Access denied for discountNodes field. Required access: read_discounts';
  ctx.buildVariance();
  assert.match(rows('Variance')[0]['Shopify Discount'], /^NOT CHECKED: .*read_discounts/);
  assert.match(mails[0].body, /Shopify discounts could NOT be checked/);
  setCell('Variance', 0, 'Update Shopify?', true);
  assert.equal(ctx.pushApprovedPrices(), 0);
  assert.match(rows('Variance')[0]['Update Status'], /^Skipped: Shopify discounts could not be checked/);
  assert.equal(shop.priceUpdates.length, 0);

  reset(); shop.variants = [variant(1, 'FP-100', 2500)];
  shop.discounts = [{ discount: { __typename: 'DiscountAutomaticBasic', title: 'Sitewide', summary: '5%', customerGets: { items: { __typename: 'AllDiscountItems', allItems: true } } } }];
  assert.equal(ctx.buildVariance(), 0); assert.equal(mails.length, 0, 'no email when nothing is below Striven');
});

test('Manufacturer check builds pages from item data and only notifies', () => {
  shop.variants = [variant(1, 'FP-100', 2199), variant(2, 'LOG-1', 50), variant(3, 'TFB-7', 900), variant(4, 'DUP', 1)];
  book['Manufacturer Sites'] = new Sheet('Manufacturer Sites', [['Manufacturer', 'Product URL', 'Price Pattern'], ['napoleon', 'https://napoleon.test/p/{mpn}', ''], ['Traeger', 'https://traeger.test/{itemnumber}', 'Price: \\$([\\d,.]+)']]);
  pages['https://napoleon.test/p/NZ-100'] = '<meta itemprop="price" content="2249">';
  pages['https://traeger.test/TFB-7'] = '<b>Price: $900.00</b>';
  const r = ctx.checkManufacturerPrices();
  assert.deepEqual({ ...r }, { products: 3, checked: 3, found: 2, discrepancies: 1 });
  assert.deepEqual(rows('Manufacturer Prices').map(x => [x.SKU, x['Manufacturer Price'], x.Status, x.Discrepancy]),
    [['FP-100', 2249, 'OK', 'Website 2249.00 vs Striven 2199.00, Shopify 2199.00'], ['LOG-1', '', 'Page error 404', ''], ['TFB-7', 900, 'OK', '']]);
  assert.match(mails[0].body, /FP-100 \(Napoleon\): Website 2249.00/);
  assert.equal(shop.priceUpdates.length, 0, 'notify only');
  calls = []; ctx.checkManufacturerPrices();
  assert.equal(calls.filter(u => !u.endsWith('graphql.json')).length, 0, 'recently read pages are not read again');
});

test('Products not read yet this run are never reported as "Website 0.00"', () => {
  shop.variants = [variant(1, 'FP-100', 2199), variant(2, 'TFB-7', 900)];
  book['Manufacturer Sites'] = new Sheet('Manufacturer Sites', [['Manufacturer', 'Product URL', 'Price Pattern'], ['napoleon', 'https://napoleon.test/p/{mpn}', ''], ['Traeger', 'https://traeger.test/{itemnumber}', '']]);
  pages['https://napoleon.test/p/NZ-100'] = '<meta itemprop="price" content="2199">';
  const before = ctx.CONFIG.MFR_PAGES_PER_RUN; ctx.CONFIG.MFR_PAGES_PER_RUN = 1;
  const r = ctx.checkManufacturerPrices();
  ctx.CONFIG.MFR_PAGES_PER_RUN = before;
  assert.deepEqual({ ...r }, { products: 2, checked: 1, found: 1, discrepancies: 0 });
  assert.equal(ctx.money_(undefined), null);
});

test('Napoleon-style "find:" site: product links collected from listings/sitemap, matched by the model code at the end', () => {
  shop.variants = [variant(1, 'FP-100', 2199), variant(2, 'LOG-1', 50)];
  book['Manufacturer Sites'] = new Sheet('Manufacturer Sites', [['Manufacturer', 'Product URL', 'Price Pattern'],
    ['Napoleon', 'find:https://napoleon.test/en/ca/ https://napoleon.test/en/ca/fireplaces/view-all?page={page} https://napoleon.test/sitemap.xml',
      '(?:MSRP|Starting at)[^0-9$]{0,10}\\$\\s*([0-9,]+(?:\\.[0-9]{2})?)\\*?\\s*CAD']]);
  pages['https://napoleon.test/en/ca/fireplaces/view-all?page=0'] = '<a href="/en/ca/fireplaces/products/gas-fireplaces/ascent-46-nz-100">A</a><a href="/en/us/fireplaces/products/gas-fireplaces/ascent-46-nz-100">US</a>';
  pages['https://napoleon.test/en/ca/fireplaces/view-all?page=1'] = '<a href="/en/ca/fireplaces/products/gas-fireplaces/ascent-46-nz-100">again</a>';
  pages['https://napoleon.test/sitemap.xml'] = '<sitemapindex><sitemap><loc>https://napoleon.test/sm-1.xml</loc></sitemap></sitemapindex>';
  pages['https://napoleon.test/sm-1.xml'] = '<urlset><url><loc>https://napoleon.test/en/ca/barbecues/products/accessories/log-set-log-1-2</loc></url></urlset>';
  pages['https://napoleon.test/en/ca/fireplaces/products/gas-fireplaces/ascent-46-nz-100'] = '<div>Accessory MSRP$2,649USD</div><div>Starting at $3,299*CAD</div>';
  pages['https://napoleon.test/en/ca/barbecues/products/accessories/log-set-log-1-2'] = '<div>MSRP $ 55.00 CAD</div>';
  calls = [];
  ctx.checkManufacturerPrices();
  assert.deepEqual(rows('Manufacturer Prices').map(x => [x.SKU, x.URL.replace('https://napoleon.test', ''), x['Manufacturer Price'], x.Status]),
    [['FP-100', '/en/ca/fireplaces/products/gas-fireplaces/ascent-46-nz-100', 3299, 'OK'], ['LOG-1', '/en/ca/barbecues/products/accessories/log-set-log-1-2', 55, 'OK']]);
  assert.equal(rows('Manufacturer Links').length, 2, 'links kept for the week (US link ignored)');
  calls = []; delete book['Manufacturer Prices'];
  ctx.checkManufacturerPrices();
  assert.equal(calls.filter(u => /view-all|sitemap|sm-1/.test(u)).length, 0, 'listings not re-read within the week');
});

test('Web price check skips products not published on the online store (and, if set, not available to buy)', () => {
  props.ANTHROPIC_API_KEY = 'sk-test'; claude = { batches: [], status: 'in_progress', answers: {} };
  shop.variants = [variant(1, 'FP-100', 2199), variant(2, 'LOG-1', 50)];
  shop.variants[0].product.onlineStoreUrl = null;
  ctx.CONFIG.WEB_PRICE_MANUFACTURERS = ['Napoleon'];
  const r = ctx.webPriceCheck();
  assert.deepEqual([r.submitted, r.inStore], [1, 1]);
  assert.match(claude.batches[0].requests[0].params.messages[0].content, /SKU: LOG-1/);
  delete props.WEB_PRICE_BATCH;
  shop.variants[0].product.onlineStoreUrl = 'https://shop.test/p'; shop.variants[0].availableForSale = false;
  ctx.CONFIG.WEB_PRICE_ONLY_AVAILABLE = true;
  delete book['Web Prices'];
  assert.equal(ctx.webPriceCheck().inStore, 1, 'not available to buy → skipped');
  ctx.CONFIG.WEB_PRICE_ONLY_AVAILABLE = false;
});

test('Web price check: one daily batch of Napoleon products (most expensive first); results flag official and competitor differences', () => {
  props.ANTHROPIC_API_KEY = 'sk-test'; claude = { batches: [], status: 'in_progress', answers: {} };
  shop.variants = [variant(1, 'FP-100', 2199), variant(2, 'LOG-1', 50), variant(3, 'TFB-7', 900)];
  ctx.CONFIG.WEB_PRICE_MANUFACTURERS = ['Napoleon'];
  const sent = ctx.webPriceCheck();
  assert.equal(sent.submitted, 2, 'only the manufacturer\'s products that are on the online store');
  assert.equal(sent.inStore, 2);
  const reqs = claude.batches[0].requests;
  assert.deepEqual(reqs.map(r => r.custom_id), ['p0', 'p1']);
  assert.match(reqs[0].params.messages[0].content, /Model \/ part number: NZ-100/);
  assert.match(reqs[0].params.messages[0].content, /Our product page \(not a competitor\): https:\/\/shop\.test\/products\/fp-100/);
  assert.deepEqual(reqs[0].params.tools.map(t => t.type), ['web_search_20250305', 'web_fetch_20250910']);
  assert.deepEqual(reqs[0].params.tools[0].blocked_domains, ['classicfireplace.ca']);
  assert.equal(reqs[0].params.model, 'claude-opus-5-5');
  assert.equal(ctx.webPriceCheck().waiting, true, 'batch not finished yet');
  claude.status = 'ended';
  const text = 'I found it. {"official":{"price":2249,"url":"https://www.napoleon.com/en/ca/x-nz-100","note":"MSRP"},"competitors":[{"seller":"Barbecues Galore","price":2099,"url":"https://bg.ca/nz","sale":true},{"seller":"Other","price":2299,"url":"https://o.ca","sale":false}],"confidence":"high","notes":""}';
  claude.answers = { p0: { type: 'succeeded', message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } }, p1: { type: 'errored', error: { type: 'overloaded_error' } } };
  mails = [];
  const got = ctx.webPriceCheck();
  assert.deepEqual([got.collected, got.found, got.flagged], [2, 1, 1]);
  assert.equal(got.next.submitted, 1, 'next batch sent straight away: the product that failed');
  const [fp, logs] = rows('Web Prices');
  assert.deepEqual([fp.SKU, fp['Official Price'], fp['Lowest Competitor'], fp['Lowest Competitor Price'], fp['Other Competitors']], ['FP-100', 2249, 'Barbecues Galore (sale)', 2099, 'Other 2299.00']);
  assert.equal(fp.Flag, 'Shopify 2199.00 vs official 2249.00; Striven 2199.00 vs official 2249.00; Barbecues Galore 2099.00 is below our 2199.00');
  assert.match(logs.Flag, /Not checked: errored/);
  assert.match(mails[0].body, /FP-100 .*Barbecues Galore 2099.00 is below our 2199.00/);
  assert.deepEqual(claude.batches[1].requests.map(r => r.params.messages[0].content.match(/SKU: (\S+)/)[1]), ['LOG-1'], 'checked products wait 30 days; failed ones retry');
  // An answer with no prices at all is retried too.
  claude.answers = { p0: { type: 'succeeded', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '{"official":{"price":null,"url":null,"note":"search failed"},"competitors":[],"confidence":"low","notes":"x"}' }] } } };
  const again = ctx.webPriceCheck();
  assert.equal(rows('Web Prices').find(r => r.SKU === 'LOG-1').Flag, 'No price found yet — will retry');
  assert.equal(again.next.submitted, 1, 'empty answer sent again');
});

/* ================= Feature 2: order sync ================= */
let seq = 0;
function order(o = {}) {
  const id = 'gid://shopify/Order/' + (++seq);
  shop.orders[id] = Object.assign({
    id, name: '#' + (1000 + seq), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), test: false, cancelledAt: null,
    displayFinancialStatus: 'PAID', email: 'ann@example.com', phone: '', note: '', customer: { firstName: 'Ann', lastName: 'Smith', phone: '' },
    billingAddress: null, shippingAddress: { name: 'Ann Smith', address1: '1 King St', city: 'Toronto', provinceCode: 'ON', zip: 'M5H 1A1', countryCodeV2: 'CA', phone: '' },
    totalPriceSet: { shopMoney: { amount: '2316.50' } }, totalShippingPriceSet: { shopMoney: { amount: '0' } }, currentTotalTaxSet: { shopMoney: { amount: '266.50' } },
    lineItems: { nodes: [{ sku: 'FP-100', name: 'Fireplace', currentQuantity: 1, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '2000' } } },
      { sku: 'LOG-1', name: 'Logs', currentQuantity: 1, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '50' } } }] }
  }, o);
  return shop.orders[id];
}
const live = () => { ctx.CONFIG.ORDER_MODE = 'LIVE'; };

test('TEST mode shows the plan and writes nothing', () => {
  order();
  ctx.syncOrders();
  const r = rows('Orders')[0];
  assert.equal(r.Status, 'TESTED');
  assert.equal(r['Customer Match'], 'Existing customer 7001 (matched by email)');
  assert.equal(r.Message, 'Would create "Online Order ' + r['Shopify Order'] + '" (Approved, not invoiced, contact 300 (primary contact), bill-to "1 King St, Toronto, M5H 1A1", ship-to "1 King St, Toronto, M5H 1A1") with 2 line(s), pre-tax 2050.00; type "Fireplace", term "Paid in Full", rep "Spencer Bambek", class "Online", invoice format "Standard", A/R "Accounts Receivable", location "60 - WAREHOUSE (Ajax)", line class "Online"; Is Pre-Inspection needed?? "No", Pickup or Delivery or Install? "Delivery"');
  assert.equal(striven.salesOrders.length + striven.customersCreated.length, 0);
});

test('Unpaid, test and cancelled orders are not imported', () => {
  order({ displayFinancialStatus: 'PENDING' }); order({ test: true }); order({ cancelledAt: new Date().toISOString() });
  ctx.syncOrders();
  assert.equal(rows('Orders').length, 0);
});

test('LIVE: existing customer → sales order, Shopify tagged', () => {
  live(); order();
  ctx.syncOrders();
  const r = rows('Orders')[0];
  assert.equal(r.Status, 'DONE'); assert.equal(r['Striven SO'], '30001'); assert.equal(r['Striven Customer'], 7001);
  const so = striven.salesOrders[0];
  assert.deepEqual(so.customer, { id: 7001 }); assert.equal(so.customerPONumber, undefined, 'customer PO# left blank'); assert.match(so.orderName, /^Online Order #\d+$/);
  assert.deepEqual(so.status, { id: 22 }); assert.equal(so.invoiceStatus, undefined);
  assert.match(so.internalNotes.notesText, /Shopify tax: 266.50/); assert.match(so.internalNotes.notesText, /ann@example.com/);
  assert.deepEqual(so.type, { id: 8 }, 'fireplace (Hearth) is the highest-value line → Hearth example 28153');
  assert.match(r.Message, /^SO id \d+, type "Fireplace", contact 300, bill-to 100, ship-to 100, 2 line.*Contact and addresses confirmed\.$/); assert.deepEqual(so.contact, { id: 300 });
  assert.equal(striven.soUpdates.length, 0, 'no update needed when Striven keeps them on create');
  assert.deepEqual([so.paymentTerm, so.salesRep, so.lineItemsClass, so.invoiceFormat, so.arglAccount], [{ id: 4 }, { id: 12 }, { id: 3 }, { id: 1 }, { id: 1200 }]);
  assert.equal(so.format, undefined, 'empty example fields are not copied'); assert.deepEqual(so.customerNotes, { notesText: '' }, 'notes are never copied from the example');
  assert.match(so.orderDate, /^\d{4}-\d{2}-\d{2}T00:00:00$/);
  assert.deepEqual(so.lineItems[0], { item: { id: 501 }, description: 'Fireplace', qty: 1, price: 2000, taxable: true, inventoryLocation: { id: 60 }, class: { id: 3 } });
  assert.deepEqual(so.lineItems.map(l => [l.item.id, l.qty, l.price, l.taxable, l.description]), [[501, 1, 2000, true, 'Fireplace'], [502, 1, 50, true, 'Logs']]);
  assert.deepEqual(shop.tags, ['striven-so-30001']);
  ctx.syncOrders();
  assert.equal(striven.salesOrders.length, 1, 'a DONE order is never pushed again');
});

test('Match falls back to phone, then address', () => {
  live();
  order({ email: 'other@example.com', phone: '+1 (416) 555-0100' });
  order({ email: 'x@example.com', shippingAddress: { address1: '12 Maple St.', zip: 'l4c1a1' } });
  ctx.syncOrders();
  assert.deepEqual(rows('Orders').map(r => [r['Striven Customer'], r['Customer Match']]), [[7001, 'matched by phone'], [7004, 'matched by address']]);
});

test('No match → one-call complete profile: customer, contact, bill-to, ship-to, Mobile phones; used on the order', () => {
  live();
  order({ email: 'new@example.com', phone: '+1 416 545 7025', customer: { firstName: 'Neil', lastName: 'New' },
    billingAddress: { name: 'Neil New', address1: '6673 Snow Goose Lane', city: 'Mississauga', provinceCode: 'ON', zip: 'l5n 5h8', countryCodeV2: 'CA' },
    shippingAddress: { name: 'Heloise New', address1: '1521 Rawlings Drive', city: 'Pickering', provinceCode: 'ON', zip: 'L1V 5A6', countryCodeV2: 'CA' } });
  order({ email: 'NEW@example.com' });
  ctx.syncOrders();
  assert.equal(striven.customersCreated.length, 1);
  assert.deepEqual(striven.customersCreated[0], { FirstName: 'Neil', LastName: 'New', IsConsumerAccount: true, Status: { Id: 2 }, Email: 'new@example.com',
    CountryDialCode: 1, Phone: '(416) 545-7025',
    PrimaryLocation: { LocationName: 'Neil New', Address1: '6673 Snow Goose Lane', Address2: '', City: 'Mississauga', State: 'ON', PostalCode: 'L5N 5H8', Country: 'CA' },
    BillToLocation: { LocationName: 'Neil New', Address1: '6673 Snow Goose Lane', Address2: '', City: 'Mississauga', State: 'ON', PostalCode: 'L5N 5H8', Country: 'CA' },
    ShipToLocation: { LocationName: 'Ship to - 1521 Rawlings Drive', Address1: '1521 Rawlings Drive', Address2: '', City: 'Pickering', State: 'ON', PostalCode: 'L1V 5A6', Country: 'CA' } });
  const rec = striven.customerRecords[8001], so = striven.salesOrders[0];
  assert.deepEqual([so.contact, so.billToLocation, so.shipToLocation], [{ id: rec.primaryContact.id }, { id: rec.billToLocation.id }, { id: rec.shipToLocation.id }]);
  assert.deepEqual(striven.customerUpdates[0].phones[0].phoneType, { id: 4 }, 'customer phone set to Mobile');
  assert.deepEqual(striven.contactUpdates[0].phones[0].phoneType, { id: 4 }, 'contact phone set to Mobile');
  assert.match(rows('Orders')[0]['Customer Match'], /new customer created; profile complete \(contact \d+, bill-to \d+, ship-to \d+\)/);
  assert.deepEqual(rows('Orders').map(r => r['Striven Customer']), [8001, 8001]);
  assert.equal(rows('Orders')[1]['Customer Match'], 'matched by email', 'second order reuses the customer');
  assert.match(rows('Created Customers')[0].Profile, /^Complete/);
  assert.equal(strivenBook.Striven_Customers.data.length, 5, 'the shared Striven data is never written to');
  assert.equal(striven.templateReads, 1, 'template customer read once, then cached');
});

test('TEST mode previews the profile it would create', () => {
  order({ email: 'new@example.com', phone: '4165457025', shippingAddress: { address1: '9 Oak Ave', zip: 'K1A 0B1' } });
  ctx.syncOrders();
  assert.equal(rows('Orders')[0]['Customer Match'], 'Would create new customer "Ann Smith" with contact (new@example.com, phone), bill-to "9 Oak Ave, K1A 0B1"');
  assert.equal(striven.customersCreated.length + striven.contactsCreated.length + striven.locationsCreated.length, 0);
});

test('Completing customer 63491: links orphan contact 57398, adds locations, retry fills gaps without duplicates', () => {
  book['Created Customers'] = new Sheet('Created Customers', [['Customer ID', 'Name', 'Email', 'Phone', 'Address 1', 'Postal Code', 'Created', 'Shopify Order'], [63491, 'Freddy J Mejia-Pena', 'fj-mejia@hotmail.com', '', '', '', '', '#1343']]);
  striven.customerRecords[63491] = { id: 63491, name: 'Freddy J Mejia-Pena', phones: [] };
  striven.contactRecords[57398] = { id: 57398, firstName: 'Freddy', emails: [{ email: 'fj-mejia@hotmail.com' }], phones: [{ phoneType: { id: 2 }, number: '(416) 000-0000' }], customerAssociations: [] };
  const o = order({ email: 'fj-mejia@hotmail.com', billingAddress: { name: 'Freddy', address1: '691 Maclean Drive', zip: 'P4N 7W6', city: 'Timmins', provinceCode: 'ON', countryCodeV2: 'CA' },
    shippingAddress: { name: 'Freddy', address1: '175 Eric Crescent', zip: 'P0N 1K0', city: 'Iroquois Falls', provinceCode: 'ON', countryCodeV2: 'CA' } });
  ctx.syncOrders(); setCell('Orders', 0, 'Striven Customer', 63491); setCell('Orders', 0, 'Status', 'NEW');
  live(); striven.failLocation = true;
  ctx.syncOrders();
  let r = rows('Orders')[0];
  assert.equal(r.Status, 'NEEDS ATTENTION'); assert.match(r.Message, /customers\/63491\/location failed \(400\)/);
  assert.deepEqual(striven.associations, [[57398, 63491]], 'orphan contact linked as primary');
  striven.failLocation = false; setCell('Orders', 0, 'Status', 'NEW');
  ctx.syncOrders();
  r = rows('Orders')[0];
  assert.equal(r.Status, 'DONE', r.Message); assert.match(r['Customer Match'], /entered manually; profile complete \(contact 57398, bill-to \d+, ship-to \d+\)/);
  assert.equal(striven.customersCreated.length, 0); assert.equal(striven.contactsCreated.length, 0); assert.equal(striven.associations.length, 1, 'no second association');
  assert.deepEqual(striven.locationsCreated.map(l => [l.Id, l.Name, l.IsPrimary, l.Address.Address1, l.Address.PostalCode]),
    [[0, 'Freddy J Mejia-Pena', true, '691 Maclean Drive', 'P4N 7W6'], [0, 'Ship to - 175 Eric Crescent', false, '175 Eric Crescent', 'P0N 1K0']]);
  const so = striven.salesOrders[0];
  assert.deepEqual(so.contact, { id: 57398 });
  assert.deepEqual(so.internalNotes.notesText.split('\n')[0], 'From Shopify ' + o.name + '. Shopify tax: 266.50.');
  assert.deepEqual(so.customerNotes, { notesText: '' });
  const upd = striven.customerUpdates.find(c => c.id === 63491);
  assert.ok(upd.billToLocation && upd.shipToLocation, 'bill-to/ship-to defaults set via POST /v1/customers');
  assert.match(rows('Created Customers')[0].Profile, /^Complete: contact 57398/);
});

test('Existing customer: bill-to/ship-to come from matching locations; nothing is changed or added', () => {
  live(); order();
  ctx.syncOrders();
  assert.equal(rows('Orders')[0].Status, 'DONE');
  assert.deepEqual([striven.salesOrders[0].billToLocation, striven.salesOrders[0].shipToLocation], [{ id: 100 }, { id: 100 }]);
  assert.equal(striven.contactsCreated.length + striven.locationsCreated.length + striven.customerUpdates.length, 0);
});

test('Existing customer with a new delivery address: that address is added as a location and used as ship-to', () => {
  live(); order({ shippingAddress: { name: 'Ann', address1: '50 Lake Rd', city: 'Barrie', provinceCode: 'ON', zip: 'L4M 1A1', countryCodeV2: 'CA' },
    billingAddress: { name: 'Ann', address1: '1 King St', city: 'Toronto', zip: 'M5H 1A1' } });
  ctx.syncOrders();
  const so = striven.salesOrders[0];
  assert.deepEqual(so.billToLocation, { id: 100 });
  assert.deepEqual(striven.locationsCreated.map(l => [l.Name, l.IsPrimary, l.Address.Address1, l.Address.PostalCode]), [['Ship to - 50 Lake Rd', false, '50 Lake Rd', 'L4M 1A1']]);
  assert.notDeepEqual(so.shipToLocation, { id: 100 });
  assert.equal(striven.customerUpdates.length, 0, 'customer defaults untouched');
});

test('Pickup orders use the bill-to as ship-to', () => {
  live(); order({ shippingLines: { nodes: [{ title: 'Local Pickup - Ajax' }] }, shippingAddress: { address1: '9 Far Away Rd', zip: 'X0X 0X0' } });
  ctx.syncOrders();
  assert.deepEqual([striven.salesOrders[0].billToLocation, striven.salesOrders[0].shipToLocation], [{ id: 100 }, { id: 100 }]);
  assert.equal(striven.locationsCreated.length, 0);
});

test('Several matching customers → needs attention; typed ID resolves it', () => {
  live(); order({ email: 'twin@example.com' });
  ctx.syncOrders();
  let r = rows('Orders')[0];
  assert.equal(r.Status, 'NEEDS ATTENTION'); assert.match(r['Customer Match'], /email matches 2 Striven customers: 7002, 7003/);
  assert.match(mails[0].body, /twin|7002/);
  setCell('Orders', 0, 'Striven Customer', 7003); setCell('Orders', 0, 'Status', 'NEW');
  ctx.syncOrders();
  r = rows('Orders')[0];
  assert.equal(r.Status, 'DONE'); assert.deepEqual(striven.salesOrders[0].customer, { id: 7003 });
});

test('Unknown or ambiguous SKUs stop the order before anything is created', () => {
  live(); order({ email: 'brand-new@example.com', lineItems: { nodes: [{ sku: 'NOPE', name: 'X', currentQuantity: 1, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '1' } } }, { sku: 'DUP', name: 'D', currentQuantity: 1, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '1' } } }] } });
  ctx.syncOrders();
  assert.match(rows('Orders')[0].Message, /NOPE \(not in Striven by SKU or name\), DUP \(matches 2 Striven items: DUP "D1" \(#601\); DUP "D2" \(#602\)\)/);
  assert.equal(striven.customersCreated.length + striven.salesOrders.length, 0);
});

test('A SKU with alternatives ("A/B") matches each part on its own', () => {
  const line = (sku) => ({ sku, name: 'Z', currentQuantity: 1, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '50' } } });
  live(); order({ lineItems: { nodes: [line('F60/LOG-1'), line('LOG-1 / log-1')] } });
  ctx.syncOrders();
  assert.equal(rows('Orders')[0].Status, 'DONE', rows('Orders')[0].Message);
  assert.deepEqual(striven.salesOrders[0].lineItems.map(l => l.item.id), [502, 502]);
  reset(); live(); order({ lineItems: { nodes: [line('FP-100/LOG-1'), line('F60/CF60')] } });
  ctx.syncOrders();
  assert.match(rows('Orders')[0].Message, /FP-100\/LOG-1 \(matches 2 Striven items: FP-100 "Fireplace" \(#501\); LOG-1 "Logs" \(#502\)\), F60\/CF60 \(not in Striven by SKU or name\)/);
});

test('Several matching Striven items are listed with their Striven links, clickable in the email', () => {
  ctx.CONFIG.STRIVEN_WEB_URL = 'https://acme.striven.com'; ctx.CONFIG.NOTIFY_EMAILS = 'ops@example.com';
  order({ lineItems: { nodes: [{ sku: 'DUP', name: 'D', currentQuantity: 1, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '1' } } }] } });
  ctx.syncOrders();
  ctx.CONFIG.STRIVEN_WEB_URL = '';
  assert.match(rows('Orders')[0].Message, /DUP "D1" \(#601\) https:\/\/acme\.striven\.com\/Inventory\/ItemInfo\.aspx\?ItemID=601; DUP "D2" \(#602\) https:\/\/acme\.striven\.com\/Inventory\/ItemInfo\.aspx\?ItemID=602\)/);
  const mail = mails[mails.length - 1];
  assert.match(mail.body, /ItemID=602/);
  assert.match(mail.subject, /^\[Shopify-Striven\] 1 Shopify order\(s\) need attention$/);
  assert.match(mail.htmlBody, /Classic Fireplace &amp; BBQ Store.*1 order needs attention/);
  assert.match(mail.htmlBody, />NEEDS ATTENTION</);
  assert.match(mail.htmlBody, /Matches 2 Striven items, and the Shopify name doesn&#39;t clearly fit|Matches 2 Striven items, and the Shopify name doesn't clearly fit/);
  assert.match(mail.htmlBody, /<strong>DUP<\/strong> D1 <span[^>]*>#601<\/span>.*href="https:\/\/acme\.striven\.com\/Inventory\/ItemInfo\.aspx\?ItemID=601"[^>]*>Open in Striven</);
  assert.match(mail.htmlBody, /To fix:/);
  fs.writeFileSync(path.join(require('os').tmpdir(), 'ssb-attention-preview.html'), mail.htmlBody);
  ctx.CONFIG.NOTIFY_EMAILS = '';
});

test('Several Striven items for one SKU: picked by item number, name or closest name, and flagged', () => {
  const line = (sku, name, vendor) => ({ sku, name, vendor: vendor || '', currentQuantity: 1, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '10' } } });
  live(); order({ lineItems: { nodes: [line('DUP', 'D2'), line('FP-100/LOG-1', 'Starter kit - LOG-1'), line('FP-100/LOG-1', 'Napoleon Logs', 'Napoleon'), line('FP-100/LOG-1', 'Big gas fireplace insert')] } });
  ctx.CONFIG.ORDER_MODE = 'TEST'; ctx.syncOrders();
  const msg = rows('Orders')[0].Message;
  assert.equal(rows('Orders')[0].Status, 'TESTED', msg);
  assert.match(msg, /"D2" = Striven "D2" \(#602\) \(SKU DUP matches 2 Striven items; picked by item name\)/);
  assert.match(msg, /"Starter kit - LOG-1" = Striven "Logs" \(#502\) \(SKU FP-100\/LOG-1 matches 2 Striven items; picked by item number in the Shopify name\)/);
  assert.match(msg, /"Napoleon Logs" = Striven "Logs" \(#502\) \(SKU FP-100\/LOG-1 matches 2 Striven items; picked by item name\)/);
  assert.match(msg, /"Big gas fireplace insert" = Striven "Fireplace" \(#501\) \(SKU FP-100\/LOG-1 matches 2 Striven items; picked by closest item name\/description\)/);
  live(); setCell('Orders', 0, 'Status', 'NEW'); ctx.CONFIG.STRIVEN_WEB_URL = 'https://acme.striven.com'; mails = [];
  ctx.syncOrders();
  assert.deepEqual(striven.salesOrders[0].lineItems.slice(0, 4).map(l => l.item.id), [602, 502, 502, 501]);
  assert.match(rows('Orders')[0].Message, /^Matched by name — please check: "D2" = Striven "D2" \(#602\).*SO id \d+, type/);
  assert.match(mails[0].htmlBody, /Matched by item name \(SKU DUP matches 2 Striven items; picked by item name\) — please check: “D2” = “D2” #602 <a href="https:\/\/acme\.striven\.com\/Inventory\/ItemInfo\.aspx\?ItemID=602"/);
  ctx.CONFIG.STRIVEN_WEB_URL = '';
});

test('Names, addresses, phone and email are put in the standard formats; the words are kept', () => {
  const t = ctx.tidyCase_;
  assert.equal(t('RANDY J KIBSEY', 'name'), 'Randy J Kibsey');
  assert.equal(t('  robin   GOODMAN ', 'name'), 'Robin Goodman');
  assert.equal(t("o'neill mcquade-smith", 'name'), "O'Neill McQuade-Smith");
  assert.equal(t('DeSouza JP', 'name'), 'DeSouza JP', 'mixed capitals and initials kept');
  assert.equal(t('6411 OSPREY BOULEVARD', 'street'), '6411 Osprey Boulevard', 'no abbreviating');
  assert.equal(t('18 clark ave w', 'street'), '18 Clark Ave W');
  assert.equal(t('57d woodbine ave, unit #201', 'street'), '57D Woodbine Ave, Unit #201');
  assert.equal(t('210', 'street'), '210', 'nothing added');
  assert.equal(t('120 king\'s 2nd st nw', 'street'), "120 King's 2nd St NW");
  assert.equal(t('NIAGARA-ON-THE-LAKE', 'place'), 'Niagara-on-the-Lake');
  assert.equal(t('MISSISSAUGA', 'place'), 'Mississauga');
  assert.equal(ctx.phoneText_('+1 905-555-1234 x3'), '(905) 555-1234 ext. 3');
  assert.equal(ctx.phoneText_('9055551234'), '(905) 555-1234');
  assert.equal(ctx.phone_('+1 905-555-1234 ext. 3'), '9055551234');
  live(); order({ email: ' New.Person@Example.COM ', phone: '+19055550000', customer: { firstName: 'RANDY J', lastName: 'KIBSEY', phone: '' },
    billingAddress: { name: 'RANDY KIBSEY', company: 'ACME heating LTD', address1: '6411 OSPREY BOULEVARD', address2: 'unit 210', city: 'MISSISSAUGA', provinceCode: 'on', zip: 'l5n6e5', countryCodeV2: 'CA', phone: '' } });
  const o = shop.orders[Object.keys(shop.orders).pop()]; o.shippingAddress = Object.assign({}, o.billingAddress);
  ctx.syncOrders();
  const c = striven.customersCreated[0]; assert.ok(c, rows('Orders')[0].Message);
  assert.deepEqual([c.FirstName, c.LastName, c.CustomerName, c.Email, c.Phone], ['Randy J', 'Kibsey', 'ACME heating LTD', 'new.person@example.com', '(905) 555-0000']);
  assert.deepEqual([c.BillToLocation.Address1, c.BillToLocation.Address2, c.BillToLocation.City, c.BillToLocation.State, c.BillToLocation.PostalCode],
    ['6411 Osprey Boulevard', 'Unit 210', 'Mississauga', 'ON', 'L5N 6E5']);
});

test('No SKU, longer Shopify name: the most specific Striven item of the same brand whose name words are all in it', () => {
  const it = (n, id, name, mfr) => ctx.loadStrivenLookups_ && { id, number: n, name, manufacturer: mfr, category: 'BBQ - Propane' };
  const data = { itemsById: {}, itemsByName: {} };
  [it('GAPOBCA1624', 42350, 'Arc XL (OFF-BLACK) (GAPOBCA1624)', 'GOZNEY INC - US'), it('GAPOBUS1425', 42351, 'Arc (OFF-BLACK) (GAPOBUS1425)', 'GOZNEY INC - US'),
   it('AA1790', 42384, 'Gozney Arc XL Cover (AA1790)', 'GOZNEY INC - US'), it('BAC519', 26681, 'ARC CONTROLLER (BAC519)', 'TRAEGER'),
   it('X1', 1, 'Arc XL Off Black', 'Other Brand')].forEach(x => { data.itemsById[x.id] = x; });
  const line = { sku: '', name: 'Gozney Arc XL Pizza Oven - Off Black', title: 'Gozney Arc XL Pizza Oven', vendor: 'Gozney' };
  assert.deepEqual(ctx.itemsByName_(line, data), [42350]);
  assert.deepEqual(ctx.itemsByName_(Object.assign({}, line, { vendor: '' }), data), [], 'no brand: no loose match');
  assert.deepEqual(ctx.itemsByName_(Object.assign({}, line, { name: 'Gozney Arc Pizza Oven - Off Black', title: 'Gozney Arc' }), data), [42351]);
  data.itemsById[2] = { id: 2, number: 'D1', name: 'Dome XL (D1)', manufacturer: 'GOZNEY INC - US' };
  assert.deepEqual(ctx.itemsByName_({ sku: '', name: 'Gozney Dome XL Pizza Oven - Natural Gas / Black', title: 'Gozney Dome XL', vendor: 'Gozney' }, data), [], 'too little of the name covered');
  data.itemsById[3] = { id: 3, number: '112668', name: 'Dome XL (112668)', manufacturer: 'Northwinds Marketing' }; data.itemsByName['dome xl'] = [3];
  assert.deepEqual(ctx.itemsByName_({ sku: '', name: 'Gozney Dome XL - Natural Gas / Black', title: 'Gozney Dome XL', vendor: 'Gozney' }, data), [], 'bare title not used when there is a variant');
  assert.deepEqual(ctx.itemsByName_({ sku: '', name: 'Gozney Dome XL', title: 'Gozney Dome XL', vendor: 'Gozney' }, data), [3], 'no variant: title still used');

  data.itemsById[4] = { id: 4, number: 'AM1985', name: 'Dome (Gen 2) Stand (AM1985)', manufacturer: 'GOZNEY INC - US' };
  const cover = { sku: '', name: 'Gozney Dome gen 2 Stand Cover', title: 'Gozney Dome gen 2 Stand Cover', vendor: 'Gozney' };
  assert.deepEqual(ctx.itemsByName_(cover, data), [], 'a stand cover is not the stand');
  data.itemsById[5] = { id: 5, number: 'AM1979', name: 'Dome (Gen 2) & XL & Stand Cover - Natural (AM1979)', manufacturer: 'GOZNEY INC - US' };
  assert.deepEqual(ctx.itemsByName_(Object.assign({}, cover, { name: 'Gozney Dome Gen 2 XL Stand Cover Natural', title: 'Gozney Dome Gen 2 XL Stand Cover Natural' }), data), [5]);
});

test('A SKU added to the Shopify product after the order counts for that order', () => {
  live(); order({ lineItems: { nodes: [{ sku: '', variant: { sku: 'FP-100' }, name: 'Some fireplace', currentQuantity: 1, taxable: true, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '2000' } } }] } });
  ctx.syncOrders();
  assert.equal(rows('Orders')[0].Status, 'DONE', rows('Orders')[0].Message);
  assert.equal(striven.salesOrders[0].lineItems[0].item.id, 501);
});

test('SKU suggestions: blank-SKU variants get the Striven Item Number by name; ticked rows are set in Shopify, never overwriting', () => {
  strivenBook.Striven_Items.data.push(['GAPBNCA1624', 42349, 'Arc XL Gas (BONE) (GAPBNCA1624)', 'BBQ - Propane', 1199.99, '', 'GOZNEY INC - US', 'GAPBNCA1624', ''],
    ['GAPOBCA1624', 42350, 'Arc XL (OFF-BLACK) (GAPOBCA1624)', 'BBQ - Propane', 1199.99, '', 'GOZNEY INC - US', 'GAPOBCA1624', '']);
  const v = (id, sku, title, ptitle) => ({ id: 'gid://shopify/ProductVariant/' + id, sku, title, price: '1199.99', product: { id: 'P', title: ptitle, vendor: 'Gozney', status: 'ACTIVE' } });
  shop.variants = [v(1, '', 'Off Black', 'Gozney Arc XL Pizza Oven'), v(2, '', 'Bone', 'Gozney Arc XL Pizza Oven'), v(3, 'KEEP', 'Default Title', 'Gozney Thing')];
  ctx.suggestSkus('gozney');
  let r = rows('SKU Suggestions');
  assert.equal(r.length, 2, 'variants that have a SKU are not listed');
  assert.deepEqual([r[0].Variant, r[0]['Item Number'], r[0]['Found By']], ['Off Black', 'GAPOBCA1624', 'name — please check']);
  assert.deepEqual([r[1].Variant, r[1]['Item Number']], ['Bone', ''], 'Bone: Striven name has "Gas", so no safe match');
  setCell('SKU Suggestions', 0, 'Set SKU?', true);
  setCell('SKU Suggestions', 1, 'Item Number', 'GAPBNCA1624'); setCell('SKU Suggestions', 1, 'Set SKU?', true);
  ctx.pushSkus();
  r = rows('SKU Suggestions');
  assert.deepEqual(r.map(x => x.Status), ['Set to GAPOBCA1624', 'Set to GAPBNCA1624']);
  assert.deepEqual(shop.variants.map(x => x.sku), ['GAPOBCA1624', 'GAPBNCA1624', 'KEEP']);
  shop.variants[0].sku = 'OTHER'; setCell('SKU Suggestions', 0, 'Status', ''); ctx.pushSkus();
  assert.equal(rows('SKU Suggestions')[0].Status, 'Skipped: already has SKU OTHER');
});

test('Shipping uses the Striven item Id (even with a blank Item Number) and names it in TEST mode', () => {
  order({ totalShippingPriceSet: { shopMoney: { amount: '75' } } });
  ctx.syncOrders();
  assert.match(rows('Orders')[0].Message, /shipping 75.00: no delivery item set for type "Fireplace"/);
  ctx.CONFIG.SHIPPING_ITEM_ID = 12345; setCell('Orders', 0, 'Status', 'NEW');
  ctx.syncOrders();
  assert.match(rows('Orders')[0].Message, /delivery item Id 12345 not found in Striven/);
  ctx.CONFIG.SHIPPING_ITEM_ID = 1; setCell('Orders', 0, 'Status', 'NEW');
  ctx.syncOrders();
  assert.match(rows('Orders')[0].Message, /incl. shipping 75.00 on "Delivery Charge" \(item 1, for Fireplace\)/, 'item missing from the report tab is confirmed live');
  ctx.CONFIG.SHIPPING_ITEM_ID = 900; setCell('Orders', 0, 'Status', 'NEW');
  ctx.syncOrders();
  assert.equal(rows('Orders')[0].Message, 'Would create "Online Order ' + rows('Orders')[0]['Shopify Order'] + '" (Approved, not invoiced, contact 300 (primary contact), bill-to "1 King St, Toronto, M5H 1A1", ship-to "1 King St, Toronto, M5H 1A1") with 3 line(s), pre-tax 2125.00, incl. shipping 75.00 on "Shopify Delivery" (item 900, for Fireplace); type "Fireplace", term "Paid in Full", rep "Spencer Bambek", class "Online", invoice format "Standard", A/R "Accounts Receivable", location "60 - WAREHOUSE (Ajax)", line class "Online"; Is Pre-Inspection needed?? "No", Pickup or Delivery or Install? "Delivery"');
  live(); setCell('Orders', 0, 'Status', 'NEW');
  ctx.syncOrders();
  assert.deepEqual(striven.salesOrders[0].lineItems[2], { item: { id: 900 }, description: 'Shopify Delivery', qty: 1, price: 75, taxable: true, class: { id: 3 } });
});

test('Striven rejection → needs attention; new customer is not created twice on retry', () => {
  live(); order({ email: 'fresh@example.com', shippingAddress: { address1: '5 Elm Rd', zip: 'M4M 4M4' } });
  striven.failSO = true;
  ctx.syncOrders();
  let r = rows('Orders')[0];
  assert.equal(r.Status, 'NEEDS ATTENTION'); assert.match(r.Message, /sales-orders failed \(400\)/); assert.equal(r['Striven Customer'], 8001);
  striven.failSO = false; setCell('Orders', 0, 'Status', 'NEW');
  ctx.syncOrders();
  assert.equal(rows('Orders')[0].Status, 'DONE'); assert.equal(striven.customersCreated.length, 1); assert.equal(striven.contactsCreated.length, 0);
});

test('An interrupted order is never retried automatically', () => {
  live(); order();
  ctx.syncOrders();
  setCell('Orders', 0, 'Status', 'IN PROGRESS');
  ctx.syncOrders();
  assert.equal(rows('Orders')[0].Status, 'NEEDS ATTENTION');
  assert.equal(striven.salesOrders.length, 1);
});

test('Address matching ignores case, punctuation and street abbreviations', () => {
  assert.equal(ctx.address_('12 Maple Street', 'L4C 1A1'), ctx.address_('12 maple st.', 'l4c1a1'));
  assert.notEqual(ctx.address_('12 Maple St', 'L4C 1A1'), ctx.address_('14 Maple St', 'L4C 1A1'));
  assert.equal(ctx.address_('12 Maple St', ''), '');
});

/* ================= Setup ================= */
test('Setup creates the sheets and one set of schedules', () => {
  ctx.setup(); ctx.setup();
  assert.ok(book['Manufacturer Sites'] && book['Orders']);
  assert.deepEqual(triggers.sort(), ['buildVariance', 'checkManufacturerPrices', 'syncOrders']);
  assert.ok(hourly.includes('syncOrders'), 'order sync runs every hour');
});

test('Self-test passes when everything is in place and names what is missing otherwise', () => {
  let r = ctx.selfTest();
  assert.ok(r.every(x => x.startsWith('✅')), r.join('\n'));
  assert.match(r[1], /connected to "Classic Fireplace"/);
  delete props.STRIVEN_CLIENT_SECRET;
  strivenBook['Striven Customer Locations'] = new Sheet('Striven Customer Locations', [['CustomerNumber', 'City'], [1, 'Toronto']]);
  r = ctx.selfTest();
  assert.match(r[0], /❌ Script Properties: missing Striven_CLIENT_ID \+ Striven_CLIENT_SECRET/);
  assert.match(r[5], /❌ .*missing column\(s\): AddressFullAddress, AddressZip. Columns found: CustomerNumber, City/);
  assert.equal(shop.priceUpdates.length + striven.salesOrders.length + striven.customersCreated.length, 0, 'read-only');
});

test('Accepts the property names already in use, and signs in to Striven like ENTERNEWPART', () => {
  props = { SHOPIFY_SHOP_DOMAIN: 'https://cf.myshopify.com/', SHOPIFY_ADMIN_ACCESS_TOKEN: 'shpat_x', Striven_CLIENT_ID: 'cid', Striven_CLIENT_SECRET: 'csec',
    STRIVEN_BASE_URL: 'https://api.striven.com/v1/', STRIVEN_ACCESS_TOKEN: 'old', ItemsReport_API_KEY: 'ignored' };
  const r = ctx.selfTest();
  assert.ok(r.every(x => x.startsWith('✅')), r.join('\n'));
  assert.match(r[2], /using Striven_CLIENT_ID/);
  assert.deepEqual({ ...tokenRequests[0] }, { grant_type: 'client_credentials', client_id: 'cid', client_secret: 'csec', scope: 'api' });
  assert.equal(shopTokensUsed[0], 'shpat_x');
  ctx.CONFIG.ORDER_MODE = 'LIVE'; order(); ctx.syncOrders();
  assert.equal(rows('Orders')[0].Status, 'DONE', 'base URL with /v1 is not doubled');
});

test('Wrong Striven secret is reported clearly; expired Shopify token falls back to client ID/secret', () => {
  props = { SHOPIFY_STORE_DOMAIN: 'cf.myshopify.com', SHOPIFY_ADMIN_ACCESS_TOKEN: 'expired', SHOPIFY_CLIENT_ID: 'sid', SHOPIFY_CLIENT_SECRET: 'ssec', Striven_CLIENT_ID: 'cid', Striven_CLIENT_SECRET: 'wrong' };
  const r = ctx.selfTest();
  assert.match(r[1], /✅ Shopify connection/);
  assert.deepEqual(shopTokensUsed, ['expired', 'client-token']);
  assert.match(r[2], /❌ Striven connection: Striven token request failed \(400\). Check Striven_CLIENT_ID/);
  props.SHOPIFY_CLIENT_ID = ''; props.SHOPIFY_TOKEN_CACHE = '';
  shopTokensUsed = [];
  assert.match(ctx.selfTest()[1], /❌ Shopify connection: Shopify rejected the access token \(401\)/);
});

test('BBQ-only orders use the BBQ example type; types are read once and cached', () => {
  live();
  order({ lineItems: { nodes: [{ sku: 'LOG-1', name: 'Logs', currentQuantity: 2, taxable: true, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '50' } } }] } });
  order({ lineItems: { nodes: [{ sku: 'TFB-7', name: 'Grill', currentQuantity: 1, taxable: true, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '900' } } }] } });
  ctx.syncOrders();
  assert.deepEqual(striven.salesOrders.map(s => s.type.id), [7, 7]);
  assert.equal(striven.soTemplateReads, 1);
});

test('Without a usable example order the order stops before anything is created', () => {
  live(); ctx.CONFIG.DEFAULT_EXAMPLE_SALES_ORDER_ID = 0; order({ email: 'brand-new@example.com', shippingAddress: { address1: '7 New Rd', zip: 'N0N 0N0' },
    lineItems: { nodes: [{ sku: 'DUP2', name: 'x', currentQuantity: 0 }, { sku: 'TR-X', name: 'y', currentQuantity: 0 }] } });
  strivenBook.Striven_Items.data.push(['NOCAT', 777, 'No category', '', 5, '', '', '', '']);
  shop.orders[Object.keys(shop.orders).pop()].lineItems.nodes = [{ sku: 'NOCAT', name: 'z', currentQuantity: 1, taxable: true, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '5' } } }];
  ctx.syncOrders();
  assert.match(rows('Orders')[0].Message, /set CONFIG.DEFAULT_EXAMPLE_SALES_ORDER_ID/);
  assert.equal(striven.salesOrders.length + striven.customersCreated.length, 0, 'no customer created either');
});

test('Sales rep can be set by Striven employee email', () => {
  ctx.CONFIG.SALES_REP_EMAIL = 'owner@example.com'; order();
  ctx.syncOrders();
  assert.match(rows('Orders')[0].Message, /rep "Owner Person"/);
  live(); setCell('Orders', 0, 'Status', 'NEW');
  ctx.syncOrders();
  assert.deepEqual(striven.salesOrders[0].salesRep, { id: 42 });
  assert.equal(striven.employeeReads, 1, 'employee list read once, then cached');
  ctx.CONFIG.SALES_REP_EMAIL = 'nobody@example.com'; order({ name: '#9999' }); ctx.syncOrders();
  assert.match(rows('Orders')[1].Message, /no Striven employee has email nobody@example.com/);
  assert.equal(striven.salesOrders.length, 1, 'nothing created when the rep is unknown');
});

test('A location that already exists (matched on full address) is reused, not duplicated', () => {
  book['Created Customers'] = new Sheet('Created Customers', [['Customer ID', 'Name'], [7100, 'Half Done']]);
  striven.customerRecords[7100] = { id: 7100 };
  striven.locations[7100] = [{ id: 7777, name: 'Auto', isPrimary: true, address: { fullAddress: '12 Birch St, Timmins, ON P4N7W6, CANADA' } }];
  order({ email: 'auto@example.com', billingAddress: null, shippingAddress: { name: 'A B', address1: '12 Birch Street', zip: 'P4N 7W6', city: 'Timmins' } });
  ctx.syncOrders(); setCell('Orders', 0, 'Striven Customer', 7100); setCell('Orders', 0, 'Status', 'NEW'); live(); ctx.syncOrders();
  assert.equal(rows('Orders')[0].Status, 'DONE', rows('Orders')[0].Message);
  assert.equal(striven.locationsCreated.length, 0);
  assert.deepEqual(striven.salesOrders[0].shipToLocation, { id: 7777 });
});

test('Phone type Mobile found by name when no id is configured', () => {
  live(); striven.noPhoneTypes = true;
  striven.contactRecords[700] = { id: 700, phones: [{ phoneType: { id: 4, name: 'Mobile' } }], customerAssociations: [{ customer: { id: 61836 }, isPrimary: true, active: true }] };
  order({ email: 'mob@example.com', phone: '4165550000', shippingAddress: { address1: '3 Pine Rd', zip: 'K2K 2K2' } });
  ctx.syncOrders();
  assert.deepEqual(striven.customerUpdates[0].phones[0].phoneType, { id: 4 });
});

test('Configured phone type id (1 = Mobile) is applied to customer and contact phones', () => {
  live(); ctx.CONFIG.PHONE_TYPE_ID = 1; striven.noPhoneTypes = true;
  order({ email: 'one@example.com', phone: '4165551111', shippingAddress: { address1: '8 Fir Rd', zip: 'K3K 3K3' } });
  ctx.syncOrders();
  assert.equal(striven.customersCreated[0].Phone, '(416) 555-1111');
  assert.deepEqual(striven.customerUpdates[0].phones[0].phoneType, { id: 1 });
  assert.deepEqual(striven.contactUpdates[0].phones[0].phoneType, { id: 1 });
});

test('Email on an unlinked Striven contact: customer created without email, that contact linked as primary', () => {
  live();
  striven.contactRecords[57398] = { id: 57398, firstName: 'Freddy', emails: [{ email: 'dup@example.com' }], customerAssociations: [] };
  order({ email: 'dup@example.com', shippingAddress: { address1: '691 Maclean Drive', zip: 'P4N 7W6' } });
  ctx.syncOrders();
  const r = rows('Orders')[0];
  assert.equal(r.Status, 'DONE', r.Message);
  assert.equal(striven.customersCreated[0].Email, undefined, 'email left off so Striven does not reject a duplicate contact');
  assert.deepEqual(striven.associations, [[57398, 8001]]);
  assert.match(r['Customer Match'], /contact 57398/);
  assert.deepEqual(striven.salesOrders[0].contact, { id: 57398 });
});

test('Email on another customer\'s contact → that existing customer is used; nothing new is created', () => {
  live();
  striven.contactRecords[57398] = { id: 57398, emails: [{ email: 'dup@example.com' }], customerAssociations: [{ customer: { id: 4444, name: 'Freddy Existing' }, isPrimary: true, active: true }] };
  order({ email: 'dup@example.com', shippingAddress: { address1: '691 Maclean Drive', zip: 'P4N 7W6' } });
  ctx.syncOrders();
  const r = rows('Orders')[0];
  assert.equal(r.Status, 'DONE', r.Message);
  assert.equal(r['Customer Match'], 'matched by email (Striven contact)');
  assert.deepEqual(striven.salesOrders[0].customer, { id: 4444 });
  assert.equal(striven.customersCreated.length + striven.contactsCreated.length + striven.associations.length, 0);
});

test('Required custom fields: copied from the example; Pickup/Delivery follows the Shopify shipping method', () => {
  live();
  order({ shippingLines: { nodes: [{ title: 'Local Pickup - Ajax' }] } });
  order({ name: '#2002' });
  ctx.syncOrders();
  const [a, b] = striven.salesOrders.map(so => so.customFields);
  assert.deepEqual(a, [{ id: 775, value: '401' }, { id: 831, value: '410' }], 'pickup order');
  assert.deepEqual(b, [{ id: 775, value: '401' }, { id: 831, value: '411' }], 'shipped order → Delivery');
  assert.equal(striven.listReads, 1, 'choice list read once, then cached');
});

test('A required custom field with no value on the example stops the order before anything is created', () => {
  live(); striven.preInspectionValue = '';
  order({ email: 'cf@example.com', shippingAddress: { address1: '1 Main St', zip: 'A1A 1A1' } });
  ctx.syncOrders();
  assert.match(rows('Orders')[0].Message, /Required custom field "Is Pre-Inspection needed\?\?" \(Id 775\) has no value on example sales order/);
  assert.equal(striven.customersCreated.length + striven.salesOrders.length, 0);
});

test('Existing customer: the contact with the buyer\'s email is used over the primary contact', () => {
  live();
  striven.contactRecords[777] = { id: 777, emails: [{ email: 'ann@example.com' }], customerAssociations: [{ customer: { id: 7001 }, isPrimary: false, active: true }] };
  order();
  ctx.syncOrders();
  assert.deepEqual(striven.salesOrders[0].contact, { id: 777 });
  assert.match(rows('Orders')[0].Message, /contact 777/);
});

test('When Striven drops contact/bill-to/ship-to on create, the order is updated with them and confirmed', () => {
  live(); striven.soIgnoresPartiesOnCreate = true; order();
  ctx.syncOrders();
  const r = rows('Orders')[0];
  assert.equal(striven.salesOrders.length, 1, 'only one order created');
  assert.equal(striven.soUpdates.length, 1);
  const upd = striven.soUpdates[0];
  assert.deepEqual([upd.contact, upd.billToLocation, upd.shipToLocation], [{ id: 300 }, { id: 100 }, { id: 100 }]);
  assert.ok(upd.id && upd.orderNumber, 'update carries id and order number');
  assert.match(r.Message, /Contact and addresses confirmed\.$/);
});

test('Re-apply menu fixes an existing DONE order without creating anything', () => {
  live(); striven.soIgnoresPartiesOnCreate = true; striven.blockSoUpdate = false; order();
  // Simulate an order created before the read-back existed: drop the parties and the "SO id" from the row.
  ctx.syncOrders();
  const soId = Object.keys(striven.soRecords)[0];
  delete striven.soRecords[soId].contact; delete striven.soRecords[soId].billToLocation; delete striven.soRecords[soId].shipToLocation;
  setCell('Orders', 0, 'Message', 'Type "Fireplace", contact 300, bill-to 100, ship-to 100, 2 line(s), pre-tax 2050.00');
  ss.getActiveRange = () => ({ getRow: () => 2 }); ctx.SpreadsheetApp.getUi = () => ({ alert: (m) => { striven.alerted = m; } });
  striven.soUpdates = [];
  ctx.reapplyContactAndAddresses();
  assert.equal(striven.soUpdates.length, 1);
  assert.deepEqual(striven.soRecords[soId].shipToLocation, { id: 100 });
  assert.match(striven.alerted, /Contact and addresses are now on sales order/);
  assert.equal(striven.salesOrders.length, 1);
});

test('A DONE row set back to NEW never creates a second sales order', () => {
  live(); order();
  ctx.syncOrders();
  assert.equal(rows('Orders')[0].Status, 'DONE');
  setCell('Orders', 0, 'Status', 'NEW');
  ctx.syncOrders();
  assert.equal(striven.salesOrders.length, 1);
  assert.equal(rows('Orders')[0].Status, 'DONE');
  assert.match(rows('Orders')[0].Message, /Linked to Striven SO 30001; nothing created/);
});

test('Order already entered in Striven (name has the order number) is linked, never created again', () => {
  live(); const o = order({ name: '#1342' });
  striven.staffOrders = [{ id: 29001, orderNumber: '587400', orderName: 'Shopify Order #1342 - Fiona', customer: { id: 7001 }, status: { id: 22, name: 'Approved' } },
    { id: 29002, orderNumber: '587401', orderName: 'Online Order #13420', customer: { id: 9 }, status: { id: 22, name: 'Approved' } }];
  mails = [];
  ctx.syncOrders();
  const r = rows('Orders')[0];
  assert.equal(striven.salesOrders.length + striven.customersCreated.length, 0);
  assert.deepEqual([r.Status, String(r['Striven SO'])], ['DONE', '587400']);
  assert.match(r.Message, /Already in Striven as SO 587400 "Shopify Order #1342 - Fiona" \(Approved\) — found by order number #1342; not created again/);
  assert.equal(mails.length, 0, 'nothing created, nothing to email');
  assert.ok(striven.soSearches.every(b => b.DateCreatedRange && b.DateCreatedRange.DateFrom < o.createdAt));
});

test('Customer with a recent differently-named sales order: held for a decision; CREATE or a typed SO resolves it', () => {
  live(); order({ name: '#1500' });
  striven.staffOrders = [{ id: 29003, orderNumber: '587410', orderName: 'Fiona BBQ gloves', customer: { id: 7001 }, status: { id: 22, name: 'Approved' } },
    { id: 29004, orderNumber: '587411', orderName: 'Old quote', customer: { id: 7001 }, status: { id: 9, name: 'Canceled' } }];
  ctx.syncOrders();
  assert.equal(striven.salesOrders.length, 0);
  assert.equal(rows('Orders')[0].Status, 'NEEDS ATTENTION');
  assert.match(rows('Orders')[0].Message, /already has sales order\(s\) created since this Shopify order: SO 587410 "Fiona BBQ gloves" \(Approved\)\. If one of them is this order, type its number in "Striven SO"/);
  setCell('Orders', 0, 'Status', 'CREATE');
  ctx.syncOrders();
  assert.equal(striven.salesOrders.length, 1, 'CREATE creates it anyway');
  order({ name: '#1501' });
  ctx.syncOrders();
  assert.equal(rows('Orders')[1].Status, 'NEEDS ATTENTION', 'the bridge\'s own SO for #1500 is ignored, the staff one still counts');
  setCell('Orders', 1, 'Striven SO', '587410'); setCell('Orders', 1, 'Status', 'NEW');
  ctx.syncOrders();
  assert.equal(striven.salesOrders.length, 1);
  assert.equal(rows('Orders')[1].Status, 'DONE');
});

test('Each sync run emails one formatted summary (HTML + text) of the orders it created, plus problems', () => {
  live(); ctx.CONFIG.STRIVEN_WEB_URL = 'https://acme.striven.com';
  order({ shippingAddress: { name: 'Ann', address1: '1 King St', city: 'Toronto', provinceCode: 'ON', zip: 'm5h1a1', countryCodeV2: 'CA' } });
  order({ name: '#3001', lineItems: { nodes: [{ sku: 'NO<PE>', name: 'X', currentQuantity: 1, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '1' } } }] } });
  mails = [];
  ctx.syncOrders();
  assert.equal(mails.length, 1);
  const mail = mails[0];
  assert.equal(mail.to, 'ops@example.com');
  assert.match(mail.subject, /1 Shopify order\(s\) created in Striven, 1 need attention/);
  assert.match(mail.body, /Striven SO 30001 \(https:\/\/acme\.striven\.com\/next\/crm#\/sales-orders\/70001\) — EXISTING customer/);
  assert.match(mail.htmlBody, /href="https:\/\/acme\.striven\.com\/next\/crm#\/sales-orders\/70001"/);
  assert.match(mail.htmlBody, /href="https:\/\/acme\.striven\.com\/next\/crm#\/sales-orders\/70001"[^>]*>Open Sales Order</);
  assert.match(mail.htmlBody, /href="https:\/\/acme\.striven\.com\/next\/crm#\/customers\/7001"[^>]*>Open Customer</);
  assert.match(mail.htmlBody, />EXISTING CUSTOMER</);
  assert.match(mail.htmlBody, /Created in Striven<\/div><div[^>]*>✓ Sales order SO 30001</);
  assert.match(mail.htmlBody, /Existing customer, contact and addresses were used/);
  assert.equal(rows('Orders')[0]['Created in Striven'], 'Sales order SO 30001');
  assert.deepEqual(JSON.parse(rows('Orders')[0]['Details']).customer, 'existing');
  assert.match(mail.body, /Customer: Ann Smith \(Striven 7001, matched by email\) https:\/\/acme\.striven\.com\/next\/crm#\/customers\/7001/);
  assert.equal(ctx.fmtAddress_({ address1: '691 Maclean Drive', address2: '210', city: 'Timmins', provinceCode: 'ON', zip: 'p4n7w6' }), '691 Maclean Drive #210, Timmins, ON P4N 7W6');
  assert.equal(ctx.fmtPhone_('+17059510476'), '(705) 951-0476');
  assert.match(mail.htmlBody, /Ann Smith/);
  assert.match(mail.htmlBody, /1 King St, Toronto, ON M5H 1A1/);
  assert.match(mail.htmlBody, /google\.com\/maps\/search/);
  assert.match(mail.htmlBody, /href="mailto:ann@example\.com" style="color:#222222;text-decoration:none;"/);
  assert.match(mail.htmlBody, /\$2,000\.00/);
  assert.match(mail.htmlBody, />NEEDS ATTENTION</);
  assert.match(mail.htmlBody, /New online order in Striven · 1 order needs attention/);
  assert.match(mail.htmlBody, /border-top:3px solid #b42b2f/, 'Classic Fireplace header');
  assert.equal(mail.name, 'Classic Fireplace & BBQ Store');
  assert.ok(mail.htmlBody.includes('NO&lt;PE&gt;') && !mail.htmlBody.includes('NO<PE>'), 'order data is HTML-escaped');
  ctx.CONFIG.STRIVEN_WEB_URL = '';
  fs.writeFileSync(path.join(require('os').tmpdir(), 'ssb-email-preview.html'), mail.htmlBody);
});

test('Test email for a DONE row is built from Striven\'s sales order and the Shopify order', () => {
  live(); striven.soIgnoresPartiesOnCreate = true; striven.noUpdateKeep = true; order();
  ctx.syncOrders();
  const soId = Object.keys(striven.soRecords)[0];
  Object.assign(striven.soRecords[soId], { customer: { id: 7001, name: 'Ann Smith' }, type: { id: 8, name: 'Fireplace' }, status: { id: 22, name: 'Approved' },
    salesRep: { id: 42, name: 'Owner Person' }, contact: { id: 300, name: 'Ann S' }, billToLocation: { id: 100, name: 'Main' }, shipToLocation: null,
    lineItems: [{ item: { id: 501, name: 'Fireplace' }, description: 'Fireplace', qty: 1, price: 2000 }, { item: { id: 502 }, description: 'Logs', qty: 2, price: 25 }] });
  ss.getActiveRange = () => ({ getRow: () => 2 }); ctx.SpreadsheetApp.getUi = () => ({ alert: (m) => { striven.alerted = m; } });
  mails = []; const created = striven.salesOrders.length;
  ctx.sendTestOrderEmail();
  assert.equal(mails.length, 1);
  assert.match(mails[0].subject, /^\[Shopify-Striven\] TEST: 1 Shopify order/);
  assert.match(mails[0].htmlBody, /Owner Person/);
  assert.match(mails[0].htmlBody, /Striven did not keep shipToLocation/);
  assert.match(mails[0].htmlBody, /\$2,050\.00/);
  assert.match(striven.alerted, /Test email sent/);
  assert.equal(striven.salesOrders.length, created, 'read-only: nothing created');
});

test('New customer: email says NEW CUSTOMER and lists everything created', () => {
  live(); ctx.CONFIG.STRIVEN_WEB_URL = 'https://acme.striven.com';
  order({ email: 'new@example.com', phone: '4165457025', customer: { firstName: 'Neil', lastName: 'New' },
    billingAddress: { name: 'Neil New', address1: '6673 Snow Goose Lane', city: 'Mississauga', provinceCode: 'ON', zip: 'L5N 5H8', countryCodeV2: 'CA' },
    shippingAddress: { name: 'Neil New', address1: '1521 Rawlings Drive', city: 'Pickering', provinceCode: 'ON', zip: 'L1V 5A6', countryCodeV2: 'CA' } });
  mails = [];
  ctx.syncOrders();
  const html = mails[0].htmlBody;
  assert.match(html, />NEW CUSTOMER</);
  const createdText = rows('Orders')[0]['Created in Striven'];
  assert.match(createdText, /^Customer #8001 Neil New \| Contact #\d+ \| Bill-to location #\d+ \| Ship-to location #\d+ \| Sales order SO 30001$/);
  assert.equal((html.match(/>NEW</g) || []).length, 4, 'customer, contact, bill-to and ship-to tagged NEW');
  fs.writeFileSync(path.join(require('os').tmpdir(), 'ssb-email-new.html'), html);
  ctx.CONFIG.STRIVEN_WEB_URL = '';
});

test('New customers get marketing consent 694 = Yes (choice id from the template customer); region left unset', () => {
  live(); ctx.CONFIG.NEW_CUSTOMER_CUSTOM_FIELDS = [{ id: 694, answer: 'Yes' }];
  order({ email: 'consent@example.com', shippingAddress: { address1: '4 Consent Rd', zip: 'C1C 1C1' } });
  order({ email: 'consent2@example.com', shippingAddress: { address1: '5 Consent Rd', zip: 'C2C 2C2' } });
  ctx.syncOrders();
  assert.deepEqual(striven.customersCreated.map(c => c.CustomFields), [[{ Id: 694, Value: '400' }], [{ Id: 694, Value: '400' }]]);
  assert.equal(striven.cfReads, 1, 'definition read once, then cached');
  ctx.CONFIG.NEW_CUSTOMER_CUSTOM_FIELDS = [{ id: 694, answer: 'Maybe' }];
  order({ email: 'consent3@example.com', shippingAddress: { address1: '6 Consent Rd', zip: 'C3C 3C3' } });
  ctx.syncOrders();
  assert.match(rows('Orders')[2].Message, /694 \(Consent for marketing emails\) has no choice "Maybe"/);
  assert.equal(striven.customersCreated.length, 2, 'nothing created when the setting is wrong');
});

test('Delivery item follows the sales order type: Item Number from the tab, or Id; a missing one stops the order', () => {
  ctx.CONFIG.SHIPPING_ITEM_BY_TYPE = { 'Fireplace': 'FIREPLACE DELIVERY', 'BBQ': 'BBQ Delivery' }; ctx.CONFIG.SHIPPING_ITEM_ID = 1;
  order({ totalShippingPriceSet: { shopMoney: { amount: '99' } } });
  order({ totalShippingPriceSet: { shopMoney: { amount: '40' } }, lineItems: { nodes: [{ sku: 'TFB-7', name: 'Grill', currentQuantity: 1, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '900' } } }] } });
  ctx.syncOrders();
  const [fp, bbq] = rows('Orders');
  assert.match(fp.Message, /incl. shipping 99.00 on "FIREPLACE DELIVERY" \(item 950, for Fireplace\)/);
  assert.match(bbq.Message, /shipping 40.00: delivery item "BBQ Delivery" is not in the Striven items tab; use its Item Id instead/);
  ctx.CONFIG.SHIPPING_ITEM_BY_TYPE = { 'Fireplace': 'FIREPLACE DELIVERY', 'BBQ': 1 }; setCell('Orders', 1, 'Status', 'NEW');
  ctx.syncOrders();
  assert.match(rows('Orders')[1].Message, /incl. shipping 40.00 on "Delivery Charge" \(item 1, for BBQ Sale\)/);
});

test('Blank SKU: matched by Striven item name (brand, ®, code ignored) and flagged for checking', () => {
  live(); ctx.CONFIG.STRIVEN_WEB_URL = 'https://acme.striven.com';
  order({ lineItems: { nodes: [{ sku: '', name: 'Napoleon Grill Cover', vendor: 'Napoleon', currentQuantity: 2, taxable: true, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '60' } } }],
    }, totalPriceSet: { shopMoney: { amount: '135.60' } } });
  ctx.CONFIG.ORDER_MODE = 'TEST'; ctx.syncOrders();
  assert.match(rows('Orders')[0].Message, /^Matched by name — please check: "Napoleon Grill Cover" = Striven "Grill Cover® \(GC-1\)" \(#960\)\. Would create/);
  live(); setCell('Orders', 0, 'Status', 'NEW'); mails = [];
  ctx.syncOrders();
  assert.equal(striven.salesOrders[0].lineItems[0].item.id, 960);
  assert.match(mails[0].htmlBody, /Matched by item name \(no SKU\) — please check: “Napoleon Grill Cover” = “Grill Cover® \(GC-1\)” #960/);
  ctx.CONFIG.STRIVEN_WEB_URL = '';
});

test('Tax check: Striven total vs Shopify total in the email', () => {
  live(); ctx.CONFIG.STRIVEN_WEB_URL = 'https://acme.striven.com';
  order(); mails = [];
  ctx.syncOrders();
  assert.match(mails[0].htmlBody, /✓ Striven total \$2,316\.50 matches Shopify \(tax included\)/);
  striven.taxRate = 0; order({ email: 'ann@example.com' }); mails = [];
  ctx.syncOrders();
  assert.match(mails[0].htmlBody, /! Striven total \$2,050\.00 vs Shopify \$2,316\.50 \(-\$266\.50\) — check the tax on the sales order/);
  ctx.CONFIG.STRIVEN_WEB_URL = '';
});

test('Striven items come from the active-items report when its URL is in Script Properties (all pages); the tab otherwise', () => {
  const tabItems = ctx.strivenItems_().length;
  reset();
  props.ItemsReport_API_KEY = 'https://api.striven.com/v2/reports/KEY';
  striven.report = [
    { ItemNumber: 'TRD-30-BESPOKE', Id: 1, ItemName: 'Traditional Bespoke 30', ItemCategory: 'Hearth', Price: 2399, MAPPricing: null, Manufacturer: 'Canned Heat Sales', ManufacturePart: null, ItemsUPC: null },
    { ItemNumber: null, Id: 2, ItemName: 'No number', ItemCategory: 'Hearth', Price: 5, MAPPricing: null, Manufacturer: null, ManufacturePart: null, ItemsUPC: null },
    { ItemNumber: 'FP-100', Id: 501, ItemName: 'Fireplace', ItemCategory: 'Hearth - Gas Fireplaces', Price: 2000, MAPPricing: 2199, Manufacturer: 'Napoleon', ManufacturePart: 'NZ-100', ItemsUPC: '0123' }];
  const items = ctx.strivenItems_();
  assert.equal(items.length, 3, 'all pages read');
  assert.deepEqual([items[1].number, items[1].manufacturer, items[0].map], ['', '', null], 'nulls are blanks, not "null"');
  assert.equal(calls.filter(u => u.includes('/v2/reports/')).length, 2);
  ctx.strivenItems_(); assert.equal(calls.filter(u => u.includes('/v2/reports/')).length, 2, 'read once per run');
  assert.ok(ctx.strivenItemsBySku_()['TRD-30-BESPOKE']);
  reset(); props.ItemsReport_API_KEY = 'https://api.striven.com/v2/reports/KEY'; striven.reportDown = true;
  assert.equal(ctx.strivenItems_().length, tabItems, 'report down: falls back to the tab');
});

console.log('TOTAL ' + passed + ' passed');
