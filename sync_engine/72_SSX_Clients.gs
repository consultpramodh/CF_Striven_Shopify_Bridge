/************************************************************
 * APPS SCRIPT: 72_SSX_Clients.gs
 * PROJECT: Shopify-Striven Bridge — Sync Engine (SSX)
 *
 * Purpose:
 * Shopify Admin GraphQL and Striven REST clients with:
 * - throttling/backoff on 429, 5xx and Shopify THROTTLED
 * - one token refresh on Striven 401/403
 * - typed errors that separate TRANSPORT failures (retryable)
 *   from BUSINESS failures (operator action) and ACCESS failures
 *   (missing scope/permission)
 *
 * Token sources reuse the existing project:
 * - Shopify: getValidShopifyAdminAccessToken_() from
 *   05_Shopify_OAuth_Setup.gs (handles expiring offline tokens).
 * - Striven: getValidStrivenToken_() if the live project defines
 *   it; otherwise client-credentials refresh with
 *   SSX_STRIVEN_CLIENT_ID / SSX_STRIVEN_CLIENT_SECRET; otherwise the
 *   static STRIVEN_ACCESS_TOKEN via sbrGetStrivenAccessToken_().
 ************************************************************/

/** Error with a class used by the pipeline to choose RETRY vs NEEDS_REVIEW vs FAILED. */
function ssxError_(kind, message, extra) {
  const e = new Error(message);
  e.ssxKind = kind; // 'TRANSPORT' | 'BUSINESS' | 'ACCESS'
  if (extra) Object.assign(e, extra);
  return e;
}

function ssxErrorKind_(e) {
  return (e && e.ssxKind) || 'TRANSPORT';
}

function ssxSleep_(ms) {
  if (typeof Utilities !== 'undefined' && Utilities.sleep) Utilities.sleep(ms);
}


/* ---------------- Shopify ---------------- */

function ssxShopifyDomain_() {
  const p = PropertiesService.getScriptProperties();
  const domain = String(p.getProperty('SHOPIFY_STORE_DOMAIN') || p.getProperty('SHOPIFY_SHOP_DOMAIN') || '')
    .replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(domain)) {
    throw ssxError_('ACCESS', 'Set SHOPIFY_STORE_DOMAIN to the permanent myshopify.com domain.');
  }
  return domain;
}

function ssxShopifyToken_() {
  if (typeof getValidShopifyAdminAccessToken_ === 'function') return getValidShopifyAdminAccessToken_();
  const p = PropertiesService.getScriptProperties();
  const token = p.getProperty('SHOPIFY_ADMIN_ACCESS_TOKEN') || p.getProperty('Shopify_ID');
  if (!token) throw ssxError_('ACCESS', 'Missing Shopify Admin token; complete Shopify OAuth.');
  return token;
}

/**
 * Executes a GraphQL operation. Returns `data`. Throws typed errors.
 * userErrors are NOT inspected here; callers check them.
 */
