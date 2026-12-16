/**
 * OrderSync.gs — Feature 2: Shopify order → Striven customer (existing or new) → Striven sales order.
 *
 * syncOrders() runs every hour (and from the menu); each run emails a summary of the sales orders it created:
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
  'Customer Match', 'Striven SO', 'Message', 'Updated', 'Order ID', 'Created in Striven', 'Details'];

/** Adds any ORDER_HEADERS columns an older Orders sheet is missing. */
function ensureOrderColumns_(t) {
  if (!t.sheet) return t;
  ORDER_HEADERS.forEach(function (h) {
    if (t.headers.indexOf(h) === -1) { t.sheet.getRange(1, t.headers.length + 1).setValue(h); t.headers.push(h); }
  });
  return t;
}

/** Locations created during the current order (id → true), so the email can tag them NEW. */
let LOC_CREATED_ = {};


function syncOrders() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return;
  try {
    importNewOrders_();
    const t = ensureOrderColumns_(readSheet_(SHEETS.ORDERS));
    // An order left IN PROGRESS means a run stopped mid-create: never retry it blindly.
    t.rows.filter(function (r) { return r['Status'] === 'IN PROGRESS'; }).forEach(function (r) {
      updateRow_(t, r, { 'Status': 'NEEDS ATTENTION', 'Message': 'Run was interrupted. Check Striven for this order before setting Status to NEW.', 'Updated': new Date() });
    });
    const todo = t.rows.filter(function (r) { return r['Status'] === 'NEW' || r['Status'] === 'CREATE'; }).slice(0, CONFIG.ORDERS_PER_RUN);
    if (!todo.length) return;
    const data = loadStrivenLookups_();
    const problems = [], created = [];
    todo.forEach(function (r) {
      try { const summary = processOrder_(t, r, data); if (summary && summary.soNumber) created.push(summary); }
      catch (e) { updateRow_(t, r, { 'Status': 'NEEDS ATTENTION', 'Message': e.message.slice(0, 500), 'Updated': new Date() }); }
      if (r['Status'] === 'NEEDS ATTENTION') {
        problems.push({ order: r['Shopify Order'], customer: r['Customer'], email: r['Email'], total: money_(r['Total']), message: String(r['Message'] || ''), unmatched: r._unmatched || [] });
        log_(r['Shopify Order'] + ': ' + r['Message']);
      }
    });
    if (created.length || problems.length) emailCreatedOrders_(created, problems);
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
  // Never create a second Striven order for the same Shopify order. A Striven SO typed in the row links it.
  if (String(r['Striven SO'] || '').trim()) {
    return updateRow_(t, r, { 'Status': 'DONE', 'Message': 'Linked to Striven SO ' + r['Striven SO'] + '; nothing created. (Use "Re-apply contact & addresses" to fix its contact/addresses.)', 'Created in Striven': 'Nothing — already in Striven', 'Updated': new Date() });
  }
  const force = r['Status'] === 'CREATE';
  const o = fetchShopifyOrder_(r['Order ID']);
  if (!o || o.cancelledAt) return updateRow_(t, r, { 'Status': 'SKIPPED', 'Message': 'Cancelled in Shopify.', 'Updated': new Date() });

  // Lines → Striven items by SKU.
  const lines = [], missing = [], unmatched = [];
  o.lineItems.nodes.forEach(function (l) {
    if (!l.currentQuantity) return;
    // A SKU added to the Shopify product after the order was placed still counts (the order keeps the SKU it had then).
    if (!String(l.sku || '').trim() && l.variant && l.variant.sku) l.sku = l.variant.sku;
    let ids = itemsBySku_(l.sku, data), byName = false, why = '';
    // No SKU (or SKU not in Striven): match the Striven Item Name instead, and flag it so it can be checked.
    if (!ids.length) { ids = itemsByName_(l, data); byName = ids.length === 1; why = l.sku ? 'SKU ' + l.sku + ' not in Striven' : 'no SKU'; }
    // Several Striven items for this SKU (or name): pick the one whose item number, name or description fits the Shopify line.
    if (ids.length > 1) {
      const pick = pickByName_(l, ids, data);
      if (pick) { why = (byName ? 'name' : 'SKU ' + l.sku) + ' matches ' + ids.length + ' Striven items; picked by ' + pick.how; ids = [pick.id]; byName = true; }
    }
    if (ids.length !== 1) {
      unmatched.push({ sku: l.sku || '', name: l.name || '', qty: l.currentQuantity, items: ids.map(function (id) { const it = data.itemsById[id] || {};
        return { id: id, number: String(it.number || '').trim(), name: String(it.name || '').trim(), link: itemLink_(id) }; }) });
      missing.push((l.sku || l.name) + (ids.length ? ' (matches ' + ids.length + ' Striven items: ' + ids.map(function (id) { return itemRef_(id, data); }).join('; ') + ')' : ' (not in Striven by SKU or name)')); return;
    }
    const it = data.itemsById[ids[0]] || {};
    lines.push({ itemId: ids[0], category: it.category || '', description: String(it.name || l.name).trim(), qty: l.currentQuantity, price: money_(l.discountedUnitPriceAfterAllDiscountsSet.shopMoney.amount), taxable: l.taxable,
      matchedByName: byName, matchWhy: why, shopifyName: l.name });
  });
  const shipping = money_(o.totalShippingPriceSet.shopMoney.amount);
  let shippingNote = '';
  if (shipping > 0 && !missing.length) {
    const typeName = exampleOrder_(exampleSalesOrderFor_(lines, data)).type.name;
    const ship = deliveryItem_(typeName, data);
    if (ship.error) missing.push('shipping ' + shipping.toFixed(2) + ': ' + ship.error);
    else {
      lines.push({ itemId: ship.id, description: String(ship.name || 'Shipping').trim(), qty: 1, price: shipping, isShipping: true });
      shippingNote = ', incl. shipping ' + shipping.toFixed(2) + ' on "' + String(ship.name).trim() + '" (item ' + ship.id + ', for ' + typeName + ')';
    }
  }
  r._unmatched = unmatched;
  if (missing.length) return updateRow_(t, r, { 'Status': 'NEEDS ATTENTION', 'Message': 'Unmatched: ' + missing.join(', '), 'Updated': new Date() });

  // Customer: a typed-in Striven Customer ID wins; otherwise match.
  const typed = String(r['Striven Customer'] || '').trim();
  let match = /^\d+$/.test(typed) ? { id: Number(typed), how: 'entered manually' } : matchCustomer_(o, data);
  // No match in the report tabs: ask Striven directly whether a contact already has this email.
  let orphanContactId = 0;
  if (!match.id && !match.ambiguous) {
    const byContact = findByContactEmail_(o.email);
    if (byContact.customerId) match = { id: byContact.customerId, how: byContact.how };
    else if (byContact.ambiguous) match = { ambiguous: byContact.ambiguous };
    else orphanContactId = byContact.orphanContactId || 0;
  }
  if (match.ambiguous) return updateRow_(t, r, { 'Status': 'NEEDS ATTENTION', 'Customer Match': match.ambiguous, 'Message': match.ambiguous + '. Type the correct Striven Customer ID in "Striven Customer" and set Status to NEW.', 'Updated': new Date() });
  const subtotal = lines.reduce(function (s, l) { return s + l.qty * l.price; }, 0);

  // Already entered in Striven (by staff or another tool)? Then don't create it again.
  const ours = {};
  t.rows.forEach(function (x) { if (x !== r && x['Striven SO']) ours[String(x['Striven SO']).trim()] = true; });
  const existing = existingSalesOrders_(o, match.id, ours);
  if (existing.byNumber.length) {
    const e = existing.byNumber[0];
    return updateRow_(t, r, { 'Status': 'DONE', 'Striven SO': e.number, 'Striven Customer': (e.customer && e.customer.id) || match.id || '',
      'Message': 'Already in Striven as SO ' + e.number + ' "' + e.name + '"' + (e.status ? ' (' + e.status + ')' : '') + ' — found by order number ' + o.name + '; not created again.',
      'Created in Striven': 'Nothing — already in Striven', 'Updated': new Date() });
  }
  if (existing.forCustomer.length && !force) {
    return updateRow_(t, r, { 'Status': 'NEEDS ATTENTION', 'Striven Customer': match.id,
      'Message': 'Customer ' + match.id + ' already has sales order(s) created since this Shopify order: ' + existing.forCustomer.map(function (e) { return 'SO ' + e.number + ' "' + e.name + '"' + (e.status ? ' (' + e.status + ')' : ''); }).join('; ') +
        '. If one of them is this order, type its number in "Striven SO" and set Status to NEW (nothing will be created). If not, set Status to CREATE to create it.', 'Updated': new Date() });
  }

  if (CONFIG.ORDER_MODE !== 'LIVE') {
    return updateRow_(t, r, {
      'Status': 'TESTED', 'Striven Customer': match.id || '',
      'Customer Match': match.id ? 'Existing customer ' + match.id + ' (' + match.how + ')' + (incompleteCreatedCustomers_()[match.id] ? '; would complete its profile: ' + profilePlan_(o) : '')
        : 'Would create new customer "' + customerName_(o) + '" with ' + profilePlan_(o) + (orphanContactId ? ' (linking existing contact ' + orphanContactId + ')' : ''),
      'Message': nameMatchNote_(lines) + 'Would create "Online Order ' + o.name + '" (' + STATUS_NAMES_[CONFIG.SALES_ORDER_STATUS_ID] + ', not invoiced, ' + contactPlan_(match, o, orphanContactId) + ', ' + addressPlan_(o) + ') with ' + lines.length + ' line(s), pre-tax ' + subtotal.toFixed(2) + shippingNote + '; ' + describeOrderFields_(o, exampleOrder_(exampleSalesOrderFor_(lines, data))), 'Updated': new Date()
    });
  }

  const ex = exampleOrder_(exampleSalesOrderFor_(lines, data)); templateCustomer_(); orderCustomFields_(o, ex);
  if (!match.id) newCustomerCustomFields_(); // fail on missing settings before anything is created
  updateRow_(t, r, { 'Status': 'IN PROGRESS', 'Updated': new Date() });
  LOC_CREATED_ = {};
  let customerId = match.id, how = match.how, profile = null;
  if (!customerId) {
    profile = createCustomer_(o, data, orphanContactId);
    customerId = profile.id;
    how = 'new customer created';
  } else if (incompleteCreatedCustomers_()[customerId]) {
    // Created here earlier without a full profile (e.g. 63491): complete it. Other customers are never changed.
    profile = completeCustomer_(customerId, o);
  }
  updateRow_(t, r, { 'Striven Customer': customerId, 'Customer Match': how + (profile ? '; profile complete (contact ' + (profile.contactId || '-') + ', bill-to ' + (profile.billToId || '-') + ', ship-to ' + (profile.shipToId || '-') + ')' : '') });
  // Bill-to and ship-to on every order: from the new/completed profile, or matched (and if needed added) for existing customers.
  const locs = profile && profile.billToId ? { billToId: profile.billToId, shipToId: isPickup_(o) ? profile.billToId : (profile.shipToId || profile.billToId) } : orderLocations_(customerId, o);
  const contact = profile && profile.contactId ? { id: profile.contactId, how: 'profile' } : orderContact_(customerId, o);
  const soBody = salesOrderPayload_(o, customerId, lines, ex);
  if (contact.id) soBody.contact = { id: contact.id };
  if (locs.billToId) soBody.billToLocation = { id: locs.billToId };
  if (locs.shipToId) soBody.shipToLocation = { id: locs.shipToId };
  const so = striven_('post', '/v1/sales-orders', soBody);
  const soNumber = so && (so.orderNumber || so.OrderNumber || so.id || so.Id);
  const soId = Number(so && (so.id || so.Id));
  if (!soNumber) throw new Error('Striven did not return a sales order number. Check Striven before retrying.');
  updateRow_(t, r, { 'Status': 'DONE', 'Striven SO': soNumber, 'Message': 'SO id ' + soId + ' created; checking contact and addresses…', 'Updated': new Date() });
  // Striven may ignore contact/bill-to/ship-to on create: read back, update if needed, and report what stuck.
  const parties = applyOrderParties_(soId, { contact: contact.id, billToLocation: locs.billToId, shipToLocation: locs.shipToId });
  updateRow_(t, r, { 'Message': nameMatchNote_(lines) + 'SO id ' + soId + ', type "' + ex.type.name + '", contact ' + (contact.id || '-') + ', bill-to ' + (locs.billToId || '-') + ', ship-to ' + (locs.shipToId || '-') +
    ', ' + lines.length + ' line(s), pre-tax ' + subtotal.toFixed(2) + (parties.missing.length ? '. NOT KEPT BY STRIVEN: ' + parties.missing.join(', ') : '. Contact and addresses confirmed.'), 'Updated': new Date() });
  if (CONFIG.TAG_SHOPIFY_ORDERS) {
    try { shopify_('mutation($id: ID!, $t: [String!]!) { tagsAdd(id: $id, tags: $t) { userErrors { message } } }', { id: o.id, t: ['striven-so-' + soNumber] }); }
    catch (e) { log_('Could not tag ' + o.name + ' (needs write_orders scope): ' + e.message); }
  }
  const bill = o.billingAddress || o.shippingAddress || {}, ship = o.shippingAddress || bill;
  const track = {
    customer: how === 'new customer created' ? 'new' : profile ? 'completed' : 'existing',
    contact: contact.id ? (profile && profile.contactTag) || 'existing' : 'none',
    billTo: LOC_CREATED_[locs.billToId] ? 'new' : 'existing',
    shipTo: isPickup_(o) ? 'pickup' : locs.shipToId && locs.shipToId === locs.billToId ? 'same' : LOC_CREATED_[locs.shipToId] ? 'new' : 'existing',
    ids: { customer: customerId, contact: contact.id, billTo: locs.billToId, shipTo: locs.shipToId, soId: soId, so: soNumber }
  };
  const summary = {
    shopifyOrder: o.name, orderDate: o.createdAt, customerName: customerName_(o), email: o.email || '', phone: o.phone || ship.phone || bill.phone || '',
    customerId: customerId, customerHow: how, soNumber: soNumber, soId: soId, type: ex.type.name, rep: ex.salesRep ? ex.salesRep.name : '',
    lines: lines.map(function (l) { return { qty: l.qty, description: l.description, price: l.price }; }), status: STATUS_NAMES_[CONFIG.SALES_ORDER_STATUS_ID], contactName: '',
    pretax: subtotal, total: money_(r['Total']), contactId: contact.id,
    billTo: fmtAddress_(bill), shipTo: isPickup_(o) ? 'Pickup' : fmtAddress_(ship),
    partiesMissing: parties.missing, track: track, strivenTotal: parties.orderTotal,
    nameMatches: lines.filter(function (l) { return l.matchedByName; }).map(function (l) { return { shopify: l.shopifyName, striven: l.description, id: l.itemId, why: l.matchWhy || 'no SKU' }; })
  };
  updateRow_(t, r, { 'Created in Striven': createdList_(summary).join(' | '), 'Details': JSON.stringify(track) });
  return summary;
}

