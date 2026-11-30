/**
 * PriceSync.gs — Feature 1: price sync between Shopify, Striven and manufacturer websites.
 *
 * 1. refreshManufacturerPrices(): reads the price from each URL in "Manufacturer Links"
 *    (columns: SKU | URL | Price Pattern). Pages are re-read every CONFIG.MFR_RECHECK_DAYS.
 * 2. runPriceCheck(): compares Shopify, Striven and manufacturer prices per SKU and writes
 *    only the mismatches to "Price Check", then emails a summary.
 * 3. pushApprovedPrices(): for rows you tick in "Approve", sets the Shopify price to
 *    "Suggested Price" after re-checking the live variant. Striven prices are reported,
 *    not changed.
 */

const PRICE_HEADERS = ['SKU', 'Product', 'Shopify Price', 'Striven Price', 'Manufacturer Price', 'Issue',
  'Suggested Price', 'Approve', 'Result', 'Variant ID', 'Manufacturer URL'];


/* ---------------- 1. Manufacturer prices ---------------- */

function refreshManufacturerPrices() {
  const t = readSheet_(SHEETS.MFR);
  if (!t.sheet) throw new Error('Create the "' + SHEETS.MFR + '" sheet first (Setup).');
  ['Manufacturer Price', 'Checked At', 'Status'].forEach(function (h) {
    if (t.headers.indexOf(h) === -1) { t.sheet.getRange(1, t.headers.length + 1).setValue(h); t.headers.push(h); }
  });
  const due = t.rows.filter(function (r) {
    return r['URL'] && (!r['Checked At'] || Date.now() - new Date(r['Checked At']).getTime() > CONFIG.MFR_RECHECK_DAYS * 86400000);
  }).slice(0, CONFIG.MFR_PAGES_PER_RUN);

  let found = 0;
  for (let i = 0; i < due.length; i += 20) {
    const batch = due.slice(i, i + 20);
    const responses = UrlFetchApp.fetchAll(batch.map(function (r) {
      return { url: String(r['URL']).trim(), muteHttpExceptions: true, followRedirects: true, headers: { 'User-Agent': 'Mozilla/5.0 (price check)' } };
    }));
    batch.forEach(function (r, j) {
      const code = responses[j].getResponseCode();
      const price = code === 200 ? extractPrice_(responses[j].getContentText(), r['Price Pattern']) : null;
      if (price !== null) found++;
      updateRow_(t, r, {
        'Manufacturer Price': price === null ? '' : price,
        'Checked At': new Date(),
        'Status': code !== 200 ? 'Page error ' + code : price === null ? 'No price found on page' : 'OK'
      });
    });
  }
  log_('Manufacturer pages checked: ' + due.length + ', prices found: ' + found);
  return { checked: due.length, found: found };
}

/**
 * Finds a price in a product page. Tries, in order: the row's own Price Pattern (a regex whose
 * first group is the price), schema.org JSON-LD offers, then common price meta tags.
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


/* ---------------- 2. Price check ---------------- */

function runPriceCheck() {
  const striven = {};
  readSheet_(SHEETS.ITEMS).rows.forEach(function (r) {
    const sku = sku_(pick_(r, ['ItemNumber', 'Item Number', 'SKU']));
    if (sku) striven[sku] = money_(pick_(r, ['Price', 'ItemPrice', 'Sales Price']));
  });
  if (!Object.keys(striven).length) throw new Error('"' + SHEETS.ITEMS + '" is empty: run Refresh Striven Data first.');
  const mfr = {};
  readSheet_(SHEETS.MFR).rows.forEach(function (r) {
    if (r['SKU'] && money_(r['Manufacturer Price']) !== null) mfr[sku_(r['SKU'])] = { price: money_(r['Manufacturer Price']), url: r['URL'] };
  });
  const previous = {};
  readSheet_(SHEETS.PRICES).rows.forEach(function (r) { previous[r['Variant ID']] = r; });

  const rows = comparePrices_(fetchShopifyVariants_(), striven, mfr, previous);
  writeSheet_(SHEETS.PRICES, PRICE_HEADERS, rows).getRange(2, PRICE_HEADERS.indexOf('Approve') + 1, Math.max(rows.length, 1), 1).insertCheckboxes();

  const counts = {};
  rows.forEach(function (r) { r['Issue'].split('; ').forEach(function (i) { counts[i] = (counts[i] || 0) + 1; }); });
  notify_('Price check: ' + rows.length + ' SKU(s) need attention', Object.keys(counts).map(function (k) { return counts[k] + ' × ' + k; }));
  return rows.length;
}

