/************************************************************
 * APPS SCRIPT: 74_SSX_Catalog.gs
 * PROJECT: Shopify-Striven Bridge — Sync Engine (SSX)
 *
 * Purpose:
 * 1. Item reconciliation (gap: only 854 of 2,202 variants matched):
 *    reads EVERY Shopify variant through the Admin API (drafts and
 *    unlisted included — not the public feed), matches it to a
 *    Striven Item ID and writes SSX_Item_Map with a status per row:
 *      MATCHED | MANUAL | UNMATCHED | AMBIGUOUS | NO_SKU | CONFLICT
 *    Operators fix UNMATCHED/AMBIGUOUS rows by entering a Striven
 *    Item ID and setting Match Status = MANUAL (preserved on rerun).
 *    Optional (SSX_ITEM_MAP_WRITE=true): stores the Striven Item ID
 *    in the variant metafield striven.item_id so orders match by ID,
 *    not text SKU.
 *
 * 2. Inventory sync (Striven on-hand -> Shopify "available"):
 *    SSX_INVENTORY_MODE=PLAN writes SSX_Inventory_Plan only;
 *    APPLY sets quantities with a compare-and-set guard, capped per run.
 ************************************************************/

function ssxVariantsQuery_(withLevels) {
  return 'query SsxVariants($first: Int!, $after: String, $ns: String!, $key: String!' + (withLevels ? ', $loc: ID!' : '') + ') {\n' +
    '  productVariants(first: $first, after: $after) {\n' +
    '    nodes { id sku product { title status }\n' +
    '      metafield(namespace: $ns, key: $key) { value }\n' +
    '      inventoryItem { id tracked' + (withLevels ? ' inventoryLevel(locationId: $loc) { quantities(names: ["available"]) { name quantity } }' : '') + ' } }\n' +
    '    pageInfo { hasNextPage endCursor }\n  }\n}';
}

const SSX_METAFIELDS_SET_ = 'mutation SsxMetafields($metafields: [MetafieldsSetInput!]!) {\n' +
  '  metafieldsSet(metafields: $metafields) { metafields { ownerType key value owner { ... on ProductVariant { id } } } userErrors { field message code } }\n}';

const SSX_INVENTORY_SET_ = 'mutation SsxInventory($input: InventorySetQuantitiesInput!) {\n' +
  '  inventorySetQuantities(input: $input) { inventoryAdjustmentGroup { id } userErrors { field message code } }\n}';


/* ================= Item reconciliation ================= */

function ssxRunItemReconciliation() {
  const cfg = ssxConfig_();
  ssxNewRun_('items');
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) { ssxLog_('WARN', 'LOCK_BUSY', '', ''); ssxFlushLog_(); return { skipped: 'LOCK' }; }
  let result;
  try {
    const idx = ssxBuildIndexes_(cfg);
    if (idx.itemsProblem) throw ssxError_('BUSINESS', idx.itemsProblem);
    const variants = ssxFetchAllVariants_(cfg);
    const table = ssxTable_(SSX.SHEETS.ITEM_MAP, SSX.ITEM_MAP_HEADERS, 'Shopify Variant ID');
    const previous = {};
    table.all().forEach(function (r) { previous[r['Shopify Variant ID']] = r; });
    const rows = ssxReconcileVariants_(variants, idx, previous);
    table.replaceAll(rows);
    result = ssxCountBy_(rows, 'Match Status');
    result.variants = rows.length;
    if (cfg.itemMapWrite) result.metafieldsWritten = ssxWriteItemMetafields_(rows, cfg);
    PropertiesService.getScriptProperties().setProperty('SSX_LAST_ITEM_RECON_AT', new Date().toISOString());
    ssxLog_('INFO', 'ITEM_RECON_COMPLETE', '', result);
  } catch (e) {
    ssxLog_('ERROR', 'ITEM_RECON_FAILED', '', e.message);
    ssxAlert_('Item reconciliation', ['Item reconciliation failed: ' + e.message]);
    result = { error: e.message };
  } finally {
    ssxFlushLog_();
    lock.releaseLock();
  }
  return result;
}

function ssxFetchAllVariants_(cfg, withLevels) {
  const out = [];
  let after = null;
  const vars = { first: withLevels ? 50 : 100, after: null, ns: cfg.metafieldNamespace, key: cfg.metafieldKey };
  if (withLevels) vars.loc = cfg.shopifyLocationId;
  for (let page = 0; page < 400; page++) {
    vars.after = after;
    const conn = ssxShopifyGraphql_(ssxVariantsQuery_(!!withLevels), vars, cfg).productVariants;
    if (!conn || !Array.isArray(conn.nodes)) throw ssxError_('BUSINESS', 'Shopify productVariants response malformed.');
    conn.nodes.forEach(function (v) { out.push(v); });
    if (!conn.pageInfo || !conn.pageInfo.hasNextPage) return out;
    after = conn.pageInfo.endCursor;
  }
  throw ssxError_('BUSINESS', 'More than 20,000 variants; raise the page cap deliberately.');
}

