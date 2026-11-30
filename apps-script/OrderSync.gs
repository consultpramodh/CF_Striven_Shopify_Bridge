/**
 * OrderSync.gs — Feature 2: Shopify order → Striven customer (existing or new) → Striven sales order.
 *
 * syncOrders() runs every 15 minutes:
 *   1. Adds newly paid Shopify orders to the "Orders" sheet as NEW.
 *   2. For each NEW order: finds the Striven customer by email, then phone, then address
 *      (street + postal code). One match = existing customer. No match = new customer.
 *      More than one match = NEEDS ATTENTION (type the right ID in "Striven Customer", set Status to NEW).
 *   3. Maps each line to a Striven item by SKU and creates the sales order.
 *
 * CONFIG.ORDER_MODE = 'TEST' writes nothing: the sheet shows what WOULD be created.
 * To retry an order, fix the problem and set its Status back to NEW.
 */

const ORDER_HEADERS = ['Shopify Order', 'Created', 'Customer', 'Email', 'Total', 'Status', 'Striven Customer',
  'Customer Match', 'Striven SO', 'Message', 'Updated', 'Order ID'];


function syncOrders() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return;
  try {
    importNewOrders_();
    const t = readSheet_(SHEETS.ORDERS);
    // An order left IN PROGRESS means a run stopped mid-create: never retry it blindly.
    t.rows.filter(function (r) { return r['Status'] === 'IN PROGRESS'; }).forEach(function (r) {
      updateRow_(t, r, { 'Status': 'NEEDS ATTENTION', 'Message': 'Run was interrupted. Check Striven for this order before setting Status to NEW.', 'Updated': new Date() });
    });
    const todo = t.rows.filter(function (r) { return r['Status'] === 'NEW'; }).slice(0, CONFIG.ORDERS_PER_RUN);
    if (!todo.length) return;
    const data = loadStrivenLookups_();
    const problems = [];
    todo.forEach(function (r) {
      try { processOrder_(t, r, data); }
      catch (e) { updateRow_(t, r, { 'Status': 'NEEDS ATTENTION', 'Message': e.message.slice(0, 500), 'Updated': new Date() }); }
      if (r['Status'] === 'NEEDS ATTENTION') problems.push(r['Shopify Order'] + ': ' + r['Message']);
    });
    if (problems.length) notify_(problems.length + ' Shopify order(s) need attention', problems);
  } finally {
    lock.releaseLock();
  }
}

/** Adds paid orders updated since the last run. Uses updated_at so orders paid later are caught. */
function importNewOrders_() {
  const p = PropertiesService.getScriptProperties();
  const start = CONFIG.ORDER_START_DATE ? new Date(CONFIG.ORDER_START_DATE).toISOString() : new Date(Date.now() - 3 * 86400000).toISOString();
  const since = p.getProperty('ORDER_CURSOR') || start;
  const t = readSheet_(SHEETS.ORDERS).sheet ? readSheet_(SHEETS.ORDERS) : { rows: [] };
  const known = {};
  t.rows.forEach(function (r) { known[r['Order ID']] = true; });
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEETS.ORDERS) || writeSheet_(SHEETS.ORDERS, ORDER_HEADERS, []);
  let after = null, newest = since;
  do {
    const conn = shopify_('query($q: String!, $after: String) { orders(first: 50, after: $after, sortKey: UPDATED_AT, query: $q) { nodes { id name createdAt updatedAt test cancelledAt displayFinancialStatus email customer { firstName lastName } totalPriceSet { shopMoney { amount } } } pageInfo { hasNextPage endCursor } } }',
      { q: "updated_at:>='" + since + "'", after: after }).orders;
    conn.nodes.forEach(function (o) {
      if (o.updatedAt > newest) newest = o.updatedAt;
      const paid = o.displayFinancialStatus === 'PAID' || o.displayFinancialStatus === 'PARTIALLY_PAID';
      if (known[o.id] || !paid || o.test || o.cancelledAt || o.createdAt < start) return;
      known[o.id] = true;
      sh.appendRow(ORDER_HEADERS.map(function (h) {
        return { 'Shopify Order': o.name, 'Created': o.createdAt, 'Customer': [o.customer && o.customer.firstName, o.customer && o.customer.lastName].filter(Boolean).join(' '),
          'Email': o.email || '', 'Total': money_(o.totalPriceSet.shopMoney.amount), 'Status': 'NEW', 'Updated': new Date(), 'Order ID': o.id }[h] || '';
      }));
    });
    after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (after);
  p.setProperty('ORDER_CURSOR', newest);
}