/** Pure comparison. The manufacturer price is the reference when known; otherwise Striven's. */
function comparePrices_(variants, striven, mfr, previous) {
  const tol = CONFIG.PRICE_TOLERANCE + 1e-9;
  const out = [];
  variants.forEach(function (v) {
    const sku = sku_(v.sku);
    if (!sku) return;
    const shop = money_(v.price), sv = striven[sku] === undefined ? null : striven[sku], m = mfr[sku] ? mfr[sku].price : null;
    const issues = [];
    if (m !== null && Math.abs(shop - m) > tol) issues.push('Shopify ≠ manufacturer');
    if (m !== null && sv !== null && Math.abs(sv - m) > tol) issues.push('Striven ≠ manufacturer');
    if (sv !== null && Math.abs(shop - sv) > tol) issues.push('Shopify ≠ Striven');
    if (!issues.length) return;
    if (sv === null && striven[sku] === undefined) issues.push('Not in Striven');
    const onSale = money_(v.compareAtPrice) !== null && money_(v.compareAtPrice) > shop;
    if (onSale) issues.push('On sale in Shopify');
    const suggested = m !== null ? m : sv;
    const prev = previous[v.id];
    const keepApproval = prev && prev['Approve'] === true && money_(prev['Suggested Price']) === suggested;
    out.push({
      'SKU': v.sku, 'Product': v.title, 'Shopify Price': shop, 'Striven Price': sv === null ? '' : sv,
      'Manufacturer Price': m === null ? '' : m, 'Issue': issues.join('; '),
      'Suggested Price': suggested === null ? '' : suggested, 'Approve': keepApproval && !onSale,
      'Result': '', 'Variant ID': v.id, 'Manufacturer URL': mfr[sku] ? mfr[sku].url : ''
    });
  });
  return out;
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


/* ---------------- 3. Push approved prices ---------------- */

function pushApprovedPrices() {
  const t = readSheet_(SHEETS.PRICES);
  const approved = t.rows.filter(function (r) { return r['Approve'] === true && !/^Updated/.test(r['Result']); }).slice(0, CONFIG.MAX_PRICE_PUSHES_PER_RUN);
  let updated = 0;
  approved.forEach(function (r) {
    let result;
    try { result = setShopifyPrice_(r['Variant ID'], money_(r['Suggested Price']), money_(r['Shopify Price'])); }
    catch (e) { result = 'Error: ' + e.message; }
    if (/^Updated/.test(result)) updated++;
    updateRow_(t, r, { 'Result': result, 'Approve': /^Updated/.test(result) ? true : false });
  });
  notify_('Prices pushed to Shopify', [updated + ' updated, ' + (approved.length - updated) + ' not updated (see Result column).']);
  return updated;
}

/** Re-reads the variant, refuses if it changed or is on sale, updates, then reads back. */
function setShopifyPrice_(variantId, target, expectedCurrent) {
  if (target === null || target <= 0) return 'Skipped: no valid suggested price';
  const read = function () { return shopify_('query($id: ID!) { productVariant(id: $id) { id price compareAtPrice product { id } } }', { id: variantId }).productVariant; };
  const live = read();
  if (!live) return 'Skipped: variant no longer exists';
  const current = money_(live.price);
  if (Math.abs(current - target) < 0.005) return 'Updated (already ' + target.toFixed(2) + ')';
  if (Math.abs(current - expectedCurrent) > 0.005) return 'Skipped: Shopify price changed to ' + current.toFixed(2) + '; run Price Check again';
  if (money_(live.compareAtPrice) !== null && money_(live.compareAtPrice) > current) return 'Skipped: on sale';
  const res = shopify_('mutation($p: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $p, variants: $v) { userErrors { message } } }',
    { p: live.product.id, v: [{ id: variantId, price: target.toFixed(2) }] }).productVariantsBulkUpdate;
  if (res.userErrors.length) return 'Error: ' + res.userErrors.map(function (e) { return e.message; }).join('; ');
  const after = money_(read().price);
  return Math.abs(after - target) < 0.005 ? 'Updated ' + current.toFixed(2) + ' → ' + target.toFixed(2) : 'Error: read-back shows ' + after;
}