function ssxShopifyGraphql_(query, variables, cfg) {
  cfg = cfg || ssxConfig_();
  const url = 'https://' + ssxShopifyDomain_() + '/admin/api/' + cfg.shopifyApiVersion + '/graphql.json';
  const token = ssxShopifyToken_();
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    let res;
    try {
      res = UrlFetchApp.fetch(url, {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        headers: { 'X-Shopify-Access-Token': token },
        payload: JSON.stringify({ query: query, variables: variables || {} })
      });
    } catch (netErr) {
      lastError = ssxError_('TRANSPORT', 'Shopify network error: ' + netErr.message);
      ssxSleep_(1000 * (attempt + 1));
      continue;
    }
    const code = res.getResponseCode();
    let body = null;
    try { body = JSON.parse(res.getContentText()); } catch (e) { body = null; }

    const errors = (body && body.errors) || [];
    const throttled = code === 429 || (Array.isArray(errors) && errors.some(function (er) {
      return er && er.extensions && er.extensions.code === 'THROTTLED';
    }));
    if (throttled || code >= 500) {
      lastError = ssxError_('TRANSPORT', 'Shopify HTTP ' + code + (throttled ? ' (throttled)' : ''));
      ssxSleep_(1500 * (attempt + 1));
      continue;
    }
    if (code === 401 || code === 403) {
      throw ssxError_('ACCESS', 'Shopify access denied (HTTP ' + code + '). Check token and app scopes.');
    }
    const accessDenied = Array.isArray(errors) && errors.some(function (er) {
      return er && er.extensions && er.extensions.code === 'ACCESS_DENIED';
    });
    if (accessDenied) {
      throw ssxError_('ACCESS', 'Shopify ACCESS_DENIED: ' + JSON.stringify(errors).slice(0, 300));
    }
    if (!body || code < 200 || code >= 300 || (errors && errors.length) || !body.data) {
      // Query/validation errors are code defects, not retryable transport errors.
      throw ssxError_('BUSINESS', 'Shopify GraphQL error HTTP ' + code + ': ' + JSON.stringify(errors).slice(0, 500));
    }
    return body.data;
  }
  throw lastError || ssxError_('TRANSPORT', 'Shopify request exhausted retries.');
}

function ssxShopifyGid_(type, id) {
  const s = String(id || '').trim();
  if (/^\d+$/.test(s)) return 'gid://shopify/' + type + '/' + s;
  if (new RegExp('^gid://shopify/' + type + '/\\d+$').test(s)) return s;
  throw ssxError_('BUSINESS', 'Invalid Shopify ' + type + ' id: ' + s);
}


/* ---------------- Striven ---------------- */

let SSX_STRIVEN_TOKEN_CACHE_ = '';

function ssxStrivenToken_(forceRefresh) {
  if (!forceRefresh && SSX_STRIVEN_TOKEN_CACHE_) return SSX_STRIVEN_TOKEN_CACHE_;
  if (typeof getValidStrivenToken_ === 'function') {
    SSX_STRIVEN_TOKEN_CACHE_ = getValidStrivenToken_(forceRefresh);
    return SSX_STRIVEN_TOKEN_CACHE_;
  }
  const p = PropertiesService.getScriptProperties();
  const clientId = p.getProperty('SSX_STRIVEN_CLIENT_ID');
  const clientSecret = p.getProperty('SSX_STRIVEN_CLIENT_SECRET');
  if (clientId && clientSecret) {
    const cached = p.getProperty('SSX_STRIVEN_TOKEN');
    const expires = Number(p.getProperty('SSX_STRIVEN_TOKEN_EXPIRES_AT') || 0);
    if (!forceRefresh && cached && Date.now() < expires - 5 * 60 * 1000) {
      SSX_STRIVEN_TOKEN_CACHE_ = cached;
      return cached;
    }
    // Documented at api.striven.com/Help: Basic auth + client_credentials.
    const res = UrlFetchApp.fetch(SSX.STRIVEN_BASE_URL + '/accesstoken', {
      method: 'post', muteHttpExceptions: true,
      headers: { Authorization: 'Basic ' + Utilities.base64Encode(clientId + ':' + clientSecret) },
      payload: { grant_type: 'client_credentials', ClientId: clientId }
    });
    const code = res.getResponseCode();
    let body = null;
    try { body = JSON.parse(res.getContentText()); } catch (e) { body = null; }
    if (code !== 200 || !body || !body.access_token) {
      throw ssxError_(code >= 500 ? 'TRANSPORT' : 'ACCESS', 'Striven token request failed (HTTP ' + code + ').');
    }
    const ttl = Number(body.expires_in || 3600) * 1000;
    p.setProperty('SSX_STRIVEN_TOKEN', body.access_token);
    p.setProperty('SSX_STRIVEN_TOKEN_EXPIRES_AT', String(Date.now() + ttl));
    SSX_STRIVEN_TOKEN_CACHE_ = body.access_token;
    return body.access_token;
  }
  if (typeof sbrGetStrivenAccessToken_ === 'function') {
    SSX_STRIVEN_TOKEN_CACHE_ = sbrGetStrivenAccessToken_();
    return SSX_STRIVEN_TOKEN_CACHE_;
  }
  const stored = p.getProperty('STRIVEN_ACCESS_TOKEN') || p.getProperty('striven_token');
  if (stored) { SSX_STRIVEN_TOKEN_CACHE_ = stored; return stored; }
  throw ssxError_('ACCESS', 'No Striven credentials configured.');
}

