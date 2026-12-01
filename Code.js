/**
 * Water Bills Automation (anonymized)
 * ============================================================================
 * What it does (runs daily via runDailyWaterInvoiceAutomation_V1):
 *   1. Reads unread Gmail messages with water-bill PDFs.
 *   2. Reads each PDF once (temporary Google Doc conversion) and works out
 *      which building / apartment / amount / dates it belongs to.
 *   3. Saves the PDF to Dropbox and records the invoice in the building's
 *      "חשבוניות מים" tab.
 *   4. Rebuilds the central "תשלומים לביצוע" list of unpaid invoices.
 *   5. Marks emails as read only when every PDF in them was handled.
 *      Tracks accountant-draft creation per Gmail message (not per thread).
 *
 * File layout:
 *   1. Configuration
 *   2. Constants & small utilities
 *   3. Gmail + PDF reading + invoice parsing
 *   4. Dropbox client
 *   5. Building sheets (contract lookup, month groups, rows)
 *   6. Invoice processing pipeline
 *   7. Central payments sheet (sync + edit handler + dropdown)
 *   8. Accountant email draft
 *   9. Daily runner & triggers
 *  10. One-time Dropbox authorisation
 *  11. Diagnostics
 *
 * Required: Advanced Drive service enabled (Drive API v3).
 * Script Properties used:
 *   DROPBOX_APP_KEY, DROPBOX_APP_SECRET, DROPBOX_REFRESH_TOKEN,
 *   DROPBOX_ACCESS_TOKEN, DROPBOX_ACCESS_TOKEN_EXPIRES_AT,
 *   CENTRAL_WATER_PAYMENTS_SPREADSHEET_ID, BUILDING_D_SPREADSHEET_ID
 */


/* ============================================================================
 * 1. CONFIGURATION  – the only place you should need to edit
 * ========================================================================== */

const CONFIG = {
  timezone: 'Asia/Jerusalem',
  gmailQuery: '{in:inbox in:sent} is:unread has:attachment filename:pdf',  dropboxRoot: 'שכירויות',

  tabs: {
    lookup: 'הגיחון',          // contract numbers -> apartments
    invoices: 'חשבוניות מים',  // invoice history per building
    central: 'תשלומים לביצוע'  // central list of unpaid invoices
  },

  accountingEmail: 'ACCOUNTANT_EMAIL',
  notifyEmail: 'YOUR_EMAIL',

  // If an invoice contains exactly this sentence it is paid by standing order.
  standingOrderPhrase: 'חשבונך זה ישולם באמצעות כרטיס אשראי במסגרת הוראת קבע',

  maxAttachmentBytes: 20 * 1024 * 1024,

  buildings: [
    {
      key: 'A',
      name: 'Building A',
      spreadsheetId: 'YOUR_SPREADSHEET_ID',
      addressRegex: /כתובת הנכס[\s\S]{0,100}Building A/,
      apartmentColumn: 'דירה',
      contractColumns: ['חוזה מים מקורי של החברה', 'מספר חוזה חדש'],
      recipient: 'ACCOUNTANT_EMAIL'
    },
    {
      key: 'B',
      name: 'Building B',
      spreadsheetId: 'YOUR_SPREADSHEET_ID',
      addressRegex: /כתובת הנכס[\s\S]{0,100}Building B/,
      singleApartment: 'דירה 1',
      contractColumns: ['מספר חשבון חוזה'],
      createRows: true,
      recipient: 'ACCOUNTANT_EMAIL'
    },
    {
      key: 'C',
      name: 'Building C',
      spreadsheetId: 'YOUR_SPREADSHEET_ID',
      addressRegex: /כתובת הנכס[\s\S]{0,120}Building C/,
      apartmentColumn: 'דירה',
      contractColumns: ['מספר חשבון חוזה'],
      recipient: 'ACCOUNTANT_EMAIL'
    },
    {
      key: 'D',
      name: 'Building D',
      spreadsheetProperty: 'BUILDING_D_SPREADSHEET_ID',
      addressRegex: /כתובת הנכס[\s\S]{0,120}Building D/,
      sharedMeters: true,          // contract/customer in merged cells, shared meters
      createRows: true,
      createInvoiceTab: true,
      showContractInCentral: true,
      recipient: 'ACCOUNTANT_EMAIL'
    }
  ],

  // Water bills that match none of the buildings above are still saved and
  // added to the central payment list under this building name.
  unmatched: {
    name: 'לא משויך',
    tab: 'חשבוניות לא משויכות',          // tab in the central spreadsheet
    dropboxFolder: 'חשבוניות לא משויכות'  // folder inside the Dropbox root
  }
};

const PROP = {
  central: 'CENTRAL_WATER_PAYMENTS_SPREADSHEET_ID'
};


/* ============================================================================
 * 2. CONSTANTS & SMALL UTILITIES
 * ========================================================================== */

const STATUS = {
  DUE: 'לתשלום',
  PAID_MANUAL: 'שולם ידנית',
  PAID_STANDING: 'שולם בהוראת קבע'
};

const MONTHS = [
  'ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני',
  'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'
];

// Columns of one monthly group in a building's invoice tab:
// amount | period | invoice date | due date | status | Dropbox | note | (spacer)
const GROUP_HEADERS = [
  'סכום לתשלום', 'תקופת חיוב', 'תאריך חשבונית',
  'תאריך אחרון לתשלום', 'סטטוס תשלום', 'חשבונית ב-Dropbox', 'הערה'
];
const GROUP_STRIDE = 8;
const FIRST_GROUP_COL = 2;
const FIRST_DATA_ROW = 3;

const CENTRAL_HEADERS = [
  'בניין', 'דירה / מונה', 'סכום לתשלום', 'תקופת חיוב', 'תאריך חשבונית',
  'תאריך אחרון לתשלום', 'מספר חשבון חוזה', 'מספר לקוח', 'סטטוס תשלום',
  'חשבונית ב-Dropbox', 'מזהה פנימי', 'סטטוס משימה', 'הערה'
];

// In the converted PDF text, the 7-digit contract number sits on this line.
const CONTRACT_LINE_INDEX = 20;

const RE = {
  invoiceDate: /תאריך\s*הדפסת\s*החשבון\s*[:：]?\s*(\d{2}\.\d{2}\.\d{4})/,
  dueDate: /(?:לתשלום\s*עד\s*לתאריך|תאריך\s*אחרון\s*לתשלום)\s*[:：]?\s*(\d{2}\.\d{2}\.\d{4})/,
  period: /(\d{2}\.\d{2}\.\d{4})\s*[-–]\s*(\d{2}\.\d{2}\.\d{4})/g,
  totalLabel: /סה["״']?\s*כ\s*לתשלום\s*(?:\(\s*כולל\s*מע["״']?\s*מ\s*\)|כולל\s*מע["״']?\s*מ)/g,
  amount: /\d{1,6}[.,]\d{2}/
};

function digits(value) {
  return String(value == null ? '' : value).replace(/\D/g, '');
}

