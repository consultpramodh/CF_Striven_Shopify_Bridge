/**
 * PriceSync.gs — Feature 1: price sync.
 *
 * SYNC (same rules as the existing, live-verified variance code):
 *   buildVariance(): Striven target = MAPPricing if it is a number, else Price. Lists ACTIVE Shopify
 *   variants priced more than $0.01 BELOW the target. Never lowers prices. Skips sale items
 *   (compare-at > price), zero/negative targets and SKUs on more than one Striven item.
 *   Rows start unchecked, biggest gap first. Active Shopify discounts are read first: a row whose
 *   product is in an item-specific discount (products, variants or collections) shows it in
 *   "Shopify Discount" and is never pushed. Store-wide and app discounts are reported, not applied.
 *   pushApprovedPrices(): for rows ticked in "Update Shopify?", re-reads the live variant (same SKU,
 *   ACTIVE, not on sale, price unchanged, still a raise), updates the price only, reads it back.
 *
 * NOTIFY (reports only, changes nothing):
 *   checkManufacturerPrices(): builds each product's manufacturer page from one URL pattern per
 *   manufacturer in "Manufacturer Sites" ({sku}, {itemnumber}, {mpn} = ManufacturePart, {upc}),
 *   reads the price, and emails where the website differs
 *   from Striven's target or Shopify's price.
 *   Sites whose URLs are not built from the SKU (e.g. Napoleon) use "find:<link prefix> <listing or sitemap URLs>":
 *   product links are collected from those pages ({page} = 0,1,2…) and matched to the SKU by the end of the link
 *   (…/oakville-x4-gdix4n-1 ↔ GDIX4N-1). Links are kept in "Manufacturer Links" and re-collected weekly.
 *
 * NOTIFY: web price check (reports only):
 *   webPriceCheck() (hourly): collects the finished batch and sends the next WEB_PRICE_PER_RUN products of WEB_PRICE_MANUFACTURERS
 *   (most expensive first, each re-checked every WEB_PRICE_RECHECK_DAYS) to Claude as one Message Batch.
 *   Claude searches the web for the official Canadian price and Canadian competitors' prices. Later runs collect
 *   the results into "Web Prices" and email products whose Shopify price differs from the official price
 *   or that a competitor sells for less.
 */