/** Pure: variants + Striven index (+ previous operator rows) -> SSX_Item_Map rows. */
function ssxReconcileVariants_(variants, idx, previous) {
  const now = new Date().toISOString();
  return variants.map(function (v) {
    const sku = String(v.sku || '').trim();
    const meta = v.metafield && v.metafield.value ? String(v.metafield.value).trim() : '';
    const prev = previous[v.id];
    const ids = sku ? (idx.itemsBySku[ssxSkuKey_(sku)] || []) : [];
    const row = {
      'Shopify Variant ID': v.id, 'SKU': sku, 'Product Title': v.product ? v.product.title : '',
      'Product Status': v.product ? v.product.status : '', 'Metafield Value': meta,
      'Inventory Item ID': v.inventoryItem ? v.inventoryItem.id : '', 'Checked At': now,
      'Striven Item ID': '', 'Striven Item Number': '', 'Match Source': '', 'Match Status': ''
    };
    if (prev && String(prev['Match Status']).toUpperCase() === 'MANUAL' && /^\d+$/.test(String(prev['Striven Item ID']).trim())) {
      row['Striven Item ID'] = String(prev['Striven Item ID']).trim();
      row['Match Source'] = 'OPERATOR';
      row['Match Status'] = meta && meta !== row['Striven Item ID'] ? 'CONFLICT' : 'MANUAL';
      return row;
    }
    if (ids.length > 1) { row['Match Status'] = 'AMBIGUOUS'; row['Match Source'] = 'SKU x' + ids.length; return row; }
    const skuId = ids[0] || '';
    if (meta && skuId && meta !== skuId) { row['Match Status'] = 'CONFLICT'; row['Match Source'] = 'METAFIELD=' + meta + ' SKU=' + skuId; return row; }
    const id = meta || skuId;
    if (!id) { row['Match Status'] = sku ? 'UNMATCHED' : 'NO_SKU'; return row; }
    row['Striven Item ID'] = id;
    row['Striven Item Number'] = skuId ? sku : '';
    row['Match Source'] = meta ? 'METAFIELD' : 'SKU';
    row['Match Status'] = 'MATCHED';
    return row;
  });
}

/** Writes striven.item_id metafields for matched rows that lack it. Returns count verified. */
function ssxWriteItemMetafields_(rows, cfg) {
  const pending = rows.filter(function (r) {
    return (r['Match Status'] === 'MATCHED' || r['Match Status'] === 'MANUAL') && r['Metafield Value'] !== String(r['Striven Item ID']);
  }).slice(0, 250);
  let written = 0;
  for (let i = 0; i < pending.length; i += 25) {
    const batch = pending.slice(i, i + 25);
    const res = ssxShopifyGraphql_(SSX_METAFIELDS_SET_, { metafields: batch.map(function (r) {
      return { ownerId: r['Shopify Variant ID'], namespace: cfg.metafieldNamespace, key: cfg.metafieldKey, type: 'number_integer', value: String(r['Striven Item ID']) };
    }) }, cfg).metafieldsSet;
    if (!res || (res.userErrors || []).length) throw ssxError_('BUSINESS', 'metafieldsSet rejected: ' + JSON.stringify(res && res.userErrors).slice(0, 300));
    const confirmed = {};
    (res.metafields || []).forEach(function (m) { if (m.owner && m.owner.id) confirmed[m.owner.id] = String(m.value); });
    batch.forEach(function (r) {
      if (confirmed[r['Shopify Variant ID']] === String(r['Striven Item ID'])) { r['Metafield Value'] = confirmed[r['Shopify Variant ID']]; written++; }
    });
  }
  if (written) ssxTable_(SSX.SHEETS.ITEM_MAP, SSX.ITEM_MAP_HEADERS, 'Shopify Variant ID').replaceAll(rows);
  return written;
}


/* ================= Inventory ================= */

