// JavaScript / Node.js — isolated Apps Script regression tests for the Sync Engine (SSX).
// Mocks Sheets, Properties, Shopify GraphQL and Striven REST. No network, no live writes.
const fs = require('fs'), vm = require('vm'), assert = require('assert'), path = require('path');
let passed = 0;
function test(name, fn) { reset(); fn(); passed++; console.log('PASS ' + name); }

/* ---------------- Sheets mock ---------------- */
class Range {
  constructor(sh, r, c, n = 1, m = 1) { Object.assign(this, { sh, r, c, n, m }); }
  getValues() { return Array.from({ length: this.n }, (_, i) => Array.from({ length: this.m }, (_, j) => this.sh.data[this.r - 1 + i]?.[this.c - 1 + j] ?? '')); }
  setValues(rows) { for (let i = 0; i < rows.length; i++) { this.sh.data[this.r - 1 + i] ??= []; for (let j = 0; j < rows[i].length; j++) this.sh.data[this.r - 1 + i][this.c - 1 + j] = rows[i][j]; } return this; }
  clearContent() { for (let i = 0; i < this.n; i++) for (let j = 0; j < this.m; j++) if (this.sh.data[this.r - 1 + i]) this.sh.data[this.r - 1 + i][this.c - 1 + j] = ''; this.sh.trim(); return this; }
}
class Sheet {
  constructor(data = []) { this.data = data; }
  trim() { while (this.data.length && this.data[this.data.length - 1].every(v => v === '' || v === undefined)) this.data.pop(); }
  getRange(...a) { return new Range(this, ...a); }
  getDataRange() { return this.getRange(1, 1, Math.max(this.data.length, 1), Math.max(this.getLastColumn(), 1)); }
  getLastRow() { return this.data.length; }
  getLastColumn() { return Math.max(0, ...this.data.map(r => r.length)); }
  setFrozenRows() {} deleteRows(start, n) { this.data.splice(start - 1, n); }
}
function objects(name) { const d = sheets[name].data; return d.slice(1).map(r => Object.fromEntries(d[0].map((h, i) => [h, r[i]]))); }
function order(name) { return objects('SSX_Orders').find(r => r['Order'] === name); }
function editOrderRow(name, patch) { const d = sheets.SSX_Orders.data; const row = d.find(r => r[1] === name); for (const [k, v] of Object.entries(patch)) row[d[0].indexOf(k)] = v; }

/* ---------------- World state ---------------- */
let sheets, props, shop, striven, calls, mails, triggers;
const NOW = Date.now();
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();

function reset() {
  sheets = {
    Striven_Items: new Sheet([['ItemNumber', 'Item ID', 'Price', 'QtyOnHand'], ['FP-100', 501, 999, 4], ['LOG-1', 502, 50, 10], ['DUP', 601, 1, 0], ['DUP', 602, 1, 0], ['SHIP', 900, 0, 0]]),
    Striven_Customers: new Sheet([['Customer ID', 'Customer Name', 'Email', 'Phone'], [7001, 'Ann Smith', 'ann@example.com', '(416) 555-0100'], [7002, 'Bob Jones', 'bob@example.com', '905-555-0199'], [7003, 'Twin A', 'twin@example.com', ''], [7004, 'Twin B', 'twin@example.com', '']])
  };
  props = {
    SHOPIFY_STORE_DOMAIN: 'classic-test.myshopify.com', SHOPIFY_ADMIN_ACCESS_TOKEN: 'shpat_secretvalue', STRIVEN_ACCESS_TOKEN: 'striven-token',
    PRICE_BRIDGE_SOURCE_STATE: 'COMPLETE', PRICE_BRIDGE_SOURCE_COMPLETED_AT: iso(3600e3),
    SSX_ALERT_EMAILS: 'ops@example.com'
  };
  shop = { orders: {}, tagsAddDenied: false, variants: [], inventoryWrites: [], metafieldWrites: [] };
  striven = { customers: { 7001: { Id: 7001, Name: 'Ann Smith' }, 7002: { Id: 7002, Name: 'Bob Jones' } },
    contacts: { 7001: [{ Id: 81, Email: 'ANN@example.com' }], 7002: [] }, salesOrders: {}, nextId: 30001, createFailures: [], searchTotalOverride: null };
  calls = []; mails = []; triggers = [];
}

