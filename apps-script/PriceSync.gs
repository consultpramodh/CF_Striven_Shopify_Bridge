/**
 * PriceSync.gs — Feature 1: price sync.
 *
 * SYNC (same rules as the existing, live-verified variance code):
 *   buildVariance(): Striven target = MAPPricing if it is a number, else Price. Lists ACTIVE Shopify
 *   variants priced more than $0.01 BELOW the target. Never lowers prices. Skips sale items
 *   (compare-at > price), zero/negative targets and SKUs on more than one Striven item.
 *   Rows start unchecked, biggest gap first.
 *   pushApprovedPrices(): for rows ticked in "Update Shopify?", re-reads the live variant (same SKU,
 *   ACTIVE, not on sale, price unchanged, still a raise), updates the price only, reads it back.
 *
 * NOTIFY (reports only, changes nothing):
 *   checkManufacturerPrices(): builds each product's manufacturer page from one URL pattern per
 *   manufacturer in "Manufacturer Sites" ({sku}, {itemnumber}, {mpn} = ManufacturePart, {upc}),
 *   reads the price, and emails where the website differs
 *   from Striven's target or Shopify's price.
 */

const MFR_SITE_HEADERS = ['Manufacturer', 'Product URL', 'Price Pattern'];
const MFR_PRICE_HEADERS = ['SKU', 'Manufacturer', 'URL', 'Manufacturer Price', 'Striven Target', 'Shopify Price', 'Discrepancy', 'Checked At', 'Status'];
const VARIANCE_HEADERS = ['SKU', 'Item Name', 'Striven Price (Effective)', 'Striven Price (Base)', 'Striven MAP', 'Shopify Price',
  'Delta (Shopify - Striven)', 'Update Shopify?', 'Target Price', 'Update Status', 'Last Attempt', 'Shopify Variant ID', 'Product'];


/* ---------------- NOTIFY: manufacturer website prices ---------------- */

function checkManufacturerPrices() {
  const sites = {};
  readSheet_(SHEETS.MFR_SITES).rows.forEach(function (r) {
    if (r['Manufacturer'] && r['Product URL']) sites[String(r['Manufacturer']).trim().toLowerCase()] = r;
  });
  if (!Object.keys(sites).length) throw new Error('Add at least one row to "' + SHEETS.MFR_SITES + '" (Manufacturer | Product URL with {sku}).');
  const items = strivenItemsBySku_();
  const previous = {};
  readSheet_(SHEETS.MFR_PRICES).rows.forEach(function (r) { previous[sku_(r['SKU'])] = r; });

  // One row per Shopify SKU whose Striven item's manufacturer has a URL pattern.
  const rows = [];
  fetchShopifyVariants_().forEach(function (v) {
    const list = items[sku_(v.sku)] || [];
    const site = list.length === 1 && sites[list[0].manufacturer.toLowerCase()];
    if (!site || rows.some(function (x) { return sku_(x['SKU']) === sku_(v.sku); })) return;
    const it = list[0];
    v.target = strivenTarget_(it);
    const url = String(site['Product URL']).replace(/\{sku\}/gi, encodeURIComponent(it.sku || it.number))
      .replace(/\{itemnumber\}/gi, encodeURIComponent(it.number)).replace(/\{upc\}/gi, encodeURIComponent(it.upc)).replace(/\{mpn\}/gi, encodeURIComponent(it.mpn || it.number));
    const prev = previous[sku_(v.sku)];
    const fresh = prev && prev['URL'] === url && prev['Checked At'] && Date.now() - new Date(prev['Checked At']).getTime() < CONFIG.MFR_RECHECK_DAYS * 86400000;
    const row = fresh ? prev : { 'SKU': v.sku, 'Manufacturer': it.manufacturer, 'URL': url, pattern: site['Price Pattern'], due: true };
    row['Striven Target'] = v.target === null ? '' : v.target;
    row['Shopify Price'] = money_(v.price);
    rows.push(row);
  });

  const due = rows.filter(function (r) { return r.due; }).slice(0, CONFIG.MFR_PAGES_PER_RUN);
  for (let i = 0; i < due.length; i += 20) {
    const batch = due.slice(i, i + 20);
    const responses = UrlFetchApp.fetchAll(batch.map(function (r) {
      return { url: r['URL'], muteHttpExceptions: true, followRedirects: true, headers: { 'User-Agent': 'Mozilla/5.0 (price check)' } };
    }));
    batch.forEach(function (r, j) {
      const code = responses[j].getResponseCode();
      const price = code === 200 ? extractPrice_(responses[j].getContentText(), r.pattern) : null;
      r['Manufacturer Price'] = price === null ? '' : price;
      r['Checked At'] = new Date();
      r['Status'] = code !== 200 ? 'Page error ' + code : price === null ? 'No price found on page' : 'OK';
    });
  }
  const tol = CONFIG.PRICE_TOLERANCE + 1e-9;
  const alerts = [];
  rows.forEach(function (r) {
    const web = money_(r['Manufacturer Price']);
    const parts = [];
    if (web !== null && money_(r['Striven Target']) > 0 && Math.abs(web - r['Striven Target']) > tol) parts.push('Striven ' + Number(r['Striven Target']).toFixed(2));
    if (web !== null && Math.abs(web - r['Shopify Price']) > tol) parts.push('Shopify ' + Number(r['Shopify Price']).toFixed(2));
    r['Discrepancy'] = parts.length ? 'Website ' + web.toFixed(2) + ' vs ' + parts.join(', ') : '';
    if (parts.length) alerts.push(r['SKU'] + ' (' + r['Manufacturer'] + '): ' + r['Discrepancy']);
  });
  writeSheet_(SHEETS.MFR_PRICES, MFR_PRICE_HEADERS, rows);
  const found = due.filter(function (r) { return r['Status'] === 'OK'; }).length;
  log_('Manufacturer pages: ' + rows.length + ' products, ' + due.length + ' read now, ' + found + ' prices found.');
  if (alerts.length) notify_(alerts.length + ' manufacturer price discrepancy(ies)', alerts.slice(0, 200));
  return { products: rows.length, checked: due.length, found: found, discrepancies: alerts.length };
}