const MFR_SITE_HEADERS = ['Manufacturer', 'Product URL', 'Price Pattern'];
const MFR_LINK_HEADERS = ['Manufacturer', 'URL', 'Found At'];
const MFR_PRICE_HEADERS = ['SKU', 'Manufacturer', 'URL', 'Manufacturer Price', 'Striven Target', 'Shopify Price', 'Discrepancy', 'Checked At', 'Status'];
const VARIANCE_HEADERS = ['SKU', 'Item Name', 'Striven Price (Effective)', 'Striven Price (Base)', 'Striven MAP', 'Shopify Price',
  'Delta (Shopify - Striven)', 'Update Shopify?', 'Target Price', 'Update Status', 'Last Attempt', 'Shopify Variant ID', 'Product', 'Shopify Discount'];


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
  const links = { cached: readSheet_(SHEETS.MFR_LINKS).rows, built: {}, changed: false };

  // One row per Shopify SKU whose Striven item's manufacturer has a URL pattern.
  const rows = [];
  fetchShopifyVariants_().forEach(function (v) {
    const list = items[sku_(v.sku)] || [];
    const site = list.length === 1 && sites[list[0].manufacturer.toLowerCase()];
    if (!site || rows.some(function (x) { return sku_(x['SKU']) === sku_(v.sku); })) return;
    const it = list[0];
    v.target = strivenTarget_(it);
    const find = /^find:/i.test(String(site['Product URL']).trim());
    const url = find ? findProductLink_(siteLinks_(site, links), [it.mpn, it.number, v.sku]) :
      String(site['Product URL']).replace(/\{sku\}/gi, encodeURIComponent(it.sku || it.number))
      .replace(/\{itemnumber\}/gi, encodeURIComponent(it.number)).replace(/\{upc\}/gi, encodeURIComponent(it.upc)).replace(/\{mpn\}/gi, encodeURIComponent(it.mpn || it.number));
    const prev = previous[sku_(v.sku)];
    const fresh = prev && url && prev['URL'] === url && prev['Checked At'] && Date.now() - new Date(prev['Checked At']).getTime() < CONFIG.MFR_RECHECK_DAYS * 86400000;
    const row = fresh ? prev : url ? { 'SKU': v.sku, 'Manufacturer': it.manufacturer, 'URL': url, pattern: site['Price Pattern'], due: true }
      : { 'SKU': v.sku, 'Manufacturer': it.manufacturer, 'URL': '', 'Manufacturer Price': '', 'Checked At': new Date(), 'Status': 'Product page not found on site' };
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
  if (links.changed) {
    const keep = links.cached.filter(function (r) { return !links.built[String(r['Manufacturer']).trim().toLowerCase()]; });
    Object.keys(links.built).forEach(function (k) { links.built[k].urls.forEach(function (u) { keep.push({ 'Manufacturer': links.built[k].name, 'URL': u, 'Found At': links.built[k].at }); }); });
    writeSheet_(SHEETS.MFR_LINKS, MFR_LINK_HEADERS, keep);
  }
  const found = due.filter(function (r) { return r['Status'] === 'OK'; }).length;
  log_('Manufacturer pages: ' + rows.length + ' products, ' + due.length + ' read now, ' + found + ' prices found.');
  if (alerts.length) notify_(alerts.length + ' manufacturer price discrepancy(ies)', alerts.slice(0, 200));
  return { products: rows.length, checked: due.length, found: found, discrepancies: alerts.length };
}

/**
 * Product links for a "find:" site: from the Manufacturer Links sheet when collected in the last
 * MFR_RECHECK_DAYS, else collected now from the listing pages / sitemaps after the link prefix.
 */
function siteLinks_(site, links) {
  const name = String(site['Manufacturer']).trim(), key = name.toLowerCase();
  if (links.built[key]) return links.built[key].urls;
  const cached = links.cached.filter(function (r) { return String(r['Manufacturer']).trim().toLowerCase() === key && r['URL']; });
  if (cached.length && Date.now() - new Date(cached[0]['Found At']).getTime() < CONFIG.MFR_RECHECK_DAYS * 86400000) {
    links.built[key] = { name: name, urls: cached.map(function (r) { return String(r['URL']); }), at: cached[0]['Found At'], cachedOnly: true };
    return links.built[key].urls;
  }
  const parts = String(site['Product URL']).trim().replace(/^find:/i, '').trim().split(/\s+/);
  const prefix = parts.shift(), origin = (prefix.match(/^https?:\/\/[^\/]+/i) || [''])[0];
  const found = {}, seenCodes = [];
  const collect = function (html) {
    let n = 0;
    const re = /(?:href=["']|<loc>\s*)([^"'<\s]+)/gi;
    let m;
    while ((m = re.exec(html))) {
      let u = m[1].replace(/&amp;/g, '&').split(/[?#]/)[0];
      if (u.charAt(0) === '/') u = origin + u;
      if (u.indexOf(prefix) === 0 && /\/products?\//i.test(u) && !found[u]) { found[u] = true; n++; }
    }
    return n;
  };
  const get = function (urls) {
    return UrlFetchApp.fetchAll(urls.map(function (u) { return { url: u, muteHttpExceptions: true, followRedirects: true, headers: { 'User-Agent': 'Mozilla/5.0 (price check)' } }; }))
      .map(function (r, i) { const c = r.getResponseCode(); const body = c === 200 ? r.getContentText() : ''; seenCodes.push(urls[i].replace(/^https?:\/\/[^\/]+/, '') + ' → ' + c + (c === 200 ? ' (' + Math.round(body.length / 1024) + ' KB)' : '')); return body; });
  };
  parts.forEach(function (src) {
    if (src.indexOf('{page}') === -1) {
      const body = get([src])[0];
      collect(body);
      // Sitemap index: read the child sitemaps too.
      const kids = (body.match(/<sitemap>[\s\S]*?<loc>\s*([^<\s]+)/gi) || []).map(function (x) { return x.replace(/[\s\S]*<loc>\s*/i, ''); }).slice(0, 50);
      if (kids.length) get(kids).forEach(collect);
      return;
    }
    for (let p = 0; p < CONFIG.MFR_LIST_PAGES_MAX; p += 10) {
      const batch = [];
      for (let q = p; q < Math.min(p + 10, CONFIG.MFR_LIST_PAGES_MAX); q++) batch.push(src.replace(/\{page\}/g, q));
      if (!get(batch).reduce(function (n, body) { return n + collect(body); }, 0)) break;
    }
  });
  const urls = Object.keys(found);
  links.built[key] = { name: name, urls: urls, at: new Date() };
  links.changed = true;
  log_(name + ': ' + urls.length + ' product links collected. Pages read: ' + seenCodes.slice(0, 12).join(', ') + (seenCodes.length > 12 ? ' …' : ''));
  return urls;
}

/** The product link whose last segment ends with one of the codes (exactly, else with a -<digit> revision). */
function findProductLink_(urls, codes) {
  const slugs = codes.map(function (c) { return String(c || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); })
    .filter(function (c, i, a) { return c.length >= 3 && a.indexOf(c) === i; });
  const last = function (u) { return u.replace(/\/+$/, '').split('/').pop().toLowerCase(); };
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < slugs.length; i++) {
      const hit = urls.filter(function (u) {
        const seg = last(u);
        return pass === 0 ? (seg === slugs[i] || seg.slice(-slugs[i].length - 1) === '-' + slugs[i]) : new RegExp('(^|-)' + slugs[i] + '-\\d$').test(seg);
      });
      if (hit.length) return hit.sort(function (a, b) { return a.length - b.length; })[0];
    }
  }
  return '';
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
  const disc = shopifyDiscounts_();
  const items = strivenItemsBySku_();
  const rows = varianceRows_(fetchShopifyVariants_(), items, disc);
  writeSheet_(SHEETS.VARIANCE, VARIANCE_HEADERS, rows).getRange(2, VARIANCE_HEADERS.indexOf('Update Shopify?') + 1, Math.max(rows.length, 1), 1).insertCheckboxes();
  const discounted = rows.filter(function (r) { return r['Shopify Discount'] && !disc.error; }).length;
  notify_('Price variance: ' + rows.length + ' Shopify price(s) below Striven', (rows.length || disc.error ? discountNotes_(disc, discounted) : []).concat(rows.slice(0, 50).map(function (r) {
    return r['SKU'] + ': Shopify ' + r['Shopify Price'].toFixed(2) + ' → ' + r['Target Price'].toFixed(2) + (r['Shopify Discount'] ? '  [discount: ' + r['Shopify Discount'] + ']' : '');
  })));
  return rows.length;
}

/** Lines for the variance email about Shopify discounts. */
function discountNotes_(disc, discounted) {
  const out = [];
  if (disc.error) out.push('! Shopify discounts could NOT be checked (' + disc.error + '). No price will be pushed until they can be.');
  else {
    if (discounted) out.push(discounted + ' of these are in an active Shopify discount and will not be updated (see "Shopify Discount").');
    if (disc.storeWide.length) out.push('Store-wide discounts running (apply to every item, not used to skip rows): ' + disc.storeWide.join('; '));
    if (disc.unknown.length) out.push('App discounts running (Shopify does not say which items): ' + disc.unknown.join('; '));
  }
  if (out.length) out.push('');
  return out;
}

const DISCOUNT_ITEMS_ = 'items { __typename ... on AllDiscountItems { allItems } ... on DiscountProducts { products(first: 250) { nodes { id } } productVariants(first: 250) { nodes { id } } } ... on DiscountCollections { collections(first: 50) { nodes { id } } } }';

/**
 * Active Shopify discounts (automatic and code), as { byVariant, byProduct, storeWide, unknown, error }.
 * byVariant / byProduct map an id to the discount titles that target it (collections expanded to their products).
 * Never throws: a failure (e.g. the app lacks read_discounts) comes back as error, and nothing is pushed.
 */
function shopifyDiscounts_() {
  const d = { byVariant: {}, byProduct: {}, storeWide: [], unknown: [], error: '' };
  const add = function (map, id, title) { const l = map[id] = map[id] || []; if (l.indexOf(title) === -1) l.push(title); };
  try {
    const gets = function (t) { return '... on ' + t + ' { title summary customerGets { ' + DISCOUNT_ITEMS_ + ' } }'; };
    const q = 'query($after: String) { discountNodes(first: 50, after: $after, query: "status:active") { nodes { discount { __typename ' +
      ['DiscountAutomaticBasic', 'DiscountAutomaticBxgy', 'DiscountCodeBasic', 'DiscountCodeBxgy'].map(gets).join(' ') +
      ' ... on DiscountAutomaticApp { title } ... on DiscountCodeApp { title } } } pageInfo { hasNextPage endCursor } } }';
    const collections = {};
    let after = null;
    do {
      const conn = shopify_(q, { after: after }).discountNodes;
      conn.nodes.forEach(function (n) {
        const x = n.discount || {}, code = /^DiscountCode/.test(x.__typename || ''), title = (x.title || 'Untitled') + (code ? ' (code)' : '');
        if (/App$/.test(x.__typename || '')) { d.unknown.push(title); return; }
        if (!x.customerGets) return;                        // free shipping etc.: not a price discount
        const it = x.customerGets.items || {};
        if (it.allItems) { d.storeWide.push(title + (x.summary ? ': ' + x.summary : '')); return; }
        ((it.products || {}).nodes || []).forEach(function (p) { add(d.byProduct, p.id, title); });
        ((it.productVariants || {}).nodes || []).forEach(function (v) { add(d.byVariant, v.id, title); });
        ((it.collections || {}).nodes || []).forEach(function (c) { (collections[c.id] = collections[c.id] || []).push(title); });
      });
      after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    } while (after);
    Object.keys(collections).forEach(function (cid) {
      let a = null;
      do {
        const c = shopify_('query($id: ID!, $after: String) { collection(id: $id) { products(first: 250, after: $after) { nodes { id } pageInfo { hasNextPage endCursor } } } }', { id: cid, after: a }).collection;
        if (!c) break;
        c.products.nodes.forEach(function (p) { collections[cid].forEach(function (t) { add(d.byProduct, p.id, t); }); });
        a = c.products.pageInfo.hasNextPage ? c.products.pageInfo.endCursor : null;
      } while (a);
    });
  } catch (e) {
    d.error = String(e.message || e).slice(0, 200);
  }
  return d;
}

/** Titles of the item-specific discounts on a variant ('' when none). */
function discountFor_(disc, variantId, productId) {
  if (!disc) return '';
  if (disc.error) return 'NOT CHECKED: ' + disc.error;
  return (disc.byVariant[variantId] || []).concat(disc.byProduct[productId] || []).filter(function (t, i, a) { return a.indexOf(t) === i; }).join('; ');
}

/** Pure: the existing variance rules. */
function varianceRows_(variants, items, disc) {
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
      'Update Shopify?': false, 'Target Price': target, 'Update Status': '', 'Last Attempt': '', 'Shopify Variant ID': v.id, 'Product': v.title,
      'Shopify Discount': discountFor_(disc, v.id, v.productId)
    });
  });
  return rows.sort(function (a, b) { return a['Delta (Shopify - Striven)'] - b['Delta (Shopify - Striven)']; });
}