function addOrder(o) {
  const base = {
    id: 'gid://shopify/Order/' + (1000 + Object.keys(shop.orders).length), name: '#1001', legacyResourceId: '1',
    createdAt: iso(3600e3), updatedAt: iso(60e3), cancelledAt: null, test: false, email: 'ann@example.com', phone: '', tags: [], note: '',
    displayFinancialStatus: 'PAID', currencyCode: 'CAD', customer: { id: 'gid://shopify/Customer/1', firstName: 'Ann', lastName: 'Smith' },
    shippingAddress: { name: 'Ann Smith', address1: '1 King St', city: 'Toronto', provinceCode: 'ON', zip: 'M5H', countryCodeV2: 'CA', phone: '' },
    currentSubtotalPriceSet: m(1049), currentTotalTaxSet: m(136.37), currentTotalPriceSet: m(1185.37), totalShippingPriceSet: m(0),
    taxLines: [{ title: 'HST', rate: 0.13, priceSet: m(136.37) }], refunds: [],
    lineItems: { nodes: [line('FP-100', 1, 999), line('LOG-1', 1, 50)], pageInfo: { hasNextPage: false } },
    shippingLines: { nodes: [] }
  };
  const full = Object.assign(base, o);
  shop.orders[full.id] = full;
  return full;
}
function m(n) { return { shopMoney: { amount: String(n) } }; }
function line(sku, qty, price, extra = {}) {
  return Object.assign({ id: 'gid://shopify/LineItem/' + sku, name: 'Item ' + sku, sku, quantity: qty, currentQuantity: qty, taxable: true,
    discountedUnitPriceAfterAllDiscountsSet: m(price), variant: { id: 'gid://shopify/ProductVariant/' + sku, sku, metafield: null } }, extra);
}

/* ---------------- HTTP mock ---------------- */
function response(code, body) { return { getResponseCode: () => code, getContentText: () => body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body)) }; }

function fetch(url, opt) {
  if (url.includes('.myshopify.com/admin/api/')) {
    const { query, variables } = JSON.parse(opt.payload);
    calls.push({ api: 'shopify', op: query.match(/(query|mutation) (\w+)/)[2], variables });
    assert.equal(opt.headers['X-Shopify-Access-Token'], 'shpat_secretvalue');
    return response(200, shopify(query, variables));
  }
  if (url.startsWith('https://api.striven.com/')) {
    const p = url.replace('https://api.striven.com', '');
    const body = opt.payload ? JSON.parse(opt.payload) : undefined;
    calls.push({ api: 'striven', method: opt.method.toUpperCase(), path: p, body });
    return strivenRoute(opt.method.toUpperCase(), p, body);
  }
  throw Error('unexpected url ' + url);
}