function processOrder_(t, r, data) {
  const o = shopify_('query($id: ID!) { order(id: $id) { id name createdAt email phone note cancelledAt ' +
    'customer { firstName lastName phone } billingAddress { name company address1 address2 city provinceCode zip countryCodeV2 phone } ' +
    'shippingAddress { name company address1 address2 city provinceCode zip countryCodeV2 phone } ' +
    'totalShippingPriceSet { shopMoney { amount } } currentTotalTaxSet { shopMoney { amount } } ' +
    'lineItems(first: 100) { nodes { sku name currentQuantity taxable discountedUnitPriceAfterAllDiscountsSet { shopMoney { amount } } } } } }', { id: r['Order ID'] }).order;
  if (!o || o.cancelledAt) return updateRow_(t, r, { 'Status': 'SKIPPED', 'Message': 'Cancelled in Shopify.', 'Updated': new Date() });

  // Lines → Striven items by SKU.
  const lines = [], missing = [];
  o.lineItems.nodes.forEach(function (l) {
    if (!l.currentQuantity) return;
    const ids = data.itemsBySku[sku_(l.sku)] || [];
    if (ids.length !== 1) { missing.push((l.sku || l.name) + (ids.length ? ' (matches ' + ids.length + ' Striven items)' : ' (not in Striven)')); return; }
    const it = data.itemsById[ids[0]] || {};
    lines.push({ itemId: ids[0], category: it.category || '', description: String(it.name || l.name).trim(), qty: l.currentQuantity, price: money_(l.discountedUnitPriceAfterAllDiscountsSet.shopMoney.amount), taxable: l.taxable });
  });
  const shipping = money_(o.totalShippingPriceSet.shopMoney.amount);
  let shippingNote = '';
  if (shipping > 0) {
    const shipItem = shippingItem_(data);
    if (!CONFIG.SHIPPING_ITEM_ID) missing.push('shipping ' + shipping.toFixed(2) + ' (set CONFIG.SHIPPING_ITEM_ID)');
    else if (!shipItem) missing.push('shipping item Id ' + CONFIG.SHIPPING_ITEM_ID + ' not found in Striven');
    else {
      lines.push({ itemId: CONFIG.SHIPPING_ITEM_ID, description: String(shipItem.name || 'Shipping').trim(), qty: 1, price: shipping, isShipping: true });
      shippingNote = ', incl. shipping ' + shipping.toFixed(2) + ' on item ' + CONFIG.SHIPPING_ITEM_ID + ' "' + shipItem.name.trim() + '"';
    }
  }
  if (missing.length) return updateRow_(t, r, { 'Status': 'NEEDS ATTENTION', 'Message': 'Unmatched: ' + missing.join(', '), 'Updated': new Date() });

  // Customer: a typed-in Striven Customer ID wins; otherwise match.
  const typed = String(r['Striven Customer'] || '').trim();
  const match = /^\d+$/.test(typed) ? { id: Number(typed), how: 'entered manually' } : matchCustomer_(o, data);
  if (match.ambiguous) return updateRow_(t, r, { 'Status': 'NEEDS ATTENTION', 'Customer Match': match.ambiguous, 'Message': match.ambiguous + '. Type the correct Striven Customer ID in "Striven Customer" and set Status to NEW.', 'Updated': new Date() });
  const subtotal = lines.reduce(function (s, l) { return s + l.qty * l.price; }, 0);

  if (CONFIG.ORDER_MODE !== 'LIVE') {
    return updateRow_(t, r, {
      'Status': 'TESTED', 'Striven Customer': match.id || '',
      'Customer Match': match.id ? 'Existing customer ' + match.id + ' (' + match.how + ')' : 'Would create new customer: ' + customerName_(o),
      'Message': 'Would create "Online Order ' + o.name + '" with ' + lines.length + ' line(s), pre-tax ' + subtotal.toFixed(2) + shippingNote + '; ' + describeExample_(exampleOrder_(exampleSalesOrderFor_(lines, data))), 'Updated': new Date()
    });
  }

  const ex = exampleOrder_(exampleSalesOrderFor_(lines, data)); newCustomerStatusId_(); // fail on missing settings before anything is created
  updateRow_(t, r, { 'Status': 'IN PROGRESS', 'Updated': new Date() });
  let customerId = match.id, how = match.how;
  if (!customerId) {
    customerId = createCustomer_(o, data);
    how = 'new customer created';
  }
  updateRow_(t, r, { 'Striven Customer': customerId, 'Customer Match': how });
  const so = striven_('post', '/v1/sales-orders', salesOrderPayload_(o, customerId, lines, ex));
  const soNumber = so && (so.orderNumber || so.OrderNumber || so.id || so.Id);
  if (!soNumber) throw new Error('Striven did not return a sales order number. Check Striven before retrying.');
  updateRow_(t, r, { 'Status': 'DONE', 'Striven SO': soNumber, 'Message': 'Type "' + ex.type.name + '", ' + lines.length + ' line(s), pre-tax ' + subtotal.toFixed(2), 'Updated': new Date() });
  if (CONFIG.TAG_SHOPIFY_ORDERS) {
    try { shopify_('mutation($id: ID!, $t: [String!]!) { tagsAdd(id: $id, tags: $t) { userErrors { message } } }', { id: o.id, t: ['striven-so-' + soNumber] }); }
    catch (e) { log_('Could not tag ' + o.name + ' (needs write_orders scope): ' + e.message); }
  }
}


