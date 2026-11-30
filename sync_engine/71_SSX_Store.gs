/************************************************************
 * APPS SCRIPT: 71_SSX_Store.gs
 * PROJECT: Shopify-Striven Bridge — Sync Engine (SSX)
 *
 * Purpose:
 * Durable, sheet-backed tables (queue, item map, inventory plan)
 * and a bounded log. Each table is read once per run and updated
 * row-by-row so a timeout never loses earlier progress.
 ************************************************************/

/**
 * Opens (and if needed creates/repairs) a keyed table.
 * Existing operator columns are preserved; missing headers are appended.
 */
function ssxTable_(sheetName, headers, keyHeader) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(sheetName);
  if (!sh) sh = ss.insertSheet(sheetName);

  const lastCol = Math.max(sh.getLastColumn(), 1);
  let current = sh.getLastRow() >= 1 ? sh.getRange(1, 1, 1, lastCol).getValues()[0].map(String) : [];
  while (current.length && !current[current.length - 1]) current.pop();
  if (!current.length) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers.slice()]);
    sh.setFrozenRows(1);
    current = headers.slice();
  } else {
    const missing = headers.filter(function (h) { return current.indexOf(h) === -1; });
    if (missing.length) {
      sh.getRange(1, current.length + 1, 1, missing.length).setValues([missing]);
      current = current.concat(missing);
    }
  }

  const width = current.length;
  const lastRow = sh.getLastRow();
  const values = lastRow > 1 ? sh.getRange(2, 1, lastRow - 1, width).getValues() : [];
  const keyCol = current.indexOf(keyHeader);
  if (keyCol === -1) throw new Error('SSX table ' + sheetName + ' missing key column ' + keyHeader);

  const index = {};
  values.forEach(function (row, i) {
    const k = String(row[keyCol] || '').trim();
    if (!k) return;
    if (index[k] !== undefined) throw new Error('SSX table ' + sheetName + ' has duplicate key ' + k + '; repair before running.');
    index[k] = i;
  });

  const toObj = function (row) { const o = {}; current.forEach(function (h, j) { o[h] = row[j]; }); return o; };
  const toRow = function (obj, base) { return current.map(function (h, j) { return obj[h] !== undefined ? obj[h] : (base ? base[j] : ''); }); };

  return {
    sheet: sh,
    headers: current,
    all: function () { return values.map(toObj); },
    get: function (key) { const i = index[String(key)]; return i === undefined ? null : toObj(values[i]); },
    /** Inserts or merges `patch` into the row for `key`; writes immediately. */
    upsert: function (key, patch) {
      key = String(key);
      const i = index[key];
      const merged = Object.assign({}, i === undefined ? {} : toObj(values[i]), patch);
      merged[keyHeader] = key;
      const row = toRow(merged, i === undefined ? null : values[i]);
      if (i === undefined) {
        values.push(row);
        index[key] = values.length - 1;
        sh.getRange(values.length + 1, 1, 1, width).setValues([row]);
      } else {
        values[i] = row;
        sh.getRange(i + 2, 1, 1, width).setValues([row]);
      }
      return toObj(row);
    },
    /** Replaces all data rows (used for regenerated reports). */
    replaceAll: function (objs) {
      if (values.length) sh.getRange(2, 1, values.length, width).clearContent();
      values.length = 0;
      Object.keys(index).forEach(function (k) { delete index[k]; });
      const rows = objs.map(function (o) { return toRow(o, null); });
      rows.forEach(function (r, i) { values.push(r); const k = String(r[keyCol] || ''); if (k) index[k] = i; });
      if (rows.length) sh.getRange(2, 1, rows.length, width).setValues(rows);
    }
  };
}


/** Returns rows of an existing snapshot sheet as objects, or null if absent/empty. */
function ssxReadSnapshot_(sheetName) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if (!sh || sh.getLastRow() < 2) return null;
  const data = sh.getDataRange().getValues();
  const headers = data[0].map(function (h) { return String(h).trim(); });
  return { headers: headers, rows: data.slice(1) };
}


/** Index of the first header present from a candidate list, or -1. */
function ssxCol_(headers, candidates) {
  const lower = headers.map(function (h) { return String(h).trim().toLowerCase(); });
  for (let i = 0; i < candidates.length; i++) {
    const j = lower.indexOf(String(candidates[i]).toLowerCase());
    if (j !== -1) return j;
  }
  return -1;
}


/* ---------------- Logging ---------------- */

let SSX_RUN_ID_ = '';
let SSX_LOG_BUFFER_ = [];

function ssxNewRun_(label) {
  SSX_RUN_ID_ = label + '-' + new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  SSX_LOG_BUFFER_ = [];
  return SSX_RUN_ID_;
}

/** Buffers a log record. Details are truncated and must never contain secrets. */
function ssxLog_(level, event, order, detail) {
  let text = typeof detail === 'string' ? detail : JSON.stringify(detail || '');
  text = ssxRedact_(text).slice(0, 1000);
  SSX_LOG_BUFFER_.push([new Date().toISOString(), SSX_RUN_ID_, level, event, order || '', text]);
  if (typeof Logger !== 'undefined') Logger.log(level + ' ' + event + ' ' + (order || '') + ' ' + text);
}

/** Writes buffered log rows and trims the sheet to LOG_MAX_ROWS. */
function ssxFlushLog_() {
  if (!SSX_LOG_BUFFER_.length) return;
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SSX.SHEETS.LOG);
  if (!sh) {
    sh = ss.insertSheet(SSX.SHEETS.LOG);
    sh.getRange(1, 1, 1, SSX.LOG_HEADERS.length).setValues([SSX.LOG_HEADERS.slice()]);
    sh.setFrozenRows(1);
  }
  const rows = SSX_LOG_BUFFER_;
  SSX_LOG_BUFFER_ = [];
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, SSX.LOG_HEADERS.length).setValues(rows);
  const excess = sh.getLastRow() - 1 - SSX.LOG_MAX_ROWS;
  if (excess > 0 && typeof sh.deleteRows === 'function') sh.deleteRows(2, excess);
}

/** Removes bearer tokens, access tokens and client secrets from text. */
function ssxRedact_(text) {
  return String(text)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/=-]+/gi, '$1[redacted]')
    .replace(/(shpat_|shpua_|shpca_)[A-Za-z0-9]+/g, '$1[redacted]')
    .replace(/("?(access_token|refresh_token|client_secret|X-Shopify-Access-Token)"?\s*[:=]\s*"?)[^",\s}]+/gi, '$1[redacted]');
}