function shopify(query, v) {
  if (/query SsxOrders\(/.test(query)) {
    const since = v.q.match(/'(.+)'/)[1];
    const nodes = Object.values(shop.orders).filter(o => o.updatedAt >= since).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    const start = v.after ? Number(v.after) : 0;
    const page = nodes.slice(start, start + v.first);
    return { data: { orders: { nodes: page, pageInfo: { hasNextPage: start + v.first < nodes.length, endCursor: String(start + v.first) } } } };
  }
  if (/query SsxOrder\(/.test(query)) return { data: { order: shop.orders[v.id] || null } };
  if (/mutation SsxTagsAdd/.test(query)) {
    if (shop.tagsAddDenied) return { errors: [{ message: 'Access denied for tagsAdd', extensions: { code: 'ACCESS_DENIED' } }] };
    shop.orders[v.id].tags.push(...v.tags);
    return { data: { tagsAdd: { node: { id: v.id }, userErrors: [] } } };
  }
  if (/query SsxVariants/.test(query)) {
    const start = v.after ? Number(v.after) : 0;
    const page = shop.variants.slice(start, start + v.first);
    return { data: { productVariants: { nodes: page, pageInfo: { hasNextPage: start + v.first < shop.variants.length, endCursor: String(start + v.first) } } } };
  }
  if (/mutation SsxMetafields/.test(query)) {
    shop.metafieldWrites.push(...v.metafields);
    return { data: { metafieldsSet: { metafields: v.metafields.map(x => ({ key: x.key, value: x.value, owner: { id: x.ownerId } })), userErrors: [] } } };
  }
  if (/mutation SsxInventory/.test(query)) { shop.inventoryWrites.push(v.input); return { data: { inventorySetQuantities: { inventoryAdjustmentGroup: { id: 'g1' }, userErrors: [] } } }; }
  throw Error('unmocked shopify op');
}

function strivenRoute(method, p, body) {
  let mt;
  if (method === 'GET' && (mt = p.match(/^\/v1\/customers\/(\d+)$/))) return striven.customers[mt[1]] ? response(200, striven.customers[mt[1]]) : response(404, 'not found');
  if (method === 'GET' && (mt = p.match(/^\/v1\/customers\/(\d+)\/contacts$/))) { const d = striven.contacts[mt[1]] || []; return response(200, { TotalCount: d.length, Data: d }); }
  if (method === 'POST' && p === '/v1/sales-orders/search') {
    let rows = Object.values(striven.salesOrders).filter(s => s.Customer.Id === body.CustomerId && (!body.Number || String(s.OrderNumber) === String(body.Number)));
    rows = rows.map(s => ({ Id: s.Id, Number: s.OrderNumber, Customer: { Id: s.Customer.Id } })); // search rows omit OrderName
    return response(200, { TotalCount: striven.searchTotalOverride ?? rows.length, Data: rows });
  }
  if (method === 'GET' && (mt = p.match(/^\/v1\/sales-orders\/(\d+)$/))) return striven.salesOrders[mt[1]] ? response(200, striven.salesOrders[mt[1]]) : response(404, '');
  if (method === 'POST' && p === '/v1/sales-orders') {
    const fail = striven.createFailures.shift();
    if (fail) return response(fail, fail === 400 ? { message: 'Invalid line item' } : 'busy');
    const id = striven.nextId++;
    const total = body.LineItems.reduce((s, l) => s + l.Qty * l.Price, 0);
    striven.salesOrders[id] = { Id: id, OrderNumber: String(id), OrderName: body.OrderName, Customer: body.Customer, LineItems: body.LineItems, OrderTotal: Math.round(total * 1.13 * 100) / 100 };
    return response(200, { Id: id, OrderNumber: String(id) });
  }
  throw Error('unmocked striven ' + method + ' ' + p);
}

/* ---------------- Apps Script runtime ---------------- */
const ss = { getSheetByName: n => sheets[n] || null, insertSheet: n => (sheets[n] = new Sheet()), toast() {}, getUrl: () => 'https://sheet' };
const propertyApi = { getProperty: k => props[k] ?? null, setProperty(k, v) { props[k] = String(v); }, deleteProperty(k) { delete props[k]; } };
const ctx = {
  console, Logger: { log() {} }, Date, Math, Number, JSON, Object, Array, String, RegExp, Error, isNaN,
  PropertiesService: { getScriptProperties: () => propertyApi },
  SpreadsheetApp: { getActiveSpreadsheet: () => ss, getActive: () => ss },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
  Utilities: { sleep() {}, base64Encode: s => Buffer.from(s).toString('base64') },
  UrlFetchApp: { fetch: (u, o) => fetch(u, o) },
  MailApp: { sendEmail: (to, subject, body) => mails.push({ to, subject, body }) },
  ScriptApp: {
    getProjectTriggers: () => triggers.map(h => ({ getHandlerFunction: () => h })),
    deleteTrigger: t => { triggers = triggers.filter(h => h !== t.getHandlerFunction()); },
    newTrigger: h => { const b = { timeBased: () => b, everyMinutes: () => b, everyHours: () => b, everyDays: () => b, atHour: () => b, create: () => triggers.push(h) }; return b; }
  }
};
vm.createContext(ctx);
for (const f of fs.readdirSync(path.join(__dirname, '../sync_engine')).sort()) vm.runInContext(fs.readFileSync(path.join(__dirname, '../sync_engine', f), 'utf8'), ctx, { filename: f });

const creates = () => calls.filter(c => c.api === 'striven' && c.method === 'POST' && c.path === '/v1/sales-orders');
function auto(extra = {}) { Object.assign(props, { SSX_ORDER_MODE: 'AUTO', SSX_STRIVEN_SO_PAYLOAD_VERIFIED: 'true', SSX_CUTOVER_AT: iso(48 * 3600e3) }, extra); }
const run = () => ctx.ssxRunOrderCycle();

/* ---------------- Tests: safety gates ---------------- */
test('Shadow is the default: validates, never writes to Striven', () => {
  addOrder({});
  const s = run();
  assert.equal(order('#1001').State, 'READY');
  assert.match(order('#1001').Reason, /^Shadow mode: would create SO with 2 line/);
  assert.equal(creates().length, 0);
  assert.equal(s.ingested, 1);
});

test('OFF mode reads nothing', () => {
  props.SSX_ORDER_MODE = 'OFF'; addOrder({});
  assert.deepEqual(run().skipped, 'OFF');
  assert.equal(calls.length, 0);
});

test('AUTO without verified SO payload stays READY', () => {
  auto({ SSX_STRIVEN_SO_PAYLOAD_VERIFIED: 'false' }); addOrder({});
  run();
  assert.equal(order('#1001').State, 'READY');
  assert.match(order('#1001').Reason, /payload not verified/);
  assert.equal(creates().length, 0);
});

test('AUTO without cutover date never writes', () => {
  auto({ SSX_CUTOVER_AT: '' }); addOrder({});
  run();
  assert.equal(creates().length, 0);
  assert.match(order('#1001').Reason, /SSX_CUTOVER_AT not set/);
});

test('Orders created before cutover belong to the legacy bridge', () => {
  auto({ SSX_CUTOVER_AT: iso(60e3) }); addOrder({ createdAt: iso(3600e3) });
  run();
  assert.equal(order('#1001').State, 'SKIPPED');
  assert.match(order('#1001').Reason, /legacy bridge/);
  assert.equal(creates().length, 0);
});

/* ---------------- Tests: happy path + idempotency ---------------- */
test('AUTO creates, verifies, and tags exactly one Striven SO', () => {
  auto(); addOrder({});
  run();
  const r = order('#1001');
  assert.equal(r.State, 'DONE');
  assert.equal(r['Striven SO ID'], 30001);
  assert.equal(r['Striven Customer ID'], 7001);
  assert.equal(r['Striven Contact ID'], 81);
  assert.equal(creates().length, 1);
  const body = creates()[0].body;
  assert.match(body.OrderName, /^Shopify #1001 - Ann Smith/);
  assert.equal(body.CustomerPONumber, '#1001');
  assert.deepEqual(body.Customer, { Id: 7001 });
  assert.deepEqual(body.Contact, { Id: 81 });
  assert.deepEqual(body.LineItems.map(l => [l.Item.Id, l.Qty, l.Price]), [[501, 1, 999], [502, 1, 50]]);
  assert.match(body.Notes, /HST 13.00% 136.37/);
  assert.deepEqual(shop.orders['gid://shopify/Order/1000'].tags, ['striven-so-30001']);
});

test('Rerun after DONE does not create again', () => {
  auto(); addOrder({});
  run(); run();
  assert.equal(creates().length, 1);
});

test('APPROVAL mode waits for the Approve tick, then pushes', () => {
  auto({ SSX_ORDER_MODE: 'APPROVAL' }); addOrder({});
  run();
  assert.equal(order('#1001').State, 'READY');
  assert.match(order('#1001').Reason, /Awaiting approval/);
  editOrderRow('#1001', { Approve: true });
  run();
  assert.equal(order('#1001').State, 'DONE');
  assert.equal(creates().length, 1);
});

test('Crash after create is recovered by adopting the existing SO', () => {
  // A previous run created SO 555 and died before recording it: the row is
  // stuck in PUSHING with an expired lease.
  auto(); addOrder({});
  props.SSX_ORDER_MODE = 'SHADOW'; run(); props.SSX_ORDER_MODE = 'AUTO';
  editOrderRow('#1001', { State: 'PUSHING', Attempts: 1, 'Last Run At': iso(30 * 60e3) });
  striven.salesOrders[555] = { Id: 555, OrderNumber: '555', OrderName: 'Shopify #1001 - Ann Smith', Customer: { Id: 7001 }, OrderTotal: 1185.37 };
  run();
  assert.equal(creates().length, 0);
  assert.equal(order('#1001')['Striven SO ID'], 555);
  assert.equal(order('#1001').State, 'DONE');
});

test('Marker does not confuse #100 with #1001', () => {
  auto(); addOrder({ name: '#100' });
  striven.salesOrders[556] = { Id: 556, OrderNumber: '556', OrderName: 'Shopify #1001 - Ann', Customer: { Id: 7001 } };
  run();
  assert.equal(creates().length, 1);
});

test('Shopify striven-so tag resolves the existing SO', () => {
  auto(); addOrder({ tags: ['striven-so-777'] });
  striven.salesOrders[777] = { Id: 777, OrderNumber: '777', OrderName: 'Shopify #1001 - Ann', Customer: { Id: 7001 } };
  run();
  assert.equal(creates().length, 0);
  assert.equal(order('#1001')['Striven SO ID'], 777);
});

test('Incomplete Striven search blocks the create', () => {
  auto(); addOrder({});
  striven.searchTotalOverride = 3;
  run();
  assert.equal(creates().length, 0);
  assert.equal(order('#1001').State, 'NEEDS_REVIEW');
  assert.match(order('#1001').Reason, /incomplete/);
});

/* ---------------- Tests: failure classes ---------------- */
test('Transport failure on create retries with backoff, then succeeds once', () => {
  auto(); addOrder({});
  striven.createFailures = [503, 503, 503, 503];
  run();
  const r = order('#1001');
  assert.equal(r.State, 'RETRY');
  assert.equal(r.Attempts, 1);
  assert.ok(Date.parse(r['Next Attempt At']) > Date.now());
  editOrderRow('#1001', { 'Next Attempt At': iso(1000) });
  run();
  assert.equal(order('#1001').State, 'DONE');
  assert.equal(Object.keys(striven.salesOrders).length, 1);
});

test('Striven rejection fails the order and alerts', () => {
  auto(); addOrder({});
  striven.createFailures = [400];
  run();
  assert.equal(order('#1001').State, 'FAILED');
  assert.match(order('#1001').Reason, /Striven rejected create/);
  assert.equal(mails.length, 1);
  assert.match(mails[0].body, /#1001/);
});

test('Missing write_orders scope still completes with a note', () => {
  auto(); addOrder({}); shop.tagsAddDenied = true;
  run();
  assert.equal(order('#1001').State, 'DONE');
  assert.match(order('#1001').Reason, /needs write_orders scope/);
});

test('Cancellation after push is flagged, not silently ignored', () => {
  auto(); const o = addOrder({});
  run();
  o.cancelledAt = iso(1000); o.updatedAt = new Date().toISOString();
  run();
  assert.equal(order('#1001').State, 'CHANGED_AFTER_PUSH');
  assert.match(order('#1001').Reason, /Cancelled in Shopify after Striven SO 30001/);
  assert.ok(mails.some(x => /Cancelled/.test(x.body)));
  assert.equal(creates().length, 1);
});

test('Refund recorded before push does not raise a false alarm later', () => {
  auto(); const o = addOrder({ refunds: [{ id: 'r1' }] });
  run();
  assert.equal(order('#1001').State, 'DONE');
  o.updatedAt = new Date().toISOString(); // e.g. our own tag write bumps updatedAt
  run();
  assert.equal(order('#1001').State, 'DONE');
  assert.equal(mails.length, 0);
});

/* ---------------- Tests: validation ---------------- */
test('Unknown and ambiguous SKUs go to review', () => {
  auto(); addOrder({ lineItems: { nodes: [line('NOPE', 1, 999), line('DUP', 1, 50)], pageInfo: { hasNextPage: false } } });
  run();
  const r = order('#1001');
  assert.equal(r.State, 'NEEDS_REVIEW');
  assert.match(r.Reason, /NOPE: SKU not found/);
  assert.match(r.Reason, /DUP: SKU matches 2 Striven items/);
  assert.equal(creates().length, 0);
});

test('SSX_Item_Map MANUAL mapping resolves a SKU-less line', () => {
  auto();
  sheets.SSX_Item_Map = new Sheet([['Shopify Variant ID', 'Striven Item ID', 'Match Status'], ['gid://shopify/ProductVariant/CUSTOM', 502, 'MANUAL']]);
  addOrder({ lineItems: { nodes: [line('FP-100', 1, 999), line('', 1, 50, { variant: { id: 'gid://shopify/ProductVariant/CUSTOM', sku: '', metafield: null } })], pageInfo: { hasNextPage: false } } });
  run();
  assert.equal(order('#1001').State, 'DONE');
});

test('Metafield vs SKU conflict is refused', () => {
  auto();
  addOrder({ lineItems: { nodes: [line('FP-100', 1, 999, { variant: { id: 'v', sku: 'FP-100', metafield: { value: '999' } } }), line('LOG-1', 1, 50)], pageInfo: { hasNextPage: false } } });
  run();
  assert.match(order('#1001').Reason, /Conflicting Striven item IDs METAFIELD=999, SKU=501/);
});

test('Unknown customer goes to review; override pushes', () => {
  auto(); addOrder({ email: 'new@example.com' });
  run();
  assert.equal(order('#1001').State, 'NEEDS_REVIEW');
  assert.match(order('#1001').Reason, /No Striven customer/);
  editOrderRow('#1001', { 'Override Customer ID': 7002 });
  run();
  assert.equal(order('#1001').State, 'DONE');
  assert.deepEqual(creates()[0].body.Customer, { Id: 7002 });
});

test('Two Striven customers with one email are not guessed', () => {
  auto(); addOrder({ email: 'twin@example.com' });
  run();
  assert.match(order('#1001').Reason, /matches 2 Striven customers/);
});

test('Phone-only customer match needs approval even in AUTO', () => {
  auto(); addOrder({ email: 'other@example.com', phone: '+1 905 555 0199' });
  run();
  assert.equal(order('#1001').State, 'READY');
  assert.match(order('#1001').Reason, /phone only/);
  editOrderRow('#1001', { Approve: 'yes' });
  run();
  assert.equal(order('#1001').State, 'DONE');
});

test('Unpaid orders wait', () => {
  auto(); addOrder({ displayFinancialStatus: 'PENDING' });
  run();
  assert.equal(order('#1001').State, 'WAITING');
});

test('Test orders and skip-tagged orders are skipped', () => {
  auto(); addOrder({ test: true }); addOrder({ name: '#1002', tags: ['no-striven'] });
  run();
  assert.equal(order('#1001').State, 'SKIPPED');
  assert.match(order('#1002').Reason, /no-striven/);
});

test('Shipping needs a configured Striven item, then becomes a line', () => {
  auto(); addOrder({ shippingLines: { nodes: [{ title: 'Freight', discountedPriceSet: m(75) }] } });
  run();
  assert.match(order('#1001').Reason, /SSX_SHIPPING_ITEM_ID is not set/);
  props.SSX_SHIPPING_ITEM_ID = '900';
  editOrderRow('#1001', { 'Last Run At': iso(7 * 3600e3) });
  run();
  assert.equal(order('#1001').State, 'DONE');
  assert.deepEqual(creates()[0].body.LineItems[2], { Item: { Id: 900 }, Description: 'Shipping: Freight', Qty: 1, Price: 75, IsTaxable: true });
});

test('Line totals that disagree with Shopify go to review', () => {
  auto(); addOrder({ currentSubtotalPriceSet: m(1100) });
  run();
  assert.match(order('#1001').Reason, /differs from Shopify subtotal/);
});

test('Stale Striven_Items snapshot blocks orders', () => {
  auto({ PRICE_BRIDGE_SOURCE_COMPLETED_AT: iso(48 * 3600e3) }); addOrder({});
  run();
  assert.match(order('#1001').Reason, /older than 24h/);
});

test('Removed lines (currentQuantity 0) are not sent', () => {
  auto(); addOrder({ lineItems: { nodes: [line('FP-100', 1, 999), line('LOG-1', 0, 50)], pageInfo: { hasNextPage: false } }, currentSubtotalPriceSet: m(999) });
  run();
  assert.equal(creates()[0].body.LineItems.length, 1);
});

test('Cursor advances and pages through many orders', () => {
  for (let i = 0; i < 12; i++) addOrder({ name: '#2' + i, updatedAt: iso(100e3 - i * 1000) });
  const s = run();
  assert.equal(s.ingested, 12);
  assert.ok(props.SSX_ORDER_CURSOR >= iso(100e3 - 11 * 1000));
});

/* ---------------- Tests: catalog + inventory ---------------- */
function variant(id, sku, meta, qty) {
  return { id: 'gid://shopify/ProductVariant/' + id, sku, product: { title: 'P' + id, status: 'ACTIVE' }, metafield: meta ? { value: meta } : null,
    inventoryItem: { id: 'gid://shopify/InventoryItem/' + id, tracked: true, inventoryLevel: { quantities: [{ name: 'available', quantity: qty }] } } };
}

test('Item reconciliation classifies every variant and keeps MANUAL rows', () => {
  shop.variants = [variant(1, 'FP-100'), variant(2, 'DUP'), variant(3, 'X-1'), variant(4, ''), variant(5, 'LOG-1', '999'), variant(6, 'ZZ')];
  sheets.SSX_Item_Map = new Sheet([['Shopify Variant ID', 'SKU', 'Product Title', 'Product Status', 'Striven Item ID', 'Striven Item Number', 'Match Source', 'Match Status'], ['gid://shopify/ProductVariant/6', 'ZZ', '', '', 900, '', '', 'MANUAL']]);
  const res = ctx.ssxRunItemReconciliation();
  assert.deepEqual({ ...res }, { MATCHED: 1, AMBIGUOUS: 1, UNMATCHED: 1, NO_SKU: 1, CONFLICT: 1, MANUAL: 1, variants: 6 });
  assert.equal(shop.metafieldWrites.length, 0);
});

test('Metafield writeback is opt-in and read back', () => {
  props.SSX_ITEM_MAP_WRITE = 'true';
  shop.variants = [variant(1, 'FP-100'), variant(2, 'LOG-1', '502')];
  const res = ctx.ssxRunItemReconciliation();
  assert.equal(res.metafieldsWritten, 1);
  assert.deepEqual(shop.metafieldWrites.map(x => [x.ownerId, x.value, x.type]), [['gid://shopify/ProductVariant/1', '501', 'number_integer']]);
});

test('Inventory PLAN records differences without writing', () => {
  props.SSX_INVENTORY_MODE = 'PLAN'; props.SSX_SHOPIFY_LOCATION_ID = 'gid://shopify/Location/1';
  shop.variants = [variant(1, 'FP-100', '', 1), variant(2, 'LOG-1', '', 10)];
  ctx.ssxRunItemReconciliation();
  const res = ctx.ssxRunInventoryCycle();
  assert.deepEqual({ ...res }, { differences: 1, applied: 0, mode: 'PLAN' });
  assert.equal(objects('SSX_Inventory_Plan')[0].Delta, 3);
  assert.equal(shop.inventoryWrites.length, 0);
});

test('Inventory APPLY uses compare-and-set', () => {
  props.SSX_INVENTORY_MODE = 'APPLY'; props.SSX_SHOPIFY_LOCATION_ID = 'gid://shopify/Location/1';
  shop.variants = [variant(1, 'FP-100', '', 1)];
  ctx.ssxRunItemReconciliation();
  ctx.ssxRunInventoryCycle();
  assert.deepEqual(shop.inventoryWrites[0].quantities[0], { inventoryItemId: 'gid://shopify/InventoryItem/1', locationId: 'gid://shopify/Location/1', quantity: 4, changeFromQuantity: 1 });
  assert.equal(objects('SSX_Inventory_Plan')[0].Result, 'APPLIED');
});

/* ---------------- Tests: ops ---------------- */
test('Health check flags blocked writes, failures and stale heartbeat', () => {
  auto({ SSX_STRIVEN_SO_PAYLOAD_VERIFIED: 'false' }); triggers = ['ssxRunOrderCycle'];
  const r = ctx.ssxRunHealthCheck();
  assert.ok(r.problems.some(p => /writes are blocked/.test(p)));
  assert.ok(r.problems.some(p => /has not completed/.test(p)));
});

test('Identical alerts are suppressed for 6 hours', () => {
  assert.equal(ctx.ssxAlert_('X', ['same']), true);
  assert.equal(ctx.ssxAlert_('X', ['same']), false);
  assert.equal(mails.length, 1);
});

test('Triggers install idempotently and leave legacy triggers alone', () => {
  triggers = ['runOrderBridge_ImportAndCheck'];
  ctx.ssxInstallTriggers(); ctx.ssxInstallTriggers();
  assert.deepEqual(triggers.sort(), ['runOrderBridge_ImportAndCheck', 'ssxRunHealthCheck', 'ssxRunInventoryCycle', 'ssxRunItemReconciliation', 'ssxRunOrderCycle']);
});

test('Logs redact tokens', () => {
  assert.equal(ctx.ssxRedact_('Authorization: Bearer abc.def access_token":"xyz" shpat_123abc'), 'Authorization: Bearer [redacted] access_token":"[redacted]" shpat_[redacted]');
});

test('SO field names can be overridden after verification', () => {
  auto({ SSX_STRIVEN_SO_FIELDS_JSON: JSON.stringify({ lineQuantity: 'Quantity', poNumber: 'PONumber' }) });
  striven.salesOrders = {};
  addOrder({});
  run();
  const body = calls.find(c => c.path === '/v1/sales-orders' && c.method === 'POST').body;
  assert.equal(body.PONumber, '#1001');
  assert.equal(body.LineItems[0].Quantity, 1);
});

console.log('TOTAL ' + passed + ' passed');
