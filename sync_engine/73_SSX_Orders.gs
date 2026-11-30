/************************************************************
 * APPS SCRIPT: 73_SSX_Orders.gs
 * PROJECT: Shopify-Striven Bridge — Sync Engine (SSX)
 *
 * Purpose:
 * Shopify -> Striven order pipeline as an explicit, idempotent
 * queue (issue #65):
 *
 *   ingest (updated_at cursor) -> evaluate (fresh read, validate,
 *   resolve items + customer) -> [approve] -> duplicate check ->
 *   create -> read-back verify -> Shopify writeback tag
 *
 * Idempotency:
 * - One queue row per Shopify order GID (SSX_Orders).
 * - Before EVERY create (including crash recovery from PUSHING), the
 *   engine looks for an existing Striven SO: Shopify tag
 *   `striven-so-<number>`, then a Striven search for the customer's
 *   orders whose OrderName carries the marker `Shopify <name>`.
 *   An incomplete search blocks the create.
 * - Orders created before SSX_CUTOVER_AT belong to the legacy bridge
 *   and are never written by SSX.
 *
 * Failure classes:
 * - TRANSPORT -> RETRY with exponential backoff, then FAILED.
 * - BUSINESS  -> NEEDS_REVIEW before create; FAILED if Striven
 *   rejects a create.
 * - ACCESS    -> stops the run and alerts (every order would fail).
 ************************************************************/

const SSX_ORDER_FRAGMENT_ = [
  'fragment SsxOrder on Order {',
  '  id name legacyResourceId createdAt updatedAt cancelledAt test email phone tags note',
  '  displayFinancialStatus currencyCode',
  '  customer { id firstName lastName }',
  '  shippingAddress { name company address1 address2 city provinceCode zip countryCodeV2 phone }',
  '  currentSubtotalPriceSet { shopMoney { amount } }',
  '  currentTotalTaxSet { shopMoney { amount } }',
  '  currentTotalPriceSet { shopMoney { amount } }',
  '  totalShippingPriceSet { shopMoney { amount } }',
  '  taxLines { title rate priceSet { shopMoney { amount } } }',
  '  refunds(first: 10) { id createdAt }',
  '  lineItems(first: 50) {',
  '    nodes { id name sku quantity currentQuantity taxable',
  '      discountedUnitPriceAfterAllDiscountsSet { shopMoney { amount } }',
  '      variant { id sku metafield(namespace: $ns, key: $key) { value } } }',
  '    pageInfo { hasNextPage }',
  '  }',
  '  shippingLines(first: 10) { nodes { title discountedPriceSet { shopMoney { amount } } } }',
  '}'
].join('\n');

const SSX_ORDERS_QUERY_ = 'query SsxOrders($first: Int!, $after: String, $q: String!, $ns: String!, $key: String!) {\n' +
  '  orders(first: $first, after: $after, sortKey: UPDATED_AT, query: $q) {\n' +
  '    nodes { ...SsxOrder }\n    pageInfo { hasNextPage endCursor }\n  }\n}\n' + SSX_ORDER_FRAGMENT_;

const SSX_ORDER_QUERY_ = 'query SsxOrder($id: ID!, $ns: String!, $key: String!) {\n' +
  '  order(id: $id) { ...SsxOrder }\n}\n' + SSX_ORDER_FRAGMENT_;

const SSX_TAGS_ADD_ = 'mutation SsxTagsAdd($id: ID!, $tags: [String!]!) {\n' +
  '  tagsAdd(id: $id, tags: $tags) { node { id } userErrors { field message } }\n}';

const SSX_ORDER_PAGE_SIZE_ = 5;     // keeps query cost well below Shopify's 1,000-point ceiling
const SSX_ORDER_MAX_PAGES_ = 10;
const SSX_PUSH_LEASE_MS_ = 10 * 60 * 1000;
const SSX_RECHECK_MS_ = 6 * 60 * 60 * 1000;


/* ================= Entry point (time-driven trigger) ================= */

/**
 * One full cycle: ingest changed orders, then advance queued orders.
 * Safe to run concurrently with nothing else (script lock) and safe to rerun.
 */
function ssxRunOrderCycle() {
  const cfg = ssxConfig_();
  ssxNewRun_('orders');
  if (cfg.orderMode === 'OFF') { ssxLog_('INFO', 'ORDER_MODE_OFF', '', ''); ssxFlushLog_(); return { skipped: 'OFF' }; }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) { ssxLog_('WARN', 'LOCK_BUSY', '', 'Another run holds the script lock.'); ssxFlushLog_(); return { skipped: 'LOCK' }; }
  const started = Date.now();
  const summary = { ingested: 0, evaluated: 0, created: 0, done: 0, review: 0, retry: 0, failed: 0, changed: 0, alerts: [] };
  try {
    const table = ssxTable_(SSX.SHEETS.ORDERS, SSX.ORDER_HEADERS, 'Shopify Order ID');
    const fresh = {};
    ssxIngestOrders_(table, cfg, fresh, summary);
    const ctx = { cfg: cfg, table: table, fresh: fresh, summary: summary, started: started, indexes: null };
    ssxProcessQueue_(ctx);
    PropertiesService.getScriptProperties().setProperty('SSX_LAST_ORDER_SUCCESS_AT', new Date().toISOString());
    ssxLog_('INFO', 'RUN_COMPLETE', '', summary);
  } catch (e) {
    summary.alerts.push('Order cycle aborted: ' + e.message);
    ssxLog_('ERROR', 'RUN_ABORTED', '', { kind: ssxErrorKind_(e), message: e.message });
  } finally {
    ssxFlushLog_();
    lock.releaseLock();
  }
  if (summary.alerts.length) ssxAlert_('Order cycle', summary.alerts);
  return summary;
}


