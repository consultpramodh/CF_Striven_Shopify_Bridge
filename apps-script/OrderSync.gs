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
      'Customer Match': match.id ? 'Existing customer ' + match.id + ' (' + match.how + ')' + (incompleteCreatedCustomers_()[match.id] ? '; would complete its profile: ' + profilePlan_(o) : '')
        : 'Would create new customer "' + customerName_(o) + '" with ' + profilePlan_(o),
      'Message': 'Would create "Online Order ' + o.name + '" (' + STATUS_NAMES_[CONFIG.SALES_ORDER_STATUS_ID] + ', not invoiced) with ' + lines.length + ' line(s), pre-tax ' + subtotal.toFixed(2) + shippingNote + '; ' + describeExample_(exampleOrder_(exampleSalesOrderFor_(lines, data))), 'Updated': new Date()
    });
  }

  const ex = exampleOrder_(exampleSalesOrderFor_(lines, data)); templateCustomer_(); // fail on missing settings before anything is created
  updateRow_(t, r, { 'Status': 'IN PROGRESS', 'Updated': new Date() });
  let customerId = match.id, how = match.how, profile = null;
  if (!customerId) {
    customerId = createCustomer_(o, data);
    how = 'new customer created';
  }
  updateRow_(t, r, { 'Striven Customer': customerId, 'Customer Match': how });
  // New (or earlier, incomplete) customers created here get their full profile; others are never changed.
  if (how === 'new customer created' || incompleteCreatedCustomers_()[customerId]) {
    profile = completeCustomer_(customerId, o);
    updateRow_(t, r, { 'Customer Match': how + '; profile complete (contact ' + (profile.contactId || '-') + ', bill-to ' + (profile.billToId || '-') + ', ship-to ' + (profile.shipToId || '-') + ')' });
  }
  const soBody = salesOrderPayload_(o, customerId, lines, ex);
  if (profile && profile.billToId) soBody.billToLocation = { id: profile.billToId };
  if (profile && profile.shipToId) soBody.shipToLocation = { id: profile.shipToId };
  const so = striven_('post', '/v1/sales-orders', soBody);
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
  const tpl = templateCustomer_();
  body.status = { id: tpl.statusId };
  const a0 = o.billingAddress || o.shippingAddress || {};
  const ph = phoneEntry_(o.phone || (o.customer && o.customer.phone) || a0.phone);
  if (ph) body.phones = [ph];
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


/** Status from the template customer and the phone type named CONFIG.PHONE_TYPE_NAME (read once, then cached). */
function templateCustomer_() {
  const p = PropertiesService.getScriptProperties();
  const key = 'CUSTOMER_TEMPLATE_V3_' + CONFIG.TEMPLATE_CUSTOMER_ID + '_' + CONFIG.PHONE_TYPE_NAME + '_' + CONFIG.PHONE_TYPE_ID;
  if (p.getProperty(key)) return JSON.parse(p.getProperty(key));
  const c = striven_('get', '/v1/customers/' + CONFIG.TEMPLATE_CUSTOMER_ID) || {};
  const tpl = { statusId: Number(c.status && c.status.id), statusName: String(c.status && c.status.name || ''), phoneTypeId: CONFIG.PHONE_TYPE_ID, phoneTypeName: CONFIG.PHONE_TYPE_NAME };
  if (!tpl.statusId) throw new Error('Template customer ' + CONFIG.TEMPLATE_CUSTOMER_ID + ' has no status; set CONFIG.TEMPLATE_CUSTOMER_ID to a normal customer.');
  if (!tpl.phoneTypeId) tpl.phoneTypeId = findPhoneType_(c, CONFIG.PHONE_TYPE_NAME);
  if (!tpl.phoneTypeId) throw new Error('Phone type "' + CONFIG.PHONE_TYPE_NAME + '" not found in Striven; set CONFIG.PHONE_TYPE_ID.');
  p.setProperty(key, JSON.stringify(tpl));
  log_('New customers: status "' + tpl.statusName + '" (from customer ' + CONFIG.TEMPLATE_CUSTOMER_ID + '), phone type "' + tpl.phoneTypeName + '" (id ' + tpl.phoneTypeId + ').');
  return tpl;
}