/**
 * Striven sales orders that may already be this Shopify order (created on or after 2 days before it, not cancelled):
 *   byNumber    — the order number (e.g. 1342) is in the sales order name ("Online Order #1342", "Shopify 1342"…)
 *   forCustomer — any other sales order for the matched customer (staff may have named it differently)
 * Sales orders already recorded for other rows of the Orders sheet (`ours`) are ignored.
 */
function existingSalesOrders_(o, customerId, ours) {
  const num = String(o.name || '').replace(/[^0-9]/g, '');
  const from = new Date(new Date(o.createdAt).getTime() - 2 * 86400000).toISOString();
  const seen = {}, out = { byNumber: [], forCustomer: [] };
  const search = function (params) {
    const res = striven_('post', '/v1/sales-orders/search', Object.assign({ PageIndex: 0, PageSize: 100, DateCreatedRange: { DateFrom: from } }, params)) || {};
    return (res.data || res.Data || []).map(function (x) {
      const st = x.status || x.Status;
      return { id: x.id || x.Id, number: String(x.number || x.Number || ''), name: String(x.name || x.Name || ''), customer: x.customer || x.Customer,
        status: st ? String(st.name || st.Name || '') : '', created: x.dateCreated || x.DateCreated };
    }).filter(function (x) { return x.id && !/cancel/i.test(x.status) && !(ours || {})[x.number] && !seen[x.id] && (seen[x.id] = true); });
  };
  const hasNum = new RegExp('(^|[^0-9])' + num + '([^0-9]|$)');
  if (num) {
    search({ Name: num }).concat(search({ Name: 'Online Order ' + o.name })).forEach(function (x) { if (hasNum.test(x.name)) out.byNumber.push(x); });
  }
  if (customerId) {
    search({ CustomerId: Number(customerId) }).forEach(function (x) {
      if (hasNum.test(x.name)) out.byNumber.push(x); else out.forCustomer.push(x);
    });
  }
  return out;
}

/** Plain list of the Striven records this order created or linked. */
function createdList_(c) {
  const t = c.track || {}, ids = t.ids || {};
  const out = [];
  if (t.customer === 'new') out.push('Customer #' + ids.customer + ' ' + c.customerName);
  if (t.contact === 'new') out.push('Contact #' + ids.contact);
  if (t.contact === 'linked') out.push('Contact #' + ids.contact + ' linked as primary');
  if (t.billTo === 'new') out.push('Bill-to location #' + ids.billTo);
  if (t.shipTo === 'new') out.push('Ship-to location #' + ids.shipTo);
  out.push('Sales order SO ' + c.soNumber);
  return out;
}

/** One email per sync run: every sales order created, then anything that needs attention. */
function emailCreatedOrders_(created, problems, subjectPrefix) {
  if (!CONFIG.NOTIFY_EMAILS) { log_('Order summary not emailed (CONFIG.NOTIFY_EMAILS is blank).'); return; }
  const subject = '[Shopify-Striven] ' + (subjectPrefix || '') + (created.length ? created.length + ' Shopify order(s) created in Striven' + (problems.length ? ', ' : '') : '') +
    (problems.length ? problems.length + ' ' + (created.length ? '' : 'Shopify order(s) ') + 'need attention' : '');
  const text = created.map(orderText_).join('\n\n') + (problems.length ? (created.length ? '\n\n' : '') + 'Needs attention:\n' + problems.map(function (p) { return '  ' + problemText_(p); }).join('\n') : '');
  MailApp.sendEmail({ to: CONFIG.NOTIFY_EMAILS, subject: subject, body: text, htmlBody: ordersHtml_(created, problems), name: 'Classic Fireplace & BBQ Store' });
  log_(subject);
}

/** A problem as one line of text: "Shopify #1344: <message>" (also accepts a plain string). */
function problemText_(p) { return typeof p === 'string' ? p : p.order + ': ' + p.message; }

function orderText_(c) {
  return ['Shopify ' + c.shopifyOrder + ' → Striven SO ' + c.soNumber + (soLink_(c) ? ' (' + soLink_(c) + ')' : '') + ' — ' + ((c.track || {}).customer === 'new' ? 'NEW customer' : 'EXISTING customer'),
    'Customer: ' + c.customerName + ' (Striven ' + c.customerId + ', ' + c.customerHow + ')' + (customerLink_(c) ? ' ' + customerLink_(c) : ''),
    'Contact: ' + [c.email, fmtPhone_(c.phone)].filter(Boolean).join(', '),
    'Bill to: ' + (c.billTo || '-'), 'Ship to: ' + (c.shipTo || '-'),
    'Order: ' + [c.type, c.status, c.rep && 'rep ' + c.rep].filter(Boolean).join(', ')]
    .concat(c.lines.map(function (l) { return '  ' + l.qty + ' × ' + l.description + ' @ ' + l.price.toFixed(2); }))
    .concat(['Pre-tax ' + c.pretax.toFixed(2) + (c.total !== null && c.total !== undefined ? ', Shopify total ' + c.total.toFixed(2) : '')])
    .concat(['Created in Striven: ' + createdList_(c).join('; ')])
    .concat(c.partiesMissing && c.partiesMissing.length ? ['Striven did not keep: ' + c.partiesMissing.join(', ')] : []).join('\n');
}

function strivenLink_(pathTemplate, id) {
  const base = String(CONFIG.STRIVEN_WEB_URL || '').replace(/\/+$/, '');
  return base && id ? base + String(pathTemplate || '').replace('{id}', encodeURIComponent(id)) : '';
}
function soLink_(c) { return strivenLink_(CONFIG.STRIVEN_SO_PATH || '/next/crm#/sales-orders/{id}', c.soId); }
function customerLink_(c) { return strivenLink_(CONFIG.STRIVEN_CUSTOMER_PATH || '/next/crm#/customers/{id}', c.customerId); }

/** 'F60 "Napoleon Fireplace" (#123) https://…' for a Striven item: number, name, Id and its page link when STRIVEN_WEB_URL is set. */
function itemLink_(id) { return strivenLink_(CONFIG.STRIVEN_ITEM_PATH || '/Inventory/ItemInfo.aspx?ItemID={id}', id); }
function itemRef_(id, data) {
  const it = data.itemsById[id] || {};
  const link = itemLink_(id);
  return [String(it.number || '').trim(), it.name ? '"' + String(it.name).trim() + '"' : '', '(#' + id + ')', link].filter(Boolean).join(' ');
}

/** "691 Maclean Drive #210, Timmins, ON P4N 7W6" from a Shopify address. */
function fmtAddress_(a) {
  if (!a || !a.address1) return '';
  const unit = String(a.address2 || '').trim();
  const street = String(a.address1).trim() + (unit ? (/^\d+[A-Za-z]?$/.test(unit) ? ' #' + unit : ', ' + unit) : '');
  return [street, String(a.city || '').trim(), [a.provinceCode, postal_(a.zip)].filter(Boolean).join(' ')].filter(Boolean).join(', ');
}

/** "(705) 951-0476" for a North American number; otherwise as given. */
function fmtPhone_(v) { const d = phone_(v); return d ? formatPhone_(d) : String(v || '').trim(); }