/**
 * Striven REST call. `body` is JSON-encoded. Returns parsed JSON (or null).
 * 4xx other than auth/429 are BUSINESS errors (the request was rejected).
 */
function ssxStriven_(method, path, body) {
  const url = SSX.STRIVEN_BASE_URL + path;
  let refreshed = false;
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const options = {
      method: method.toLowerCase(), muteHttpExceptions: true, contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + ssxStrivenToken_(false), Accept: 'application/json' }
    };
    if (body !== undefined) options.payload = JSON.stringify(body);
    let res;
    try { res = UrlFetchApp.fetch(url, options); }
    catch (netErr) {
      lastError = ssxError_('TRANSPORT', 'Striven network error on ' + method + ' ' + path + ': ' + netErr.message);
      ssxSleep_(1000 * (attempt + 1));
      continue;
    }
    const code = res.getResponseCode();
    const text = res.getContentText();
    if ((code === 401 || code === 403) && !refreshed) {
      refreshed = true;
      SSX_STRIVEN_TOKEN_CACHE_ = '';
      ssxStrivenToken_(true);
      continue;
    }
    if (code === 401 || code === 403) throw ssxError_('ACCESS', 'Striven access denied on ' + method + ' ' + path + ' (HTTP ' + code + ').');
    if (code === 429 || code >= 500) {
      lastError = ssxError_('TRANSPORT', 'Striven HTTP ' + code + ' on ' + method + ' ' + path);
      ssxSleep_(2000 * (attempt + 1));
      continue;
    }
    if (code < 200 || code >= 300) {
      throw ssxError_('BUSINESS', 'Striven rejected ' + method + ' ' + path + ' (HTTP ' + code + '): ' + String(text).slice(0, 300), { httpCode: code });
    }
    if (!text) return null;
    try { return JSON.parse(text); }
    catch (e) { throw ssxError_('TRANSPORT', 'Striven returned non-JSON on ' + method + ' ' + path); }
  }
  throw lastError || ssxError_('TRANSPORT', 'Striven request exhausted retries.');
}

/** Reads a field case-insensitively from a Striven object (API casing varies). */
function ssxPick_(obj, names) {
  if (!obj || typeof obj !== 'object') return undefined;
  const list = Array.isArray(names) ? names : [names];
  for (let i = 0; i < list.length; i++) {
    if (obj[list[i]] !== undefined) return obj[list[i]];
    const lower = String(list[i]).toLowerCase();
    const k = Object.keys(obj).filter(function (key) { return key.toLowerCase() === lower; })[0];
    if (k !== undefined) return obj[k];
  }
  return undefined;
}

/**
 * Normalizes a Striven paged response. Throws unless the page is provably
 * complete (TotalCount equals returned rows) — the same rule
 * cf_taskmapping uses before any write decision.
 */
function ssxStrivenCompleteList_(response, label) {
  const data = ssxPick_(response, 'Data');
  const total = ssxPick_(response, 'TotalCount');
  const rows = total === 0 && data === null ? [] : data;
  if (!Array.isArray(rows) || !Number.isInteger(Number(total)) || Number(total) !== rows.length) {
    throw ssxError_('BUSINESS', label + ': Striven list incomplete or malformed (cannot prove absence).');
  }
  return rows;
}