/**
 * The shipping item. Service items are often left out of the Striven items report,
 * so when it is not in the tab, ask Striven for it directly (read-only, once per run).
 */
function shippingItem_(data) {
  const id = CONFIG.SHIPPING_ITEM_ID;
  if (!id) return null;
  if (data.itemsById[id]) return data.itemsById[id];
  if (data.shippingLookupDone) return null;
  data.shippingLookupDone = true;
  try {
    const it = striven_('get', '/v1/items/' + id);
    const liveId = Number(it && (it.id || it.Id));
    if (liveId === id) data.itemsById[id] = { id: id, name: String(it.name || it.Name || it.itemName || 'Item ' + id) };
  } catch (e) { log_('Shipping item ' + id + ' lookup: ' + e.message); }
  return data.itemsById[id] || null;
}


/* ---------------- Customer matching ---------------- */

const NEW_CUSTOMER_HEADERS = ['Customer ID', 'Name', 'Email', 'Phone', 'Address 1', 'Postal Code', 'Created', 'Shopify Order'];

/**
 * Builds lookups from the Striven data tabs, plus customers this project created since
 * (kept in "Created Customers" until the Striven data catches up).
 */
function loadStrivenLookups_() {
  const data = { itemsBySku: {}, itemsById: {}, byEmail: {}, byPhone: {}, byAddress: {} };
  const add = function (map, key, id) { if (!key || !id) return; map[key] = map[key] || []; if (map[key].indexOf(id) === -1) map[key].push(id); };
  const all = strivenItems_();
  all.forEach(function (it) { if (it.id) data.itemsById[it.id] = it; });
  const items = strivenItemsBySku_(all);
  Object.keys(items).forEach(function (k) { items[k].forEach(function (it) { add(data.itemsBySku, k, it.id); }); });

  // Customers: CustomerId, Number, PrimaryPhone, AddressFullAddress, PrimaryContactPrimaryEmail.
  const idByNumber = {};
  readStriven_(CONFIG.STRIVEN_CUSTOMERS_TAB).concat(readSheet_(SHEETS.NEW_CUSTOMERS).rows).forEach(function (r) {
    const id = Number(pick_(r, ['CustomerId', 'Customer ID', 'CustomerID', 'Id']));
    if (!id) return;
    const number = String(pick_(r, ['Number', 'CustomerNumber'])).trim();
    if (number) idByNumber[number] = id;
    String(pick_(r, ['PrimaryContactPrimaryEmail', 'Email', 'Customer Email', 'Primary Email'])).split(/[;,\s]+/).forEach(function (e) { add(data.byEmail, email_(e), id); });
    add(data.byPhone, phone_(pick_(r, ['PrimaryPhone', 'Phone', 'Primary Phone'])), id);
    add(data.byAddress, fullAddress_(pick_(r, ['AddressFullAddress', 'Address 1']), pick_(r, ['AddressZip', 'Postal Code'])), id);
  });

  // Locations are linked by customer NUMBER: CustomerNumber, PrimaryPhone, AddressFullAddress, AddressZip.
  readStriven_(CONFIG.STRIVEN_LOCATIONS_TAB).forEach(function (r) {
    const id = idByNumber[String(pick_(r, ['CustomerNumber', 'Customer Number'])).trim()] || Number(pick_(r, ['CustomerId', 'Customer ID']));
    add(data.byAddress, fullAddress_(pick_(r, ['AddressFullAddress', 'Address 1']), pick_(r, ['AddressZip', 'Postal Code'])), id);
    add(data.byPhone, phone_(pick_(r, ['PrimaryPhone', 'Phone'])), id);
  });
  return data;
}