function cleanText(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

function toNumber(value) {
  if (typeof value === 'number') return value;
  return Number(String(value).replace(/[^\d,.-]/g, '').replace(',', '.'));
}

function sortableDate(dateText) {
  const p = dateText.split('.');
  return p[2] + p[1] + p[0];
}

function normalizePeriod(a, b) {
  return sortableDate(a) <= sortableDate(b) ? a + ' - ' + b : b + ' - ' + a;
}

/** "20.11.2026" -> "2026-11" */
function monthKeyFromDate(dateText) {
  const m = String(dateText).match(/(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (!m) return null;
  const month = Number(m[2]);
  return month >= 1 && month <= 12 ? m[3] + '-' + String(month).padStart(2, '0') : null;
}

function monthHeading(key) {
  const p = key.split('-');
  return 'חשבוניות ' + MONTHS[Number(p[1]) - 1] + ' ' + p[0];
}

function monthKeyFromHeading(text) {
  const m = String(text).trim().match(/^חשבוניות (.+) (\d{4})$/);
  if (!m) return null;
  const index = MONTHS.indexOf(m[1]);
  return index < 0 ? null : m[2] + '-' + String(index + 1).padStart(2, '0');
}

/** "דירה 01" -> "דירה 1", "מונה חדש 02" -> "מונה חדש 2" */
function normalizeApartment(name) {
  const text = cleanText(name);
  let m = text.match(/^דירה\s*0*(\d+)$/);
  if (m) return 'דירה ' + Number(m[1]);
  m = text.match(/^מונה חדש\s*0*(\d+)$/);
  if (m) return 'מונה חדש ' + Number(m[1]);
  return text;
}

/** Stable text for a date cell that may be a Date object or a string. */
function dateKey(value) {
  if (value instanceof Date && !isNaN(value.getTime())) {
    return Utilities.formatDate(value, CONFIG.timezone, 'yyyy-MM-dd');
  }
  const text = String(value || '').trim();
  const m = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  return m ? m[3] + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0') : text;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function openBuildingSpreadsheet(cfg) {
  const id = cfg.spreadsheetId ||
    PropertiesService.getScriptProperties().getProperty(cfg.spreadsheetProperty);
  if (!id) throw new Error('Missing spreadsheet ID for ' + cfg.name);
  return SpreadsheetApp.openById(id);
}


/* ============================================================================
 * 3. GMAIL + PDF READING + INVOICE PARSING
 * ========================================================================== */

function isPdf(attachment) {
  return attachment.getContentType() === 'application/pdf' ||
    /\.pdf$/i.test(attachment.getName());
}

/** Converts a PDF to text using a temporary Google Doc (always cleaned up). */
function pdfToText(blob) {
  let tempId = null;
  try {
    const converted = Drive.Files.create(
      { name: 'TEMP_WATER_INVOICE', mimeType: 'application/vnd.google-apps.document' },
      blob.copyBlob()
    );
    tempId = converted.id;
    return DocumentApp.openById(tempId).getBody().getText();
  } finally {
    if (tempId) {
      try { Drive.Files.remove(tempId); }
      catch (e) { Logger.log('WARNING: temp document cleanup failed: ' + e.message); }
    }
  }
}

/**
 * Finds every unread water-bill PDF, reads it once, and works out which
 * building it belongs to. outcome starts as 'skipped' and is updated later:
 *   ok | duplicate | review | skipped
 */
function loadUnreadInvoices() {
  const items = [];

  for (const thread of GmailApp.search(CONFIG.gmailQuery)) {
    for (const message of thread.getMessages()) {
      if (!message.isUnread()) continue;

      for (const attachment of message.getAttachments({ includeInlineImages: false })) {
        if (!isPdf(attachment)) continue;

        const item = { message, attachment, text: '', building: null, outcome: 'skipped' };

        try {
          item.text = pdfToText(attachment);
          item.building = CONFIG.buildings.find(b => b.addressRegex.test(item.text)) || null;
        } catch (error) {
          item.outcome = 'review';
          Logger.log('REVIEW: could not read a PDF: ' + error.message);
        }

        items.push(item);
      }
    }
  }
  return items;
}

/** Marks a message read only if every PDF in it was handled successfully. */
function markHandledMessagesRead(items) {
  const byMessage = new Map();

  items.forEach(item => {
    const id = item.message.getId();
    if (!byMessage.has(id)) byMessage.set(id, { message: item.message, items: [] });
    byMessage.get(id).items.push(item);
  });

  let marked = 0;
  byMessage.forEach(entry => {
    if (entry.items.every(i => i.outcome === 'ok' || i.outcome === 'duplicate')) {
      entry.message.markRead();
      marked++;
    }
  });
  return marked;
}

function extractContractNumber(text) {
  const lines = String(text || '').split(/\r?\n/).map(cleanText);
  const candidates = new Set();

  // Prefer the number explicitly associated with the contract-account label.
  const labels = [/מספר\s*חשבון\s*חוזה/i, /מספר\s*חוזה\s*מים/i, /מספר\s*חוזה/i];
  for (let i = 0; i < lines.length; i++) {
    if (!labels.some(re => re.test(lines[i]))) continue;
    const context = lines.slice(i, Math.min(lines.length, i + 2)).join(' ');
    const matches = context.match(/\d{7}/g) || [];
    matches.forEach(value => candidates.add(value));
  }

  if (candidates.size === 1) return [...candidates][0];
  if (candidates.size > 1) {
    Logger.log('REVIEW: more than one possible contract number found near a contract label.');
    return null;
  }

  // Compatibility fallback for the existing invoice layout. Only accept it
  // when that exact line contains one seven-digit number.
  const legacyLine = lines[CONTRACT_LINE_INDEX] || '';
  const legacyMatches = legacyLine.match(/\d{7}/g) || [];
  return legacyMatches.length === 1 ? legacyMatches[0] : null;
}

/**
 * Reads the property address printed after the "כתובת הנכס" label
 * (same line, or the next non-empty line). Returns '' if not found.
 */
function extractPropertyAddress(text) {
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex(line => line.includes('כתובת הנכס'));
  if (index < 0) return '';

  let address = cleanText(lines[index].split('כתובת הנכס')[1] || '').replace(/^[:：\s]+/, '');

  for (let i = index + 1; !address && i < Math.min(lines.length, index + 4); i++) {
    address = cleanText(lines[i]);
  }
  return address.substring(0, 60);
}

/**
 * Extracts the invoice fields. Returns { error } if anything is unclear,
 * so the invoice is flagged for review instead of being guessed.
 */
function parseInvoiceText(text) {
  const flat = text.replace(/\s+/g, ' ').trim();

  const invoiceDate = (flat.match(RE.invoiceDate) || [])[1];
  if (!invoiceDate) return { error: 'invoice date not found' };

  const monthKey = monthKeyFromDate(invoiceDate);
  if (!monthKey) return { error: 'invoice month unclear' };

  const dueDate = (flat.match(RE.dueDate) || [])[1];
  if (!dueDate) return { error: 'due date not found' };

  const periods = [...new Set([...flat.matchAll(RE.period)].map(m => normalizePeriod(m[1], m[2])))];
  if (periods.length !== 1) return { error: 'billing period unclear' };

  const label = [...flat.matchAll(RE.totalLabel)].sort((a, b) => a.index - b.index)[0];
  if (!label) return { error: 'total-amount label not found' };

  const after = flat.substring(label.index + label[0].length, label.index + label[0].length + 50);
  const amountMatch = after.match(RE.amount);
  if (!amountMatch) return { error: 'amount not found' };

  const amount = Number(amountMatch[0].replace(',', '.'));
  if (!Number.isFinite(amount) || amount <= 0) return { error: 'invalid amount' };

  return {
    invoiceDate,
    dueDate,
    monthKey,
    period: periods[0],
    amount,
    status: flat.includes(CONFIG.standingOrderPhrase) ? STATUS.PAID_STANDING : STATUS.DUE
  };
}


/* ============================================================================
 * 4. DROPBOX CLIENT
 * ========================================================================== */

let _dropboxToken = null;
const _dropboxListCache = new Map();

function dropboxToken(forceRefresh) {
  if (!_dropboxToken || forceRefresh) _dropboxToken = getDropboxAccessToken(!!forceRefresh);
  return _dropboxToken;
}

/** Sends a request, refreshing the token once if Dropbox answers 401. */
function dropboxRequest(url, buildOptions) {
  function send(token) {
    return UrlFetchApp.fetch(url, Object.assign({ muteHttpExceptions: true }, buildOptions(token)));
  }

  let response = send(dropboxToken());
  if (response.getResponseCode() === 401) response = send(dropboxToken(true));

  if (response.getResponseCode() !== 200) {
    throw new Error(
      'Dropbox error ' + response.getResponseCode() + ': ' +
      response.getContentText().substring(0, 300)
    );
  }
  return response;
}

/** Dropbox headers must be ASCII, so escape non-ASCII characters. */
function safeHeaderJson(value) {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    ch => '\\u' + ('0000' + ch.charCodeAt(0).toString(16)).slice(-4)
  );
}

function dropboxApi(endpoint, payload) {
  const response = dropboxRequest('https://api.dropboxapi.com/2/' + endpoint, token => ({
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify(payload)
  }));
  return JSON.parse(response.getContentText());
}

function dropboxList(path) {
  let result = dropboxApi('files/list_folder', { path: path, recursive: false, limit: 2000 });
  let entries = result.entries || [];

  while (result.has_more) {
    result = dropboxApi('files/list_folder/continue', { cursor: result.cursor });
    entries = entries.concat(result.entries || []);
  }
  return entries;
}

/** Folder listing, remembered for the duration of one run. */
function dropboxListCached(path) {
  if (!_dropboxListCache.has(path)) _dropboxListCache.set(path, dropboxList(path));
  return _dropboxListCache.get(path);
}

/** Finds a sub-folder by name (apartment numbering like "01" vs "1" is ignored). */
function findFolder(entries, name) {
  const wanted = normalizeApartment(name);
  const matches = entries.filter(e =>
    e['.tag'] === 'folder' && normalizeApartment(e.name) === wanted
  );

  if (matches.length > 1) throw new Error('More than one Dropbox folder named "' + name + '"');
  return matches[0] || null;
}

function dropboxUpload(path, blob) {
  const response = dropboxRequest('https://content.dropboxapi.com/2/files/upload', token => ({
    method: 'post',
    contentType: 'application/octet-stream',
    headers: {
      Authorization: 'Bearer ' + token,
      'Dropbox-API-Arg': safeHeaderJson({ path: path, mode: 'add', autorename: false, mute: false })
    },
    payload: blob.getBytes()
  }));

  const result = JSON.parse(response.getContentText());

  // Keep the cached listing of the parent folder current.
  const parent = path.substring(0, path.lastIndexOf('/'));
  if (_dropboxListCache.has(parent)) {
    _dropboxListCache.get(parent).push({
      '.tag': 'file', name: result.name, path_display: result.path_display || path
    });
  }
  return result.path_display || path;
}

function dropboxDownload(path) {
  const response = dropboxRequest('https://content.dropboxapi.com/2/files/download', token => ({
    method: 'post',
    headers: {
      Authorization: 'Bearer ' + token,
      'Dropbox-API-Arg': safeHeaderJson({ path: path })
    }
  }));

  const blob = response.getBlob();
  const header = blob.getBytes().slice(0, 4).map(b => String.fromCharCode((b + 256) % 256)).join('');
  if (header !== '%PDF') throw new Error('Dropbox file is not a PDF: ' + path);
  return blob.setContentType('application/pdf');
}

function dropboxWebUrl(path) {
  return 'https://www.dropbox.com/home/' +
    path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

function dropboxPathFromWebUrl(url) {
  const match = String(url).split('?')[0].split('#')[0].match(/dropbox\.com\/home\/(.+)$/i);
  if (!match) throw new Error('Unsupported Dropbox link: ' + url);
  return '/' + decodeURIComponent(match[1]).replace(/^\/+/, '');
}

function dropboxBuildingFolder(cfg) {
  const root = findFolder(dropboxListCached(''), CONFIG.dropboxRoot);
  if (!root) throw new Error('Dropbox folder not found: ' + CONFIG.dropboxRoot);

  const building = findFolder(dropboxListCached(root.path_lower), cfg.name);
  if (!building) throw new Error('Dropbox folder not found: ' + cfg.name);
  return building;
}

/** Finds the one "מים" folder somewhere under a building (single-meter buildings). */
function dropboxFindWaterFolderDeep(buildingPath) {
  const found = [];

  (function walk(path, depth) {
    if (depth > 4) return;
    dropboxListCached(path).forEach(entry => {
      if (entry['.tag'] !== 'folder') return;
      if (entry.name.trim() === 'מים') found.push(entry);
      else walk(entry.path_lower, depth + 1);
    });
  })(buildingPath, 1);

  if (found.length === 1) return found[0].path_display;

  const underApartmentOne = found.filter(f => {
    const parent = (f.path_display.split('/').slice(-2, -1)[0] || '');
    return normalizeApartment(parent) === 'דירה 1';
  });
  if (underApartmentOne.length === 1) return underApartmentOne[0].path_display;

  throw new Error('Could not identify a single "מים" folder (found ' + found.length + ')');
}


/* ============================================================================
 * 5. BUILDING SHEETS  (contract lookup, apartment rows, monthly column groups)
 * ========================================================================== */

/**
 * Reads the lookup tab and returns:
 *   byContract: contract number -> { apartment, customer?, shared? }
 *   byLabel:    apartment/meter label -> { contract, customer }
 */
function loadContractLookup(cfg, lookupSheet) {
  return cfg.sharedMeters
    ? loadSharedMeterLookup(lookupSheet)
    : loadSimpleLookup(cfg, lookupSheet);
}

function loadSimpleLookup(cfg, sheet) {
  const data = sheet.getDataRange().getDisplayValues();
  const headers = data[0].map(cleanText);

  const contractCols = cfg.contractColumns.map(name => headers.indexOf(name));
  const apartmentCol = cfg.apartmentColumn ? headers.indexOf(cfg.apartmentColumn) : -1;

  if (contractCols.includes(-1) || (cfg.apartmentColumn && apartmentCol === -1)) {
    throw new Error(cfg.name + ': lookup columns not found. Headers: ' + headers.join(' | '));
  }

  const candidates = new Map();   // contract -> Set(apartments)

  for (let r = 1; r < data.length; r++) {
    const apartment = cfg.singleApartment || cleanText(data[r][apartmentCol]);
    if (!apartment) continue;

    contractCols.forEach(col => {
      const contract = digits(data[r][col]);
      if (!contract) return;
      if (!candidates.has(contract)) candidates.set(contract, new Set());
      candidates.get(contract).add(apartment);
    });
  }

  const byContract = new Map();
  candidates.forEach((apartments, contract) => {
    if (apartments.size === 1) byContract.set(contract, { apartment: [...apartments][0] });
    else Logger.log(cfg.name + ': contract ending ' + contract.slice(-3) + ' belongs to several apartments – ignored');
  });

  return { byContract, byLabel: new Map() };
}

/** D: contract/apartment/customer live in merged cells; some meters are shared. */
function loadSharedMeterLookup(sheet) {
  const range = sheet.getDataRange();
  const values = range.getDisplayValues();
  const merged = range.getMergedRanges();

  let headerRow = -1, aptCol = -1, contractCol = -1, customerCol = -1;
  for (let r = 0; r < Math.min(8, values.length) && headerRow < 0; r++) {
    const headers = values[r].map(cleanText);
    const a = headers.indexOf('דירה'), c = headers.indexOf('מספר חוזה'), n = headers.indexOf('מספר לקוח');
    if (a >= 0 && c >= 0 && n >= 0) { headerRow = r + 1; aptCol = a + 1; contractCol = c + 1; customerCol = n + 1; }
  }
  if (headerRow < 0) throw new Error('D lookup headers not found');

  function readCell(row, col) {
    const direct = cleanText((values[row - 1] || [])[col - 1]);
    if (direct) return direct;

    const m = merged.find(x =>
      row >= x.getRow() && row <= x.getLastRow() &&
      col >= x.getColumn() && col <= x.getLastColumn()
    );
    return m ? cleanText(sheet.getRange(m.getRow(), m.getColumn()).getDisplayValue()) : '';
  }

  const groups = new Map();   // contract -> { apartments[], customers:Set }

  for (let r = headerRow + 1; r <= values.length; r++) {
    const contract = digits(readCell(r, contractCol));
    if (!contract) continue;

    if (!groups.has(contract)) groups.set(contract, { apartments: [], customers: new Set(), rows: [] });
    const group = groups.get(contract);
    group.rows.push(r);

    const apartment = readCell(r, aptCol);
    const customer = readCell(r, customerCol);
    if (apartment && !group.apartments.includes(apartment)) group.apartments.push(apartment);
    if (customer) group.customers.add(customer);
  }

  const byContract = new Map(), byLabel = new Map();

  groups.forEach((group, contract) => {
    if (!group.apartments.length || group.customers.size !== 1) {
      Logger.log('REVIEW: D meter ending ' + contract.slice(-3) +
        ' | sheet rows ' + group.rows.join(', ') +
        ' | contract length: ' + contract.length + ' digits' +
        ' | apartments found: ' + group.apartments.length +
        ' | customer numbers found: ' + group.customers.size +
        ' (need at least 1 apartment and exactly 1 customer number)');
      return;
    }

    const label = meterLabel(group.apartments);
    const customer = [...group.customers][0];
    const shared = group.apartments.length > 1 || /^דירות/.test(label);

    byContract.set(contract, { apartment: label, customer, shared });
    byLabel.set(label, { contract, customer });
  });

  return { byContract, byLabel };
}

function meterLabel(apartments) {
  if (apartments.length === 1) {
    return /^\d+$/.test(apartments[0]) ? 'דירה ' + apartments[0] : apartments[0];
  }
  return 'דירות ' + apartments.map(a => (a.match(/\d+/) || [a])[0]).join('-');
}

/** Map of normalised apartment label -> row number (rows start at FIRST_DATA_ROW). */
function readApartmentRows(sheet) {
  const rows = new Map();
  const last = sheet.getLastRow();
  if (last < FIRST_DATA_ROW) return rows;

  sheet.getRange(FIRST_DATA_ROW, 1, last - FIRST_DATA_ROW + 1, 1).getDisplayValues()
    .forEach((row, i) => {
      const label = cleanText(row[0]);
      if (label) rows.set(normalizeApartment(label), FIRST_DATA_ROW + i);
    });
  return rows;
}

function getApartmentRow(ctx, apartment) {
  const key = normalizeApartment(apartment);
  if (ctx.rows.has(key)) return ctx.rows.get(key);
  if (!ctx.cfg.createRows) return null;

  const row = Math.max(FIRST_DATA_ROW, ctx.sheet.getLastRow() + 1);
  ctx.sheet.getRange(row, 1).setValue(apartment).setFontWeight('bold');
  ctx.rows.set(key, row);
  return row;
}

/**
 * Finds every monthly group by scanning the row-1 headings, so it works for
 * any column spacing. Returns { groups: Map(key -> {key, col, hasNote}),
 * nextStart, stride }.
 */
function readMonthGroups(sheet) {
  const lastCol = Math.max(sheet.getLastColumn(), 1);
  const heads = sheet.getRange(1, 1, 2, lastCol).getDisplayValues();

  const groups = new Map();
  const starts = [];

  heads[0].forEach((value, i) => {
    const key = monthKeyFromHeading(value);
    if (key && !groups.has(key)) {
      groups.set(key, { key, col: i + 1 });
      starts.push(i + 1);
    }
  });

  starts.sort((a, b) => a - b);

  groups.forEach(group => {
    const next = starts.find(s => s > group.col);
    group.hasNote = heads[1][group.col + 5] === 'הערה' || (next !== undefined && next - group.col >= 8);
  });

  const last = starts[starts.length - 1];
  const stride = starts.length > 1 ? last - starts[starts.length - 2] : GROUP_STRIDE;

  return {
    groups,
    stride,
    nextStart: starts.length ? last + stride : FIRST_GROUP_COL
  };
}

function ensureMonthGroup(sheet, state, monthKey) {
  if (state.groups.has(monthKey)) return state.groups.get(monthKey);

  const col = state.nextStart;
  const hasNote = state.stride >= GROUP_STRIDE;
  const width = hasNote ? 7 : 6;

  if (sheet.getMaxColumns() < col + width - 1) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), col + width - 1 - sheet.getMaxColumns());
  }

  sheet.getRange(1, col).setValue(monthHeading(monthKey));
  sheet.getRange(1, col, 1, width).merge();
  sheet.getRange(2, col, 1, width).setValues([GROUP_HEADERS.slice(0, width)]);
  sheet.getRange(1, col, 2, width).setFontWeight('bold').setHorizontalAlignment('center').setWrap(true);

  for (let i = 0; i < width; i++) sheet.setColumnWidth(col + i, 140);
  if (col > FIRST_GROUP_COL) sheet.setColumnWidth(col - 1, 22);

  const group = { key: monthKey, col, hasNote };
  state.groups.set(monthKey, group);
  state.nextStart = col + state.stride;

  Logger.log('Created month group ' + monthKey);
  return group;
}