/**
 * Finds a price in a product page. Tries, in order: the manufacturer's own Price Pattern (a regex
 * whose first group is the price), schema.org JSON-LD offers, then common price meta tags.
 */
function extractPrice_(html, pattern) {
  if (pattern) {
    const m = html.match(new RegExp(pattern, 'i'));
    return m ? money_(m[1]) : null;
  }
  const blocks = html.match(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (let i = 0; i < blocks.length; i++) {
    try {
      const price = jsonLdPrice_(JSON.parse(blocks[i].replace(/^<script[^>]*>|<\/script>$/gi, '')));
      if (price !== null) return price;
    } catch (e) { /* invalid JSON-LD block: try the next */ }
  }
  const meta = html.match(/<meta[^>]+(?:property|itemprop|name)=["'](?:product:price:amount|og:price:amount|price)["'][^>]*content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|itemprop|name)=["'](?:product:price:amount|og:price:amount|price)["']/i);
  return meta ? money_(meta[1]) : null;
}

function jsonLdPrice_(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) { for (let i = 0; i < node.length; i++) { const p = jsonLdPrice_(node[i]); if (p !== null) return p; } return null; }
  if (node.offers) {
    const offers = [].concat(node.offers);
    for (let i = 0; i < offers.length; i++) {
      const p = money_(offers[i].price !== undefined ? offers[i].price : offers[i].lowPrice);
      if (p !== null && p > 0) return p;
    }
  }
  return jsonLdPrice_(node['@graph']);
}


/* ---------------- SYNC: variance (Striven → Shopify) ---------------- */

/** Striven target: MAPPricing when it is a number (including 0), else Price. */
function strivenTarget_(it) {
  return it.map !== null ? it.map : it.price;
}

function buildVariance() {
  const items = strivenItemsBySku_();
  const rows = varianceRows_(fetchShopifyVariants_(), items);
  writeSheet_(SHEETS.VARIANCE, VARIANCE_HEADERS, rows).getRange(2, VARIANCE_HEADERS.indexOf('Update Shopify?') + 1, Math.max(rows.length, 1), 1).insertCheckboxes();
  notify_('Price variance: ' + rows.length + ' Shopify price(s) below Striven', rows.slice(0, 50).map(function (r) {
    return r['SKU'] + ': Shopify ' + r['Shopify Price'].toFixed(2) + ' → ' + r['Target Price'].toFixed(2);
  }));
  return rows.length;
}

/** Pure: the existing variance rules. */
function varianceRows_(variants, items) {
  const rows = [];
  variants.forEach(function (v) {
    const key = sku_(v.sku);
    const list = (items[key] || []).filter(function (it) { return sku_(it.number) === key; }); // ItemNumber match, as before
    if (!key || list.length !== 1) return;
    const it = list[0], target = strivenTarget_(it), shop = money_(v.price), compareAt = money_(v.compareAtPrice);
    if (target === null || target <= 0 || shop === null || shop < 0) return;
    if (compareAt !== null && compareAt > shop) return;          // on sale
    if (!(shop + CONFIG.PRICE_TOLERANCE < target)) return;        // raise only
    rows.push({
      'SKU': v.sku, 'Item Name': it.name, 'Striven Price (Effective)': target, 'Striven Price (Base)': it.price === null ? '' : it.price,
      'Striven MAP': it.map === null ? '' : it.map, 'Shopify Price': shop, 'Delta (Shopify - Striven)': Math.round((shop - target) * 100) / 100,
      'Update Shopify?': false, 'Target Price': target, 'Update Status': '', 'Last Attempt': '', 'Shopify Variant ID': v.id, 'Product': v.title
    });
  });
  return rows.sort(function (a, b) { return a['Delta (Shopify - Striven)'] - b['Delta (Shopify - Striven)']; });
}

function fetchShopifyVariants_() {
  const out = [];
  let after = null;
  do {
    const conn = shopify_('query($after: String) { productVariants(first: 100, after: $after) { nodes { id sku price compareAtPrice product { title status } } pageInfo { hasNextPage endCursor } } }', { after: after }).productVariants;
    conn.nodes.forEach(function (n) {
      if (n.product.status === 'ACTIVE') out.push({ id: n.id, sku: n.sku, price: n.price, compareAtPrice: n.compareAtPrice, title: n.product.title });
    });
    after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (after);
  return out;
}


/* ---------------- SYNC: push ticked rows ---------------- */

function pushApprovedPrices() {
  const t = readSheet_(SHEETS.VARIANCE);
  const ticked = t.rows.filter(function (r) { return r['Update Shopify?'] === true && !/^Updated/.test(r['Update Status']); })
    .slice(0, CONFIG.MAX_PRICE_PUSHES_PER_RUN);
  let updated = 0;
  ticked.forEach(function (r) {
    let result;
    try { result = setShopifyPrice_(r['Shopify Variant ID'], r['SKU'], money_(r['Target Price']), money_(r['Shopify Price'])); }
    catch (e) { result = 'Error: ' + e.message; }
    if (/^Updated/.test(result)) updated++;
    updateRow_(t, r, { 'Update Status': result, 'Last Attempt': new Date() });
  });
  notify_('Prices pushed to Shopify', [updated + ' updated, ' + (ticked.length - updated) + ' not updated (see Update Status).']);
  return updated;
}

/** Re-reads the live variant and only raises an unchanged, active, non-sale price; then reads it back. */
function setShopifyPrice_(variantId, sku, target, expectedCurrent) {
  if (target === null || target <= 0) return 'Skipped: no valid target price';
  const read = function () { return shopify_('query($id: ID!) { productVariant(id: $id) { id sku price compareAtPrice product { id status } } }', { id: variantId }).productVariant; };
  const live = read();
  if (!live) return 'Skipped: variant no longer exists';
  if (sku_(live.sku) !== sku_(sku)) return 'Skipped: Shopify SKU changed; rebuild variance';
  if (live.product.status !== 'ACTIVE') return 'Skipped: product not active';
  const current = money_(live.price);
  if (Math.abs(current - target) < 0.005) return 'Updated (already ' + target.toFixed(2) + ')';
  if (money_(live.compareAtPrice) !== null && money_(live.compareAtPrice) > current) return 'Skipped: on sale';
  if (Math.abs(current - expectedCurrent) > 0.005) return 'Skipped: Shopify price changed to ' + current.toFixed(2) + '; rebuild variance';
  if (!(current + CONFIG.PRICE_TOLERANCE < target)) return 'Skipped: would not be a raise';
  const res = shopify_('mutation($p: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $p, variants: $v) { userErrors { message } } }',
    { p: live.product.id, v: [{ id: variantId, price: target.toFixed(2) }] }).productVariantsBulkUpdate;
  if (res.userErrors.length) return 'Error: ' + res.userErrors.map(function (e) { return e.message; }).join('; ');
  const after = money_(read().price);
  return Math.abs(after - target) < 0.005 ? 'Updated ' + current.toFixed(2) + ' → ' + target.toFixed(2) : 'Error: read-back shows ' + after;
}