function ssxRunInventoryCycle() {
  const cfg = ssxConfig_();
  ssxNewRun_('inventory');
  if (cfg.inventoryMode === 'OFF') { ssxFlushLog_(); return { skipped: 'OFF' }; }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) { ssxLog_('WARN', 'LOCK_BUSY', '', ''); ssxFlushLog_(); return { skipped: 'LOCK' }; }
  const started = Date.now();
  let result;
  try {
    if (!cfg.shopifyLocationId) throw ssxError_('BUSINESS', 'Set SSX_SHOPIFY_LOCATION_ID (gid://shopify/Location/...) before inventory sync.');
    const onHand = ssxStrivenOnHandIndex_(cfg);
    const map = ssxReadSnapshot_(SSX.SHEETS.ITEM_MAP);
    if (!map) throw ssxError_('BUSINESS', 'Run item reconciliation first (SSX_Item_Map is empty).');
    const mapped = {};
    const h = map.headers;
    map.rows.forEach(function (r) {
      const status = String(r[h.indexOf('Match Status')]).toUpperCase();
      if (status === 'MATCHED' || status === 'MANUAL') mapped[r[h.indexOf('Shopify Variant ID')]] = String(r[h.indexOf('Striven Item ID')] || '').trim();
    });
    const plan = ssxPlanInventory_(ssxFetchAllVariants_(cfg, true), mapped, onHand);
    let applied = 0;
    for (let i = 0; i < plan.length; i++) {
      if (cfg.inventoryMode !== 'APPLY' || applied >= cfg.inventoryMaxChangesPerRun || Date.now() - started > cfg.timeBudgetMs) break;
      const p = plan[i];
      p['Result'] = ssxApplyInventory_(p['Inventory Item ID'], cfg.shopifyLocationId, p['Striven On Hand Target'], p['Shopify Available'], cfg);
      if (p['Result'] === 'APPLIED') applied++;
    }
    ssxTable_(SSX.SHEETS.INVENTORY, SSX.INVENTORY_HEADERS, 'Inventory Item ID').replaceAll(plan);
    result = { differences: plan.length, applied: applied, mode: cfg.inventoryMode };
    ssxLog_('INFO', 'INVENTORY_COMPLETE', '', result);
  } catch (e) {
    ssxLog_('ERROR', 'INVENTORY_FAILED', '', e.message);
    ssxAlert_('Inventory sync', ['Inventory sync failed: ' + e.message]);
    result = { error: e.message };
  } finally {
    ssxFlushLog_();
    lock.releaseLock();
  }
  return result;
}

/** Compare-and-set: Shopify rejects the write if "available" changed since it was read. */
function ssxApplyInventory_(inventoryItemId, locationId, target, expectedCurrent, cfg) {
  const compareField = PropertiesService.getScriptProperties().getProperty('SSX_INVENTORY_COMPARE_FIELD') || 'changeFromQuantity';
  const quantity = { inventoryItemId: inventoryItemId, locationId: locationId, quantity: target };
  quantity[compareField] = expectedCurrent;
  try {
    const res = ssxShopifyGraphql_(SSX_INVENTORY_SET_, { input: { name: 'available', reason: 'correction', quantities: [quantity] } }, cfg).inventorySetQuantities;
    if (!res || (res.userErrors || []).length) return 'REJECTED ' + JSON.stringify(res && res.userErrors).slice(0, 200);
    return 'APPLIED';
  } catch (e) {
    if (ssxErrorKind_(e) === 'ACCESS') throw e;
    return 'ERROR ' + e.message.slice(0, 200);
  }
}

/** Pure: variants (with levels) + variant->item map + Striven on-hand -> plan rows. */
function ssxPlanInventory_(variants, mapped, onHand) {
  const plan = [];
  variants.forEach(function (v) {
    const itemId = mapped[v.id];
    const inv = v.inventoryItem;
    if (!itemId || !inv || !inv.tracked || !inv.inventoryLevel || onHand[itemId] === undefined) return;
    const q = (inv.inventoryLevel.quantities || []).filter(function (x) { return x.name === 'available'; })[0];
    const shopify = q ? Number(q.quantity) : NaN;
    const target = Math.max(0, Math.floor(onHand[itemId]));
    if (!Number.isFinite(shopify) || shopify === target) return;
    plan.push({ 'Inventory Item ID': inv.id, 'SKU': v.sku || '', 'Striven Item ID': itemId, 'Striven On Hand': onHand[itemId],
      'Striven On Hand Target': target, 'Shopify Available': shopify, 'Delta': target - shopify, 'Action': 'SET ' + target,
      'Result': 'PLANNED', 'Planned At': new Date().toISOString() });
  });
  return plan;
}

function ssxStrivenOnHandIndex_(cfg) {
  const idx = ssxBuildIndexes_(cfg);
  if (idx.itemsProblem) throw ssxError_('BUSINESS', idx.itemsProblem);
  const items = ssxReadSnapshot_(SSX.SHEETS.STRIVEN_ITEMS);
  const idCol = ssxCol_(items.headers, SSX.COLUMNS.ITEM_ID), qtyCol = ssxCol_(items.headers, SSX.COLUMNS.ITEM_ON_HAND);
  if (qtyCol === -1) throw ssxError_('BUSINESS', 'Striven_Items has no on-hand column (' + SSX.COLUMNS.ITEM_ON_HAND.join('/') + '); add it to the Striven Items report.');
  const out = {};
  items.rows.forEach(function (r) {
    const id = String(r[idCol] || '').trim(), q = Number(r[qtyCol]);
    if (id && Number.isFinite(q)) out[id] = q;
  });
  return out;
}

function ssxCountBy_(rows, field) {
  const out = {};
  rows.forEach(function (r) { const k = r[field] || 'BLANK'; out[k] = (out[k] || 0) + 1; });
  return out;
}