function fetchShopifyVariants_() {
  const out = [];
  let after = null;
  do {
    const conn = shopify_('query($after: String) { productVariants(first: 100, after: $after) { nodes { id sku price compareAtPrice availableForSale product { id title status onlineStoreUrl } } pageInfo { hasNextPage endCursor } } }', { after: after }).productVariants;
    conn.nodes.forEach(function (n) {
      if (n.product.status === 'ACTIVE') out.push({ id: n.id, productId: n.product.id, sku: n.sku, price: n.price, compareAtPrice: n.compareAtPrice, title: n.product.title,
        onStore: !!n.product.onlineStoreUrl, storeUrl: n.product.onlineStoreUrl || '', forSale: n.availableForSale !== false });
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
  const disc = ticked.length ? shopifyDiscounts_() : null;   // re-read now: a discount may have started since the sheet was built
  ticked.forEach(function (r) {
    let result;
    try { result = setShopifyPrice_(r['Shopify Variant ID'], r['SKU'], money_(r['Target Price']), money_(r['Shopify Price']), disc); }
    catch (e) { result = 'Error: ' + e.message; }
    if (/^Updated/.test(result)) updated++;
    updateRow_(t, r, { 'Update Status': result, 'Last Attempt': new Date() });
  });
  notify_('Prices pushed to Shopify', [updated + ' updated, ' + (ticked.length - updated) + ' not updated (see Update Status).']);
  return updated;
}

/** Re-reads the live variant and only raises an unchanged, active, non-sale price; then reads it back. */
function setShopifyPrice_(variantId, sku, target, expectedCurrent, disc) {
  if (target === null || target <= 0) return 'Skipped: no valid target price';
  const read = function () { return shopify_('query($id: ID!) { productVariant(id: $id) { id sku price compareAtPrice product { id status } } }', { id: variantId }).productVariant; };
  const live = read();
  if (!live) return 'Skipped: variant no longer exists';
  if (sku_(live.sku) !== sku_(sku)) return 'Skipped: Shopify SKU changed; rebuild variance';
  if (live.product.status !== 'ACTIVE') return 'Skipped: product not active';
  const current = money_(live.price);
  if (Math.abs(current - target) < 0.005) return 'Updated (already ' + target.toFixed(2) + ')';
  if (money_(live.compareAtPrice) !== null && money_(live.compareAtPrice) > current) return 'Skipped: on sale';
  if (disc && disc.error) return 'Skipped: Shopify discounts could not be checked (' + disc.error + ')';
  const onDiscount = discountFor_(disc, variantId, live.product.id);
  if (onDiscount) return 'Skipped: in Shopify discount ' + onDiscount;
  if (Math.abs(current - expectedCurrent) > 0.005) return 'Skipped: Shopify price changed to ' + current.toFixed(2) + '; rebuild variance';
  if (!(current + CONFIG.PRICE_TOLERANCE < target)) return 'Skipped: would not be a raise';
  const res = shopify_('mutation($p: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $p, variants: $v) { userErrors { message } } }',
    { p: live.product.id, v: [{ id: variantId, price: target.toFixed(2) }] }).productVariantsBulkUpdate;
  if (res.userErrors.length) return 'Error: ' + res.userErrors.map(function (e) { return e.message; }).join('; ');
  const after = money_(read().price);
  return Math.abs(after - target) < 0.005 ? 'Updated ' + current.toFixed(2) + ' → ' + target.toFixed(2) : 'Error: read-back shows ' + after;
}


/* ---------------- NOTIFY: web price check (Claude + web search) ---------------- */

const WEB_PRICE_HEADERS = ['SKU', 'Product', 'Model', 'Shopify Price', 'Striven Target', 'Official Price', 'Official URL',
  'Lowest Competitor Price', 'Lowest Competitor', 'Competitor URL', 'Other Competitors', 'Flag', 'Confidence', 'Notes', 'Checked At'];

/** Hourly: collect a finished batch; otherwise, once a day, send the next products. */
function webPriceCheck() {
  const p = PropertiesService.getScriptProperties();
  const pending = p.getProperty('WEB_PRICE_BATCH');
  if (pending) {
    const got = collectWebPrices_(JSON.parse(pending));
    if (got.waiting) return got;
    got.next = submitWebPrices_();   // keep going until every product has a price, then only re-checks
    return got;
  }
  return submitWebPrices_();
}

/** Menu: send the next products now (if no batch is waiting). */
function webPriceCheckNow() {
  const p = PropertiesService.getScriptProperties();
  return webPriceCheck();
}

function submitWebPrices_() {
  const want = {};
  (CONFIG.WEB_PRICE_MANUFACTURERS || []).forEach(function (m) { want[String(m).trim().toLowerCase()] = true; });
  const items = strivenItemsBySku_();
  const done = {};
  readSheet_(SHEETS.WEB_PRICES).rows.forEach(function (r) {
    const priced = String(r['Official Price']).trim() !== '' || String(r['Lowest Competitor Price']).trim() !== '';
    if (priced && r['Checked At'] && Date.now() - new Date(r['Checked At']).getTime() < CONFIG.WEB_PRICE_RECHECK_DAYS * 86400000) done[sku_(r['SKU'])] = true;
  });
  const picked = [], seen = {};
  let inStore = 0;
  fetchShopifyVariants_().forEach(function (v) {
    const k = sku_(v.sku), list = items[k] || [];
    if (!k || seen[k] || list.length !== 1 || !want[String(list[0].manufacturer).trim().toLowerCase()]) return;
    // Only what customers can see on the online store (and, if set, can buy now).
    if (!v.onStore || (CONFIG.WEB_PRICE_ONLY_AVAILABLE && !v.forSale)) return;
    seen[k] = true; inStore++;
    if (done[k]) return;
    picked.push({ sku: v.sku, title: v.title, storeUrl: v.storeUrl, price: money_(v.price), target: strivenTarget_(list[0]), model: list[0].mpn || list[0].number, name: list[0].name });
  });
  picked.sort(function (a, b) { return (b.price || 0) - (a.price || 0); });
  const batch = picked.slice(0, CONFIG.WEB_PRICE_PER_RUN);
  if (!batch.length) { log_('Web price check: nothing due (' + inStore + ' matching product(s) on the online store, all checked in the last ' + CONFIG.WEB_PRICE_RECHECK_DAYS + ' days).'); return { submitted: 0, inStore: inStore }; }
  const res = claude_('post', '/v1/messages/batches', { requests: batch.map(function (b, i) { return { custom_id: 'p' + i, params: webPriceRequest_(b) }; }) });
  const p = PropertiesService.getScriptProperties();
  p.setProperty('WEB_PRICE_BATCH', JSON.stringify({ id: res.id, products: batch, at: new Date().toISOString() }));
  p.setProperty('WEB_PRICE_LAST_SUBMIT', String(Date.now()));
  log_('Web price check: ' + inStore + ' matching product(s) on the online store; sent ' + batch.length + ' to Claude (batch ' + res.id + '); ' + (picked.length - batch.length) + ' more waiting.');
  return { submitted: batch.length, batch: res.id, inStore: inStore };
}

/** One Messages API request: find the official Canadian price and competitor prices, answer as JSON. */
function webPriceRequest_(b) {
  return {
    model: CONFIG.WEB_PRICE_MODEL, max_tokens: 16000,
    output_config: { effort: CONFIG.WEB_PRICE_EFFORT },
    tools: [
      { type: CONFIG.WEB_PRICE_SEARCH_TOOL, name: 'web_search', max_uses: CONFIG.WEB_PRICE_MAX_SEARCHES, blocked_domains: CONFIG.WEB_PRICE_EXCLUDE_DOMAINS,
        user_location: { type: 'approximate', country: 'CA', region: 'Ontario', timezone: 'America/Toronto' } },
      { type: CONFIG.WEB_PRICE_FETCH_TOOL, name: 'web_fetch', max_uses: CONFIG.WEB_PRICE_MAX_FETCHES, blocked_domains: CONFIG.WEB_PRICE_EXCLUDE_DOMAINS }
    ],
    system: 'You check retail prices for a Canadian fireplace and BBQ dealer. Find prices in Canadian dollars for the exact model given ' +
      '(same model code, same fuel type and size; not a different version, bundle or accessory). Search for the model code first, then open the most ' +
      'relevant pages with web_fetch to read the price. Use the manufacturer\'s official Canadian website for the ' +
      'official price (its MSRP or listed price) and Canadian retailers for competitor prices. Note when a price is a temporary sale. ' +
      'Prices must be read from pages you found, never estimated. If a price is not shown, use null. ' +
      'Finish with only one JSON object, no other text: {"official":{"price":number|null,"url":string|null,"note":string},' +
      '"competitors":[{"seller":string,"price":number,"url":string,"sale":boolean}],"confidence":"high"|"medium"|"low","notes":string}',
    messages: [{ role: 'user', content: 'Product: ' + b.title + '\nModel / part number: ' + b.model + (b.name ? '\nStriven name: ' + b.name : '') +
      '\nOur Shopify SKU: ' + b.sku + (b.storeUrl ? '\nOur product page (not a competitor): ' + b.storeUrl : '') + '\nFind the official Canadian price and up to 5 Canadian competitor prices.' }]
  };
}

function collectWebPrices_(pending) {
  const st = claude_('get', '/v1/messages/batches/' + pending.id);
  if (st.processing_status !== 'ended') { log_('Web price check: batch ' + pending.id + ' still ' + st.processing_status + '.'); return { waiting: true }; }
  const results = {};
  String(UrlFetchApp.fetch(st.results_url, { headers: claudeHeaders_(), muteHttpExceptions: true }).getContentText()).split('\n').forEach(function (line) {
    if (!line.trim()) return;
    try { const r = JSON.parse(line); results[r.custom_id] = r.result; } catch (e) { /* skip a bad line */ }
  });
  const sheet = readSheet_(SHEETS.WEB_PRICES), bySku = {};
  sheet.rows.forEach(function (r) { bySku[sku_(r['SKU'])] = r; });
  const tol = CONFIG.PRICE_TOLERANCE + 1e-9, alerts = [];
  let found = 0;
  pending.products.forEach(function (b, i) {
    const res = results['p' + i] || {};
    const row = { 'SKU': b.sku, 'Product': b.title, 'Model': b.model, 'Shopify Price': b.price, 'Striven Target': b.target === null ? '' : b.target, 'Checked At': new Date() };
    const ans = res.type === 'succeeded' ? webPriceAnswer_(res.message) : null;
    if (!ans) {
      row['Flag'] = 'Not checked: ' + (res.type === 'succeeded' ? 'no price answer' + (res.message && res.message.stop_reason !== 'end_turn' ? ' (' + res.message.stop_reason + ')' : '') : (res.type || 'no result') + (res.error ? ' ' + JSON.stringify(res.error).slice(0, 200) : ''));
      row['Checked At'] = '';   // try again next time
    } else {
      const off = ans.official || {}, comps = (ans.competitors || []).filter(function (c) { return money_(c.price) > 0; })
        .sort(function (a, c) { return money_(a.price) - money_(c.price); });
      row['Official Price'] = money_(off.price) === null ? '' : money_(off.price);
      row['Official URL'] = off.url || '';
      if (comps.length) {
        row['Lowest Competitor Price'] = money_(comps[0].price); row['Lowest Competitor'] = comps[0].seller + (comps[0].sale ? ' (sale)' : ''); row['Competitor URL'] = comps[0].url || '';
        row['Other Competitors'] = comps.slice(1).map(function (c) { return c.seller + ' ' + money_(c.price).toFixed(2) + (c.sale ? ' (sale)' : ''); }).join('; ');
      }
      row['Confidence'] = ans.confidence || '';
      row['Notes'] = [off.note, ans.notes].filter(String).join(' ').slice(0, 500);
      const flags = [], o = money_(off.price);
      if (o !== null && b.price !== null && Math.abs(o - b.price) > tol) flags.push('Shopify ' + b.price.toFixed(2) + ' vs official ' + o.toFixed(2));
      if (o !== null && money_(b.target) > 0 && Math.abs(o - b.target) > tol) flags.push('Striven ' + Number(b.target).toFixed(2) + ' vs official ' + o.toFixed(2));
      if (comps.length && b.price && money_(comps[0].price) <= b.price * (1 - CONFIG.WEB_PRICE_UNDERCUT_PCT / 100))
        flags.push(comps[0].seller + ' ' + money_(comps[0].price).toFixed(2) + ' is below our ' + b.price.toFixed(2));
      row['Flag'] = flags.join('; ');
      if (o !== null || comps.length) found++;
      else { row['Flag'] = 'No price found yet — will retry'; row['Checked At'] = ''; }
      if (flags.length) alerts.push(b.sku + ' ' + b.title + ': ' + row['Flag'] + (row['Official URL'] ? ' — ' + row['Official URL'] : ''));
    }
    bySku[sku_(b.sku)] = row;
  });
  writeSheet_(SHEETS.WEB_PRICES, WEB_PRICE_HEADERS, Object.keys(bySku).map(function (k) { return bySku[k]; }));
  PropertiesService.getScriptProperties().deleteProperty('WEB_PRICE_BATCH');
  log_('Web price check: ' + pending.products.length + ' product(s) back, ' + found + ' with prices, ' + alerts.length + ' flagged.');
  if (alerts.length) notify_(alerts.length + ' web price difference(s) (official site / competitors)', alerts);
  return { collected: pending.products.length, found: found, flagged: alerts.length };
}

/** The JSON object at the end of Claude's answer, or null. */
function webPriceAnswer_(message) {
  const text = (message && message.content || []).filter(function (c) { return c.type === 'text'; }).map(function (c) { return c.text; }).join('');
  const end = text.lastIndexOf('}');
  for (let start = text.lastIndexOf('{', end); start >= 0; start = text.lastIndexOf('{', start - 1)) {
    try { const o = JSON.parse(text.slice(start, end + 1)); if (o && (o.official || o.competitors)) return o; } catch (e) { /* widen */ }
  }
  return null;
}

function claudeHeaders_() {
  return { 'x-api-key': secret_('ANTHROPIC_API_KEY', true), 'anthropic-version': '2026-10-21' };
}

/** Anthropic API call (raw HTTP: Apps Script has no SDK). */
function claude_(method, path, body) {
  const opt = { method: method, headers: claudeHeaders_(), muteHttpExceptions: true, contentType: 'application/json' };
  if (body) opt.payload = JSON.stringify(body);
  const res = UrlFetchApp.fetch('https://api.anthropic.com' + path, opt);
  const code = res.getResponseCode(), text = res.getContentText();
  if (code >= 300) throw new Error('Claude API ' + method.toUpperCase() + ' ' + path + ' failed (' + code + '): ' + text.slice(0, 300));
  return JSON.parse(text);
}