/**
 * Looks at the invoice slot for this apartment/month:
 *   empty    – nothing there yet
 *   same     – this invoice is already recorded but has no PDF link
 *   linked   – already recorded with a PDF link (duplicate)
 *   conflict – a different invoice already occupies the slot
 */
function checkSlot(sheet, row, col, inv) {
  const current = sheet.getRange(row, col, 1, 6).getDisplayValues()[0];

  if (current.slice(0, 5).every(v => v === '')) return 'empty';

  const same = current[0] !== '' &&
    toNumber(current[0]).toFixed(2) === inv.amount.toFixed(2) &&
    current[1] === inv.period &&
    current[2] === inv.invoiceDate;

  if (!same) return 'conflict';

  const link = sheet.getRange(row, col + 5).getRichTextValue();
  return link && link.getLinkUrl() ? 'linked' : 'same';
}

function setPdfLink(cell, dropboxPath) {
  cell.setRichTextValue(
    SpreadsheetApp.newRichTextValue().setText('פתיחת PDF').setLinkUrl(dropboxWebUrl(dropboxPath)).build()
  );
  cell.setNote('נתיב הקובץ ב-Dropbox:\n' + dropboxPath);
}

function linkFromRichText(richText) {
  if (!richText) return '';
  const direct = richText.getLinkUrl();
  if (direct) return direct;
  for (const run of richText.getRuns()) {
    if (run.getLinkUrl()) return run.getLinkUrl();
  }
  return '';
}