/** Finds a phone type id by name: Striven's phone-type list if available, else phones seen on the template customer and its contacts. */
function findPhoneType_(customer, name) {
  const want = String(name).trim().toLowerCase();
  const match = function (list) {
    const hit = [].concat(list || []).map(function (x) { return x && (x.phoneType || x); }).filter(function (t) { return t && String(t.name || t.Name || '').trim().toLowerCase() === want; })[0];
    return hit ? Number(hit.id || hit.Id) : 0;
  };
  try {
    const types = striven_('get', '/v1/phone-types');
    const id = match(Array.isArray(types) ? types : types && (types.data || types.Data));
    if (id) return id;
  } catch (e) { /* not available on this account: fall back to phones on records */ }
  let id = match(customer.phones);
  if (id) return id;
  const raw = striven_('get', '/v1/customers/' + customer.id + '/contacts');
  const contacts = Array.isArray(raw) ? raw : (raw && (raw.data || raw.Data)) || [];
  for (let i = 0; i < contacts.length && !id; i++) {
    const cid = contacts[i].id || contacts[i].Id;
    id = match(contacts[i].phones) || (cid ? match((striven_('get', '/v1/contacts/' + cid) || {}).phones) : 0);
  }
  return id;
}

/** Striven phone entry, e.g. "(416) 545-7025", using the template's phone type. */
function phoneEntry_(raw) {
  const d = phone_(raw), tpl = templateCustomer_();
  if (!d || !tpl.phoneTypeId) return null;
  return { phoneType: { id: tpl.phoneTypeId }, number: '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6), isPreferred: true, active: true };
}

/** Striven address from a Shopify address. */
function strivenAddress_(a) {
  return { address1: String(a.address1 || '').trim(), address2: String(a.address2 || '').trim(), city: String(a.city || '').trim(), state: a.provinceCode || '', postalCode: postal_(a.zip), country: a.countryCodeV2 || '' };
}

/** Canadian postal codes as "A1A 1A1"; anything else uppercased and trimmed. */
function postal_(zip) {
  const z = String(zip || '').toUpperCase().replace(/\s+/g, '');
  return /^[A-Z]\d[A-Z]\d[A-Z]\d$/.test(z) ? z.slice(0, 3) + ' ' + z.slice(3) : String(zip || '').trim().toUpperCase();
}

/**
 * Completes the profile of a customer this project created: primary contact (name, email, phone),
 * bill-to location (billing address) and ship-to location (delivery address, if different), set as
 * the customer's bill-to/ship-to. Every step checks what already exists, so re-running only fills gaps.
 * Returns { contactId, billToId, shipToId }.
 */
function completeCustomer_(customerId, o) {
  const name = customerName_(o);
  const bill = o.billingAddress || o.shippingAddress || {};
  const ship = o.shippingAddress || o.billingAddress || {};
  const phone = phoneEntry_(o.phone || (o.customer && o.customer.phone) || ship.phone || bill.phone);
  const out = {};

  // 1. Primary contact.
  const contacts = [].concat(striven_('get', '/v1/customers/' + customerId + '/contacts') || []);
  const list = Array.isArray(contacts[0]) ? contacts[0] : (contacts[0] && (contacts[0].data || contacts[0].Data)) || contacts;
  const email = email_(o.email);
  const existing = list.filter(function (c) { return c && JSON.stringify(c).toLowerCase().indexOf(email || '\u0000') !== -1; })[0] || (list.length === 1 ? list[0] : null);
  if (existing && (existing.id || existing.Id)) out.contactId = Number(existing.id || existing.Id);
  else if (email || phone) {
    const first = (o.customer && o.customer.firstName) || String(bill.name || name).split(' ')[0];
    const last = (o.customer && o.customer.lastName) || String(bill.name || name).split(' ').slice(1).join(' ');
    const contact = { firstName: first, lastName: last, customerAssociations: [{ customer: { id: customerId }, isPrimary: true, active: true }] };
    if (email) contact.emails = [{ email: email, isPrimary: true, active: true }];
    if (phone) contact.phones = [phone];
    let c;
    try { c = striven_('post', '/v1/contacts', contact); }
    catch (e) {
      // Striven rejects a second contact with the same email and names the existing one.
      const dup = /Duplicate contact[\s\S]*?ContactID:\s*(\d+)/i.exec(e.message);
      if (!dup) throw e;
      c = { id: linkExistingContact_(Number(dup[1]), customerId) };
    }
    out.contactId = Number(c && (c.id || c.Id));
    if (!out.contactId) throw new Error('Striven did not return the new contact ID.');
  }

  // 2. Locations (bill-to, and ship-to when the delivery address differs).
  const locs = striven_('get', '/v1/customers/' + customerId + '/locations') || {};
  const rows = locs.data || locs.Data || [];
  const findLoc = function (a) {
    const key = address_(a.address1, a.zip);
    return rows.filter(function (l) {
      const ad = l.address || l.Address || {};
      const street = ad.address1 || ad.Address1 || ad.addressLine1 || ad.line1;
      const zip = ad.postalCode || ad.PostalCode || ad.zip || ad.zipCode;
      return key && (address_(street, zip) === key || fullAddress_(ad.fullAddress || ad.FullAddress, zip) === key);
    })[0];
  };
  const ensureLoc = function (a, label, primary) {
    const found = findLoc(a);
    if (found) return Number(found.id);
    if (!a.address1) return 0;
    // Locations are their own resource (each carries customer{id}); /v1/customers/{id}/locations is read-only (405).
    const loc = { customer: { id: customerId }, name: label, isPrimary: primary, address: strivenAddress_(a) };
    if (phone) loc.phones = [phone];
    const l = striven_('post', '/v1/locations', loc);
    const id = Number(l && (l.id || l.Id));
    if (!id) throw new Error('Striven did not return the new location ID.');
    rows.push({ id: id, address: loc.address });
    return id;
  };
  out.billToId = ensureLoc(bill, name, true);
  out.shipToId = address_(ship.address1, ship.zip) === address_(bill.address1, bill.zip) ? out.billToId : ensureLoc(ship, 'Ship to - ' + (ship.address1 || ''), false);

  // 3. Set bill-to/ship-to on the customer (full record round-trip, as Striven updates expect).
  const cust = striven_('get', '/v1/customers/' + customerId);
  const needBill = out.billToId && !(cust.billToLocation && Number(cust.billToLocation.id) === out.billToId);
  const needShip = out.shipToId && !(cust.shipToLocation && Number(cust.shipToLocation.id) === out.shipToId);
  if (needBill || needShip) {
    if (out.billToId) cust.billToLocation = { id: out.billToId };
    if (out.shipToId) cust.shipToLocation = { id: out.shipToId };
    strivenUpdate_('customers', customerId, cust);
  }
  markProfileComplete_(customerId, out);
  return out;
}

/** Plain-language list of the profile parts that would be created. */
function profilePlan_(o) {
  const bill = o.billingAddress || o.shippingAddress || {}, ship = o.shippingAddress || bill;
  const phone = phone_(o.phone || (o.customer && o.customer.phone) || ship.phone || bill.phone);
  const parts = ['contact (' + [email_(o.email) || 'no email', phone ? 'phone' : 'no phone'].join(', ') + ')'];
  if (bill.address1) parts.push('bill-to "' + bill.address1 + ', ' + (bill.zip || '') + '"');
  if (ship.address1 && address_(ship.address1, ship.zip) !== address_(bill.address1, bill.zip)) parts.push('ship-to "' + ship.address1 + ', ' + (ship.zip || '') + '"');
  return parts.join(', ');
}

/**
 * Links an existing Striven contact (same email) to this customer as its primary contact.
 * Refuses when the contact belongs to another customer: that customer may be the right one.
 */
function linkExistingContact_(contactId, customerId) {
  const contact = striven_('get', '/v1/contacts/' + contactId) || {};
  const assoc = contact.customerAssociations || [];
  const others = assoc.filter(function (a) { const id = Number(a && a.customer && a.customer.id); return id && id !== customerId && a.active !== false; });
  if (others.length) {
    throw new Error('Email already belongs to contact ' + contactId + ' of Striven customer ' + others.map(function (a) { return a.customer.id + (a.customer.name ? ' (' + a.customer.name + ')' : ''); }).join(', ') +
      '. This may be an existing customer: type that ID in "Striven Customer" and set Status to NEW (customer ' + customerId + ' can then be removed in Striven).');
  }
  const mine = assoc.filter(function (a) { return Number(a && a.customer && a.customer.id) === customerId; })[0];
  if (mine && mine.isPrimary && mine.active !== false) return contactId;
  if (mine) { mine.isPrimary = true; mine.active = true; }
  else assoc.push({ customer: { id: customerId }, isPrimary: true, active: true });
  contact.customerAssociations = assoc;
  strivenUpdate_('contacts', contactId, contact);
  log_('Linked existing Striven contact ' + contactId + ' to customer ' + customerId + ' as primary contact.');
  return contactId;
}

/**
 * Updates a Striven record. Some records accept PUT /v1/<resource>/<id> (sales orders do); others answer
 * 405 and are updated by POSTing the full record with its id to /v1/<resource>.
 */
function strivenUpdate_(resource, id, record) {
  record.id = Number(id);
  try { return striven_('put', '/v1/' + resource + '/' + id, record); }
  catch (e) {
    if (!/failed \(405\)/.test(e.message)) throw e;
    return striven_('post', '/v1/' + resource, record);
  }
}

/** Records the completed profile in "Created Customers". */
function markProfileComplete_(customerId, out) {
  const t = readSheet_(SHEETS.NEW_CUSTOMERS);
  if (!t.sheet) return;
  if (t.headers.indexOf('Profile') === -1) { t.sheet.getRange(1, t.headers.length + 1).setValue('Profile'); t.headers.push('Profile'); }
  t.rows.filter(function (r) { return Number(r['Customer ID']) === Number(customerId); }).forEach(function (r) {
    updateRow_(t, r, { 'Profile': 'Complete: contact ' + (out.contactId || '-') + ', bill-to ' + (out.billToId || '-') + ', ship-to ' + (out.shipToId || '-') });
  });
}

/** Customers this project created whose profile is not complete yet. */
function incompleteCreatedCustomers_() {
  const ids = {};
  readSheet_(SHEETS.NEW_CUSTOMERS).rows.forEach(function (r) { if (!/^Complete/.test(String(r['Profile'] || ''))) ids[Number(r['Customer ID'])] = true; });
  return ids;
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
    primaryAddress: strivenAddress_(a)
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

/** Striven sales order status IDs, as verified by cf_taskmapping against their names. */
const STATUS_NAMES_ = { 19: 'Quoted', 22: 'Approved', 25: 'In Progress' };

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
  const ex = exampleOrderFields_(exampleId);
  if (CONFIG.SALES_REP_EMAIL) ex.salesRep = salesRep_();
  return ex;
}

/** The Striven employee with CONFIG.SALES_REP_EMAIL (GET /v1/employees, as cf_taskmapping uses it), cached. */
function salesRep_() {
  const p = PropertiesService.getScriptProperties();
  const want = email_(CONFIG.SALES_REP_EMAIL);
  const key = 'SALES_REP_' + want;
  if (p.getProperty(key)) return JSON.parse(p.getProperty(key));
  const json = striven_('get', '/v1/employees');
  const rows = Array.isArray(json) ? json : (json && (json.data || json.Data || json.items || json.Items)) || [];
  const hit = rows.filter(function (e) { return email_(e.email || e.Email || e.emailAddress || e.EmailAddress) === want; });
  if (hit.length !== 1) throw new Error('Sales rep: ' + (hit.length ? hit.length + ' Striven employees have' : 'no Striven employee has') + ' email ' + CONFIG.SALES_REP_EMAIL + '.');
  const rep = { id: Number(hit[0].id || hit[0].Id), name: String(hit[0].name || hit[0].Name || '') };
  p.setProperty(key, JSON.stringify(rep));
  log_('Sales rep for web orders: ' + rep.name + ' (employee ' + rep.id + ').');
  return rep;
}

function exampleOrderFields_(exampleId) {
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