/** Email, then phone, then address. Returns {id, how} | {ambiguous} | {} (no match → new customer). */
function matchCustomer_(o, data) {
  const a = o.shippingAddress || o.billingAddress || {};
  const steps = [
    ['email', email_(o.email), data.byEmail],
    ['phone', phone_(o.phone || (o.customer && o.customer.phone) || a.phone), data.byPhone],
    ['address', address_(a.address1, a.zip), data.byAddress]
  ];
  for (let i = 0; i < steps.length; i++) {
    const ids = steps[i][1] ? (steps[i][2][steps[i][1]] || []) : [];
    if (ids.length === 1) return { id: ids[0], how: 'matched by ' + steps[i][0] };
    if (ids.length > 1) return { ambiguous: steps[i][0] + ' matches ' + ids.length + ' Striven customers: ' + ids.join(', ') };
  }
  return {};
}

function createCustomer_(o, data) {
  const body = customerPayload_(o);
  body.status = { id: newCustomerStatusId_() };
  const c = striven_('post', '/v1/customers', body);
  const id = Number(c && (c.Id || c.id));
  if (!id) throw new Error('Striven did not return a new customer ID.');
  // Remember the new customer at once so this customer's next order matches it.
  const a = o.shippingAddress || o.billingAddress || {};
  const remember = function (map, key) { if (key) map[key] = [id]; };
  remember(data.byEmail, email_(o.email));
  remember(data.byPhone, phone_(o.phone || a.phone));
  remember(data.byAddress, address_(a.address1, a.zip));
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEETS.NEW_CUSTOMERS) || writeSheet_(SHEETS.NEW_CUSTOMERS, NEW_CUSTOMER_HEADERS, []);
  sh.appendRow([id, customerName_(o), o.email || '', o.phone || a.phone || '', a.address1 || '', a.zip || '', new Date(), o.name]);
  log_('Created Striven customer ' + id + ' for ' + o.name);
  return id;
}


/** Striven requires a customer status: the configured one, or the template customer's (read once, then cached). */
function newCustomerStatusId_() {
  if (CONFIG.NEW_CUSTOMER_STATUS_ID) return CONFIG.NEW_CUSTOMER_STATUS_ID;
  const p = PropertiesService.getScriptProperties();
  const key = 'CUSTOMER_STATUS_FROM_' + CONFIG.TEMPLATE_CUSTOMER_ID;
  if (p.getProperty(key)) return Number(p.getProperty(key));
  const t = striven_('get', '/v1/customers/' + CONFIG.TEMPLATE_CUSTOMER_ID);
  const st = t && (t.status || t.Status);
  const id = Number(st && (st.id || st.Id));
  if (!id) throw new Error('Template customer ' + CONFIG.TEMPLATE_CUSTOMER_ID + ' has no status; set CONFIG.NEW_CUSTOMER_STATUS_ID.');
  p.setProperty(key, String(id));
  log_('New customers will use status ' + id + ' "' + (st.name || st.Name || '') + '" (copied from customer ' + CONFIG.TEMPLATE_CUSTOMER_ID + ').');
  return id;
}