/* ============================================================================
 * 6. INVOICE PROCESSING PIPELINE
 * ========================================================================== */

/** Opens everything needed to process one building. May throw. */
function prepareBuilding(cfg) {
  const ss = openBuildingSpreadsheet(cfg);

  const lookupSheet = ss.getSheetByName(CONFIG.tabs.lookup);
  if (!lookupSheet) throw new Error(cfg.name + ': tab "' + CONFIG.tabs.lookup + '" not found');

  let sheet = ss.getSheetByName(CONFIG.tabs.invoices);
  if (!sheet) {
    if (!cfg.createInvoiceTab) throw new Error(cfg.name + ': tab "' + CONFIG.tabs.invoices + '" not found');
    sheet = ss.insertSheet(CONFIG.tabs.invoices);
    sheet.getRange('A2').setValue('מונה / דירות').setFontWeight('bold');
    sheet.setColumnWidth(1, 180);
    sheet.setFrozenRows(2);
    Logger.log(cfg.name + ': created invoice tab');
  }

  const ctx = {
    cfg,
    sheet,
    lookup: loadContractLookup(cfg, lookupSheet),
    rows: readApartmentRows(sheet),
    groupState: readMonthGroups(sheet),
    seen: new Set(),
    _buildingFolder: null,
    _deepWaterPath: null
  };

  if (cfg.singleApartment && !ctx.rows.size) {
    getApartmentRow(ctx, cfg.singleApartment);
  }

  Logger.log(cfg.name + ': ' + ctx.lookup.byContract.size + ' contract number(s) loaded');
  return ctx;
}

/** Returns the Dropbox folder path where this meter's PDFs belong. */
function getDestinationFolder(ctx, target) {
  const cfg = ctx.cfg;
  if (!ctx._buildingFolder) ctx._buildingFolder = dropboxBuildingFolder(cfg);
  const building = ctx._buildingFolder;

  if (target.shared) {
    const shared = findFolder(dropboxListCached(building.path_lower), 'מוני מים משותפים');
    if (!shared) throw new Error(cfg.name + ': shared-meters folder not found');
    return shared.path_display;
  }

  if (cfg.singleApartment) {
    if (!ctx._deepWaterPath) ctx._deepWaterPath = dropboxFindWaterFolderDeep(building.path_lower);
    return ctx._deepWaterPath;
  }

  const apartmentFolder = findFolder(dropboxListCached(building.path_lower), target.apartment);
  if (!apartmentFolder) throw new Error(cfg.name + ': Dropbox folder missing for ' + target.apartment);

  const water = findFolder(dropboxListCached(apartmentFolder.path_lower), 'מים');
  if (!water) throw new Error(cfg.name + ': "מים" folder missing for ' + target.apartment);
  return water.path_display;
}

function ensurePdfInDropbox(folderPath, filename, blob) {
  const existing = dropboxListCached(folderPath).find(e => e['.tag'] === 'file' && e.name === filename);
  if (existing) return existing.path_display;
  return dropboxUpload(folderPath + '/' + filename, blob);
}

function reviewResult(reason) {
  return { outcome: 'review', reason };
}