/* ================= Ingest ================= */

function ssxIngestOrders_(table, cfg, fresh, summary) {
  const props = PropertiesService.getScriptProperties();
  const floor = new Date(Date.now() - cfg.lookbackDays * 86400000).toISOString();
  let cursor = props.getProperty('SSX_ORDER_CURSOR') || floor;
  if (cursor < floor) cursor = floor;
  // 5-minute overlap guards against clock skew and same-second updates.
  const since = new Date(Date.parse(cursor) - 5 * 60 * 1000).toISOString();
  let after = null, maxSeen = cursor;
  for (let page = 0; page < SSX_ORDER_MAX_PAGES_; page++) {
    const data = ssxShopifyGraphql_(SSX_ORDERS_QUERY_, {
      first: SSX_ORDER_PAGE_SIZE_, after: after, q: "updated_at:>='" + since + "'",
      ns: cfg.metafieldNamespace, key: cfg.metafieldKey
    }, cfg);
    const conn = data && data.orders;
    if (!conn || !Array.isArray(conn.nodes)) throw ssxError_('BUSINESS', 'Shopify orders response malformed.');
    conn.nodes.forEach(function (raw) {
      const order = ssxNormalizeOrder_(raw);
      fresh[order.id] = order;
      ssxUpsertIngested_(table, order, summary);
      summary.ingested++;
      if (order.updatedAt > maxSeen) maxSeen = order.updatedAt;
    });
    // Cursor advances only after rows are durably written.
    props.setProperty('SSX_ORDER_CURSOR', maxSeen);
    if (!conn.pageInfo || !conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
}

function ssxUpsertIngested_(table, order, summary) {
  const S = SSX.STATE;
  const row = table.get(order.id);
  const base = {
    'Order': order.name, 'Created At': order.createdAt, 'Updated At': order.updatedAt,
    'Customer Email': order.email, 'Customer Name': order.customerName,
    'Total': order.total, 'Currency': order.currency, 'Financial Status': order.financialStatus
  };
  if (!row) {
    table.upsert(order.id, Object.assign(base, { 'State': S.NEW, 'Reason': '', 'Attempts': 0, 'Fingerprint': order.fingerprint }));
    return;
  }
  const changed = String(row['Fingerprint']) !== order.fingerprint;
  const pushed = [S.CREATED, S.VERIFIED, S.DONE].indexOf(row['State']) !== -1 || !!row['Striven SO ID'];
  // The fingerprint covers cancellation, refund count, totals and lines, so only a
  // change since the push is flagged (a refund that preceded the push is not).
  if (pushed && changed && row['State'] !== S.CHANGED_AFTER_PUSH) {
    const why = order.cancelledAt ? 'Cancelled in Shopify' : order.refundCount > 0 ? 'Refund recorded in Shopify' : 'Order edited in Shopify';
    table.upsert(order.id, Object.assign(base, { 'State': S.CHANGED_AFTER_PUSH, 'Reason': why + ' after Striven SO ' + (row['Striven SO Number'] || row['Striven SO ID']) + ' was created. Update Striven manually.', 'Fingerprint': order.fingerprint }));
    summary.changed++;
    summary.alerts.push(order.name + ': ' + why + ' after Striven SO exists.');
    ssxLog_('WARN', 'CHANGED_AFTER_PUSH', order.name, why);
    return;
  }
  const patch = Object.assign(base, { 'Fingerprint': order.fingerprint });
  // An edited order gets a fresh evaluation, including previously failed ones.
  if (changed && !pushed && [S.FAILED, S.SKIPPED, S.NEEDS_REVIEW, S.READY, S.WAITING].indexOf(row['State']) !== -1) {
    patch['State'] = S.NEW;
    patch['Reason'] = 'Re-evaluating: order changed in Shopify.';
    patch['Attempts'] = 0;
  }
  table.upsert(order.id, patch);
}


/* ================= Queue processing ================= */

function ssxProcessQueue_(ctx) {
  const S = SSX.STATE, cfg = ctx.cfg, now = Date.now();
  const rows = ctx.table.all().filter(function (r) {
    if (!r['Shopify Order ID']) return false;
    const state = String(r['State'] || S.NEW);
    if (SSX.TERMINAL_STATES.indexOf(state) !== -1) return false;
    if (state === S.RETRY) return !r['Next Attempt At'] || Date.parse(r['Next Attempt At']) <= now;
    if (state === S.PUSHING) return !r['Last Run At'] || now - Date.parse(r['Last Run At']) > SSX_PUSH_LEASE_MS_;
    if (state === S.READY || state === S.NEEDS_REVIEW || state === S.WAITING) {
      const operatorAction = ssxTruthy_(r['Approve']) || r['Override Customer ID'];
      const recheckDue = !r['Last Run At'] || now - Date.parse(r['Last Run At']) > SSX_RECHECK_MS_;
      return !!ctx.fresh[r['Shopify Order ID']] || operatorAction || recheckDue || state === S.WAITING;
    }
    return true; // NEW, CREATED, VERIFIED
  });
  rows.sort(function (a, b) { return String(a['Created At']).localeCompare(String(b['Created At'])); });

  let handled = 0;
  for (let i = 0; i < rows.length; i++) {
    if (handled >= cfg.maxOrdersPerRun || Date.now() - ctx.started > cfg.timeBudgetMs) {
      ssxLog_('INFO', 'BUDGET_REACHED', '', { handled: handled, remaining: rows.length - i });
      break;
    }
    handled++;
    try {
      ssxAdvanceOrder_(ctx, rows[i]);
    } catch (e) {
      if (ssxErrorKind_(e) === 'ACCESS') throw e; // stop the run; every order would fail the same way
      ssxRecordFailure_(ctx, rows[i], e);
    }
  }
}

function ssxAdvanceOrder_(ctx, row) {
  const S = SSX.STATE, id = row['Shopify Order ID'], cfg = ctx.cfg;
  const state = String(row['State'] || S.NEW);

  if (state === S.CREATED) return ssxVerifyStep_(ctx, row);
  if (state === S.VERIFIED) return ssxWritebackStep_(ctx, row);

  const order = ctx.fresh[id] || ssxFetchOrder_(id, cfg);
  if (!order) return ssxSet_(ctx, row, S.SKIPPED, 'Order no longer readable in Shopify.');
  ctx.summary.evaluated++;

  const evaluation = ssxEvaluateOrder_(ctx, order, row);
  const nowIso = new Date().toISOString();
  const patch = {
    'Striven Customer ID': evaluation.customerId || '', 'Striven Contact ID': evaluation.contactId || '',
    'Last Run At': nowIso, 'Fingerprint': order.fingerprint
  };
  if (evaluation.state !== 'VALID') {
    if (evaluation.state === S.NEEDS_REVIEW) ctx.summary.review++;
    return ctx.table.upsert(id, Object.assign(patch, { 'State': evaluation.state, 'Reason': evaluation.reasons.join(' | ') }));
  }

  // Valid order: decide whether we may write.
  const preCutover = !cfg.cutoverAt || order.createdAt < cfg.cutoverAt;
  if (!ssxCanWriteOrders_(cfg) || preCutover) {
    const why = cfg.orderMode === 'SHADOW' ? 'Shadow mode' :
      !cfg.soPayloadVerified ? 'SO payload not verified (SSX_STRIVEN_SO_PAYLOAD_VERIFIED)' :
      !cfg.cutoverAt ? 'SSX_CUTOVER_AT not set' : 'Created before cutover (legacy bridge owns it)';
    const state = preCutover && ssxCanWriteOrders_(cfg) ? S.SKIPPED : S.READY;
    return ctx.table.upsert(id, Object.assign(patch, { 'State': state, 'Reason': why + ': would create SO with ' + evaluation.lines.length + ' line(s), pre-tax ' + evaluation.pretax.toFixed(2) + ' ' + order.currency + '.' }));
  }
  const needsApproval = cfg.orderMode === 'APPROVAL' || evaluation.requiresApproval;
  if (needsApproval && !ssxTruthy_(row['Approve'])) {
    return ctx.table.upsert(id, Object.assign(patch, { 'State': S.READY, 'Reason': 'Awaiting approval' + (evaluation.requiresApproval ? ' (' + evaluation.approvalReason + ')' : '') + '. Tick Approve to push.' }));
  }
  return ssxPushStep_(ctx, ctx.table.upsert(id, patch), order, evaluation);
}


/* ================= Evaluate (pure checks + lookups) ================= */

/**
 * Returns { state: 'VALID'|WAITING|NEEDS_REVIEW|SKIPPED, reasons[], lines[],
 * customerId, contactId, requiresApproval, approvalReason, pretax }.
 */
function ssxEvaluateOrder_(ctx, order, row) {
  const S = SSX.STATE, cfg = ctx.cfg;
  const out = { state: 'VALID', reasons: [], lines: [], customerId: '', contactId: '', requiresApproval: false, approvalReason: '', pretax: 0 };
  const stop = function (state, reason) { out.state = state; out.reasons.push(reason); return out; };

  if (order.test) return stop(S.SKIPPED, 'Shopify test order.');
  if (order.cancelledAt) return stop(S.SKIPPED, 'Cancelled in Shopify before push.');
  const skipTag = order.tags.filter(function (t) { return cfg.skipTags.indexOf(t.toLowerCase()) !== -1; })[0];
  if (skipTag) return stop(S.SKIPPED, 'Excluded by tag "' + skipTag + '".');
  if (cfg.allowedFinancial.indexOf(order.financialStatus) === -1) return stop(S.WAITING, 'Financial status ' + order.financialStatus + ' (waiting for ' + cfg.allowedFinancial.join('/') + ').');
  if (order.currency !== cfg.currency) return stop(S.NEEDS_REVIEW, 'Currency ' + order.currency + ' is not ' + cfg.currency + '.');

  if (!ctx.indexes) ctx.indexes = ssxBuildIndexes_(cfg);
  const items = ssxResolveLines_(order, ctx.indexes, cfg);
  out.lines = items.lines;
  out.pretax = items.pretax;
  out.reasons = out.reasons.concat(items.issues);

  const customer = ssxResolveCustomer_(order, row, ctx.indexes);
  out.customerId = customer.customerId;
  out.contactId = customer.contactId;
  out.reasons = out.reasons.concat(customer.issues);
  if (customer.requiresApproval) { out.requiresApproval = true; out.approvalReason = customer.approvalReason; }

  if (out.reasons.length) out.state = S.NEEDS_REVIEW;
  return out;
}

/** Maps Shopify lines (+ shipping) to Striven item lines. Pure apart from the given indexes. */
function ssxResolveLines_(order, idx, cfg) {
  const issues = [], lines = [];
  if (idx.itemsProblem) issues.push(idx.itemsProblem);
  if (order.lineItemsTruncated) issues.push('More than 50 line items; split manually.');
  let pretax = 0;

  order.lines.forEach(function (l) {
    if (l.quantity <= 0) return; // fully removed/refunded line
    const label = (l.sku || l.name).slice(0, 60);
    const found = ssxResolveItemId_(l, idx);
    if (found.issue) { issues.push(label + ': ' + found.issue); return; }
    lines.push({ itemId: found.itemId, source: found.source, sku: l.sku, description: l.name, quantity: l.quantity, price: l.unitPrice, taxable: l.taxable });
    pretax += ssxRound2_(l.unitPrice * l.quantity);
  });

  if (order.shipping > 0) {
    if (!cfg.shippingItemId) issues.push('Shipping ' + order.shipping.toFixed(2) + ' charged but SSX_SHIPPING_ITEM_ID is not set.');
    else {
      lines.push({ itemId: cfg.shippingItemId, source: 'CONFIG', sku: '', description: 'Shipping: ' + (order.shippingTitle || 'Shopify shipping'), quantity: 1, price: order.shipping, taxable: true });
      pretax += order.shipping;
    }
  }
  pretax = ssxRound2_(pretax);
  if (!lines.length && !issues.length) issues.push('No billable lines.');

  // Discount allocation rounding is tolerated up to SSX_TOTALS_TOLERANCE_CENTS.
  const expected = ssxRound2_(order.subtotal + order.shipping);
  if (!issues.length && Math.abs(expected - pretax) * 100 > cfg.totalsToleranceCents + 0.0001) {
    issues.push('Line total ' + pretax.toFixed(2) + ' differs from Shopify subtotal+shipping ' + expected.toFixed(2) + '.');
  }
  return { lines: lines, issues: issues, pretax: pretax };
}

/** Resolution order: variant metafield -> SSX_Item_Map -> unique exact SKU in Striven_Items. */
function ssxResolveItemId_(line, idx) {
  const candidates = [];
  if (line.metafieldItemId) candidates.push({ id: String(line.metafieldItemId), source: 'METAFIELD' });
  const mapped = line.variantId && idx.itemMap[line.variantId];
  if (mapped) candidates.push({ id: mapped, source: 'ITEM_MAP' });
  const skuKey = ssxSkuKey_(line.sku || line.variantSku);
  if (skuKey) {
    const ids = idx.itemsBySku[skuKey] || [];
    if (ids.length > 1) return { issue: 'SKU matches ' + ids.length + ' Striven items (ambiguous).' };
    if (ids.length === 1) candidates.push({ id: ids[0], source: 'SKU' });
  }
  if (!candidates.length) return { issue: skuKey ? 'SKU not found in Striven_Items.' : 'No SKU and no item mapping.' };
  const distinct = candidates.map(function (c) { return c.id; }).filter(function (v, i, a) { return a.indexOf(v) === i; });
  if (distinct.length > 1) return { issue: 'Conflicting Striven item IDs ' + candidates.map(function (c) { return c.source + '=' + c.id; }).join(', ') + '.' };
  if (!/^\d+$/.test(distinct[0]) || Number(distinct[0]) <= 0) return { issue: 'Invalid Striven item ID ' + distinct[0] + '.' };
  return { itemId: Number(distinct[0]), source: candidates[0].source };
}

/**
 * Customer: operator override -> unique email in Striven_Customers -> unique phone
 * (phone-only requires approval). Every candidate is confirmed live.
 * Never creates customers: unknown customers go to NEEDS_REVIEW.
 */
function ssxResolveCustomer_(order, row, idx) {
  const out = { customerId: '', contactId: '', issues: [], requiresApproval: false, approvalReason: '' };
  let candidate = null, how = '';
  const override = String((row && row['Override Customer ID']) || '').trim();
  if (override) {
    if (!/^\d+$/.test(override)) { out.issues.push('Override Customer ID must be numeric.'); return out; }
    candidate = override; how = 'OVERRIDE';
  } else {
    if (idx.customersProblem) { out.issues.push(idx.customersProblem); return out; }
    const email = ssxEmailKey_(order.email);
    const byEmail = email ? (idx.customersByEmail[email] || []) : [];
    if (byEmail.length > 1) { out.issues.push('Email matches ' + byEmail.length + ' Striven customers; set Override Customer ID.'); return out; }
    if (byEmail.length === 1) { candidate = byEmail[0]; how = 'EMAIL'; }
    else {
      const phone = ssxPhoneKey_(order.phone || order.shippingPhone);
      const byPhone = phone ? (idx.customersByPhone[phone] || []) : [];
      if (byPhone.length > 1) { out.issues.push('Phone matches ' + byPhone.length + ' Striven customers; set Override Customer ID.'); return out; }
      if (byPhone.length === 1) { candidate = byPhone[0]; how = 'PHONE'; out.requiresApproval = true; out.approvalReason = 'customer matched by phone only'; }
    }
  }
  if (!candidate) { out.issues.push('No Striven customer for ' + (order.email || order.phone || 'this order') + '; create it in Striven or set Override Customer ID.'); return out; }

  // Live confirmation (proven endpoints: GET /v1/customers/{id}, /contacts).
  const live = ssxStriven_('GET', '/v1/customers/' + encodeURIComponent(candidate));
  if (Number(ssxPick_(live, 'Id')) !== Number(candidate)) { out.issues.push('Striven customer ' + candidate + ' could not be confirmed live.'); return out; }
  out.customerId = Number(candidate);

  const overrideContact = String((row && row['Override Contact ID']) || '').trim();
  const contacts = ssxStrivenArray_(ssxStriven_('GET', '/v1/customers/' + encodeURIComponent(candidate) + '/contacts'));
  if (overrideContact) {
    const ok = contacts.some(function (c) { return String(ssxPick_(c, 'Id')) === overrideContact; });
    if (!ok) out.issues.push('Override Contact ID ' + overrideContact + ' is not a contact of customer ' + candidate + '.');
    else out.contactId = Number(overrideContact);
  } else {
    const email = ssxEmailKey_(order.email);
    const matches = email ? contacts.filter(function (c) { return ssxObjectHasEmail_(c, email); }) : [];
    if (matches.length === 1) out.contactId = Number(ssxPick_(matches[0], 'Id'));
  }
  ssxLog_('INFO', 'CUSTOMER_RESOLVED', order.name, { customerId: out.customerId, contactId: out.contactId, via: how });
  return out;
}


/* ================= Push / verify / writeback ================= */

function ssxPushStep_(ctx, row, order, evaluation) {
  const S = SSX.STATE, cfg = ctx.cfg, id = order.id;
  const attempts = Number(row['Attempts'] || 0) + 1;
  // Lease first: a crash after this point is recovered via the duplicate check.
  row = ctx.table.upsert(id, { 'State': S.PUSHING, 'Attempts': attempts, 'Last Run At': new Date().toISOString(), 'Reason': 'Creating Striven SO.' });

  const existing = ssxFindExistingStrivenOrder_(order, evaluation.customerId);
  if (existing.incomplete) {
    ctx.summary.review++;
    return ssxSet_(ctx, row, S.NEEDS_REVIEW, 'Duplicate check incomplete: ' + existing.incomplete);
  }
  if (existing.order) {
    ssxLog_('WARN', 'ADOPTED_EXISTING_SO', order.name, existing.order);
    row = ctx.table.upsert(id, { 'State': S.CREATED, 'Striven SO ID': existing.order.id, 'Striven SO Number': existing.order.number || '', 'Reason': 'Existing Striven SO found (' + existing.via + '); adopted, not re-created.' });
    return ssxVerifyStep_(ctx, row, order);
  }

  const payload = ssxBuildStrivenSalesOrder_(order, evaluation, cfg);
  let created;
  try {
    created = ssxStriven_('POST', '/v1/sales-orders', payload);
  } catch (e) {
    if (ssxErrorKind_(e) === 'BUSINESS') {
      ctx.summary.failed++;
      ctx.summary.alerts.push(order.name + ': Striven rejected the sales order: ' + e.message);
      return ssxSet_(ctx, row, S.FAILED, 'Striven rejected create: ' + e.message, e.message);
    }
    throw e; // TRANSPORT: RETRY; next attempt re-runs the duplicate check first
  }
  const soId = Number(ssxPick_(created, 'Id'));
  const soNumber = ssxPick_(created, ['OrderNumber', 'Number']) || '';
  if (!Number.isInteger(soId) || soId <= 0) {
    // Outcome unknown: leave PUSHING so the next run's duplicate check decides.
    return ctx.table.upsert(id, { 'Reason': 'Create returned no Id; next run will look for the SO before retrying.', 'Last Error': JSON.stringify(created || null).slice(0, 300) });
  }
  ctx.summary.created++;
  ssxLog_('INFO', 'SO_CREATED', order.name, { soId: soId, soNumber: soNumber, lines: evaluation.lines.length });
  row = ctx.table.upsert(id, { 'State': S.CREATED, 'Striven SO ID': soId, 'Striven SO Number': soNumber, 'Reason': 'Created; verifying.', 'Last Error': '' });
  return ssxVerifyStep_(ctx, row, order);
}

function ssxVerifyStep_(ctx, row, order) {
  const S = SSX.STATE, soId = Number(row['Striven SO ID']);
  if (!soId) return ssxSet_(ctx, row, S.FAILED, 'CREATED without Striven SO ID.');
  order = order || ssxFetchOrder_(row['Shopify Order ID'], ctx.cfg);
  const so = ssxStriven_('GET', '/v1/sales-orders/' + soId);
  const problems = [];
  if (Number(ssxPick_(so, 'Id')) !== soId) problems.push('read-back Id mismatch');
  const customerId = Number(ssxPick_(ssxPick_(so, 'Customer'), 'Id'));
  if (row['Striven Customer ID'] && customerId !== Number(row['Striven Customer ID'])) problems.push('customer mismatch (' + customerId + ')');
  const name = String(ssxPick_(so, ['OrderName', 'Name']) || '');
  if (order && !ssxMarkerRegex_(order.name).test(name)) problems.push('OrderName lacks marker');
  if (problems.length) {
    ctx.summary.failed++;
    ctx.summary.alerts.push((order ? order.name : row['Order']) + ': Striven SO ' + soId + ' failed verification: ' + problems.join(', '));
    return ssxSet_(ctx, row, S.FAILED, 'Verification failed: ' + problems.join(', ') + '. Check SO ' + soId + ' in Striven.');
  }
  const number = ssxPick_(so, ['OrderNumber', 'Number']) || row['Striven SO Number'];
  let note = 'Verified.';
  const total = Number(ssxPick_(so, ctx.cfg.soFields.orderTotal));
  if (order && Number.isFinite(total) && Math.abs(total - order.total) > 0.05) {
    note = 'Verified; Striven total ' + total.toFixed(2) + ' vs Shopify ' + order.total.toFixed(2) + ' (check tax setup).';
    ctx.summary.alerts.push((order.name) + ': ' + note);
  }
  row = ctx.table.upsert(row['Shopify Order ID'], { 'State': S.VERIFIED, 'Striven SO Number': number, 'Reason': note });
  return ssxWritebackStep_(ctx, row);
}

function ssxWritebackStep_(ctx, row) {
  const S = SSX.STATE;
  const number = String(row['Striven SO Number'] || row['Striven SO ID']);
  if (!ctx.cfg.writebackTags) { ctx.summary.done++; return ssxSet_(ctx, row, S.DONE, String(row['Reason'] || '') + ' Writeback disabled.'); }
  try {
    const res = ssxShopifyGraphql_(SSX_TAGS_ADD_, { id: row['Shopify Order ID'], tags: ['striven-so-' + number] }, ctx.cfg).tagsAdd;
    if (!res || (res.userErrors || []).length) throw ssxError_('BUSINESS', 'tagsAdd rejected: ' + JSON.stringify(res && res.userErrors));
  } catch (e) {
    if (ssxErrorKind_(e) === 'TRANSPORT') throw e;
    ctx.summary.done++;
    ssxLog_('WARN', 'WRITEBACK_SKIPPED', row['Order'], e.message);
    return ssxSet_(ctx, row, S.DONE, 'Striven SO ' + number + ' verified; Shopify tag not written (' + (ssxErrorKind_(e) === 'ACCESS' ? 'needs write_orders scope' : e.message) + ').');
  }
  ctx.summary.done++;
  return ssxSet_(ctx, row, S.DONE, 'Striven SO ' + number + ' verified and tagged in Shopify.');
}

/**
 * Looks for an SO already created for this Shopify order.
 * Returns { order: {id, number} | null, via, incomplete: '' | reason }.
 */
function ssxFindExistingStrivenOrder_(order, customerId) {
  const tag = order.tags.filter(function (t) { return /^striven-so-\S+$/i.test(t); })[0];
  const marker = ssxMarkerRegex_(order.name);

  if (tag) {
    const number = tag.replace(/^striven-so-/i, '');
    const found = ssxStrivenCompleteList_(ssxStriven_('POST', '/v1/sales-orders/search', { PageIndex: 0, PageSize: 2, Number: number, CustomerId: customerId }), 'SO search by tag');
    if (found.length === 1) return { order: { id: Number(ssxPick_(found[0], 'Id')), number: number }, via: 'Shopify tag' };
    return { incomplete: 'Shopify tag ' + tag + ' does not resolve to exactly one SO for customer ' + customerId + '.' };
  }

  const rows = ssxStrivenCompleteList_(ssxStriven_('POST', '/v1/sales-orders/search', { PageIndex: 0, PageSize: 100, CustomerId: customerId }), 'SO search by customer');
  if (rows.length >= 100) return { incomplete: 'customer has 100+ sales orders; cannot prove no duplicate.' };
  const needDetail = rows.filter(function (r) { return ssxPick_(r, ['OrderName', 'Name']) === undefined; });
  if (needDetail.length > 25) return { incomplete: needDetail.length + ' orders need detail reads; set Approve after checking Striven manually.' };
  const hits = [];
  rows.forEach(function (r) {
    let name = ssxPick_(r, ['OrderName', 'Name']);
    const id = Number(ssxPick_(r, 'Id'));
    if (name === undefined) name = ssxPick_(ssxStriven_('GET', '/v1/sales-orders/' + id), ['OrderName', 'Name']);
    if (marker.test(String(name || ''))) hits.push({ id: id, number: ssxPick_(r, ['Number', 'OrderNumber']) || '' });
  });
  if (hits.length > 1) return { incomplete: hits.length + ' Striven SOs already carry marker for ' + order.name + '.' };
  return { order: hits[0] || null, via: 'Striven OrderName marker' };
}

/** Builds the POST /v1/sales-orders body. Field names come from cfg.soFields (verify first). */
function ssxBuildStrivenSalesOrder_(order, evaluation, cfg) {
  const f = cfg.soFields;
  const body = {};
  body[f.orderName] = ('Shopify ' + order.name + ' - ' + (order.customerName || order.email || '')).slice(0, 100);
  body[f.customer] = { Id: evaluation.customerId };
  if (evaluation.contactId) body[f.contact] = { Id: evaluation.contactId };
  body[f.status] = { Id: cfg.soStatusId };
  body[f.orderDate] = order.createdAt;
  body[f.poNumber] = order.name;
  const taxText = order.taxLines.map(function (t) { return t.title + ' ' + (t.rate * 100).toFixed(2) + '% ' + t.amount.toFixed(2); }).join('; ');
  body[f.notes] = [
    'Imported from Shopify ' + order.name + ' (' + order.id + ').',
    'Financial status: ' + order.financialStatus + '. Shopify total ' + order.total.toFixed(2) + ' ' + order.currency + ', tax ' + order.tax.toFixed(2) + (taxText ? ' [' + taxText + ']' : '') + '.',
    order.shipTo ? 'Ship to: ' + order.shipTo : '',
    order.note ? 'Customer note: ' + order.note.slice(0, 500) : ''
  ].filter(Boolean).join('\n');
  body[f.lineItems] = evaluation.lines.map(function (l) {
    const li = {};
    li[f.lineItem] = { Id: l.itemId };
    li[f.lineDescription] = (l.description || '').slice(0, 250);
    li[f.lineQuantity] = l.quantity;
    li[f.linePrice] = ssxRound2_(l.price);
    li[f.lineTaxable] = !!l.taxable;
    return li;
  });
  return body;
}


/* ================= Shopify read + normalization ================= */

function ssxFetchOrder_(orderId, cfg) {
  const data = ssxShopifyGraphql_(SSX_ORDER_QUERY_, { id: ssxShopifyGid_('Order', orderId), ns: cfg.metafieldNamespace, key: cfg.metafieldKey }, cfg);
  return data && data.order ? ssxNormalizeOrder_(data.order) : null;
}

/** Pure: Shopify GraphQL order -> compact normalized order + fingerprint. */
function ssxNormalizeOrder_(o) {
  const money = function (set) { const n = Number(set && set.shopMoney && set.shopMoney.amount); return Number.isFinite(n) ? n : 0; };
  const c = o.customer || {};
  const a = o.shippingAddress || null;
  const lines = ((o.lineItems && o.lineItems.nodes) || []).map(function (l) {
    const v = l.variant || {};
    return {
      id: l.id, name: String(l.name || ''), sku: String(l.sku || '').trim(), variantId: v.id || '', variantSku: String(v.sku || '').trim(),
      quantity: Number(l.currentQuantity !== undefined && l.currentQuantity !== null ? l.currentQuantity : l.quantity) || 0,
      unitPrice: money(l.discountedUnitPriceAfterAllDiscountsSet), taxable: l.taxable !== false,
      metafieldItemId: v.metafield && v.metafield.value ? String(v.metafield.value).trim() : ''
    };
  });
  const shippingNodes = (o.shippingLines && o.shippingLines.nodes) || [];
  const n = {
    id: o.id, name: String(o.name || ''), createdAt: o.createdAt, updatedAt: o.updatedAt, cancelledAt: o.cancelledAt || '',
    test: !!o.test, email: String(o.email || '').trim(), phone: String(o.phone || '').trim(),
    tags: (o.tags || []).map(String), note: String(o.note || ''),
    financialStatus: String(o.displayFinancialStatus || '').toUpperCase(), currency: String(o.currencyCode || '').toUpperCase(),
    customerName: [c.firstName, c.lastName].filter(Boolean).join(' ') || (a && a.name) || '',
    shippingPhone: a && a.phone ? String(a.phone) : '',
    shipTo: a ? [a.name, a.company, a.address1, a.address2, a.city, a.provinceCode, a.zip, a.countryCodeV2].filter(Boolean).join(', ') : '',
    subtotal: money(o.currentSubtotalPriceSet), tax: money(o.currentTotalTaxSet), total: money(o.currentTotalPriceSet),
    shipping: ssxRound2_(shippingNodes.reduce(function (s, x) { return s + money(x.discountedPriceSet); }, 0) || money(o.totalShippingPriceSet)),
    shippingTitle: shippingNodes.map(function (x) { return x.title; }).filter(Boolean).join(', '),
    taxLines: (o.taxLines || []).map(function (t) { return { title: String(t.title || ''), rate: Number(t.rate) || 0, amount: money(t.priceSet) }; }),
    refundCount: (o.refunds || []).length,
    lineItemsTruncated: !!(o.lineItems && o.lineItems.pageInfo && o.lineItems.pageInfo.hasNextPage),
    lines: lines
  };
  n.fingerprint = ssxHash_(JSON.stringify([
    n.cancelledAt, n.refundCount, n.total, n.subtotal, n.shipping, n.currency, n.email,
    lines.map(function (l) { return [l.sku, l.variantId, l.quantity, l.unitPrice, l.metafieldItemId]; })
  ]));
  return n;
}


/* ================= Indexes over existing snapshots ================= */

function ssxBuildIndexes_(cfg) {
  const idx = { itemsBySku: {}, itemMap: {}, customersByEmail: {}, customersByPhone: {}, itemsProblem: '', customersProblem: '' };
  const props = PropertiesService.getScriptProperties();

  // Striven_Items is maintained by the price bridge; reuse its completeness markers.
  const state = props.getProperty('PRICE_BRIDGE_SOURCE_STATE');
  const completedAt = Date.parse(props.getProperty('PRICE_BRIDGE_SOURCE_COMPLETED_AT') || '');
  const items = ssxReadSnapshot_(SSX.SHEETS.STRIVEN_ITEMS);
  if (!items) idx.itemsProblem = 'Striven_Items snapshot missing; run Refresh Striven Items.';
  else if (state && state !== 'COMPLETE') idx.itemsProblem = 'Striven_Items refresh incomplete (' + state + ').';
  else if (Number.isFinite(completedAt) && Date.now() - completedAt > cfg.sourceMaxAgeHours * 3600000) idx.itemsProblem = 'Striven_Items older than ' + cfg.sourceMaxAgeHours + 'h; refresh it.';
  if (items) {
    const skuCol = ssxCol_(items.headers, SSX.COLUMNS.ITEM_NUMBER), idCol = ssxCol_(items.headers, SSX.COLUMNS.ITEM_ID);
    if (skuCol === -1 || idCol === -1) idx.itemsProblem = 'Striven_Items needs ItemNumber and Item ID columns (add Item ID to the Striven report).';
    else items.rows.forEach(function (r) {
      const k = ssxSkuKey_(r[skuCol]), id = String(r[idCol] || '').trim();
      if (!k || !id) return;
      const list = idx.itemsBySku[k] || (idx.itemsBySku[k] = []);
      if (list.indexOf(id) === -1) list.push(id);
    });
  }

  const map = ssxReadSnapshot_(SSX.SHEETS.ITEM_MAP);
  if (map) {
    const vCol = map.headers.indexOf('Shopify Variant ID'), iCol = map.headers.indexOf('Striven Item ID'), sCol = map.headers.indexOf('Match Status');
    map.rows.forEach(function (r) {
      const status = String(r[sCol] || '').toUpperCase();
      if (r[vCol] && r[iCol] && (status === 'MATCHED' || status === 'MANUAL')) idx.itemMap[String(r[vCol])] = String(r[iCol]).trim();
    });
  }

  const customers = ssxReadSnapshot_(SSX.SHEETS.STRIVEN_CUSTOMERS);
  if (!customers) idx.customersProblem = 'Striven_Customers snapshot missing; refresh Striven reports or set Override Customer ID.';
  else {
    const idCol = ssxCol_(customers.headers, SSX.COLUMNS.CUSTOMER_ID);
    const emailCol = ssxCol_(customers.headers, SSX.COLUMNS.CUSTOMER_EMAIL);
    const phoneCol = ssxCol_(customers.headers, SSX.COLUMNS.CUSTOMER_PHONE);
    if (idCol === -1 || emailCol === -1) idx.customersProblem = 'Striven_Customers needs Customer ID and Email columns.';
    else customers.rows.forEach(function (r) {
      const id = String(r[idCol] || '').trim();
      if (!id) return;
      const add = function (bucket, key) { if (!key) return; const l = bucket[key] || (bucket[key] = []); if (l.indexOf(id) === -1) l.push(id); };
      String(r[emailCol] || '').split(/[;,\s]+/).forEach(function (e) { add(idx.customersByEmail, ssxEmailKey_(e)); });
      if (phoneCol !== -1) add(idx.customersByPhone, ssxPhoneKey_(r[phoneCol]));
    });
  }
  return idx;
}


/* ================= Small helpers ================= */

function ssxSet_(ctx, row, state, reason, lastError) {
  const patch = { 'State': state, 'Reason': reason, 'Last Run At': new Date().toISOString() };
  if (lastError !== undefined) patch['Last Error'] = String(lastError).slice(0, 500);
  return ctx.table.upsert(row['Shopify Order ID'], patch);
}

function ssxRecordFailure_(ctx, row, e) {
  const S = SSX.STATE, kind = ssxErrorKind_(e);
  const current = ctx.table.get(row['Shopify Order ID']) || row;
  // The push lease already counted this attempt; other steps count it here.
  const attempts = Number(current['Attempts'] || 0) + (current['State'] === S.PUSHING ? 0 : 1);
  ssxLog_(kind === 'TRANSPORT' ? 'WARN' : 'ERROR', 'ORDER_ERROR', row['Order'], { kind: kind, message: e.message });
  if (kind === 'TRANSPORT' && attempts < ctx.cfg.maxAttempts) {
    const delayMin = Math.min(360, 5 * Math.pow(2, attempts - 1));
    ctx.summary.retry++;
    return ctx.table.upsert(row['Shopify Order ID'], { 'State': S.RETRY, 'Attempts': attempts, 'Next Attempt At': new Date(Date.now() + delayMin * 60000).toISOString(), 'Last Error': ssxRedact_(e.message).slice(0, 500), 'Reason': 'Transient error; retry in ' + delayMin + ' min.' });
  }
  // Business errors before any create (including a PUSHING lease, whose
  // duplicate check runs first) are safe to hand to an operator.
  if (kind === 'BUSINESS' && [S.NEW, S.READY, S.NEEDS_REVIEW, S.WAITING, S.RETRY, S.PUSHING].indexOf(String(current['State'])) !== -1) {
    ctx.summary.review++;
    return ssxSet_(ctx, row, S.NEEDS_REVIEW, e.message, e.message);
  }
  ctx.summary.failed++;
  ctx.summary.alerts.push(row['Order'] + ': ' + e.message);
  return ssxSet_(ctx, row, S.FAILED, (kind === 'TRANSPORT' ? 'Gave up after ' + attempts + ' attempts: ' : '') + e.message, e.message);
}

function ssxMarkerRegex_(orderName) {
  const escaped = String(orderName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('Shopify\\s+' + escaped + '(?![0-9A-Za-z])');
}

function ssxStrivenArray_(raw) {
  if (Array.isArray(raw)) return raw;
  const data = ssxPick_(raw, 'Data');
  return Array.isArray(data) ? data : [];
}

function ssxObjectHasEmail_(obj, emailKey) {
  return Object.keys(obj || {}).some(function (k) {
    const v = obj[k];
    if (typeof v === 'string') return ssxEmailKey_(v) === emailKey;
    if (v && typeof v === 'object' && !Array.isArray(v)) return ssxObjectHasEmail_(v, emailKey);
    return false;
  });
}

function ssxSkuKey_(v) { return String(v === null || v === undefined ? '' : v).trim().replace(/\s+/g, ' ').toUpperCase(); }
function ssxEmailKey_(v) { const s = String(v || '').trim().toLowerCase(); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) ? s : ''; }
function ssxPhoneKey_(v) { const d = String(v || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; }
function ssxRound2_(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
function ssxTruthy_(v) { return v === true || /^(true|yes|y|1|x)$/i.test(String(v || '').trim()); }

/** FNV-1a 32-bit hash (hex). Deterministic, no Utilities dependency. */
function ssxHash_(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return ('0000000' + h.toString(16)).slice(-8);
}