/* ---------------- Striven payloads ----------------
 * Field names confirmed from GET /v1/customers/{id} and GET /v1/sales-orders/{id} on your account
 * ("Check Striven field names"). Striven requires a customer status and a sales order type.
 * Email is not a customer field in Striven (it belongs to the customer's contact), so it is
 * recorded in "Created Customers" for now.
 */

function customerPayload_(o) {
  const a = o.billingAddress || o.shippingAddress || {};
  return {
    name: customerName_(o),
    isConsumerAccount: !a.company,
    primaryAddress: { address1: a.address1 || '', address2: a.address2 || '', city: a.city || '', state: a.provinceCode || '', postalCode: a.zip || '', country: a.countryCodeV2 || '' }
  };
}

/**
 * Standard fields come from the example sales order (the one staff entered by hand): type, payment term,
 * sales rep, class, invoice format, A/R account, and the product lines' inventory location and class.
 */
function salesOrderPayload_(o, customerId, lines, ex) {
  const body = {
    orderName: 'Online Order ' + o.name,
    customer: { id: customerId },
    status: { id: CONFIG.SALES_ORDER_STATUS_ID },
    orderDate: Utilities.formatDate(new Date(o.createdAt), Session.getScriptTimeZone(), "yyyy-MM-dd'T'00:00:00"),
    customerPONumber: o.name,
    customerNotes: o.note || '',
    lineItems: lines.map(function (l) {
      const li = { item: { id: l.itemId }, description: l.description, qty: l.qty, price: l.price, taxable: l.taxable !== false };
      if (!l.isShipping && ex.lineInventoryLocation) li.inventoryLocation = ref_(ex.lineInventoryLocation);
      if (ex.lineClass) li['class'] = ref_(ex.lineClass);
      return li;
    })
  };
  EXAMPLE_ORDER_FIELDS.forEach(function (f) { if (ex[f]) body[f] = ref_(ex[f]); });
  return body;
}

const EXAMPLE_ORDER_FIELDS = ['type', 'paymentTerm', 'salesRep', 'lineItemsClass', 'invoiceFormat', 'format', 'arglAccount'];

/** {id} reference for Striven lookups. */
function ref_(v) { return { id: v.id }; }

/** Example sales order to copy from: by the ItemCategory of the highest-value line. */
function exampleSalesOrderFor_(lines, data) {
  const top = lines.filter(function (l) { return l.category; }).sort(function (x, y) { return y.qty * y.price - x.qty * x.price; })[0];
  const rule = top && CONFIG.SALES_ORDER_TYPE_BY_CATEGORY.filter(function (r) { return top.category.toLowerCase().indexOf(r.categoryStartsWith.toLowerCase()) === 0; })[0];
  return rule ? rule.exampleSalesOrderId : CONFIG.DEFAULT_EXAMPLE_SALES_ORDER_ID;
}

/**
 * Reads the example sales order once (then cached) and keeps its standard fields as {id, name}.
 * Striven requires the type; the rest are copied when the example has them.
 */
function exampleOrder_(exampleId) {
  if (!exampleId) throw new Error('Striven needs a sales order type: set CONFIG.DEFAULT_EXAMPLE_SALES_ORDER_ID.');
  const p = PropertiesService.getScriptProperties();
  const key = 'SO_EXAMPLE_V2_' + exampleId;
  if (p.getProperty(key)) return JSON.parse(p.getProperty(key));
  const so = striven_('get', '/v1/sales-orders/' + exampleId) || {};
  const pickRef = function (v) { const id = Number(v && (v.id || v.Id)); return id ? { id: id, name: String(v.name || v.Name || '') } : null; };
  const ex = { exampleId: exampleId };
  EXAMPLE_ORDER_FIELDS.forEach(function (f) { const r = pickRef(so[f]); if (r) ex[f] = r; });
  const productLine = (so.lineItems || []).filter(function (l) { return l && l.inventoryLocation && pickRef(l.inventoryLocation); })[0] || (so.lineItems || [])[0] || {};
  ex.lineInventoryLocation = pickRef(productLine.inventoryLocation);
  ex.lineClass = pickRef(productLine['class']);
  if (!ex.type) throw new Error('Example sales order ' + exampleId + ' has no type.');
  p.setProperty(key, JSON.stringify(ex));
  log_('Standard fields from sales order ' + exampleId + ': ' + describeExample_(ex));
  return ex;
}