/** Handles one invoice for one building. Returns { outcome, reason?, draftBlob? }. */
function processInvoice(ctx, item) {
  const cfg = ctx.cfg;

  const contract = extractContractNumber(item.text);
  if (!contract) return reviewResult('contract number not found');

  const target = ctx.lookup.byContract.get(contract);
  if (!target) return reviewResult('contract ending ' + contract.slice(-3) + ' not mapped to an apartment');

  const inv = parseInvoiceText(item.text);
  if (inv.error) return reviewResult(inv.error);

  const runKey = [target.apartment, inv.invoiceDate, inv.period, inv.amount.toFixed(2)].join('|');
  if (ctx.seen.has(runKey)) return { outcome: 'duplicate' };
  ctx.seen.add(runKey);

  const row = getApartmentRow(ctx, target.apartment);
  if (!row) return reviewResult('no sheet row for ' + target.apartment);

  const group = ensureMonthGroup(ctx.sheet, ctx.groupState, inv.monthKey);
  const slot = checkSlot(ctx.sheet, row, group.col, inv);

  if (slot === 'conflict') return reviewResult('a different invoice already occupies ' + target.apartment + ' / ' + inv.monthKey);
  const filename = ('חשבון מים - ' + target.apartment + ' - ' +
    inv.period.replace(/\s*-\s*/g, ' עד ') + ' - ' + inv.invoiceDate + '.pdf')
    .replace(/[\\/:*?"<>|]/g, '-');

  if (slot === 'linked') {
    // Already saved on an earlier run. If its email never went out, send it now.
    if (cfg.recipient && !wasEmailed(item.message)) {
      return { outcome: 'ok', email: buildEmailEntry(target, inv, item, filename) };
    }
    return { outcome: 'duplicate' };
  }

  // Save the PDF first; only then write to the sheet.
  const folder = getDestinationFolder(ctx, target);

  const savedPath = ensurePdfInDropbox(folder, filename, item.attachment.copyBlob());

  if (slot === 'empty') {
    ctx.sheet.getRange(row, group.col, 1, 5).setValues([[
      inv.amount, inv.period, inv.invoiceDate, inv.dueDate, inv.status
    ]]);
  }

  setPdfLink(ctx.sheet.getRange(row, group.col + 5), savedPath);

  // Save the exact contract number extracted from this PDF.
  // The note is attached to the amount cell, so the sheet layout stays unchanged.
    ctx.sheet.getRange(row, group.col).setNote('מספר חשבון חוזה: ' + contract);

    ctx.sheet.getRange(2, group.col + 5).setValue(GROUP_HEADERS[5]);

  Logger.log('SUCCESS: ' + cfg.name + ' | ' + target.apartment + ' | ' + inv.period +
    ' | ₪' + inv.amount.toFixed(2) + ' | ' + inv.status);

  return {
    outcome: 'ok',
    email: cfg.recipient ? buildEmailEntry(target, inv, item, filename) : null
  };
}

const EMAILED_LABEL = 'חשבונית מים - טיוטה נוצרה';

/** One invoice's attachment plus a summary line for the email body. */
function buildEmailEntry(target, inv, item, filename) {
  return {
    blob: item.attachment.copyBlob().setName(filename),
    line: target.apartment + ' | ₪' + inv.amount.toFixed(2) + ' | תקופה: ' + inv.period +
      ' | לתשלום עד: ' + inv.dueDate + ' | ' + inv.status
  };
}

function emailedPropertyKey(message) {
  return 'WATER_DRAFT_CREATED_' + message.getId();
}

function wasEmailed(message) {
  // Gmail labels belong to the whole thread. A new invoice arriving in an
  // already-labelled conversation must not be mistaken for an old invoice.
  return !!PropertiesService.getScriptProperties().getProperty(emailedPropertyKey(message));
}

function markEmailed(items) {
  const props = PropertiesService.getScriptProperties();
  const now = new Date().toISOString();
  const updates = {};
  items.forEach(item => { updates[emailedPropertyKey(item.message)] = now; });
  if (Object.keys(updates).length) props.setProperties(updates, false);
}

/** Keeps the Script Properties store from growing indefinitely. */
function cleanupOldEmailDraftMarkers() {
  const props = PropertiesService.getScriptProperties();
  const all = props.getProperties();
  const cutoff = Date.now() - 365 * 24 * 60 * 60 * 1000;
  Object.keys(all).forEach(key => {
    if (!key.startsWith('WATER_DRAFT_CREATED_')) return;
    const timestamp = Date.parse(all[key]);
    if (!Number.isFinite(timestamp) || timestamp < cutoff) props.deleteProperty(key);
  });
}

/** Processes all invoices for one building and, if configured, drafts an email. */
function processBuilding(cfg, items) {
  if (!items.length) return;

  let ctx;
  try {
    ctx = prepareBuilding(cfg);
  } catch (error) {
    items.forEach(i => { i.outcome = 'review'; });
    Logger.log('ERROR preparing ' + cfg.name + ': ' + error.message);
    return;
  }

  const forEmail = [];

  for (const item of items) {
    try {
      const result = processInvoice(ctx, item);
      item.outcome = result.outcome;

      if (result.outcome === 'review') Logger.log('REVIEW (' + cfg.name + '): ' + result.reason);
      if (result.email) forEmail.push({ item, email: result.email });
    } catch (error) {
      item.outcome = 'review';
      Logger.log('ERROR (' + cfg.name + '): ' + error.message);
    }
  }

  SpreadsheetApp.flush();

  // One Gmail DRAFT per building, addressed to that building's recipient.
  // Nothing is sent automatically. If creating the draft fails, the emails
  // stay unread and it is retried on the next run.
  if (cfg.recipient && forEmail.length) {
    try {
      GmailApp.createDraft(
        cfg.recipient,
        'חשבוניות מים - ' + cfg.name,
        'שלום,\n\nמצורפות חשבוניות המים עבור ' + cfg.name + ':\n\n' +
          forEmail.map(x => '- ' + x.email.line).join('\n') + '\n\nתודה רבה.',
        { attachments: forEmail.map(x => x.email.blob) }
      );
      markEmailed(forEmail.map(x => x.item));
      Logger.log('DRAFT CREATED (not sent): ' + cfg.name + ' -> ' + cfg.recipient + ' (' + forEmail.length + ' invoice(s))');
    } catch (error) {
      forEmail.forEach(x => { x.item.outcome = 'review'; });
      Logger.log('ERROR creating draft for ' + cfg.name + ': ' + error.message);
    }
  }
}

/** Tab (in the central spreadsheet) that stores invoices matching no building. */
function getUnmatchedSheet(create) {
  const id = PropertiesService.getScriptProperties().getProperty(PROP.central);
  if (!id) throw new Error('Missing script property ' + PROP.central);

  const ss = SpreadsheetApp.openById(id);
  let sheet = ss.getSheetByName(CONFIG.unmatched.tab);

  if (!sheet && create) {
    sheet = ss.insertSheet(CONFIG.unmatched.tab);
    sheet.getRange(1, 1, 1, CENTRAL_HEADERS.length).setValues([CENTRAL_HEADERS]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.setRightToLeft(true);
    Logger.log('Created tab ' + CONFIG.unmatched.tab);
  }
  return sheet;
}

/**
 * Invoices that match no building: save the PDF to a Dropbox "unmatched"
 * folder and record them so they appear in the central payment list.
 */
function processUnmatchedInvoices(items) {
  if (!items.length) return;

  let sheet;
  try {
    sheet = getUnmatchedSheet(true);
  } catch (error) {
    items.forEach(i => { i.outcome = 'review'; });
    Logger.log('ERROR opening unmatched tab: ' + error.message);
    return;
  }

  const existing = new Set();
  const last = sheet.getLastRow();
  if (last >= 2) {
    sheet.getRange(2, 11, last - 1, 1).getValues().forEach(r => existing.add(String(r[0]).trim()));
  }

  const root = findFolder(dropboxListCached(''), CONFIG.dropboxRoot);
  if (!root) {
    items.forEach(i => { i.outcome = 'review'; });
    Logger.log('ERROR (unmatched): Dropbox root folder not found: ' + CONFIG.dropboxRoot);
    return;
  }

  let unmatchedFolder = findFolder(dropboxListCached(root.path_lower), CONFIG.unmatched.dropboxFolder);
  if (!unmatchedFolder) {
    try {
      const created = dropboxApi('files/create_folder_v2', {
        path: root.path_display + '/' + CONFIG.unmatched.dropboxFolder,
        autorename: false
      });
      unmatchedFolder = created.metadata;
      const cached = dropboxListCached(root.path_lower);
      cached.push(unmatchedFolder);
    } catch (error) {
      // If another run created it between the lookup and create, re-read once.
      const refreshed = dropboxList(root.path_lower);
      unmatchedFolder = findFolder(refreshed, CONFIG.unmatched.dropboxFolder);
      if (!unmatchedFolder) throw error;
      _dropboxListCache.set(root.path_lower, refreshed);
    }
  }
  const folderPath = unmatchedFolder.path_lower || unmatchedFolder.path_display;

  for (const item of items) {
    try {
      const inv = parseInvoiceText(item.text);
      if (inv.error) {
        item.outcome = 'review';
        Logger.log('REVIEW (unmatched): ' + inv.error);
        continue;
      }

      const contract = extractContractNumber(item.text) || '';
      const id = [CONFIG.unmatched.name, contract, dateKey(inv.invoiceDate), inv.period, inv.amount.toFixed(2)].join('|');

      if (existing.has(id)) { item.outcome = 'duplicate'; continue; }

      // The folder may not exist yet; Dropbox creates it on first upload.
      try {
        dropboxListCached(folderPath);
      } catch (error) {
        if (!/not_found/.test(error.message)) throw error;
        _dropboxListCache.set(folderPath, []);
      }

      const filename = ('חשבון מים - לא משויך - ' + (contract || 'ללא חוזה') + ' - ' +
        inv.period.replace(/\s*-\s*/g, ' עד ') + ' - ' + inv.invoiceDate + '.pdf')
        .replace(/[\\/:*?"<>|]/g, '-');

      const savedPath = ensurePdfInDropbox(folderPath, filename, item.attachment.copyBlob());

      const row = sheet.getLastRow() + 1;
      sheet.getRange(row, 1, 1, CENTRAL_HEADERS.length).setValues([[
        extractPropertyAddress(item.text) || CONFIG.unmatched.name,
        contract ? 'חוזה ' + contract : 'לא ידוע',
        inv.amount, inv.period, inv.invoiceDate, inv.dueDate,
        contract, '', inv.status, '', id, 'פתוח', ''
      ]]);
      setPdfLink(sheet.getRange(row, 10), savedPath);

      existing.add(id);
      item.outcome = 'ok';
      Logger.log('SUCCESS (unmatched): ' + inv.period + ' | ₪' + inv.amount.toFixed(2) + ' | ' + inv.status);
    } catch (error) {
      item.outcome = 'review';
      Logger.log('ERROR (unmatched): ' + error.message);
    }
  }

  SpreadsheetApp.flush();
}

/** Adds unpaid unmatched invoices to the central list being built. */
function collectUnmatchedInvoices(records, existingNotes) {
  const sheet = getUnmatchedSheet(false);
  if (!sheet || sheet.getLastRow() < 2) return;

  const range = sheet.getDataRange();
  const values = range.getValues();
  const rich = range.getRichTextValues();

  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    const id = String(row[10] || '').trim();
    if (!id || cleanText(row[8]) !== STATUS.DUE) continue;

    const sourceNote = String(row[12] || '');
    const note = sourceNote.trim() !== '' ? sourceNote : (existingNotes.get(id) || '');

    records.set(id, [
      row[0], row[1], row[2], row[3], row[4], row[5], row[6], row[7],
      STATUS.DUE, linkFromRichText((rich[r] || [])[9]), id, 'פתוח', note
    ]);
  }
}

/** Edit in the central list for an unmatched invoice -> update its own tab. */
function updateUnmatchedFromCentral(centralSheet, centralRow, rowValues, editedColumn) {
  const sheet = getUnmatchedSheet(false);
  if (!sheet) { Logger.log('Unmatched tab not found.'); return; }

  const id = String(rowValues[10] || '').trim();
  const last = sheet.getLastRow();
  const ids = last >= 2 ? sheet.getRange(2, 11, last - 1, 1).getValues() : [];
  const index = ids.findIndex(r => String(r[0]).trim() === id);

  if (index < 0) { Logger.log('Unmatched invoice not found for id ' + id); return; }

  const newStatus = cleanText(rowValues[8]);
  const row = index + 2;

  if (editedColumn === 9) sheet.getRange(row, 9).setValue(newStatus);
  sheet.getRange(row, 13).setValue(String(rowValues[12] || ''));
  SpreadsheetApp.flush();

  if (editedColumn === 9 && newStatus !== STATUS.DUE) centralSheet.deleteRow(centralRow);
}


/* ============================================================================
 * 7. CENTRAL PAYMENTS SHEET
 * ========================================================================== */

function getCentralSheet() {
  const id = PropertiesService.getScriptProperties().getProperty(PROP.central);
  if (!id) throw new Error('Missing script property ' + PROP.central);

  const sheet = SpreadsheetApp.openById(id).getSheetByName(CONFIG.tabs.central);
  if (!sheet) throw new Error('Central tab not found: ' + CONFIG.tabs.central);
  return sheet;
}

function applyStatusDropdown(sheet, firstRow, rowCount) {
  if (rowCount < 1) return;
  const rule = SpreadsheetApp.newDataValidation()
    .requireValueInList([STATUS.DUE, STATUS.PAID_MANUAL, STATUS.PAID_STANDING], true)
    .setAllowInvalid(false)
    .setHelpText('בחרי את סטטוס התשלום של החשבונית.')
    .build();
  sheet.getRange(firstRow, 9, rowCount, 1).setDataValidation(rule);
}

/** Collects the unpaid invoices of one building into `records`. */
function collectOpenInvoices(cfg, records, existingNotes) {
  const ss = openBuildingSpreadsheet(cfg);
  const sheet = ss.getSheetByName(CONFIG.tabs.invoices);
  if (!sheet) throw new Error(cfg.name + ': invoice tab missing');

  const range = sheet.getDataRange();
  const values = range.getValues();
  const rich = range.getRichTextValues();
  const { groups } = readMonthGroups(sheet);

  let meters = null;
  if (cfg.showContractInCentral) {
    meters = loadContractLookup(cfg, ss.getSheetByName(CONFIG.tabs.lookup)).byLabel;
  }

  for (let r = FIRST_DATA_ROW - 1; r < values.length; r++) {
    const apartment = cleanText(values[r][0]);
    if (!apartment) continue;

    const meter = meters ? meters.get(apartment) : null;

    groups.forEach(group => {
      const c = group.col - 1;
      const amount = values[r][c];
      const status = cleanText(values[r][c + 4]);

      if (amount === '' || status !== STATUS.DUE) return;

      let link = linkFromRichText((rich[r] || [])[c + 5]);
      if (!link) {
        const plain = String(values[r][c + 5] || '').trim();
        link = /^https?:\/\//i.test(plain) ? plain : plain;
      }

      // Prefer the exact contract number saved from the invoice PDF.
  // Fall back to the lookup only for buildings that use that method.
      const contractNote = sheet.getRange(r + 1, group.col).getNote() || '';
      const contractFromBill = (contractNote.match(/מספר חשבון חוזה:\s*(\d+)/) || [])[1] || '';
      const contract = contractFromBill || (meter ? meter.contract : '');
      const period = values[r][c + 1];
      const invoiceDate = values[r][c + 2];

      const id = [cfg.name, apartment, contract, dateKey(invoiceDate), String(period).trim(), String(amount).trim()].join('|');

      const sourceNote = group.hasNote ? String(values[r][c + 6] || '') : '';
      const note = sourceNote.trim() !== '' ? sourceNote : (existingNotes.get(id) || '');

      records.set(id, [
        cfg.name, apartment, amount, period, invoiceDate, values[r][c + 3],
        contract, meter ? meter.customer : '', STATUS.DUE, link, id, 'פתוח', note
      ]);
    });
  }
}

/** Rebuilds the central list of unpaid invoices from all building sheets. */
function syncCentralPayments() {
  const target = getCentralSheet();

  const previousIds = new Set();
  const existingNotes = new Map();

  if (target.getLastRow() >= 2) {
    target.getRange(2, 11, target.getLastRow() - 1, 3).getValues().forEach(row => {
      const id = String(row[0] || '').trim();
      if (id) { previousIds.add(id); existingNotes.set(id, String(row[2] || '')); }
    });
  }

  const records = new Map();
  let readErrors = 0;

  CONFIG.buildings.forEach(cfg => {
    try {
      collectOpenInvoices(cfg, records, existingNotes);
    } catch (error) {
      readErrors++;
      Logger.log('ERROR reading ' + cfg.name + ': ' + error.message);
    }
  });

  try {
    collectUnmatchedInvoices(records, existingNotes);
  } catch (error) {
    readErrors++;
    Logger.log('ERROR reading unmatched invoices: ' + error.message);
  }

  // Never overwrite the central list with a partial snapshot. A building
  // read error could otherwise make its unpaid invoices disappear.
  if (readErrors) {
    throw new Error('Safety stop: ' + readErrors + ' source(s) failed to read. Central sheet was not changed.');
  }

  const rows = [...records.values()].sort((a, b) =>
    String(a[0]).localeCompare(String(b[0]), 'he') ||
    String(a[1]).localeCompare(String(b[1]), 'he', { numeric: true })
  );

  target.clearContents();
  target.getRange(1, 1, 1, CENTRAL_HEADERS.length).setValues([CENTRAL_HEADERS]);

  if (rows.length) {
    target.getRange(2, 1, rows.length, CENTRAL_HEADERS.length).setValues(rows);

    // Turn Dropbox URLs into clickable "פתיחת PDF" links.
    target.getRange(2, 10, rows.length, 1).setRichTextValues(rows.map(row => {
      const link = String(row[9] || '').trim();
      const builder = SpreadsheetApp.newRichTextValue().setText(/^https?:\/\//i.test(link) ? 'פתיחת PDF' : link);
      if (/^https?:\/\//i.test(link)) builder.setLinkUrl(link);
      return [builder.build()];
    }));

    applyStatusDropdown(target, 2, rows.length);
  }

  target.setFrozenRows(1);
  target.setRightToLeft(true);
  target.getRange(1, 1, 1, CENTRAL_HEADERS.length).setFontWeight('bold').setWrap(true);
  target.setColumnWidths(1, CENTRAL_HEADERS.length, 145);
  target.setColumnWidth(10, 220);
  target.setColumnWidth(11, 180);
  target.setColumnWidth(13, 220);

  const newCount = rows.filter(r => !previousIds.has(r[10])).length;

  // Only email when something new needs attention.
  if (newCount > 0) {
    MailApp.sendEmail({
      to: CONFIG.notifyEmail,
      subject: 'רשימת תשלומי חשבונות המים עודכנה',
      body: 'נוספו ' + newCount + ' חשבוניות חדשות לתשלום.\n' +
        'סה"כ חשבוניות פתוחות: ' + rows.length + '\n\n' +
        'קישור לקובץ:\n' + target.getParent().getUrl()
    });
  }

  Logger.log('CENTRAL SYNC: ' + rows.length + ' open, ' + newCount + ' new');
}

/**
 * Installable edit trigger on the central spreadsheet.
 * Editing status (col I) or note (col M) updates the building's own sheet;
 * a completed payment is then removed from the central list.
 */
function handleCentralWaterPaymentEdit_V1(e) {
  if (!e || !e.range) return;

  const centralSheet = e.range.getSheet();
  if (centralSheet.getName() !== CONFIG.tabs.central) return;
  if (e.range.getRow() < 2 || e.range.getNumRows() !== 1 || e.range.getNumColumns() !== 1) return;

  const editedColumn = e.range.getColumn();
  if (editedColumn !== 9 && editedColumn !== 13) return;

  const centralRow = e.range.getRow();
  const rowValues = centralSheet.getRange(centralRow, 1, 1, 13).getValues()[0];

  // Unmatched invoices are recognised by their internal ID, since the
  // building column now shows the invoice's own address.
  if (String(rowValues[10] || '').startsWith(CONFIG.unmatched.name + '|')) {
    updateUnmatchedFromCentral(centralSheet, centralRow, rowValues, editedColumn);
    return;
  }

  const cfg = CONFIG.buildings.find(b => b.name === String(rowValues[0] || '').trim());
  if (!cfg) { Logger.log('Unknown building: ' + rowValues[0]); return; }

  const apartment = normalizeApartment(rowValues[1]);
  const cents = value => Math.round(toNumber(value) * 100);
  const newStatus = cleanText(rowValues[8]);
  const note = String(rowValues[12] || '');

  const sheet = openBuildingSpreadsheet(cfg).getSheetByName(CONFIG.tabs.invoices);
  if (!sheet) throw new Error(cfg.name + ': invoice tab missing');

  const values = sheet.getDataRange().getValues();
  const { groups } = readMonthGroups(sheet);
  let matched = false;

  for (let r = FIRST_DATA_ROW - 1; r < values.length && !matched; r++) {
    if (normalizeApartment(values[r][0]) !== apartment) continue;

    for (const group of groups.values()) {
      const c = group.col - 1;

      if (
        cents(values[r][c]) === cents(rowValues[2]) &&
        cleanText(values[r][c + 1]) === cleanText(rowValues[3]) &&
        dateKey(values[r][c + 2]) === dateKey(rowValues[4])
      ) {
        if (editedColumn === 9) sheet.getRange(r + 1, group.col + 4).setValue(newStatus);
        if (group.hasNote) sheet.getRange(r + 1, group.col + 6).setValue(note);
        matched = true;
        break;
      }
    }
  }

  if (!matched) {
    Logger.log('No matching invoice found in ' + cfg.name + ' / ' + apartment);
    return;
  }

  SpreadsheetApp.flush();

  if (editedColumn === 9 && newStatus !== STATUS.DUE) {
    centralSheet.deleteRow(centralRow);
    Logger.log('Completed payment removed from the central list.');
  }
}


/* ============================================================================
 * 8. ACCOUNTANT EMAIL DRAFT  (run manually; creates a draft, never sends)
 * ========================================================================== */

function createWaterAccountingDraft_V1() {
  const sheet = getCentralSheet();
  const data = sheet.getDataRange().getValues();
  if (data.length < 2) throw new Error('There are no invoices in the central sheet.');

  const headers = data[0].map(cleanText);
  const col = {};
  CENTRAL_HEADERS.slice(0, 10).forEach(name => {
    col[name] = headers.indexOf(name);
    if (col[name] === -1) throw new Error('Missing column in central sheet: ' + name);
  });

  const rich = sheet.getDataRange().getRichTextValues();
  const fmt = v => v instanceof Date
    ? Utilities.formatDate(v, CONFIG.timezone, 'dd/MM/yyyy')
    : String(v == null ? '' : v).trim();

  const records = [];
  let totalBytes = 0;

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (!row[col['סכום לתשלום']] || !cleanText(row[col['סטטוס תשלום']])) continue;

    const url = linkFromRichText(rich[i][col['חשבונית ב-Dropbox']]) ||
      String(row[col['חשבונית ב-Dropbox']] || '').trim();
    if (!/^https?:\/\//i.test(url)) throw new Error('Missing Dropbox link in central row ' + (i + 1));

    const pdf = dropboxDownload(dropboxPathFromWebUrl(url));
    pdf.setName(cleanText(row[col['בניין']]) + ' - ' + cleanText(row[col['דירה / מונה']]) + '.pdf');

    totalBytes += pdf.getBytes().length;
    if (totalBytes > CONFIG.maxAttachmentBytes) {
      throw new Error('Attachments exceed the 20 MB limit. No draft was created.');
    }

    records.push({
      building: cleanText(row[col['בניין']]),
      values: CENTRAL_HEADERS.slice(0, 9).map(name => fmt(row[col[name]])),
      attachment: pdf
    });
  }

  if (!records.length) throw new Error('No invoices with an amount and status were found.');

  // Sort each invoice together with its PDF, so the attachment order matches
  // the order shown in the accountant's summary.
  records.sort((a, b) =>
    a.building.localeCompare(b.building, 'he') ||
    a.values[1].localeCompare(b.values[1], 'he', { numeric: true })
  );

  const buildingNames = [...new Set(records.map(r => r.building))];
  const buildingSummary = buildingNames.join(', ');
  const invoices = records.map(r => r.values);
  const attachments = records.map(r => r.attachment);

  const tableRows = invoices.map(inv =>
    '<tr>' + inv.map(cell => '<td>' + escapeHtml(cell) + '</td>').join('') + '</tr>'
  ).join('');

  const htmlBody =
    '<div dir="rtl" style="font-family:Arial,sans-serif;">' +
    '<p>שלום,</p>' +
    '<p>מצורפות חשבוניות המים עבור הבניינים: ' + escapeHtml(buildingSummary) + '.</p>' +
    '<p>הרשימה כוללת את החשבוניות המופיעות כרגע בקובץ התשלומים לביצוע.</p>' +
    '<p><b>סה"כ חשבוניות מצורפות: ' + invoices.length + '</b></p>' +
    '<table border="1" cellpadding="7" cellspacing="0" style="border-collapse:collapse;width:100%;text-align:right;font-size:12px;">' +
    '<thead style="background-color:#eeeeee;"><tr>' +
    CENTRAL_HEADERS.slice(0, 9).map(h => '<th>' + escapeHtml(h) + '</th>').join('') +
    '</tr></thead><tbody>' + tableRows + '</tbody></table>' +
    '<p>תודה רבה.</p></div>';

  const plainBody =
    'שלום,\n\nמצורפות חשבוניות המים עבור הבניינים: ' + buildingSummary + '.\n\n' +
    'סה"כ חשבוניות מצורפות: ' + invoices.length + '\n\n' +
    invoices.map(inv => inv.join(' | ')).join('\n') + '\n\nתודה רבה.';

  const draft = GmailApp.createDraft(
    CONFIG.accountingEmail,
    'חשבוניות מים – ' + buildingSummary,
    plainBody,
    { htmlBody, attachments }
  );

  Logger.log('ACCOUNTING DRAFT CREATED (not sent). Invoices: ' + invoices.length +
    ' | buildings: ' + buildingSummary + ' | bytes: ' + totalBytes + ' | draft: ' + draft.getId());
}

/* ============================================================================
 * 9. DAILY RUNNER & TRIGGERS
 * ========================================================================== */

/** Entry point for the daily trigger. */
function runDailyWaterInvoiceAutomation_V1() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    Logger.log('Another run is already in progress.');
    return;
  }

  try {
    cleanupOldEmailDraftMarkers();
    const items = loadUnreadInvoices();   // each PDF is read once
    Logger.log('Unread invoice PDFs: ' + items.length);

    CONFIG.buildings.forEach(cfg => {
      processBuilding(cfg, items.filter(i => i.building === cfg));
    });

    // Invoices that matched no building still need paying.
    processUnmatchedInvoices(items.filter(i => !i.building && i.text && i.outcome === 'skipped'));

    // One line per invoice: where it was matched and what happened to it.
    items.forEach((item, index) => {
      Logger.log('Invoice ' + (index + 1) + ': ' +
        (item.building ? item.building.name : 'no building matched') +
        ' -> ' + item.outcome);
    });

    const markedRead = markHandledMessagesRead(items);

    const count = outcome => items.filter(i => i.outcome === outcome).length;
    Logger.log('Saved: ' + count('ok') + ' | duplicates: ' + count('duplicate') +
      ' | needs review: ' + count('review') + ' | not recognised: ' + count('skipped') +
      ' | emails marked read: ' + markedRead);

    try {
      syncCentralPayments();
    } catch (error) {
      Logger.log('ERROR syncing central sheet: ' + error.message);
    }
  } finally {
    lock.releaseLock();
  }
}

function installDailyWaterInvoiceTrigger_V1() {
  replaceTrigger('runDailyWaterInvoiceAutomation_V1', builder =>
    builder.timeBased().everyDays(1).atHour(7).inTimezone(CONFIG.timezone).create());
  Logger.log('Daily trigger installed (about 07:00 Israel time).');
}

function installCentralWaterPaymentEditTrigger_V1() {
  const id = PropertiesService.getScriptProperties().getProperty(PROP.central);
  if (!id) throw new Error('Missing script property ' + PROP.central);

  replaceTrigger('handleCentralWaterPaymentEdit_V1', builder =>
    builder.forSpreadsheet(id).onEdit().create());
  Logger.log('Central edit trigger installed.');
}

function replaceTrigger(handlerName, create) {
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === handlerName) ScriptApp.deleteTrigger(t);
  });
  create(ScriptApp.newTrigger(handlerName));
}

/** One-time: creates the central spreadsheet and emails the link. */
function setupCentralPaymentsFile() {
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty(PROP.central);
  let ss;

  if (id) {
    ss = SpreadsheetApp.openById(id);
  } else {
    ss = SpreadsheetApp.create('מעקב חשבונות מים – תשלומים לביצוע');
    props.setProperty(PROP.central, ss.getId());
  }

  const sheet = ss.getSheetByName(CONFIG.tabs.central) || ss.getSheets()[0].setName(CONFIG.tabs.central);
  sheet.getRange(1, 1, 1, CENTRAL_HEADERS.length).setValues([CENTRAL_HEADERS]).setFontWeight('bold').setWrap(true);
  sheet.setFrozenRows(1);
  sheet.setRightToLeft(true);
  sheet.setColumnWidths(1, CENTRAL_HEADERS.length, 145);
  if (!sheet.getFilter()) sheet.getRange(1, 1, sheet.getMaxRows(), CENTRAL_HEADERS.length).createFilter();

  MailApp.sendEmail({
    to: CONFIG.notifyEmail,
    subject: 'קובץ מעקב חשבונות מים – תשלומים לביצוע',
    htmlBody: '<p>שלום,</p><p>נוצר קובץ מרכזי למעקב אחר חשבונות המים לתשלום:</p>' +
      '<p><a href="' + ss.getUrl() + '">פתיחת הקובץ</a></p>'
  });
  Logger.log('Central spreadsheet: ' + ss.getUrl());
}


/* ============================================================================
 * 10. ONE-TIME DROPBOX AUTHORISATION
 *     Order: showDropboxAuthorizationUrl -> open link, approve, copy the code
 *     into Script Property DROPBOX_AUTH_CODE -> exchangeDropboxAuthorizationCode
 * ========================================================================== */

function showDropboxAuthorizationUrl() {
  const appKey = PropertiesService.getScriptProperties().getProperty('DROPBOX_APP_KEY');
  if (!appKey) { Logger.log('ERROR: DROPBOX_APP_KEY is missing.'); return; }

  Logger.log('Open this link and approve access:');
  Logger.log('https://www.dropbox.com/oauth2/authorize?client_id=' + encodeURIComponent(appKey) +
    '&response_type=code&token_access_type=offline');
}

function exchangeDropboxAuthorizationCode() {
  const props = PropertiesService.getScriptProperties();
  const code = props.getProperty('DROPBOX_AUTH_CODE');
  const appKey = props.getProperty('DROPBOX_APP_KEY');
  const appSecret = props.getProperty('DROPBOX_APP_SECRET');

  if (!code || !appKey || !appSecret) {
    Logger.log('ERROR: authorization code or app credentials missing.');
    return;
  }

  const response = UrlFetchApp.fetch('https://api.dropbox.com/oauth2/token', {
    method: 'post',
    contentType: 'application/x-www-form-urlencoded',
    payload: { code: code.trim(), grant_type: 'authorization_code', client_id: appKey, client_secret: appSecret },
    muteHttpExceptions: true
  });

  if (response.getResponseCode() !== 200) {
    Logger.log('ERROR: token exchange failed. HTTP ' + response.getResponseCode());
    Logger.log(response.getContentText());
    return;
  }

  const result = JSON.parse(response.getContentText());
  if (!result.access_token || !result.refresh_token) {
    Logger.log('ERROR: Dropbox did not return both tokens.');
    return;
  }

  props.setProperty('DROPBOX_ACCESS_TOKEN', result.access_token);
  props.setProperty('DROPBOX_REFRESH_TOKEN', result.refresh_token);
  props.setProperty('DROPBOX_ACCESS_TOKEN_EXPIRES_AT', String(Date.now() + result.expires_in * 1000));
  props.deleteProperty('DROPBOX_AUTH_CODE');

  const scopes = String(result.scope || '').split(/\s+/);
  const ok = scopes.includes('files.metadata.read') && scopes.includes('files.content.write');
  Logger.log(ok ? 'SUCCESS: Dropbox authorised.' : 'WARNING: missing permissions. Granted: ' + result.scope);
  if (!scopes.includes('files.content.read')) {
    Logger.log('NOTE: files.content.read is needed for createWaterAccountingDraft_V1.');
  }
}

/** Returns a valid Dropbox access token, refreshing it when needed. */
function getDropboxAccessToken(forceRefresh) {
  const props = PropertiesService.getScriptProperties();
  const refreshToken = props.getProperty('DROPBOX_REFRESH_TOKEN');
  const appKey = props.getProperty('DROPBOX_APP_KEY');
  const appSecret = props.getProperty('DROPBOX_APP_SECRET');

  if (!refreshToken || !appKey || !appSecret) throw new Error('Dropbox refresh credentials are missing.');

  const current = props.getProperty('DROPBOX_ACCESS_TOKEN');
  const expiresAt = Number(props.getProperty('DROPBOX_ACCESS_TOKEN_EXPIRES_AT') || 0);

  if (!forceRefresh && current && expiresAt && Date.now() < expiresAt - 5 * 60 * 1000) return current;

  const response = UrlFetchApp.fetch('https://api.dropbox.com/oauth2/token', {
    method: 'post',
    contentType: 'application/x-www-form-urlencoded',
    payload: { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: appKey, client_secret: appSecret },
    muteHttpExceptions: true
  });

  if (response.getResponseCode() !== 200) {
    throw new Error('Dropbox token refresh failed. HTTP ' + response.getResponseCode() + ': ' +
      response.getContentText().substring(0, 300));
  }

  const result = JSON.parse(response.getContentText());
  if (!result.access_token || !result.expires_in) throw new Error('Dropbox returned no access token.');

  props.setProperty('DROPBOX_ACCESS_TOKEN', result.access_token);
  props.setProperty('DROPBOX_ACCESS_TOKEN_EXPIRES_AT', String(Date.now() + result.expires_in * 1000));
  return result.access_token;
}


/* ============================================================================
 * 11. DIAGNOSTICS  (read-only; safe to run any time)
 * ========================================================================== */

function runDiagnostics() {
  const props = PropertiesService.getScriptProperties();

  ['DROPBOX_APP_KEY', 'DROPBOX_APP_SECRET', 'DROPBOX_REFRESH_TOKEN',
   PROP.central, 'BUILDING_D_SPREADSHEET_ID'].forEach(name => {
    Logger.log('Property ' + name + ': ' + (props.getProperty(name) ? 'OK' : 'MISSING'));
  });

  try {
    dropboxList('');
    Logger.log('Dropbox: OK');
  } catch (e) { Logger.log('Dropbox: FAILED – ' + e.message); }

  Logger.log('Gmail: ' + GmailApp.search(CONFIG.gmailQuery, 0, 100).length + ' matching thread(s)');

  CONFIG.buildings.forEach(cfg => {
    try {
      const ss = openBuildingSpreadsheet(cfg);
      const lookup = ss.getSheetByName(CONFIG.tabs.lookup);
      const invoices = ss.getSheetByName(CONFIG.tabs.invoices);
      const contracts = lookup ? loadContractLookup(cfg, lookup).byContract.size : 0;
      const months = invoices ? readMonthGroups(invoices).groups.size : 0;
      Logger.log(cfg.name + ': lookup tab ' + (lookup ? 'OK' : 'MISSING') +
        ' (' + contracts + ' contracts) | invoice tab ' + (invoices ? 'OK' : 'MISSING') +
        ' (' + months + ' month group(s))');
    } catch (e) { Logger.log(cfg.name + ': FAILED – ' + e.message); }
  });

  try { getCentralSheet(); Logger.log('Central sheet: OK'); }
  catch (e) { Logger.log('Central sheet: FAILED – ' + e.message); }
}
