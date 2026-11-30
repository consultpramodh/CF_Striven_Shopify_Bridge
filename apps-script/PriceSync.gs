/**
 * PriceSync.gs — Feature 1: price sync between Shopify, Striven and manufacturer websites.
 *
 * Uses the Striven items data (Manufacturer, Item Number / SKU, UPC, Price, MAPPricing).
 * 1. refreshManufacturerPrices(): for each Shopify product, builds its manufacturer page from a
 *    per-manufacturer URL pattern in "Manufacturer Sites" (e.g. https://brand.com/products/{sku})
 *    and reads the price. Results go to "Manufacturer Prices"; pages are re-read every
 *    CONFIG.MFR_RECHECK_DAYS.
 * 2. runPriceCheck(): compares Shopify, Striven and the manufacturer price (website price, or
 *    Striven's MAP price when no website price is known). Only mismatches go to "Price Check".
 * 3. pushApprovedPrices(): for rows you tick in "Approve", sets the Shopify price to
 *    "Suggested Price" after re-checking the live variant. Striven prices are reported, not changed.
 */

const MFR_SITE_HEADERS = ['Manufacturer', 'Product URL', 'Price Pattern'];
const MFR_PRICE_HEADERS = ['SKU', 'Manufacturer', 'URL', 'Manufacturer Price', 'Checked At', 'Status'];
const PRICE_HEADERS = ['SKU', 'Product', 'Shopify Price', 'Striven Price', 'MAP Price', 'Website Price', 'Issue',
  'Suggested Price', 'Approve', 'Result', 'Variant ID', 'Manufacturer URL'];


/* ---------------- 1. Manufacturer prices ---------------- */

function refreshManufacturerPrices() {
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
    const url = String(site['Product URL']).replace(/\{sku\}/gi, encodeURIComponent(it.sku || it.number))
      .replace(/\{itemnumber\}/gi, encodeURIComponent(it.number)).replace(/\{upc\}/gi, encodeURIComponent(it.upc));
    const prev = previous[sku_(v.sku)];
    const fresh = prev && prev['URL'] === url && prev['Checked At'] && Date.now() - new Date(prev['Checked At']).getTime() < CONFIG.MFR_RECHECK_DAYS * 86400000;
    rows.push(fresh ? prev : { 'SKU': v.sku, 'Manufacturer': it.manufacturer, 'URL': url, pattern: site['Price Pattern'], due: true });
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
  writeSheet_(SHEETS.MFR_PRICES, MFR_PRICE_HEADERS, rows);
  const found = due.filter(function (r) { return r['Status'] === 'OK'; }).length;
  log_('Manufacturer pages: ' + rows.length + ' products, ' + due.length + ' read now, ' + found + ' prices found.');
  return { products: rows.length, checked: due.length, found: found };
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


/* ---------------- 2. Price check ---------------- */

function runPriceCheck() {
  const items = strivenItemsBySku_();
  const website = {};
  readSheet_(SHEETS.MFR_PRICES).rows.forEach(function (r) {
    if (money_(r['Manufacturer Price']) !== null) website[sku_(r['SKU'])] = { price: money_(r['Manufacturer Price']), url: r['URL'] };
  });
  const previous = {};
  readSheet_(SHEETS.PRICES).rows.forEach(function (r) { previous[r['Variant ID']] = r; });

  const rows = comparePrices_(fetchShopifyVariants_(), items, website, previous);
  writeSheet_(SHEETS.PRICES, PRICE_HEADERS, rows).getRange(2, PRICE_HEADERS.indexOf('Approve') + 1, Math.max(rows.length, 1), 1).insertCheckboxes();

  const counts = {};
  rows.forEach(function (r) { r['Issue'].split('; ').forEach(function (i) { counts[i] = (counts[i] || 0) + 1; }); });
  notify_('Price check: ' + rows.length + ' product(s) need attention', Object.keys(counts).map(function (k) { return counts[k] + ' × ' + k; }));
  return rows.length;
}

/**
 * Pure comparison. Manufacturer price = website price, else Striven MAP (when above zero).
 * Suggested price = manufacturer price, else the Striven price.
 */
function comparePrices_(variants, items, website, previous) {
  const tol = CONFIG.PRICE_TOLERANCE + 1e-9;
  const differs = function (a, b) { return a !== null && b !== null && Math.abs(a - b) > tol; };
  const out = [];
  variants.forEach(function (v) {
    const key = sku_(v.sku);
    if (!key) return;
    const list = items[key] || [];
    const shop = money_(v.price);
    const it = list.length === 1 ? list[0] : null;
    const sv = it ? it.price : null;
    const map = it && it.map > 0 ? it.map : null;
    const web = website[key] ? website[key].price : null;
    const mfr = web !== null ? web : map;
    const source = web !== null ? 'website' : 'MAP';
    const issues = [];
    if (list.length > 1) issues.push('SKU on ' + list.length + ' Striven items');
    if (differs(shop, mfr)) issues.push('Shopify ≠ manufacturer (' + source + ')');
    if (differs(sv, mfr)) issues.push('Striven ≠ manufacturer (' + source + ')');
    if (differs(shop, sv)) issues.push('Shopify ≠ Striven');
    if (!issues.length) return;
    const onSale = money_(v.compareAtPrice) !== null && money_(v.compareAtPrice) > shop;
    if (onSale) issues.push('On sale in Shopify');
    const suggested = mfr !== null ? mfr : sv;
    const prev = previous[v.id];
    const keepApproval = prev && prev['Approve'] === true && money_(prev['Suggested Price']) === suggested;
    out.push({
      'SKU': v.sku, 'Product': v.title, 'Shopify Price': shop, 'Striven Price': sv === null ? '' : sv,
      'MAP Price': map === null ? '' : map, 'Website Price': web === null ? '' : web, 'Issue': issues.join('; '),
      'Suggested Price': suggested === null ? '' : suggested, 'Approve': !!keepApproval && !onSale,
      'Result': '', 'Variant ID': v.id, 'Manufacturer URL': website[key] ? website[key].url : ''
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