function describeExample_(ex) {
  const label = { type: 'type', paymentTerm: 'term', salesRep: 'rep', lineItemsClass: 'class', invoiceFormat: 'invoice format', format: 'format', arglAccount: 'A/R', lineInventoryLocation: 'location', lineClass: 'line class' };
  return Object.keys(label).filter(function (k) { return ex[k]; }).map(function (k) { return label[k] + ' "' + ex[k].name + '"'; }).join(', ');
}

/**
 * Read-only: shows the field names Striven uses on an existing customer, its primary contact and its
 * locations, and on a sales order. Values are not shown, only names and the shape of nested fields.
 */
function checkStrivenFieldNames() {
  const ui = SpreadsheetApp.getUi();
  const c = Number(ui.prompt('Existing Striven customer ID (ideally a web customer staff created, e.g. 61836):').getResponseText());
  const s = Number(ui.prompt('Existing Striven sales order ID (or leave blank):').getResponseText());
  const shape = function (v, depth) {
    if (Array.isArray(v)) return '[' + (v.length ? shape(v[0], depth) : '') + ']';
    if (v && typeof v === 'object') return depth > 1 ? '{…}' : '{' + Object.keys(v).map(function (k) { return k + (v[k] && typeof v[k] === 'object' ? shape(v[k], depth + 1) : ''); }).join(', ') + '}';
    return '';
  };
  const out = [];
  const customer = striven_('get', '/v1/customers/' + c);
  out.push('Customer: ' + shape(customer, 0));
  const contactId = customer && customer.primaryContact && customer.primaryContact.id;
  if (contactId) out.push('Contact: ' + shape(striven_('get', '/v1/contacts/' + contactId), 0));
  else out.push('Contact: (this customer has no primary contact)');
  out.push('Locations: ' + shape(striven_('get', '/v1/customers/' + c + '/locations'), 0));
  if (s) out.push('Sales order: ' + shape(striven_('get', '/v1/sales-orders/' + s), 0));
  log_('Striven field names:\n' + out.join('\n\n'));
  ui.alert('Striven field names (also saved in the Log sheet)', out.join('\n\n'), ui.ButtonSet.OK);
}


/* ---------------- Normalising ---------------- */

function customerName_(o) {
  const a = o.billingAddress || o.shippingAddress || {};
  return a.company || [o.customer && o.customer.firstName, o.customer && o.customer.lastName].filter(Boolean).join(' ') || a.name || o.email || o.name;
}
function email_(v) { const s = String(v || '').trim().toLowerCase(); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) ? s : ''; }
function phone_(v) { const d = String(v || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; }
/** "311 BROOKWOOD BLVD, WHITBY, ON L1R1S6" (+ optional zip column) → address key. */
function fullAddress_(full, zip) {
  const text = String(full || '');
  const postal = String(zip || '').trim() || (text.match(/[A-Za-z]\d[A-Za-z]\s?\d[A-Za-z]\d/) || [''])[0];
  return address_(text.split(',')[0], postal);
}

function address_(street, postal) {
  const zip = String(postal || '').replace(/\s/g, '').toUpperCase();
  const abbr = { street: 'st', avenue: 'ave', road: 'rd', drive: 'dr', crescent: 'cres', boulevard: 'blvd', court: 'crt', place: 'pl', lane: 'ln', circle: 'cir', north: 'n', south: 's', east: 'e', west: 'w' };
  const s = String(street || '').toLowerCase().replace(/[.,#]/g, ' ').split(/\s+/).filter(Boolean).map(function (w) { return abbr[w] || w; }).join(' ');
  return s && zip ? s + '|' + zip : '';
}