function esc_(v) { return String(v === null || v === undefined ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function cad_(n) { return '$' + Number(n || 0).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

/**
 * Email-safe HTML for the run summary (Classic Fireplace & BBQ Store header). One card per order:
 * customer badge, Open Sales Order / Open Customer buttons, a numbered flow from the Shopify order to the
 * Striven sales order (each step tagged NEW / EXISTING / LINKED), the items, and what was created in Striven.
 */
function ordersHtml_(created, problems) {
  const C = { page: '#f4f3f1', dark: '#202020', red: '#b42b2f', text: '#222222', muted: '#6b6b6b', hair: '#ececec',
    newBg: '#e7f4ea', newText: '#1f6b34', oldBg: '#efefef', oldText: '#555555', linkBg: '#e8eef9', linkText: '#2a4f9a', ok: '#28632f', warn: '#9a5b00' };
  const tag = function (kind) {
    const map = { new: ['NEW', C.newBg, C.newText], created: ['CREATED', C.newBg, C.newText], linked: ['LINKED', C.linkBg, C.linkText],
      existing: ['EXISTING', C.oldBg, C.oldText], completed: ['COMPLETED', C.linkBg, C.linkText], same: ['SAME AS BILL-TO', C.oldBg, C.oldText], pickup: ['PICKUP', C.oldBg, C.oldText] };
    const m = map[kind]; if (!m) return '';
    return '<span style="display:inline-block;background:' + m[1] + ';color:' + m[2] + ';font-size:10px;font-weight:700;letter-spacing:.6px;padding:3px 7px;border-radius:3px;white-space:nowrap;">' + m[0] + '</span>';
  };
  const button = function (href, label, solid) {
    if (!href) return '';
    return '<a href="' + esc_(href) + '" style="display:inline-block;margin:0 8px 0 0;padding:9px 16px;font-size:13px;font-weight:700;text-decoration:none;border-radius:4px;' +
      (solid ? 'background:' + C.red + ';color:#ffffff;border:1px solid ' + C.red + ';' : 'background:#ffffff;color:' + C.red + ';border:1px solid ' + C.red + ';') + '">' + label + '</a>';
  };
  const quiet = function (href, label) { return '<a href="' + esc_(href) + '" style="color:' + C.text + ';text-decoration:none;">' + esc_(label) + '</a>'; };
  const maps = function (t) { return quiet('https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(t), t); };
  const step = function (n, label, body, kind, last) {
    return '<tr>' +
      '<td width="28" style="vertical-align:top;padding:0;">' +
        '<div style="width:22px;height:22px;line-height:22px;border-radius:11px;background:' + C.dark + ';color:#ffffff;font-size:11px;font-weight:700;text-align:center;">' + n + '</div>' +
        (last ? '' : '<div style="width:2px;height:26px;background:' + C.hair + ';margin:2px 0 2px 10px;"></div>') +
      '</td>' +
      '<td style="vertical-align:top;padding:1px 0 0 8px;">' +
        '<div style="font-size:11px;color:' + C.muted + ';text-transform:uppercase;letter-spacing:.5px;">' + label + '</div>' +
        '<div style="font-size:14px;color:' + C.text + ';line-height:20px;margin-top:1px;">' + body + '</div>' +
      '</td>' +
      '<td width="110" align="right" style="vertical-align:top;padding-top:2px;">' + tag(kind) + '</td></tr>';
  };
  const taxLine = function (c) {
    if (c.strivenTotal === null || c.strivenTotal === undefined || c.total === null || c.total === undefined) return '';
    const diff = Math.round((c.strivenTotal - c.total) * 100) / 100;
    const same = Math.abs(diff) <= (CONFIG.TAX_TOLERANCE || 0.05);
    return '<div style="margin-top:6px;font-size:13px;color:' + (same ? C.ok : C.warn) + ';">' + (same ? '✓ Striven total ' + cad_(c.strivenTotal) + ' matches Shopify (tax included)'
      : '! Striven total ' + cad_(c.strivenTotal) + ' vs Shopify ' + cad_(c.total) + ' (' + (diff > 0 ? '+' : '') + cad_(diff).replace('$-', '-$') + ') — check the tax on the sales order') + '</div>';
  };
  const card = function (c, i) {
    const t = c.track || {}, ids = t.ids || {};
    const isNew = t.customer === 'new';
    const when = c.orderDate ? Utilities.formatDate(new Date(c.orderDate), Session.getScriptTimeZone(), 'MMM d, yyyy') : '';
    const contactBits = [c.email ? quiet('mailto:' + c.email, c.email) : '', c.phone ? quiet('tel:+1' + phone_(c.phone), fmtPhone_(c.phone)) : '']
      .filter(Boolean).join(' &nbsp;·&nbsp; ') || '—';
    const steps = [
      ['Shopify order', esc_([c.shopifyOrder, when, c.shipTo === 'Pickup' ? 'Pickup' : 'Delivery'].filter(Boolean).join(' · ')) + (c.total !== null && c.total !== undefined ? ' · <strong>' + cad_(c.total) + ' paid</strong>' : ''), ''],
      ['Customer', '<strong>' + esc_(c.customerName) + '</strong> <span style="color:' + C.muted + ';font-size:12px;">#' + esc_(c.customerId) + ' · ' +
        esc_(isNew ? 'created by this bridge' : t.customer === 'completed' ? 'profile completed' : String(c.customerHow || '').replace(/;.*$/, '')) + '</span>', isNew ? 'new' : t.customer === 'completed' ? 'completed' : 'existing'],
      ['Contact', contactBits + (ids.contact ? ' <span style="color:' + C.muted + ';font-size:12px;">#' + esc_(ids.contact) + '</span>' : ''), t.contact],
      ['Bill to', c.billTo ? maps(c.billTo) : '—', t.billTo],
      ['Ship to', c.shipTo === 'Pickup' ? 'Customer pickup' : c.shipTo ? maps(c.shipTo) : '—', t.shipTo === 'same' || t.shipTo === 'pickup' ? t.shipTo : t.shipTo],
      ['Sales order', '<strong>SO ' + esc_(c.soNumber) + '</strong> <span style="color:' + C.muted + ';font-size:12px;">' + esc_([c.type, c.status, c.rep && 'Rep ' + c.rep].filter(Boolean).join(' · ')) + '</span>', 'created']
    ];
    const flow = steps.map(function (st, k) { return step(k + 1, st[0], st[1], st[2], k === steps.length - 1); }).join('');
    const items = c.lines.map(function (l) {
      return '<tr><td style="padding:8px 0;border-bottom:1px solid ' + C.hair + ';font-size:14px;color:' + C.text + ';">' +
        (l.qty !== 1 ? '<span style="color:' + C.muted + ';">' + esc_(l.qty) + ' × </span>' : '') + esc_(l.description) + '</td>' +
        '<td align="right" style="padding:8px 0;border-bottom:1px solid ' + C.hair + ';font-size:14px;color:' + C.text + ';white-space:nowrap;">' + cad_(l.qty * l.price) + '</td></tr>';
    }).join('');
    const createdItems = createdList_(c);
    const ok = !(c.partiesMissing && c.partiesMissing.length);
    return '<tr><td style="padding:' + (i ? '8px' : '4px') + ' 28px 0;">' +
      (i ? '<div style="border-top:6px solid ' + C.page + ';margin:0 -28px 20px;"></div>' : '') +
      '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>' +
        '<td style="font-size:20px;font-weight:700;color:' + C.text + ';">Online Order ' + esc_(c.shopifyOrder) + '</td>' +
        '<td align="right">' + tag(isNew ? 'new' : 'existing').replace(/>(NEW|EXISTING)</, '>' + (isNew ? 'NEW CUSTOMER' : 'EXISTING CUSTOMER') + '<') + '</td>' +
      '</tr></table>' +
      '<div style="margin-top:12px;">' + button(soLink_(c), 'Open Sales Order', true) + button(customerLink_(c), 'Open Customer', false) + '</div>' +
      '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:20px;">' + flow + '</table>' +
      '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:20px;">' +
        '<tr><td style="padding:0 0 6px;border-bottom:1px solid ' + C.hair + ';font-size:11px;color:' + C.muted + ';text-transform:uppercase;letter-spacing:.5px;">Items</td><td style="border-bottom:1px solid ' + C.hair + ';"></td></tr>' + items +
        '<tr><td style="padding:10px 0 2px;font-size:14px;color:' + C.muted + ';">Subtotal</td><td align="right" style="padding:10px 0 2px;font-size:15px;font-weight:700;color:' + C.text + ';">' + cad_(c.pretax) + '</td></tr>' +
        (c.total !== null && c.total !== undefined ? '<tr><td style="padding:2px 0;font-size:13px;color:' + C.muted + ';">Total with tax (Shopify)</td><td align="right" style="padding:2px 0;font-size:13px;color:' + C.muted + ';">' + cad_(c.total) + '</td></tr>' : '') +
      '</table>' +
      '<div style="margin-top:18px;padding:12px 14px;background:' + C.page + ';">' +
        '<div style="font-size:11px;color:' + C.muted + ';text-transform:uppercase;letter-spacing:.5px;margin-bottom:6px;">Created in Striven</div>' +
        createdItems.map(function (x) { return '<div style="font-size:13px;color:' + C.text + ';line-height:21px;">✓ ' + esc_(x) + '</div>'; }).join('') +
        (t.customer !== 'new' && createdItems.length === 1 ? '<div style="font-size:12px;color:' + C.muted + ';margin-top:4px;">Existing customer, contact and addresses were used.</div>' : '') +
      '</div>' +
      '<div style="margin-top:12px;font-size:13px;color:' + (ok ? C.ok : C.warn) + ';">' + (ok ? '✓ Contact, bill-to and ship-to confirmed on the sales order' : '! Striven did not keep ' + esc_(c.partiesMissing.join(', ')) + ' — use “Re-apply contact & addresses”') + '</div>' +
      taxLine(c) +
      (c.nameMatches || []).map(function (n) {
        return '<div style="margin-top:6px;font-size:13px;color:' + C.warn + ';">! Matched by item name (' + esc_(n.why || 'no SKU') + ') — please check: ' +
          esc_('“' + n.shopify + '” = “' + n.striven + '” #' + n.id) + (itemLink_(n.id) ? ' <a href="' + esc_(itemLink_(n.id)) + '" style="color:' + C.red + ';">Open in Striven</a>' : '') + '</div>';
      }).join('') +
    '</td></tr>';
  };
  /**
   * One card per order that needs attention, in the same style as the created-order cards: the order, its customer,
   * and for each unmatched line the Striven items it could be, each with an "Open in Striven" button; then what to do.
   */
  const problemCard = function (p, i) {
    if (typeof p === 'string') p = { order: '', message: p, unmatched: [] };
    const head = '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>' +
      '<td style="font-size:20px;font-weight:700;color:' + C.text + ';">' + (p.order ? 'Online Order ' + esc_(p.order) : 'Order sync') + '</td>' +
      '<td align="right"><span style="display:inline-block;background:#fff5f5;color:' + C.red + ';font-size:10px;font-weight:700;letter-spacing:.6px;padding:3px 7px;border-radius:3px;white-space:nowrap;">NEEDS ATTENTION</span></td></tr></table>' +
      (p.customer || p.email || (p.total !== null && p.total !== undefined) ? '<div style="margin-top:4px;font-size:13px;color:' + C.muted + ';">' +
        esc_([p.customer, p.email, p.total !== null && p.total !== undefined ? cad_(p.total) + ' paid' : ''].filter(Boolean).join(' · ')) + '</div>' : '');
    let body;
    if (p.unmatched && p.unmatched.length) {
      body = p.unmatched.map(function (u) {
        const title = '<div style="font-size:11px;color:' + C.muted + ';text-transform:uppercase;letter-spacing:.5px;">Shopify line</div>' +
          '<div style="font-size:14px;color:' + C.text + ';line-height:20px;margin-top:1px;">' + (u.qty && u.qty !== 1 ? esc_(u.qty) + ' × ' : '') + esc_(u.name || u.sku) +
          (u.sku ? ' <span style="color:' + C.muted + ';font-size:12px;">SKU ' + esc_(u.sku) + '</span>' : ' <span style="color:' + C.muted + ';font-size:12px;">no SKU</span>') + '</div>';
        const verdict = u.items.length
          ? '<div style="margin-top:8px;font-size:13px;color:' + C.warn + ';">! Matches ' + u.items.length + ' Striven items, and the Shopify name doesn\'t clearly fit one of them by item number, name or description:</div>' +
            '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:4px;">' + u.items.map(function (it) {
              return '<tr><td style="padding:8px 0;border-bottom:1px solid ' + C.hair + ';font-size:14px;color:' + C.text + ';">' +
                (it.number ? '<strong>' + esc_(it.number) + '</strong> ' : '') + esc_(it.name || 'Item') + ' <span style="color:' + C.muted + ';font-size:12px;">#' + esc_(it.id) + '</span></td>' +
                '<td align="right" style="padding:8px 0;border-bottom:1px solid ' + C.hair + ';white-space:nowrap;">' +
                (it.link ? '<a href="' + esc_(it.link) + '" style="display:inline-block;padding:6px 12px;font-size:12px;font-weight:700;text-decoration:none;border-radius:4px;background:#ffffff;color:' + C.red + ';border:1px solid ' + C.red + ';">Open in Striven</a>' : '') +
                '</td></tr>';
            }).join('') + '</table>'
          : '<div style="margin-top:8px;font-size:13px;color:' + C.warn + ';">! Not in Striven — no item has this SKU as its Item Number, and no item has this name.</div>';
        return '<div style="margin-top:16px;padding:12px 14px;background:' + C.page + ';">' + title + verdict + '</div>';
      }).join('');
      const several = p.unmatched.some(function (u) { return u.items.length > 1; }), none = p.unmatched.some(function (u) { return !u.items.length; });
      body += '<div style="margin-top:12px;font-size:13px;color:' + C.text + ';line-height:20px;"><strong>To fix:</strong> ' +
        (several ? 'set the Shopify SKU to the exact Item Number of the right item (or deactivate the duplicate in Striven). ' : '') +
        (none ? 'add the item in Striven, or correct the Shopify SKU to its Item Number. ' : '') +
        'Then set the order\'s Status to NEW in the Orders sheet.</div>';
    } else {
      body = '<div style="margin-top:14px;padding:12px 14px;background:#fff5f5;border-left:4px solid ' + C.red + ';font-size:14px;color:' + C.text + ';line-height:20px;">' +
        esc_(p.message).replace(/https?:\/\/[^\s;)&]+/g, function (u) { return '<a href="' + u + '" style="color:' + C.red + ';">' + u + '</a>'; }) + '</div>';
    }
    return '<tr><td style="padding:' + (i ? '8px' : '4px') + ' 28px 0;">' + (i ? '<div style="border-top:6px solid ' + C.page + ';margin:0 -28px 20px;"></div>' : '') + head + body + '</td></tr>';
  };
  const attention = problems.map(problemCard).join('');
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getUrl();
  return '<!doctype html><html lang="en"><body style="margin:0;padding:0;background:' + C.page + ';font-family:Arial,Helvetica,sans-serif;color:' + C.text + ';">' +
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td align="center" style="padding:24px 12px;">' +
    '<table role="presentation" width="640" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:640px;background:#ffffff;">' +
    '<tr><td style="background:' + C.dark + ';border-top:3px solid ' + C.red + ';padding:14px 28px;">' +
      '<span style="font-size:15px;font-weight:700;color:#ffffff;">Classic Fireplace &amp; BBQ Store</span>' +
      '<span style="font-size:13px;color:#aaaaaa;">&nbsp;&nbsp;·&nbsp;&nbsp;' + [created.length ? (created.length === 1 ? 'New online order in Striven' : created.length + ' new online orders in Striven') : '',
        problems.length ? problems.length + ' order' + (problems.length === 1 ? '' : 's') + ' need' + (problems.length === 1 ? 's' : '') + ' attention' : ''].filter(Boolean).join(' · ') + '</span>' +
    '</td></tr>' +
    '<tr><td style="height:20px;line-height:20px;">&nbsp;</td></tr>' +
    attention + created.map(function (c, i) { return card(c, problems.length ? i + 1 : i); }).join('') +
    '<tr><td style="padding:28px 28px 24px;font-size:12px;color:' + C.muted + ';">Automated notification · <a href="' + esc_(sheet) + '" style="color:' + C.muted + ';">Orders sheet</a></td></tr>' +
    '</table></td></tr></table></body></html>';
}

/**
 * Menu: sends the order email for the selected DONE row, built from the real records — the Shopify order and
 * the sales order as Striven has it now (so it also shows whether contact and addresses are on it). Read-only.
 */
function sendTestOrderEmail() {
  const t = readSheet_(SHEETS.ORDERS);
  const rowNum = SpreadsheetApp.getActiveSpreadsheet().getActiveRange().getRow();
  const r = t.rows.filter(function (x) { return x.row === rowNum; })[0];
  if (!r || r['Status'] !== 'DONE' || !r['Striven SO']) throw new Error('Select a DONE row in "' + SHEETS.ORDERS + '" first.');
  if (!CONFIG.NOTIFY_EMAILS) throw new Error('Set CONFIG.NOTIFY_EMAILS first.');
  emailCreatedOrders_([orderSummaryFromStriven_(r)], [], 'TEST: ');
  SpreadsheetApp.getUi().alert('Test email sent to ' + CONFIG.NOTIFY_EMAILS + ' for Shopify ' + r['Shopify Order'] + ' / Striven SO ' + r['Striven SO'] + '.');
}

/** Summary of a created order, read from Striven (sales order) and Shopify (order). */
function orderSummaryFromStriven_(r) {
  const msg = String(r['Message'] || '');
  let soId = Number((/SO id (\d+)/.exec(msg) || [])[1]);
  if (!soId) {
    const found = striven_('post', '/v1/sales-orders/search', { PageIndex: 0, PageSize: 2, Number: String(r['Striven SO']), CustomerId: Number(r['Striven Customer']) }) || {};
    const hits = found.data || found.Data || [];
    if (hits.length !== 1) throw new Error('Could not find Striven sales order ' + r['Striven SO'] + '.');
    soId = Number(hits[0].id || hits[0].Id);
  }
  const so = striven_('get', '/v1/sales-orders/' + soId) || {};
  const o = fetchShopifyOrder_(r['Order ID']);
  const bill = o.billingAddress || o.shippingAddress || {}, ship = o.shippingAddress || bill;
  const lines = (so.lineItems || []).map(function (l) {
    return { qty: Number(l.qty || l.Qty || 0), description: String(l.description || l.Description || (l.item && l.item.name) || ''), price: Number(l.price || l.Price || 0) };
  });
  const want = { contact: Number((/contact (\d+)/.exec(msg) || [])[1]), billToLocation: Number((/bill-to (\d+)/.exec(msg) || [])[1]), shipToLocation: Number((/ship-to (\d+)/.exec(msg) || [])[1]) };
  const missing = Object.keys(want).filter(function (f) { return want[f] && Number((so[f] || {}).id) !== want[f]; });
  const named = function (f) { return so[f] && so[f].name ? so[f].name : ''; };
  return {
    shopifyOrder: r['Shopify Order'], soNumber: so.orderNumber || r['Striven SO'], soId: soId,
    customerName: (so.customer && so.customer.name) || customerName_(o), customerId: (so.customer && so.customer.id) || r['Striven Customer'],
    customerHow: String(r['Customer Match'] || '').split(';')[0],
    contactName: named('contact'), email: o.email || '', phone: o.phone || ship.phone || bill.phone || '',
    billTo: fmtAddress_(bill), shipTo: isPickup_(o) ? 'Pickup' : fmtAddress_(ship),
    type: named('type'), status: named('status'), rep: named('salesRep'),
    lines: lines, pretax: lines.reduce(function (s, l) { return s + l.qty * l.price; }, 0), total: money_(r['Total']),
    partiesMissing: missing, orderDate: o.createdAt, strivenTotal: money_(so.orderTotal),
    track: savedTrack_(r, { customer: Number((so.customer || {}).id) || Number(r['Striven Customer']), contact: Number((so.contact || {}).id) || want.contact,
      billTo: Number((so.billToLocation || {}).id) || want.billToLocation, shipTo: Number((so.shipToLocation || {}).id) || want.shipToLocation, soId: soId, so: so.orderNumber || r['Striven SO'] }, isPickup_(o))
  };
}

/** The NEW/EXISTING tracking saved on the row, or a best reconstruction for orders created before it was saved. */
function savedTrack_(r, ids, pickup) {
  try { if (r['Details']) { const t = JSON.parse(r['Details']); t.ids = Object.assign({}, ids, t.ids || {}); return t; } } catch (e) { /* fall through */ }
  const created = readSheet_(SHEETS.NEW_CUSTOMERS).rows.filter(function (x) { return Number(x['Customer ID']) === Number(ids.customer); })[0];
  const how = String(r['Customer Match'] || '');
  return { customer: created ? 'new' : 'existing', contact: created ? (/profile complete/.test(how) ? 'linked' : 'new') : 'existing',
    billTo: created ? 'new' : 'existing', shipTo: pickup ? 'pickup' : ids.shipTo && ids.shipTo === ids.billTo ? 'same' : created ? 'new' : 'existing', ids: ids };
}



/** Full Shopify order as used for Striven (customer, addresses, shipping, tax, lines). */
function fetchShopifyOrder_(orderId) {
  const o = shopify_('query($id: ID!) { order(id: $id) { id name createdAt email phone note cancelledAt ' +
    'customer { firstName lastName phone } billingAddress { name company address1 address2 city provinceCode zip countryCodeV2 phone } ' +
    'shippingAddress { name company address1 address2 city provinceCode zip countryCodeV2 phone } ' +
    'totalShippingPriceSet { shopMoney { amount } } currentTotalTaxSet { shopMoney { amount } } shippingLines(first: 5) { nodes { title } } ' +
    'lineItems(first: 100) { nodes { sku variant { sku } name title vendor currentQuantity taxable discountedUnitPriceAfterAllDiscountsSet { shopMoney { amount } } } } } }', { id: orderId }).order;
  return o ? tidyOrder_(o) : o;
}

/**
 * Makes sure the sales order carries the wanted contact, bill-to and ship-to: reads it back and, when any differ,
 * updates it (POST /v1/sales-orders with the full order, which Striven treats as an update when it has an id),
 * then reads it again. Returns { updated, missing: [field names Striven still doesn't show] }.
 */
function applyOrderParties_(soId, want) {
  const fields = Object.keys(want).filter(function (f) { return want[f]; });
  const differs = function (so) { return fields.filter(function (f) { return Number(((so || {})[f] || {}).id) !== Number(want[f]); }); };
  let so = striven_('get', '/v1/sales-orders/' + soId) || {};
  let missing = differs(so), updated = false;
  const total = function () { const v = money_(so.orderTotal !== undefined ? so.orderTotal : so.OrderTotal); return v; };
  if (missing.length) {
    fields.forEach(function (f) { so[f] = { id: want[f] }; });
    so.id = Number(soId);
    const saved = striven_('post', '/v1/sales-orders', so) || {};
    const savedId = Number(saved.id || saved.Id);
    if (savedId && savedId !== Number(soId)) {
      throw new Error('Striven saved the update as a NEW sales order (' + (saved.orderNumber || savedId) + ') instead of updating ' + soId + '. Cancel that one in Striven; automatic updates are unsafe.');
    }
    updated = true;
    so = striven_('get', '/v1/sales-orders/' + soId) || {};
    missing = differs(so);
  }
  log_('Sales order ' + soId + ': contact/bill-to/ship-to ' + (missing.length ? 'still missing ' + missing.join(', ') : (updated ? 'set by update' : 'kept on create')) + '.');
  return { updated: updated, missing: missing, orderTotal: total() };
}

/**
 * Menu: re-applies contact, bill-to and ship-to to the sales order on the selected DONE row of "Orders",
 * using the ids recorded in its Message. Changes nothing else.
 */
function reapplyContactAndAddresses() {
  const t = readSheet_(SHEETS.ORDERS);
  const rowNum = SpreadsheetApp.getActiveSpreadsheet().getActiveRange().getRow();
  const r = t.rows.filter(function (x) { return x.row === rowNum; })[0];
  if (!r || r['Status'] !== 'DONE' || !r['Striven SO']) throw new Error('Select a DONE row in "' + SHEETS.ORDERS + '" first.');
  const msg = String(r['Message']);
  const num = function (label) { const m = new RegExp(label + ' (\\d+)').exec(msg); return m ? Number(m[1]) : 0; };
  let soId = num('SO id');
  if (!soId) {
    const found = striven_('post', '/v1/sales-orders/search', { PageIndex: 0, PageSize: 2, Number: String(r['Striven SO']), CustomerId: Number(r['Striven Customer']) }) || {};
    const hits = found.data || found.Data || [];
    if (hits.length !== 1) throw new Error('Could not find exactly one Striven sales order ' + r['Striven SO'] + ' for customer ' + r['Striven Customer'] + '.');
    soId = Number(hits[0].id || hits[0].Id);
  }
  const res = applyOrderParties_(soId, { contact: num('contact'), billToLocation: num('bill-to'), shipToLocation: num('ship-to') });
  const text = res.missing.length ? 'Striven still does not show: ' + res.missing.join(', ') : 'Contact and addresses are now on sales order ' + r['Striven SO'] + '.';
  updateRow_(t, r, { 'Message': msg.replace(/\. (NOT KEPT BY STRIVEN|Contact and addresses confirmed|Re-applied).*$/, '') + '. Re-applied: ' + text, 'Updated': new Date() });
  SpreadsheetApp.getUi().alert(text);
}

/** "Matched by name: <Shopify name> = <Striven name> (#id). " for lines matched without a SKU. */
function nameMatchNote_(lines) {
  const m = lines.filter(function (l) { return l.matchedByName; });
  return m.length ? 'Matched by name — please check: ' + m.map(function (l) { return '"' + l.shopifyName + '" = Striven "' + l.description + '" (#' + l.itemId + ')' + (l.matchWhy && l.matchWhy !== 'no SKU' ? ' (' + l.matchWhy + ')' : ''); }).join('; ') + '. ' : '';
}

/**
 * Striven items for a Shopify SKU. A SKU holding alternatives, such as "F60/CF60", is tried whole first,
 * then each part on its own; the parts must all point to the same item (or only one part be in Striven).
 */
function itemsBySku_(sku, data) {
  const whole = data.itemsBySku[sku_(sku)] || [];
  if (whole.length) return whole;
  const parts = String(sku || '').split(/\s*[\/|,]\s*/).map(sku_).filter(Boolean);
  if (parts.length < 2) return [];
  const ids = [];
  parts.forEach(function (p) { (data.itemsBySku[p] || []).forEach(function (id) { if (ids.indexOf(id) < 0) ids.push(id); }); });
  return ids;
}

/** Normalised item name for matching: case, ™/®, punctuation and a trailing "(CODE)" ignored. */
function nameKey_(v) {
  return String(v || '').toLowerCase().replace(/[™®©]/g, '').replace(/\s*\([^()\s]+\)\s*$/, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Striven items whose name matches the Shopify line: full name (and product title when there is no variant), then without the brand prefix, then all name words within it. */
function itemsByName_(l, data) {
  const vendor = nameKey_(l.vendor);
  // The bare product title leaves out the variant (fuel, colour, size), so it is only used when the line has no variant.
  const names = !l.name || !l.title || nameKey_(l.name) === nameKey_(l.title) ? [l.name, l.title] : [l.name];
  const tries = names.slice();
  names.forEach(function (n) { const k = nameKey_(n); if (vendor && k.indexOf(vendor + ' ') === 0) tries.push(k.slice(vendor.length + 1)); });
  for (let i = 0; i < tries.length; i++) {
    const ids = data.itemsByName[nameKey_(tries[i])] || [];
    if (ids.length) return ids;
  }
  return itemsWithinName_(l, data);
}

/**
 * Striven items whose every name word is in the Shopify name, from the same brand, most specific first:
 * "Gozney Arc XL Pizza Oven - Off Black" → "Arc XL (OFF-BLACK)" (4 words) over "Arc (OFF-BLACK)" (3 words).
 * Returns the single most specific item, or all items tied for most specific (then the line stops for a decision);
 * nothing when the best Striven name covers less than 60% of the Shopify name's words.
 */
/** Words that say what kind of thing a product is: a Striven item must have each one the Shopify product title has. */
const ACCESSORY_WORDS_ = ['cover', 'covers', 'bag', 'mantel', 'door', 'stand', 'peel', 'kit', 'tray', 'rack', 'arch', 'booster', 'gloves', 'cutter', 'server', 'scraper',
  'rocker', 'tongs', 'thermometer', 'basket', 'grid', 'drawer', 'drawers', 'bin', 'case', 'lid', 'brush', 'trim', 'screen', 'guard', 'windguard', 'burner', 'battery'];

function itemsWithinName_(l, data) {
  const vendor = nameKey_(l.vendor).split(' ')[0];
  if (!vendor) return [];   // without a brand on the Shopify line, too loose to be safe
  const have = {};
  [l.name, l.title, l.vendor].forEach(function (n) { nameKey_(n).split(' ').forEach(function (w) { if (w) have[w] = true; }); });
  const kinds = nameKey_(l.title || l.name).split(' ').filter(function (w) { return ACCESSORY_WORDS_.indexOf(w) !== -1; });
  let best = [], bestLen = 1;   // at least 2 words besides the brand
  Object.keys(data.itemsById).forEach(function (id) {
    const it = data.itemsById[id];
    if (nameKey_(it.manufacturer).split(' ')[0] !== vendor) return;
    const words = nameKey_(it.name).split(' ').filter(function (w, i, a) { return w && w !== vendor && a.indexOf(w) === i; });
    if (words.length < bestLen || !words.every(function (w) { return have[w]; })) return;
    if (kinds.some(function (k) { return words.indexOf(k) === -1; })) return;   // "Stand Cover" is not the "Stand"
    if (words.length > bestLen) { best = []; bestLen = words.length; }
    best.push(it.id);
  });
  // The Striven name must cover most of the Shopify name (60% of its words), so "Dome XL" is not taken for "Dome XL … Natural Gas / Black".
  const shopWords = nameKey_(l.name || l.title).split(' ').filter(function (w, i, a) { return w && w !== vendor && a.indexOf(w) === i; });
  return shopWords.length && bestLen / shopWords.length >= 0.6 ? best : [];
}

/**
 * Of several Striven items, the one that fits the Shopify line (product name, variant and title), or null:
 *   1. exactly one item's Item Number appears as a code in the Shopify name ("… Linear Fireplace - CF60");
 *   2. exactly one item's name (or description) equals the Shopify name, ignoring case, ™/®, brand and a trailing "(CODE)";
 *   3. the item whose name + description share the most words with the Shopify name, when clearly ahead of the others.
 */
function pickByName_(l, ids, data) {
  const vendor = nameKey_(l.vendor);
  const shopText = ' ' + [l.name, l.title].map(nameKey_).join(' ') + ' ';
  const words = function (t) { return nameKey_(t).split(' ').filter(function (w) { return w.length > 1 && (!vendor || vendor.split(' ').indexOf(w) === -1); }); };
  const shopWords = words([l.name, l.title].join(' '));
  const items = ids.map(function (id) { return data.itemsById[id] || { id: id }; });
  const one = function (hits, how) { return hits.length === 1 ? { id: hits[0].id, how: how } : null; };
  const byCode = one(items.filter(function (it) { const c = nameKey_(it.number); return c && shopText.indexOf(' ' + c + ' ') !== -1; }), 'item number in the Shopify name');
  if (byCode) return byCode;
  const keys = [l.name, l.title].map(nameKey_).concat([l.name, l.title].map(function (n) { const k = nameKey_(n); return vendor && k.indexOf(vendor + ' ') === 0 ? k.slice(vendor.length + 1) : ''; })).filter(Boolean);
  const byName = one(items.filter(function (it) { return keys.indexOf(nameKey_(it.name)) !== -1; }), 'item name') ||
    one(items.filter(function (it) { return it.description && keys.indexOf(nameKey_(it.description)) !== -1; }), 'item description');
  if (byName) return byName;
  const scored = items.map(function (it) {
    const w = words([it.name, it.description].join(' ')).filter(function (x, i, a) { return a.indexOf(x) === i; });
    const shared = w.filter(function (x) { return shopWords.indexOf(x) !== -1; }).length;
    return { id: it.id, score: w.length ? shared / w.length : 0 };
  }).sort(function (a, b) { return b.score - a.score; });
  return scored[0].score >= 0.5 && scored[0].score - scored[1].score >= 0.25 ? { id: scored[0].id, how: 'closest item name/description' } : null;
}

/**
 * Delivery item for the Shopify shipping charge: CONFIG.SHIPPING_ITEM_BY_TYPE by sales order type name
 * (Item Number from the items tab, or Item Id checked live), else CONFIG.SHIPPING_ITEM_ID. Returns {id, name} | {error}.
 */
function deliveryItem_(typeName, data) {
  const map = CONFIG.SHIPPING_ITEM_BY_TYPE || {};
  const key = Object.keys(map).filter(function (k) { return String(typeName || '').toLowerCase().indexOf(k.toLowerCase()) === 0; })[0];
  const want = key ? map[key] : CONFIG.SHIPPING_ITEM_ID;
  if (!want) return { error: 'no delivery item set for type "' + typeName + '" (CONFIG.SHIPPING_ITEM_BY_TYPE)' };
  if (/^\d+$/.test(String(want))) {
    const id = Number(want);
    if (data.itemsById[id]) return data.itemsById[id];
    data.itemLookups = data.itemLookups || {};
    if (data.itemLookups[id] === undefined) {
      try { const it = striven_('get', '/v1/items/' + id); data.itemLookups[id] = Number(it && (it.id || it.Id)) === id ? { id: id, name: String(it.name || it.Name || 'Item ' + id) } : null; }
      catch (e) { data.itemLookups[id] = null; log_('Delivery item ' + id + ' lookup: ' + e.message); }
    }
    return data.itemLookups[id] || { error: 'delivery item Id ' + id + ' not found in Striven' };
  }
  const ids = data.itemsBySku[sku_(want)] || [];
  if (ids.length === 1) return data.itemsById[ids[0]];
  return { error: 'delivery item "' + want + '" ' + (ids.length ? 'matches ' + ids.length + ' Striven items' : 'is not in the Striven items tab; use its Item Id instead (from its Striven page link)') + ' for type "' + typeName + '"' };
}


/* ---------------- Customer matching ---------------- */

const NEW_CUSTOMER_HEADERS = ['Customer ID', 'Name', 'Email', 'Phone', 'Address 1', 'Postal Code', 'Created', 'Shopify Order'];

/**
 * Builds lookups from the Striven data tabs, plus customers this project created since
 * (kept in "Created Customers" until the Striven data catches up).
 */
function loadStrivenLookups_() {
  const data = { itemsBySku: {}, itemsById: {}, itemsByName: {}, byEmail: {}, byPhone: {}, byAddress: {} };
  const add = function (map, key, id) { if (!key || !id) return; map[key] = map[key] || []; if (map[key].indexOf(id) === -1) map[key].push(id); };
  const all = strivenItems_();
  all.forEach(function (it) { if (it.id) data.itemsById[it.id] = it; });
  data.itemsByName = {};
  all.forEach(function (it) { const k = nameKey_(it.name); if (k && it.id) add(data.itemsByName, k, it.id); });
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

/**
 * Looks the email up among Striven contacts (POST /v1/contacts/search). Striven allows one contact per email,
 * so this finds customers the report tabs miss. Returns { customerId } when the contact belongs to exactly one
 * active customer, { ambiguous } for several, { orphanContactId } for a contact with no customer, or {}.
 */
function findByContactEmail_(email) {
  email = email_(email);
  if (!email) return {};
  const res = striven_('post', '/v1/contacts/search', { Email: email, PageIndex: 0, PageSize: 5 }) || {};
  const hits = (res.data || res.Data || []).filter(function (c) { return c.active !== false && c.Active !== false; });
  if (!hits.length) return {};
  const customers = {}, orphans = [];
  hits.forEach(function (h) {
    const c = striven_('get', '/v1/contacts/' + (h.id || h.Id)) || {};
    const assoc = (c.customerAssociations || []).filter(function (a) { return a && a.customer && a.customer.id && a.active !== false; });
    if (!assoc.length) orphans.push(Number(c.id || h.id || h.Id));
    assoc.forEach(function (a) { customers[a.customer.id] = a.customer.name || ''; });
  });
  const ids = Object.keys(customers).map(Number);
  if (ids.length === 1) return { customerId: ids[0], customerName: customers[ids[0]], how: 'matched by email (Striven contact)' };
  if (ids.length > 1) return { ambiguous: 'email belongs to contacts of ' + ids.length + ' Striven customers: ' + ids.join(', ') };
  return { orphanContactId: orphans[0] };
}

/**
 * Creates a complete customer in one call (POST /v1/customers/create): name, email (creates the primary
 * contact), phone, bill-to and ship-to locations, status. An existing contact with this email that has no
 * customer is linked instead, because Striven allows only one contact per email.
 * Returns { id, contactId, billToId, shipToId }.
 */
function createCustomer_(o, data, orphanContactId) {
  const tpl = templateCustomer_();
  const bill = o.billingAddress || o.shippingAddress || {};
  const ship = o.shippingAddress || o.billingAddress || {};
  const company = String(bill.company || '').trim();
  const first = (o.customer && o.customer.firstName) || String(bill.name || '').split(' ')[0] || customerName_(o);
  const last = (o.customer && o.customer.lastName) || String(bill.name || '').split(' ').slice(1).join(' ');
  const phone = phone_(o.phone || (o.customer && o.customer.phone) || ship.phone || bill.phone);
  const body = { FirstName: first, LastName: last, IsConsumerAccount: !company, Status: { Id: tpl.statusId } };
  if (company) body.CustomerName = company;
  const cf = newCustomerCustomFields_();
  if (cf.length) body.CustomFields = cf;
  if (!orphanContactId && email_(o.email)) body.Email = email_(o.email);
  if (phone) { body.CountryDialCode = 1; body.Phone = phoneText_(o.phone || (o.customer && o.customer.phone) || ship.phone || bill.phone); }
  if (bill.address1) {
    body.PrimaryLocation = location_(bill, customerName_(o));
    body.BillToLocation = location_(bill, customerName_(o));
    if (ship.address1 && address_(ship.address1, ship.zip) !== address_(bill.address1, bill.zip)) body.ShipToLocation = location_(ship, 'Ship to - ' + ship.address1);
    else body.ShipToSameAsBillTo = true;
  }
  const c = striven_('post', '/v1/customers/create', body) || {};
  const id = Number(c.id || c.Id);
  if (!id) throw new Error('Striven did not return a new customer ID.');
  const out = { id: id, contactId: Number(c.primaryContact && c.primaryContact.id) || 0,
    billToId: Number(c.billToLocation && c.billToLocation.id) || 0, shipToId: Number(c.shipToLocation && c.shipToLocation.id) || 0 };
  out.contactTag = out.contactId ? 'new' : '';
  if (orphanContactId) { associateContact_(orphanContactId, id); out.contactId = orphanContactId; out.contactTag = 'linked'; }
  if (out.billToId) LOC_CREATED_[out.billToId] = true;
  if (out.shipToId) LOC_CREATED_[out.shipToId] = true;
  ensureMobilePhones_(id, out.contactId);

  // Remember the new customer at once so this customer's next order matches it.
  const remember = function (map, key) { if (key) map[key] = [id]; };
  remember(data.byEmail, email_(o.email));
  remember(data.byPhone, phone);
  remember(data.byAddress, address_(ship.address1, ship.zip));
  remember(data.byAddress, address_(bill.address1, bill.zip));
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEETS.NEW_CUSTOMERS) || writeSheet_(SHEETS.NEW_CUSTOMERS, NEW_CUSTOMER_HEADERS, []);
  sh.appendRow([id, customerName_(o), o.email || '', phone, ship.address1 || '', ship.zip || '', new Date(), o.name]);
  markProfileComplete_(id, out);
  log_('Created Striven customer ' + id + ' for ' + o.name + ' (contact ' + (out.contactId || '-') + ', bill-to ' + (out.billToId || '-') + ', ship-to ' + (out.shipToId || '-') + ').');
  return out;
}

/**
 * CONFIG.NEW_CUSTOMER_CUSTOM_FIELDS as Striven custom field values. List fields use the id of the choice named
 * by `answer` (definitions read from the template customer's custom fields, then cached).
 */
function newCustomerCustomFields_() {
  const wanted = CONFIG.NEW_CUSTOMER_CUSTOM_FIELDS || [];
  if (!wanted.length) return [];
  const p = PropertiesService.getScriptProperties(), key = 'NEW_CUSTOMER_CF_' + CONFIG.TEMPLATE_CUSTOMER_ID + '_' + JSON.stringify(wanted);
  if (p.getProperty(key)) return JSON.parse(p.getProperty(key));
  const defs = striven_('get', '/v1/customers/' + CONFIG.TEMPLATE_CUSTOMER_ID + '/custom-fields') || [];
  const list = Array.isArray(defs) ? defs : (defs.data || defs.Data || []);
  const out = wanted.map(function (w) {
    const def = list.filter(function (d) { return Number(d.id || d.Id) === Number(w.id); })[0];
    if (!def) throw new Error('Customer custom field ' + w.id + ' not found on template customer ' + CONFIG.TEMPLATE_CUSTOMER_ID + '.');
    const sourceId = Number(def.sourceId || def.SourceId) || 0;
    let value = String(w.answer);
    if (sourceId) {
      const choice = listItems_(sourceId).filter(function (i) { return i.name.trim().toLowerCase() === String(w.answer).trim().toLowerCase(); })[0];
      if (!choice) throw new Error('Customer custom field ' + w.id + ' (' + (def.name || def.Name) + ') has no choice "' + w.answer + '".');
      value = String(choice.id);
    }
    return { Id: Number(w.id), Value: value };
  });
  p.setProperty(key, JSON.stringify(out));
  log_('New customers get custom fields: ' + wanted.map(function (w) { return w.id + ' = ' + w.answer; }).join(', ') + '.');
  return out;
}

/** Striven Location (customer create): address fields plus a location name. */
function location_(a, name) {
  const ad = strivenAddress_(a);
  return { LocationName: name, Address1: ad.address1, Address2: ad.address2, City: ad.city, State: ad.state, PostalCode: ad.postalCode, Country: ad.country };
}

function formatPhone_(d) { return '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6); }

/** POST /v1/contacts/{id}/associate-customer — links a contact as the customer's primary contact. */
function associateContact_(contactId, customerId) {
  striven_('post', '/v1/contacts/' + contactId + '/associate-customer', { Customer: { Id: customerId }, IsPrimary: true, Active: true });
  log_('Linked Striven contact ' + contactId + ' to customer ' + customerId + ' as primary contact.');
}

/**
 * Sets phone type Mobile on the new customer's and contact's phones (customers/create takes a plain phone).
 * Uses the documented create-or-update POSTs. A failure here is only logged: the profile is otherwise complete.
 */
function ensureMobilePhones_(customerId, contactId) {
  const typeId = templateCustomer_().phoneTypeId;
  if (!typeId) return;
  const fix = function (record) {
    let changed = false;
    (record.phones || []).forEach(function (ph) { if (!ph.phoneType || Number(ph.phoneType.id) !== typeId) { ph.phoneType = { id: typeId }; changed = true; } });
    return changed;
  };
  try {
    const cust = striven_('get', '/v1/customers/' + customerId);
    if (cust && fix(cust)) striven_('post', '/v1/customers', cust);
    if (contactId) {
      const contact = striven_('get', '/v1/contacts/' + contactId);
      if (contact && fix(contact)) striven_('post', '/v1/contacts', contact);
    }
  } catch (e) { log_('Warning: could not set phone type Mobile for customer ' + customerId + ': ' + e.message); }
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
  return { phoneType: { id: tpl.phoneTypeId }, number: phoneText_(raw), isPreferred: true, active: true };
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
 * Completes a customer this project created earlier without a full profile (e.g. 63491): primary contact,
 * bill-to and ship-to locations (POST /v1/customers/{id}/location), set on the customer. Each step checks
 * what exists first, so re-running only fills gaps. Returns { contactId, billToId, shipToId }.
 */
function completeCustomer_(customerId, o) {
  const existing = striven_('get', '/v1/customers/' + customerId) || {};
  const name = String(existing.name || existing.Name || customerName_(o)).trim();
  const bill = o.billingAddress || o.shippingAddress || {};
  const ship = o.shippingAddress || o.billingAddress || {};
  const out = {};

  // 1. Primary contact: the contact with this email if there is one (Striven allows one per email).
  const found = findByContactEmail_(o.email);
  if (found.customerId && found.customerId !== customerId) {
    throw new Error('Email already belongs to a contact of Striven customer ' + found.customerId + (found.customerName ? ' (' + found.customerName + ')' : '') +
      '. This may be the existing customer: type that ID in "Striven Customer" and set Status to NEW (customer ' + customerId + ' can then be removed in Striven).');
  }
  if (found.ambiguous) throw new Error(found.ambiguous + '. Link the right contact in Striven, then set Status to NEW.');
  const contacts = striven_('get', '/v1/customers/' + customerId + '/contacts');
  const list = Array.isArray(contacts) ? contacts : (contacts && (contacts.data || contacts.Data)) || [];
  if (found.orphanContactId) { associateContact_(found.orphanContactId, customerId); out.contactId = found.orphanContactId; out.contactTag = 'linked'; }
  else if (found.customerId === customerId) { out.contactId = Number((list[0] || {}).id || (list[0] || {}).Id) || 0; out.contactTag = 'existing'; }
  else if (list.length) { out.contactId = Number(list[0].id || list[0].Id); out.contactTag = 'existing'; }
  else {
    const phone = phoneEntry_(o.phone || (o.customer && o.customer.phone) || ship.phone || bill.phone);
    const contact = { FirstName: (o.customer && o.customer.firstName) || String(bill.name || name).split(' ')[0],
      LastName: (o.customer && o.customer.lastName) || String(bill.name || name).split(' ').slice(1).join(' ') };
    if (email_(o.email)) contact.Emails = [{ Email: email_(o.email), IsPrimary: true, Active: true }];
    if (phone) contact.Phones = [{ PhoneType: { Id: phone.phoneType.id }, Number: phone.number, IsPreferred: true, Active: true }];
    const c = striven_('post', '/v1/contacts', contact) || {};
    out.contactId = Number(c.id || c.Id);
    if (!out.contactId) throw new Error('Striven did not return the new contact ID.');
    associateContact_(out.contactId, customerId);
    out.contactTag = 'new';
  }

  // 2. Locations.
  const rows = customerLocations_(customerId);
  const ensureLoc = function (a, label, primary) { return ensureLocation_(customerId, rows, a, label, primary); };
  out.billToId = ensureLoc(bill, name, true);
  out.shipToId = address_(ship.address1, ship.zip) === address_(bill.address1, bill.zip) ? out.billToId : ensureLoc(ship, 'Ship to - ' + (ship.address1 || ''), false);

  // 3. Bill-to/ship-to defaults on the customer (POST /v1/customers = full update). The sales order gets them either way.
  try {
    const cust = striven_('get', '/v1/customers/' + customerId);
    if (cust && ((out.billToId && Number((cust.billToLocation || {}).id) !== out.billToId) || (out.shipToId && Number((cust.shipToLocation || {}).id) !== out.shipToId))) {
      if (out.billToId) cust.billToLocation = { id: out.billToId };
      if (out.shipToId) cust.shipToLocation = { id: out.shipToId };
      striven_('post', '/v1/customers', cust);
    }
  } catch (e) { log_('Warning: could not set bill-to/ship-to defaults on customer ' + customerId + ': ' + e.message); }
  ensureMobilePhones_(customerId, out.contactId);
  markProfileComplete_(customerId, out);
  return out;
}

/** The customer's locations (GET /v1/customers/{id}/locations). */
function customerLocations_(customerId) {
  const locs = striven_('get', '/v1/customers/' + customerId + '/locations') || {};
  return (Array.isArray(locs) ? locs : (locs.data || locs.Data || [])).slice();
}

/** The location in `rows` with the same street and postal code as Shopify address `a`, or null. */
function findLocation_(rows, a) {
  const key = address_(a.address1, a.zip);
  return rows.filter(function (l) {
    const ad = l.address || l.Address || {};
    const zip = ad.postalCode || ad.PostalCode;
    return key && (address_(ad.address1 || ad.Address1, zip) === key || fullAddress_(ad.fullAddress || ad.FullAddress, zip) === key);
  })[0] || null;
}

/** Id of the location for address `a`, adding it (POST /v1/customers/{id}/location) when the customer doesn't have it. */
function ensureLocation_(customerId, rows, a, label, primary) {
  const hit = findLocation_(rows, a);
  if (hit) return Number(hit.id || hit.Id);
  if (!a.address1) return 0;
  const ad = strivenAddress_(a);
  const l = striven_('post', '/v1/customers/' + customerId + '/location', { Id: 0, Name: label, IsPrimary: !!primary,
    Address: { Address1: ad.address1, Address2: ad.address2, City: ad.city, State: ad.state, PostalCode: ad.postalCode, Country: ad.country } }) || {};
  const id = Number(l.id || l.Id);
  if (!id) throw new Error('Striven did not return the new location ID.');
  rows.push({ id: id, address: { address1: ad.address1, postalCode: ad.postalCode } });
  LOC_CREATED_[id] = true;
  log_('Added location ' + id + ' "' + label + '" to customer ' + customerId + '.');
  return id;
}

/**
 * Contact for an existing customer's sales order: the customer's contact with the buyer's email
 * (POST /v1/contacts/search), otherwise the customer's primary contact. Read-only.
 * Returns { id, how } (id 0 when the customer has no contact).
 */
function orderContact_(customerId, o) {
  const email = email_(o.email);
  if (email) {
    const res = striven_('post', '/v1/contacts/search', { Email: email, PageIndex: 0, PageSize: 5 }) || {};
    const hits = res.data || res.Data || [];
    for (let i = 0; i < hits.length; i++) {
      const c = striven_('get', '/v1/contacts/' + (hits[i].id || hits[i].Id)) || {};
      const mine = (c.customerAssociations || []).some(function (a) { return a && a.customer && Number(a.customer.id) === Number(customerId) && a.active !== false; });
      if (mine) return { id: Number(c.id || hits[i].id || hits[i].Id), how: 'buyer\'s email' };
    }
  }
  const cust = striven_('get', '/v1/customers/' + customerId) || {};
  const primary = Number((cust.primaryContact || {}).id) || 0;
  return { id: primary, how: primary ? 'primary contact' : 'none on customer' };
}

/** "contact …" for the TEST message. */
function contactPlan_(match, o, orphanContactId) {
  if (!match.id) return 'contact ' + (orphanContactId ? orphanContactId + ' (existing, linked)' : 'new (' + (email_(o.email) || 'no email') + ')');
  if (incompleteCreatedCustomers_()[match.id]) return 'contact from completed profile';
  const c = orderContact_(match.id, o);
  return 'contact ' + (c.id ? c.id + ' (' + c.how + ')' : 'none on customer');
}

/** "bill-to …, ship-to …" for the TEST message. */
function addressPlan_(o) {
  const bill = o.billingAddress || o.shippingAddress || {}, ship = o.shippingAddress || bill;
  const fmt = function (a) { return a.address1 ? '"' + [a.address1, a.city, postal_(a.zip)].filter(Boolean).join(', ') + '"' : 'customer default'; };
  return 'bill-to ' + fmt(bill) + ', ship-to ' + (isPickup_(o) ? 'same as bill-to (pickup)' : fmt(ship));
}

/** True when the Shopify order is a local pickup. */
function isPickup_(o) {
  return ((o.shippingLines && o.shippingLines.nodes) || []).some(function (l) { return /pick\s*-?\s*up/i.test(l.title || ''); });
}

/**
 * Bill-to and ship-to for the sales order of an existing customer: the locations matching the Shopify billing
 * and delivery addresses. Bill-to falls back to the customer's default; a delivery address the customer doesn't
 * have yet is added as a new location (nothing existing is changed). Pickup orders use the bill-to as ship-to.
 */
function orderLocations_(customerId, o) {
  const rows = customerLocations_(customerId);
  const cust = striven_('get', '/v1/customers/' + customerId) || {};
  const bill = o.billingAddress || o.shippingAddress || {}, ship = o.shippingAddress || o.billingAddress || {};
  const billHit = findLocation_(rows, bill);
  const billToId = billHit ? Number(billHit.id || billHit.Id) : Number((cust.billToLocation || {}).id) || ensureLocation_(customerId, rows, bill, String(cust.name || customerName_(o)), false);
  const shipToId = isPickup_(o) ? billToId : (ship.address1 ? ensureLocation_(customerId, rows, ship, 'Ship to - ' + ship.address1, false) : Number((cust.shipToLocation || {}).id) || billToId);
  return { billToId: billToId, shipToId: shipToId };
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
    customerNotes: { notesText: o.note || '' },
    internalNotes: { notesText: internalNotes_(o) },
    lineItems: lines.map(function (l) {
      const li = { item: { id: l.itemId }, description: l.description, qty: l.qty, price: l.price, taxable: l.taxable !== false };
      if (!l.isShipping && ex.lineInventoryLocation) li.inventoryLocation = ref_(ex.lineInventoryLocation);
      if (ex.lineClass) li['class'] = ref_(ex.lineClass);
      return li;
    })
  };
  EXAMPLE_ORDER_FIELDS.forEach(function (f) { if (ex[f]) body[f] = ref_(ex[f]); });
  const cf = orderCustomFields_(o, ex);
  if (cf.length) body.customFields = cf.map(function (f) { return { id: f.id, value: f.value }; });
  return body;
}

/** Striven sales order status IDs, as verified by cf_taskmapping against their names. */
const STATUS_NAMES_ = { 19: 'Quoted', 22: 'Approved', 25: 'In Progress' };

/**
 * Required custom fields for this order: the example order's answers, except "Pickup or Delivery or Install?",
 * which follows the Shopify shipping method (local pickup → Pickup, otherwise Delivery).
 * Throws before anything is created when a required field has no usable value.
 */
function orderCustomFields_(o, ex) {
  const pickup = isPickup_(o);
  return (ex.customFields || []).map(function (f) {
    let value = f.value, text = f.valueText;
    if (/pick\s*-?\s*up|deliver/i.test(f.name) && f.sourceId) {
      const want = pickup ? /^\s*pick\s*-?\s*up/i : /^\s*deliver/i;
      const choice = listItems_(f.sourceId).filter(function (i) { return want.test(i.name); })[0];
      if (choice) { value = String(choice.id); text = choice.name; }
    }
    if (value === null || value === undefined || value === '') {
      throw new Error('Required custom field "' + f.name + '" (Id ' + f.id + ') has no value on example sales order ' + ex.exampleId + '. Fill it in on that order, or choose another example.');
    }
    return { id: f.id, name: f.name, value: String(value), text: text || String(value) };
  });
}

/** Choices of a Striven custom list (GET /v1/custom-lists/{id}/list-items), cached. */
function listItems_(listId) {
  const p = PropertiesService.getScriptProperties(), key = 'CUSTOM_LIST_' + listId;
  if (p.getProperty(key)) return JSON.parse(p.getProperty(key));
  const r = striven_('get', '/v1/custom-lists/' + listId + '/list-items') || {};
  const items = (Array.isArray(r) ? r : (r.data || r.Data || [])).filter(function (i) { return i.active !== false; })
    .map(function (i) { return { id: Number(i.id || i.Id), name: String(i.name || i.Name || '') }; });
  p.setProperty(key, JSON.stringify(items));
  return items;
}

/** Internal note: Shopify tax, customer contact details and ship-to address (Note object, NotesText). */
function internalNotes_(o) {
  const a = o.shippingAddress || {};
  return ['From Shopify ' + o.name + '. Shopify tax: ' + money_(o.currentTotalTaxSet.shopMoney.amount).toFixed(2) + '.',
    'Customer: ' + [customerName_(o), o.email, o.phone || a.phone].filter(Boolean).join(', '),
    a.address1 ? 'Ship to: ' + [a.name, a.address1, a.address2, a.city, a.provinceCode, postal_(a.zip)].filter(Boolean).join(', ') : ''].filter(Boolean).join('\n');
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
  const key = 'SO_EXAMPLE_V3_' + exampleId;
  if (p.getProperty(key)) return JSON.parse(p.getProperty(key));
  const so = striven_('get', '/v1/sales-orders/' + exampleId) || {};
  const pickRef = function (v) { const id = Number(v && (v.id || v.Id)); return id ? { id: id, name: String(v.name || v.Name || '') } : null; };
  const ex = { exampleId: exampleId };
  EXAMPLE_ORDER_FIELDS.forEach(function (f) { const r = pickRef(so[f]); if (r) ex[f] = r; });
  // Required custom fields (e.g. "Is Pre-Inspection needed??", "Pickup or Delivery or Install?") with the example's answers.
  ex.customFields = (so.customFields || so.CustomFields || []).filter(function (f) { return f && (f.isRequired || f.IsRequired); }).map(function (f) {
    return { id: Number(f.id || f.Id), name: String(f.name || f.Name || ''), sourceId: Number(f.sourceId || f.SourceId) || 0,
      fieldType: String((f.fieldType || f.FieldType || {}).name || ''), value: f.value !== undefined ? f.value : f.Value, valueText: String(f.valueText || f.ValueText || '') };
  });
  const productLine = (so.lineItems || []).filter(function (l) { return l && l.inventoryLocation && pickRef(l.inventoryLocation); })[0] || (so.lineItems || [])[0] || {};
  ex.lineInventoryLocation = pickRef(productLine.inventoryLocation);
  ex.lineClass = pickRef(productLine['class']);
  if (!ex.type) throw new Error('Example sales order ' + exampleId + ' has no type.');
  p.setProperty(key, JSON.stringify(ex));
  log_('Standard fields from sales order ' + exampleId + ': ' + describeExample_(ex));
  return ex;
}

function describeOrderFields_(o, ex) {
  const cf = orderCustomFields_(o, ex).map(function (f) { return f.name + ' "' + f.text + '"'; });
  return describeExample_(ex) + (cf.length ? '; ' + cf.join(', ') : '');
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


/* ---------------- Products without a SKU: suggest the Striven Item Number, set it on approval ---------------- */

const SKU_HEADERS = ['Product', 'Variant', 'Vendor', 'Shopify Price', 'Item Number', 'Striven Item', 'Striven Price', 'Found By', 'Set SKU?', 'Status', 'Updated', 'Variant ID'];

/**
 * Menu: lists active Shopify variants with a blank SKU and the Striven item each one matches by name (same rules as
 * the order sync: exact name, then the most specific same-brand item whose name words are all in the Shopify name).
 * Nothing changes in Shopify. Tick "Set SKU?" on the right rows (type a different Item Number first if needed),
 * then use "Set ticked SKUs in Shopify". `vendorFilter` (optional) limits the list, e.g. 'Gozney'.
 */
function suggestSkus(vendorFilter) {
  const want = typeof vendorFilter === 'string' ? vendorFilter.trim().toLowerCase() : '';
  const all = strivenItems_(), data = { itemsById: {}, itemsByName: {} };
  all.forEach(function (it) { if (!it.id) return; data.itemsById[it.id] = it; const k = nameKey_(it.name); if (k) (data.itemsByName[k] = data.itemsByName[k] || []).push(it.id); });
  const rows = [];
  let after = null;
  do {
    const conn = shopify_('query($after: String) { productVariants(first: 100, after: $after) { nodes { id sku title price product { title vendor status } } pageInfo { hasNextPage endCursor } } }', { after: after }).productVariants;
    conn.nodes.forEach(function (v) {
      if (String(v.sku || '').trim() || v.product.status !== 'ACTIVE') return;
      if (want && String(v.product.vendor || '').toLowerCase().indexOf(want) === -1) return;
      const variant = v.title && v.title !== 'Default Title' ? v.title : '';
      const line = { sku: '', name: v.product.title + (variant ? ' - ' + variant : ''), title: v.product.title, vendor: v.product.vendor };
      const ids = itemsByName_(line, data).filter(function (id) { return String(data.itemsById[id].number || '').trim(); });
      const one = ids.length === 1 ? data.itemsById[ids[0]] : null;
      rows.push({ 'Product': v.product.title, 'Variant': variant, 'Vendor': v.product.vendor || '', 'Shopify Price': money_(v.price),
        'Item Number': one ? one.number : '', 'Striven Item': one ? one.name : ids.map(function (id) { return data.itemsById[id].number + ' ' + data.itemsById[id].name; }).join('; '),
        'Striven Price': one && one.price !== null ? one.price : '', 'Found By': one ? 'name — please check' : ids.length ? ids.length + ' possible items: type the right Item Number' : 'no match: type the Item Number',
        'Set SKU?': false, 'Status': '', 'Updated': '', 'Variant ID': v.id });
    });
    after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (after);
  rows.sort(function (a, b) { return (b['Item Number'] ? 1 : 0) - (a['Item Number'] ? 1 : 0) || String(a['Product']).localeCompare(String(b['Product'])); });
  writeSheet_(SHEETS.SKUS, SKU_HEADERS, rows).getRange(2, SKU_HEADERS.indexOf('Set SKU?') + 1, Math.max(rows.length, 1), 1).insertCheckboxes();
  log_('SKU suggestions: ' + rows.length + ' variant(s) without a SKU' + (want ? ' (vendor ' + want + ')' : '') + ', ' + rows.filter(function (r) { return r['Item Number']; }).length + ' with a Striven match.');
  return rows.length;
}

/** Menu: suggestSkus for one vendor, asked for in a prompt. */
function suggestSkusForVendor() {
  const v = SpreadsheetApp.getUi().prompt('Vendor (as in Shopify, e.g. Gozney):').getResponseText();
  return suggestSkus(v);
}

/**
 * Menu: sets the Item Number as the Shopify SKU on every ticked row. Checks first that the Item Number is exactly one
 * Striven item and that the variant still has no SKU (an existing SKU is never overwritten); reads the SKU back after.
 */
function pushSkus() {
  const t = readSheet_(SHEETS.SKUS);
  const bySku = strivenItemsBySku_();
  let done = 0;
  t.rows.filter(function (r) { return r['Set SKU?'] === true && !/^Set/.test(r['Status']); }).forEach(function (r) {
    let status;
    try {
      const num = String(r['Item Number'] || '').trim(), list = bySku[sku_(num)] || [];
      if (!num) status = 'Skipped: no Item Number';
      else if (list.length !== 1) status = 'Skipped: Item Number ' + num + (list.length ? ' is on ' + list.length + ' Striven items' : ' not in Striven');
      else {
        const live = shopify_('query($id: ID!) { productVariant(id: $id) { id sku product { id } } }', { id: r['Variant ID'] }).productVariant;
        if (!live) status = 'Skipped: variant no longer exists';
        else if (String(live.sku || '').trim()) status = 'Skipped: already has SKU ' + live.sku;
        else {
          const res = shopify_('mutation($p: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $p, variants: $v) { userErrors { message } } }',
            { p: live.product.id, v: [{ id: live.id, inventoryItem: { sku: num } }] }).productVariantsBulkUpdate;
          if (res.userErrors.length) status = 'Error: ' + res.userErrors.map(function (e) { return e.message; }).join('; ');
          else {
            const back = shopify_('query($id: ID!) { productVariant(id: $id) { sku } }', { id: live.id }).productVariant;
            status = back && sku_(back.sku) === sku_(num) ? 'Set to ' + num : 'Error: read-back shows "' + (back && back.sku) + '"';
          }
        }
      }
    } catch (e) { status = 'Error: ' + e.message; }
    if (/^Set/.test(status)) done++;
    updateRow_(t, r, { 'Status': status, 'Updated': new Date() });
  });
  log_('SKUs set in Shopify: ' + done + '.');
  try { SpreadsheetApp.getUi().alert(done + ' SKU(s) set in Shopify. See the Status column.'); } catch (e) { /* run from editor */ }
  return done;
}


/* ---------------- Normalising ---------------- */

function customerName_(o) {
  const a = o.billingAddress || o.shippingAddress || {};
  return a.company || [o.customer && o.customer.firstName, o.customer && o.customer.lastName].filter(Boolean).join(' ') || a.name || o.email || o.name;
}
function email_(v) { const s = String(v || '').trim().toLowerCase(); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) ? s : ''; }
function phone_(v) { const d = phoneSplit_(v).main.replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; }

/** Number and extension: "+1 905-555-1234 x3" → { main: "+1 905-555-1234", ext: "3" }. */
function phoneSplit_(v) {
  const s = String(v || '').trim(), m = s.match(/^(.*?\d)\s*(?:,|;|#|x|ext\.?|extension)\s*(\d{1,6})$/i);
  return m && m[1].replace(/\D/g, '').length >= 10 ? { main: m[1], ext: m[2] } : { main: s, ext: '' };
}

/** Phone as staff write it in Striven: "(905) 555-1234", plus " ext. 3" when there is one; other numbers as typed. */
function phoneText_(v) {
  const d = phone_(v), ext = phoneSplit_(v).ext;
  return d ? formatPhone_(d) + (ext ? ' ext. ' + ext : '') : String(v || '').trim();
}

/*
 * Formats only — the words are kept exactly as the customer typed them (no abbreviating, no words added).
 * A word typed ALL IN CAPITALS or all in lower case gets normal capitals; a word with mixed capitals
 * ("McQuade", "DeSouza", "iPhone") is left as typed. Postal code "A1A 1A1", email lower case, spaces tidied.
 */
const KEEP_UPPER_ = ['N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW', 'PO', 'RR', 'II', 'III', 'IV', 'BC', 'ON', 'QC', 'AB', 'MB', 'SK', 'NS', 'NB', 'NL', 'PE', 'YT', 'NT', 'NU'];
const KEEP_LOWER_ = ['on', 'the', 'of', 'de', 'du', 'des', 'la', 'le', 'les', 'by', 'in', 'and', 'sur', 'aux'];

function tidyCase_(v, kind) {
  const text = String(v === null || v === undefined ? '' : v).replace(/\s+/g, ' ').trim();
  return text.split(' ').map(function (w, i) {
    if (!/[a-z]/i.test(w)) return w;
    const letters = w.replace(/[^a-z]/gi, '');
    if (letters !== letters.toUpperCase() && letters !== letters.toLowerCase()) return w;          // mixed capitals: as typed
    if (/\d/.test(w)) return /^\d+(st|nd|rd|th)$/i.test(w) ? w.toLowerCase() : w.toUpperCase();  // 1st, 2B, 57D
    if (kind !== 'name' && i > 0 && KEEP_UPPER_.indexOf(w.toUpperCase().replace(/\.$/, '')) !== -1) return w.toUpperCase(); // directions, PO, RR
    if (kind === 'name' && letters.length <= 2 && letters === letters.toUpperCase()) return w;       // initials: J, JP
    return w.toLowerCase().split('-').map(function (part, j) {
      if (kind === 'place' && (i > 0 || j > 0) && KEEP_LOWER_.indexOf(part) !== -1) return part;    // Niagara-on-the-Lake
      return part.replace(/^([^a-z]*)([a-z])/, function (m0, pre, c) { return pre + c.toUpperCase(); })
        .replace(/^(\W*[a-z])'([a-z])/i, function (m0, a, b) { return a + "'" + b.toUpperCase(); })     // O'Neill, D'Souza
        .replace(/^(\W*mc)([a-z])/i, function (m0, a, b) { return kind === 'name' ? a + b.toUpperCase() : m0; }); // McDonald
    }).join('-');
  }).join(' ');
}

function tidyAddress_(a) {
  if (!a) return a;
  const out = Object.assign({}, a);
  out.name = tidyCase_(a.name, 'name');
  out.company = String(a.company || '').replace(/\s+/g, ' ').trim();   // company names kept as typed
  out.address1 = tidyCase_(a.address1, 'street');
  out.address2 = tidyCase_(a.address2, 'street');
  out.city = tidyCase_(a.city, 'place');
  out.provinceCode = String(a.provinceCode || '').trim().toUpperCase();
  out.zip = postal_(a.zip);
  out.phone = a.phone ? phoneText_(a.phone) : a.phone;
  return out;
}

/** The Shopify order with names, addresses, phone and email in the standard formats. */
function tidyOrder_(o) {
  o.email = email_(o.email) || String(o.email || '').trim();
  if (o.customer) {
    o.customer.firstName = tidyCase_(o.customer.firstName, 'name');
    o.customer.lastName = tidyCase_(o.customer.lastName, 'name');
  }
  if (o.phone) o.phone = phoneText_(o.phone);
  o.billingAddress = tidyAddress_(o.billingAddress);
  o.shippingAddress = tidyAddress_(o.shippingAddress);
  return o;
}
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
