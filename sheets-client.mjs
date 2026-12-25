import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getCredentials, getValidAccessToken } from './auth-handler.mjs';

const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const SPREADSHEET_ID_FILE = path.join(DATA_DIR, '.spreadsheet_id');
const SPREADSHEET_ID_RE = /^[a-zA-Z0-9-_]{10,128}$/;

export const ITEMS_HEADERS = [
  'id',
  'name',
  'category',
  'storage_location',
  'quantity',
  'unit',
  'expires_at',
  'nutrition_notes',
  'added_at',
  'updated_at',
  'status',
  'total_cost',
  'store',
];

export const LOG_HEADERS = [
  'id',
  'item_id',
  'item_name',
  'action',
  'delta_quantity',
  'timestamp',
  'note',
];

export const RECIPES_HEADERS = [
  'id',
  'name',
  'rating',
  'would_make_again',
  'tags',
  'key_ingredients',
  'nutrition_notes',
  'opinion_notes',
  'times_made',
  'last_made_at',
  'created_at',
  'updated_at',
];

export const RECEIPTS_HEADERS = [
  'id',
  'date',
  'store',
  'total_paid',
  'category',
  'note',
];

export const BUDGETS_HEADERS = [
  'id',
  'period',
  'category',
  'cap_amount',
  'updated_at',
];

export const GYM_EQUIPMENT_HEADERS = [
  'id',
  'name',
  'category',
  'location',
  'quantity',
  'weight_or_resistance',
  'increments',
  'attachments_or_notes',
  'status',
  'added_at',
  'updated_at',
];

export const KITCHEN_TOOLS_HEADERS = [
  'id',
  'name',
  'category',
  'brand',
  'model',
  'size_or_capacity',
  'material',
  'quantity',
  'location',
  'care_notes',
  'status',
  'added_at',
  'updated_at',
];

export const PURCHASES_HEADERS = [
  'id',
  'item',
  'store',
  'order_number',
  'order_date',
  'total',
  'currency',
  'payment_last4',
  'status',
  'carrier',
  'tracking_number',
  'delivered_date',
  'return_window_days',
  'return_by',
  'warranty_months',
  'warranty_until',
  'credits_note',
  'linked_id',
  'notes',
  'added_at',
  'updated_at',
];

export const SUBSCRIPTIONS_HEADERS = [
  'id',
  'service',
  'plan',
  'price',
  'currency',
  'billing_cycle',
  'next_renewal',
  'auto_renew',
  'payment_last4',
  'cancel_url',
  'status',
  'decision',
  'notes',
  'added_at',
  'updated_at',
];

export const CARE_LOG_HEADERS = [
  'id',
  'person',
  'logged_at',
  'type',
  'value',
  'unit',
  'medication',
  'dose',
  'notes',
  'episode',
  'status',
  'added_at',
  'updated_at',
];

export const JOURNAL_HEADERS = [
  'id',
  'entry_date',
  'kind',
  'title',
  'body',
  'mood',
  'tags',
  'source',
  'progress',
  'status',
  'added_at',
  'updated_at',
];

export const BOOKS_HEADERS = [
  'id',
  'title',
  'author',
  'format',
  'location',
  'status',
  'decision',
  'current_page',
  'total_pages',
  'percent',
  'current_chapter',
  'last_read_at',
  'last_summary',
  'rating',
  'tags',
  'notes',
  'added_at',
  'updated_at',
];

const TORONTO_TZ = 'America/Toronto';

export function getTorontoToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TORONTO_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function getTorontoIsoNow(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TORONTO_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hh = map.hour === '24' ? '00' : map.hour;
  const localAsUtcMs = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(hh),
    Number(map.minute),
    Number(map.second)
  );
  const utcSecMs = Math.floor(now.getTime() / 1000) * 1000;
  const offsetMin = Math.round((localAsUtcMs - utcSecMs) / 60000);
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offH = String(Math.floor(absMin / 60)).padStart(2, '0');
  const offM = String(absMin % 60).padStart(2, '0');
  return `${map.year}-${map.month}-${map.day}T${hh}:${map.minute}:${map.second}${sign}${offH}:${offM}`;
}

export function addDaysToYyyyMmDd(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export function addMonthsClamped(dateStr, months) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const totalMonths = y * 12 + (m - 1) + months;
  const targetY = Math.floor(totalMonths / 12);
  const targetM = ((totalMonths % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(Date.UTC(targetY, targetM + 1, 0)).getUTCDate();
  const clampedD = Math.min(d, lastDayOfTargetMonth);
  return new Date(Date.UTC(targetY, targetM, clampedD)).toISOString().slice(0, 10);
}

export function computePurchaseDerivedDates({
  order_date,
  delivered_date,
  return_window_days,
  warranty_months,
}) {
  const anchor = delivered_date || order_date || '';
  const return_by =
    anchor && Number.isFinite(Number(return_window_days)) && Number(return_window_days) > 0
      ? addDaysToYyyyMmDd(anchor, Number(return_window_days))
      : '';
  const warranty_until =
    anchor && Number.isFinite(Number(warranty_months)) && Number(warranty_months) > 0
      ? addMonthsClamped(anchor, Number(warranty_months))
      : '';
  return { return_by, warranty_until };
}

export function resetInitCacheForTest() {
  initializedSheetId = null;
  initPromise = null;
}

let initializedSheetId = null;
let initPromise = null;
let writeQueue = Promise.resolve();

export function withWriteLock(fn) {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.catch(() => {});
  return next;
}

function validateSpreadsheetId(id) {
  if (!id || id.includes('your-google-sheet-id') || id.includes('<')) {
    return null;
  }
  if (!SPREADSHEET_ID_RE.test(id)) {
    throw new Error('Invalid GOOGLE_SPREADSHEET_ID format.');
  }
  return id;
}

async function sheetsFetch(url, options = {}, attempt = 0) {
  const token = await getValidAccessToken();
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(10_000),
  });

  if ([429, 500, 502, 503, 504].includes(res.status) && attempt < 3) {
    const delayMs = 250 * Math.pow(2, attempt) + Math.floor(Math.random() * 100);
    await new Promise((r) => setTimeout(r, delayMs));
    return sheetsFetch(url, options, attempt + 1);
  }

  const text = await res.text();
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { rawText: text };
  }
  if (!res.ok) {
    if (res.status === 400 || res.status === 404) {
      initializedSheetId = null;
    }
    const msg = parsed?.error?.message || `Google Sheets API HTTP ${res.status}`;
    throw new Error(`Sheets API error (${res.status}): ${msg}`);
  }
  return parsed;
}

export async function getOrCreateSpreadsheetId() {
  const { spreadsheetId } = getCredentials();
  const validated = validateSpreadsheetId(spreadsheetId);
  if (validated) return validated;

  if (process.env.PORT) {
    throw new Error(
      'GOOGLE_SPREADSHEET_ID must be set in Cloud Run environment variables (refusing to create orphaned sheets on ephemeral instances).'
    );
  }

  try {
    if (fs.existsSync(SPREADSHEET_ID_FILE)) {
      const saved = validateSpreadsheetId(fs.readFileSync(SPREADSHEET_ID_FILE, 'utf8').trim());
      if (saved) return saved;
    }
  } catch {
    // ignore
  }

  const created = await sheetsFetch(SHEETS_API, {
    method: 'POST',
    body: JSON.stringify({
      properties: { title: 'Vault' },
      sheets: [
        { properties: { title: 'items' } },
        { properties: { title: 'inventory_log' } },
        { properties: { title: 'recipes' } },
        { properties: { title: 'receipts' } },
        { properties: { title: 'budgets' } },
        { properties: { title: 'gym_equipment' } },
        { properties: { title: 'kitchen_tools' } },
        { properties: { title: 'purchases' } },
        { properties: { title: 'subscriptions' } },
      ],
    }),
  });

  const newId = created.spreadsheetId;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(SPREADSHEET_ID_FILE, newId, { mode: 0o600 });
  } catch {
    // non-fatal if filesystem is read-only
  }
  return newId;
}

export async function ensureInitialized() {
  const spreadsheetId = await getOrCreateSpreadsheetId();
  if (initializedSheetId === spreadsheetId) return spreadsheetId;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const encodedId = encodeURIComponent(spreadsheetId);
      const meta = await sheetsFetch(
        `${SHEETS_API}/${encodedId}?fields=sheets.properties.title`
      );
      const existingTitles = new Set(
        (meta.sheets || []).map((s) => s.properties?.title).filter(Boolean)
      );

      const requests = [];
      if (!existingTitles.has('items')) {
        requests.push({ addSheet: { properties: { title: 'items' } } });
      }
      if (!existingTitles.has('inventory_log')) {
        requests.push({ addSheet: { properties: { title: 'inventory_log' } } });
      }
      if (!existingTitles.has('recipes')) {
        requests.push({ addSheet: { properties: { title: 'recipes' } } });
      }
      if (!existingTitles.has('receipts')) {
        requests.push({ addSheet: { properties: { title: 'receipts' } } });
      }
      if (!existingTitles.has('budgets')) {
        requests.push({ addSheet: { properties: { title: 'budgets' } } });
      }
      if (!existingTitles.has('gym_equipment')) {
        requests.push({ addSheet: { properties: { title: 'gym_equipment' } } });
      }
      if (!existingTitles.has('kitchen_tools')) {
        requests.push({ addSheet: { properties: { title: 'kitchen_tools' } } });
      }
      if (!existingTitles.has('purchases')) {
        requests.push({ addSheet: { properties: { title: 'purchases' } } });
      }
      if (!existingTitles.has('subscriptions')) {
        requests.push({ addSheet: { properties: { title: 'subscriptions' } } });
      }
      if (!existingTitles.has('care_log')) {
        requests.push({ addSheet: { properties: { title: 'care_log' } } });
      }
      if (!existingTitles.has('journal')) {
        requests.push({ addSheet: { properties: { title: 'journal' } } });
      }
      if (!existingTitles.has('books')) {
        requests.push({ addSheet: { properties: { title: 'books' } } });
      }
      if (requests.length > 0) {
        await sheetsFetch(`${SHEETS_API}/${encodedId}:batchUpdate`, {
          method: 'POST',
          body: JSON.stringify({ requests }),
        });
      }

      const headerBatch = await sheetsFetch(
        `${SHEETS_API}/${encodedId}/values:batchGet?ranges=items!A1:M1&ranges=inventory_log!A1:G1&ranges=recipes!A1:L1&ranges=receipts!A1:F1&ranges=budgets!A1:E1&ranges=gym_equipment!A1:K1&ranges=kitchen_tools!A1:M1&ranges=purchases!A1:U1&ranges=subscriptions!A1:O1&ranges=care_log!A1:M1&ranges=journal!A1:L1&ranges=books!A1:R1`
      );
      const ranges = headerBatch.valueRanges || [];
      const itemsHeaderRow = ranges[0]?.values?.[0] || [];
      const logHeaderMissing = !ranges[1]?.values || ranges[1].values.length === 0;
      const recipesHeaderMissing = !ranges[2]?.values || ranges[2].values.length === 0;
      const receiptsHeaderMissing = !ranges[3]?.values || ranges[3].values.length === 0;
      const budgetsHeaderMissing = !ranges[4]?.values || ranges[4].values.length === 0;
      const gymHeaderMissing = !ranges[5]?.values || ranges[5].values.length === 0;
      const kitchenHeaderMissing = !ranges[6]?.values || ranges[6].values.length === 0;
      const purchasesHeaderMissing = !ranges[7]?.values || ranges[7].values.length === 0;
      const subscriptionsHeaderMissing = !ranges[8]?.values || ranges[8].values.length === 0;
      const careLogHeaderMissing = !ranges[9]?.values || ranges[9].values.length === 0;
      const journalHeaderMissing = !ranges[10]?.values || ranges[10].values.length === 0;
      const booksHeaderMissing = !ranges[11]?.values || ranges[11].values.length === 0;

      const headerUpdates = [];
      if (itemsHeaderRow.length === 0) {
        headerUpdates.push({ range: 'items!A1:M1', values: [ITEMS_HEADERS] });
      } else if (itemsHeaderRow.length < ITEMS_HEADERS.length) {
        // Safely append only new trailing columns (L:M) without touching existing A1:K1
        headerUpdates.push({
          range: 'items!L1:M1',
          values: [ITEMS_HEADERS.slice(11)],
        });
      }
      if (logHeaderMissing) {
        headerUpdates.push({ range: 'inventory_log!A1:G1', values: [LOG_HEADERS] });
      }
      if (recipesHeaderMissing) {
        headerUpdates.push({ range: 'recipes!A1:L1', values: [RECIPES_HEADERS] });
      }
      if (receiptsHeaderMissing) {
        headerUpdates.push({ range: 'receipts!A1:F1', values: [RECEIPTS_HEADERS] });
      }
      if (budgetsHeaderMissing) {
        headerUpdates.push({ range: 'budgets!A1:E1', values: [BUDGETS_HEADERS] });
      }
      if (gymHeaderMissing) {
        headerUpdates.push({ range: 'gym_equipment!A1:K1', values: [GYM_EQUIPMENT_HEADERS] });
      }
      if (kitchenHeaderMissing) {
        headerUpdates.push({ range: 'kitchen_tools!A1:M1', values: [KITCHEN_TOOLS_HEADERS] });
      }
      if (purchasesHeaderMissing) {
        headerUpdates.push({ range: 'purchases!A1:U1', values: [PURCHASES_HEADERS] });
      }
      if (subscriptionsHeaderMissing) {
        headerUpdates.push({ range: 'subscriptions!A1:O1', values: [SUBSCRIPTIONS_HEADERS] });
      }
      if (careLogHeaderMissing) {
        headerUpdates.push({ range: 'care_log!A1:M1', values: [CARE_LOG_HEADERS] });
      }
      if (journalHeaderMissing) {
        headerUpdates.push({ range: 'journal!A1:L1', values: [JOURNAL_HEADERS] });
      }
      if (booksHeaderMissing) {
        headerUpdates.push({ range: 'books!A1:R1', values: [BOOKS_HEADERS] });
      }
      if (headerUpdates.length > 0) {
        await sheetsFetch(`${SHEETS_API}/${encodedId}/values:batchUpdate`, {
          method: 'POST',
          body: JSON.stringify({
            valueInputOption: 'RAW',
            data: headerUpdates,
          }),
        });
      }

      initializedSheetId = spreadsheetId;
      return spreadsheetId;
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

function parseQuantity(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  const cleaned = String(raw ?? '0').replace(/,/g, '').trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function parseOptionalCost(raw) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const cleaned = String(raw).replace(/[$,\s]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function rowToItem(row, rowNumber) {
  return {
    rowNumber,
    id: String(row[0] || '').trim(),
    name: String(row[1] || '').trim(),
    category: String(row[2] || 'other').trim().toLowerCase(),
    storage_location: String(row[3] || 'pantry').trim().toLowerCase(),
    quantity: parseQuantity(row[4]),
    unit: String(row[5] || 'count').trim(),
    expires_at: row[6] ? String(row[6]).trim() : null,
    nutrition_notes: String(row[7] || ''),
    added_at: String(row[8] || '').trim(),
    updated_at: String(row[9] || '').trim(),
    status: String(row[10] || 'active').trim().toLowerCase(),
    total_cost: parseOptionalCost(row[11]),
    store: String(row[12] || '').trim(),
  };
}

function itemToRow(item) {
  return [
    item.id,
    item.name,
    item.category,
    item.storage_location,
    Number.isFinite(Number(item.quantity)) ? Number(item.quantity) : 0,
    item.unit,
    item.expires_at || '',
    item.nutrition_notes || '',
    item.added_at,
    item.updated_at,
    item.status,
    item.total_cost !== null && item.total_cost !== undefined ? Number(item.total_cost) : '',
    item.store || '',
  ];
}

function logToRow(l) {
  return [
    l.id,
    l.item_id,
    l.item_name,
    l.action,
    Number.isFinite(Number(l.delta_quantity)) ? Number(l.delta_quantity) : 0,
    l.timestamp,
    l.note || '',
  ];
}

export async function getAllItems() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/items!A2:M?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  const rows = data.values || [];
  return rows.map((row, idx) => rowToItem(row, idx + 2)).filter((item) => item.id || item.name);
}

export async function appendItems(items, logEntries) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/items!A:M:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: items.map(itemToRow) }),
      }
    );
    if (logEntries.length > 0) {
      await sheetsFetch(
        `${SHEETS_API}/${encodedId}/values/inventory_log!A:G:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
        {
          method: 'POST',
          body: JSON.stringify({ values: logEntries.map(logToRow) }),
        }
      );
    }
  });
}

export async function updateItemRow(rowNumber, expectedId, item, logEntry) {
  return batchUpdateItems([{ rowNumber, expectedId, item }], logEntry ? [logEntry] : []);
}

export async function batchUpdateItems(updates, logEntries = []) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);

    // Verify expected row IDs right before writing to prevent TOCTOU drift
    const idRanges = updates
      .map((u) => `ranges=${encodeURIComponent(`items!A${u.rowNumber}:A${u.rowNumber}`)}`)
      .join('&');
    const check = await sheetsFetch(`${SHEETS_API}/${encodedId}/values:batchGet?${idRanges}`);
    const valueRanges = check.valueRanges || [];
    for (let i = 0; i < updates.length; i++) {
      const actualId = String(valueRanges[i]?.values?.[0]?.[0] || '').trim();
      if (updates[i].expectedId && actualId !== updates[i].expectedId) {
        throw new Error(
          `Row ${updates[i].rowNumber} shifted or changed (expected ID "${updates[i].expectedId}", found "${actualId}"). Please retry.`
        );
      }
    }

    await sheetsFetch(`${SHEETS_API}/${encodedId}/values:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption: 'RAW',
        data: updates.map((u) => ({
          range: `items!A${u.rowNumber}:M${u.rowNumber}`,
          values: [itemToRow(u.item)],
        })),
      }),
    });

    if (logEntries.length > 0) {
      await sheetsFetch(
        `${SHEETS_API}/${encodedId}/values/inventory_log!A:G:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
        {
          method: 'POST',
          body: JSON.stringify({ values: logEntries.map(logToRow) }),
        }
      );
    }
  });
}

export async function getInventoryLogs() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/inventory_log!A2:G?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  const rows = data.values || [];
  return rows
    .map((r) => ({
      id: String(r[0] || ''),
      item_id: String(r[1] || ''),
      item_name: String(r[2] || ''),
      action: String(r[3] || ''),
      delta_quantity: parseQuantity(r[4]),
      timestamp: String(r[5] || ''),
      note: String(r[6] || ''),
    }))
    .reverse();
}

function parseRating(raw) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : null;
}

function parseWouldMakeAgain(raw) {
  if (raw === true || raw === false) return raw;
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'true' || s === 'yes') return true;
  if (s === 'false' || s === 'no') return false;
  return null;
}

function rowToRecipe(row, rowNumber) {
  const rawTimes = parseInt(String(row[8] ?? ''), 10);
  return {
    rowNumber,
    id: String(row[0] || '').trim(),
    name: String(row[1] || '').trim(),
    rating: parseRating(row[2]),
    would_make_again: parseWouldMakeAgain(row[3]),
    tags: String(row[4] || '').trim(),
    key_ingredients: String(row[5] || '').trim(),
    nutrition_notes: String(row[6] || '').trim(),
    opinion_notes: String(row[7] || '').trim(),
    times_made: Number.isFinite(rawTimes) && rawTimes >= 1 ? rawTimes : 1,
    last_made_at: String(row[9] || '').trim(),
    created_at: String(row[10] || '').trim(),
    updated_at: String(row[11] || '').trim(),
  };
}

function recipeToRow(recipe) {
  return [
    recipe.id,
    recipe.name,
    recipe.rating !== null && recipe.rating !== undefined ? Number(recipe.rating) : '',
    recipe.would_make_again === true ? 'true' : recipe.would_make_again === false ? 'false' : '',
    recipe.tags || '',
    recipe.key_ingredients || '',
    recipe.nutrition_notes || '',
    recipe.opinion_notes || '',
    Number.isFinite(Number(recipe.times_made)) && Number(recipe.times_made) >= 1
      ? Number(recipe.times_made)
      : 1,
    recipe.last_made_at || '',
    recipe.created_at || '',
    recipe.updated_at || '',
  ];
}

export async function getAllRecipes() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/recipes!A2:L?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  const rows = data.values || [];
  return rows.map((row, idx) => rowToRecipe(row, idx + 2)).filter((r) => r.id || r.name);
}

export async function getItemsAndRecipes() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values:batchGet?ranges=${encodeURIComponent('items!A2:M')}&ranges=${encodeURIComponent('recipes!A2:L')}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  const valueRanges = data.valueRanges || [];
  const itemRows = valueRanges[0]?.values || [];
  const recipeRows = valueRanges[1]?.values || [];
  return {
    items: itemRows.map((row, idx) => rowToItem(row, idx + 2)).filter((item) => item.id || item.name),
    recipes: recipeRows
      .map((row, idx) => rowToRecipe(row, idx + 2))
      .filter((r) => r.id || r.name),
  };
}

export async function appendRecipe(recipe) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/recipes!A:L:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: [recipeToRow(recipe)] }),
      }
    );
  });
}

export async function updateRecipeRow(rowNumber, expectedId, recipe) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    const check = await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values:batchGet?ranges=${encodeURIComponent(`recipes!A${rowNumber}:A${rowNumber}`)}`
    );
    const actualId = String(check.valueRanges?.[0]?.values?.[0]?.[0] || '').trim();
    if (expectedId && actualId !== expectedId) {
      throw new Error(
        `Recipe row ${rowNumber} shifted or changed (expected ID "${expectedId}", found "${actualId}"). Please retry.`
      );
    }

    await sheetsFetch(`${SHEETS_API}/${encodedId}/values:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption: 'RAW',
        data: [
          {
            range: `recipes!A${rowNumber}:L${rowNumber}`,
            values: [recipeToRow(recipe)],
          },
        ],
      }),
    });
  });
}

function rowToReceipt(row, rowNumber) {
  return {
    rowNumber,
    id: String(row[0] || '').trim(),
    date: String(row[1] || '').trim(),
    store: String(row[2] || '').trim(),
    total_paid: parseOptionalCost(row[3]) ?? 0,
    category: String(row[4] || 'groceries').trim().toLowerCase(),
    note: String(row[5] || '').trim(),
  };
}

function receiptToRow(r) {
  return [
    r.id,
    r.date,
    r.store,
    Number(r.total_paid),
    r.category || 'groceries',
    r.note || '',
  ];
}

function rowToBudget(row, rowNumber) {
  return {
    rowNumber,
    id: String(row[0] || '').trim(),
    period: String(row[1] || 'monthly').trim().toLowerCase(),
    category: String(row[2] || 'all').trim().toLowerCase(),
    cap_amount: parseOptionalCost(row[3]) ?? 0,
    updated_at: String(row[4] || '').trim(),
  };
}

function budgetToRow(b) {
  return [b.id, b.period, b.category, Number(b.cap_amount), b.updated_at];
}

export async function appendReceipt(receipt) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/receipts!A:F:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: [receiptToRow(receipt)] }),
      }
    );
  });
}

export async function getAllBudgets() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/budgets!A2:E?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  const rows = data.values || [];
  return rows.map((row, idx) => rowToBudget(row, idx + 2)).filter((b) => b.id || b.period);
}

export async function upsertBudget(budget) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    const data = await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/budgets!A2:E?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
    );
    const rows = (data.values || [])
      .map((row, idx) => rowToBudget(row, idx + 2))
      .filter((b) => b.id || b.period);
    const existing = rows.find(
      (b) => b.period === budget.period && b.category === budget.category
    );

    if (existing) {
      const updated = {
        ...existing,
        cap_amount: budget.cap_amount,
        updated_at: budget.updated_at,
      };
      await sheetsFetch(`${SHEETS_API}/${encodedId}/values:batchUpdate`, {
        method: 'POST',
        body: JSON.stringify({
          valueInputOption: 'RAW',
          data: [
            {
              range: `budgets!A${existing.rowNumber}:E${existing.rowNumber}`,
              values: [budgetToRow(updated)],
            },
          ],
        }),
      });
      return { action: 'updated', budget: updated };
    }

    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/budgets!A:E:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: [budgetToRow(budget)] }),
      }
    );
    return { action: 'created', budget };
  });
}

export async function getBudgetDataset() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values:batchGet?ranges=${encodeURIComponent('receipts!A2:F')}&ranges=${encodeURIComponent('budgets!A2:E')}&ranges=${encodeURIComponent('items!A2:M')}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  const valueRanges = data.valueRanges || [];
  return {
    receipts: (valueRanges[0]?.values || [])
      .map((r, idx) => rowToReceipt(r, idx + 2))
      .filter((r) => r.id || r.store),
    budgets: (valueRanges[1]?.values || [])
      .map((r, idx) => rowToBudget(r, idx + 2))
      .filter((b) => b.id || b.period),
    items: (valueRanges[2]?.values || [])
      .map((r, idx) => rowToItem(r, idx + 2))
      .filter((i) => i.id || i.name),
  };
}

function rowToGymEquipment(row, rowNumber) {
  return {
    rowNumber,
    id: String(row[0] || '').trim(),
    name: String(row[1] || '').trim(),
    category: String(row[2] || 'other').trim().toLowerCase(),
    location: String(row[3] || 'home_gym').trim().toLowerCase(),
    quantity: parseQuantity(row[4]) || 1,
    weight_or_resistance: String(row[5] || '').trim(),
    increments: String(row[6] || '').trim(),
    attachments_or_notes: String(row[7] || '').trim(),
    status: String(row[8] || 'active').trim().toLowerCase(),
    added_at: String(row[9] || '').trim(),
    updated_at: String(row[10] || '').trim(),
  };
}

function gymEquipmentToRow(eq) {
  return [
    eq.id,
    eq.name,
    eq.category,
    eq.location || 'home_gym',
    Number.isFinite(Number(eq.quantity)) && Number(eq.quantity) > 0 ? Number(eq.quantity) : 1,
    eq.weight_or_resistance || '',
    eq.increments || '',
    eq.attachments_or_notes || '',
    eq.status || 'active',
    eq.added_at,
    eq.updated_at,
  ];
}

export async function getAllGymEquipment() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/gym_equipment!A2:K?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  const rows = data.values || [];
  return rows.map((row, idx) => rowToGymEquipment(row, idx + 2)).filter((e) => e.id || e.name);
}

export async function appendGymEquipment(equipmentList) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/gym_equipment!A:K:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: equipmentList.map(gymEquipmentToRow) }),
      }
    );
  });
}

export async function updateGymEquipmentRow(rowNumber, expectedId, eq) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    const check = await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values:batchGet?ranges=${encodeURIComponent(`gym_equipment!A${rowNumber}:A${rowNumber}`)}`
    );
    const actualId = String(check.valueRanges?.[0]?.values?.[0]?.[0] || '').trim();
    if (expectedId && actualId !== expectedId) {
      throw new Error(
        `Gym equipment row ${rowNumber} shifted or changed (expected ID "${expectedId}", found "${actualId}"). Please retry.`
      );
    }

    await sheetsFetch(`${SHEETS_API}/${encodedId}/values:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption: 'RAW',
        data: [
          {
            range: `gym_equipment!A${rowNumber}:K${rowNumber}`,
            values: [gymEquipmentToRow(eq)],
          },
        ],
      }),
    });
  });
}

async function updateRowById({ tab, lastCol, rowNumber, expectedId, rowValues, label }) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    const check = await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values:batchGet?ranges=${encodeURIComponent(`${tab}!A${rowNumber}:A${rowNumber}`)}`
    );
    const actualId = String(check.valueRanges?.[0]?.values?.[0]?.[0] || '').trim();
    if (expectedId && actualId !== expectedId) {
      throw new Error(
        `${label} row ${rowNumber} shifted or changed (expected ID "${expectedId}", found "${actualId}"). Please retry.`
      );
    }
    await sheetsFetch(`${SHEETS_API}/${encodedId}/values:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption: 'RAW',
        data: [
          {
            range: `${tab}!A${rowNumber}:${lastCol}${rowNumber}`,
            values: [rowValues],
          },
        ],
      }),
    });
  });
}

function parseOptionalInt(raw) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function parseBoolDefaultTrue(raw) {
  if (raw === true || raw === false) return raw;
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'false' || s === 'no' || s === '0') return false;
  return true;
}

// --- kitchen_tools ---
function rowToKitchenTool(row, rowNumber) {
  return {
    rowNumber,
    id: String(row[0] || '').trim(),
    name: String(row[1] || '').trim(),
    category: String(row[2] || 'other').trim().toLowerCase(),
    brand: String(row[3] || '').trim(),
    model: String(row[4] || '').trim(),
    size_or_capacity: String(row[5] || '').trim(),
    material: String(row[6] || '').trim(),
    quantity: parseQuantity(row[7]) || 1,
    location: String(row[8] || 'kitchen').trim().toLowerCase(),
    care_notes: String(row[9] || '').trim(),
    status: String(row[10] || 'active').trim().toLowerCase(),
    added_at: String(row[11] || '').trim(),
    updated_at: String(row[12] || '').trim(),
  };
}

function kitchenToolToRow(t) {
  return [
    t.id,
    t.name,
    t.category,
    t.brand || '',
    t.model || '',
    t.size_or_capacity || '',
    t.material || '',
    Number.isFinite(Number(t.quantity)) && Number(t.quantity) > 0 ? Number(t.quantity) : 1,
    t.location || 'kitchen',
    t.care_notes || '',
    t.status || 'active',
    t.added_at,
    t.updated_at,
  ];
}

export async function getAllKitchenTools() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/kitchen_tools!A2:M?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  return (data.values || [])
    .map((row, idx) => rowToKitchenTool(row, idx + 2))
    .filter((t) => t.id || t.name);
}

export async function appendKitchenTools(list) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/kitchen_tools!A:M:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: list.map(kitchenToolToRow) }),
      }
    );
  });
}

export async function updateKitchenToolRow(rowNumber, expectedId, tool) {
  return updateRowById({
    tab: 'kitchen_tools',
    lastCol: 'M',
    rowNumber,
    expectedId,
    rowValues: kitchenToolToRow(tool),
    label: 'Kitchen tool',
  });
}

// --- purchases ---
function rowToPurchase(row, rowNumber) {
  return {
    rowNumber,
    id: String(row[0] || '').trim(),
    item: String(row[1] || '').trim(),
    store: String(row[2] || '').trim(),
    order_number: String(row[3] || '').trim(),
    order_date: String(row[4] || '').trim(),
    total: parseOptionalCost(row[5]),
    currency: String(row[6] || '').trim().toUpperCase(),
    payment_last4: String(row[7] || '').trim(),
    status: String(row[8] || 'ordered').trim().toLowerCase(),
    carrier: String(row[9] || '').trim(),
    tracking_number: String(row[10] || '').trim(),
    delivered_date: String(row[11] || '').trim(),
    return_window_days: parseOptionalInt(row[12]),
    return_by: String(row[13] || '').trim(),
    warranty_months: parseOptionalInt(row[14]),
    warranty_until: String(row[15] || '').trim(),
    credits_note: String(row[16] || '').trim(),
    linked_id: String(row[17] || '').trim(),
    notes: String(row[18] || '').trim(),
    added_at: String(row[19] || '').trim(),
    updated_at: String(row[20] || '').trim(),
  };
}

function purchaseToRow(p) {
  return [
    p.id,
    p.item,
    p.store || '',
    p.order_number || '',
    p.order_date || '',
    p.total !== null && p.total !== undefined ? Number(p.total) : '',
    p.currency || '',
    p.payment_last4 || '',
    p.status || 'ordered',
    p.carrier || '',
    p.tracking_number || '',
    p.delivered_date || '',
    p.return_window_days !== null && p.return_window_days !== undefined ? Number(p.return_window_days) : '',
    p.return_by || '',
    p.warranty_months !== null && p.warranty_months !== undefined ? Number(p.warranty_months) : '',
    p.warranty_until || '',
    p.credits_note || '',
    p.linked_id || '',
    p.notes || '',
    p.added_at,
    p.updated_at,
  ];
}

export async function getAllPurchases() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/purchases!A2:U?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  return (data.values || [])
    .map((row, idx) => rowToPurchase(row, idx + 2))
    .filter((p) => p.id || p.item);
}

export async function appendPurchases(list) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/purchases!A:U:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: list.map(purchaseToRow) }),
      }
    );
  });
}

export async function updatePurchaseRow(rowNumber, expectedId, purchase) {
  return updateRowById({
    tab: 'purchases',
    lastCol: 'U',
    rowNumber,
    expectedId,
    rowValues: purchaseToRow(purchase),
    label: 'Purchase',
  });
}

// --- subscriptions ---
function rowToSubscription(row, rowNumber) {
  return {
    rowNumber,
    id: String(row[0] || '').trim(),
    service: String(row[1] || '').trim(),
    plan: String(row[2] || '').trim(),
    price: parseOptionalCost(row[3]) ?? 0,
    currency: String(row[4] || '').trim().toUpperCase(),
    billing_cycle: String(row[5] || 'monthly').trim().toLowerCase(),
    next_renewal: String(row[6] || '').trim(),
    auto_renew: parseBoolDefaultTrue(row[7]),
    payment_last4: String(row[8] || '').trim(),
    cancel_url: String(row[9] || '').trim(),
    status: String(row[10] || 'active').trim().toLowerCase(),
    decision: String(row[11] || 'keep').trim().toLowerCase(),
    notes: String(row[12] || '').trim(),
    added_at: String(row[13] || '').trim(),
    updated_at: String(row[14] || '').trim(),
  };
}

function subscriptionToRow(s) {
  return [
    s.id,
    s.service,
    s.plan || '',
    Number.isFinite(Number(s.price)) ? Number(s.price) : 0,
    s.currency || '',
    s.billing_cycle || 'monthly',
    s.next_renewal || '',
    s.auto_renew === false ? 'false' : 'true',
    s.payment_last4 || '',
    s.cancel_url || '',
    s.status || 'active',
    s.decision || 'keep',
    s.notes || '',
    s.added_at,
    s.updated_at,
  ];
}

export async function getAllSubscriptions() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/subscriptions!A2:O?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  return (data.values || [])
    .map((row, idx) => rowToSubscription(row, idx + 2))
    .filter((s) => s.id || s.service);
}

export async function appendSubscriptions(list) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/subscriptions!A:O:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: list.map(subscriptionToRow) }),
      }
    );
  });
}

export async function updateSubscriptionRow(rowNumber, expectedId, sub) {
  return updateRowById({
    tab: 'subscriptions',
    lastCol: 'O',
    rowNumber,
    expectedId,
    rowValues: subscriptionToRow(sub),
    label: 'Subscription',
  });
}

function rowToCareEntry(row, rowNumber) {
  return {
    rowNumber,
    id: row[0] || '',
    person: row[1] || '',
    logged_at: row[2] || '',
    type: row[3] || 'note',
    value: row[4] === undefined || row[4] === null ? '' : String(row[4]),
    unit: row[5] || '',
    medication: row[6] || '',
    dose: row[7] || '',
    notes: row[8] || '',
    episode: row[9] || '',
    status: row[10] || 'active',
    added_at: row[11] || '',
    updated_at: row[12] || '',
  };
}

function careEntryToRow(c) {
  return [
    c.id,
    c.person || '',
    c.logged_at || '',
    c.type || 'note',
    c.value ?? '',
    c.unit || '',
    c.medication || '',
    c.dose || '',
    c.notes || '',
    c.episode || '',
    c.status || 'active',
    c.added_at,
    c.updated_at,
  ];
}

export async function getAllCareEntries() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/care_log!A2:M?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  return (data.values || [])
    .map((row, idx) => rowToCareEntry(row, idx + 2))
    .filter((c) => c.id || c.person);
}

export async function appendCareEntries(list) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/care_log!A:M:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: list.map(careEntryToRow) }),
      }
    );
  });
}

export async function updateCareEntryRow(rowNumber, expectedId, entry) {
  return updateRowById({
    tab: 'care_log',
    lastCol: 'M',
    rowNumber,
    expectedId,
    rowValues: careEntryToRow(entry),
    label: 'Care entry',
  });
}

function rowToJournalEntry(row, rowNumber) {
  const rawMood = row[5];
  const mood =
    rawMood === '' || rawMood === undefined || rawMood === null ? null : Number(rawMood);
  return {
    rowNumber,
    id: row[0] || '',
    entry_date: row[1] || '',
    kind: row[2] || 'journal',
    title: row[3] || '',
    body: row[4] || '',
    mood: Number.isFinite(mood) ? mood : null,
    tags: row[6] || '',
    source: row[7] || '',
    progress: row[8] || '',
    status: row[9] || 'active',
    added_at: row[10] || '',
    updated_at: row[11] || '',
  };
}

function journalEntryToRow(j) {
  return [
    j.id,
    j.entry_date || '',
    j.kind || 'journal',
    j.title || '',
    j.body || '',
    j.mood === null || j.mood === undefined ? '' : j.mood,
    j.tags || '',
    j.source || '',
    j.progress || '',
    j.status || 'active',
    j.added_at,
    j.updated_at,
  ];
}

export async function getAllJournalEntries() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/journal!A2:L?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  return (data.values || [])
    .map((row, idx) => rowToJournalEntry(row, idx + 2))
    .filter((j) => j.id || j.title);
}

export async function appendJournalEntries(list) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/journal!A:L:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: list.map(journalEntryToRow) }),
      }
    );
  });
}

export async function updateJournalEntryRow(rowNumber, expectedId, entry) {
  return updateRowById({
    tab: 'journal',
    lastCol: 'L',
    rowNumber,
    expectedId,
    rowValues: journalEntryToRow(entry),
    label: 'Journal entry',
  });
}

export function computeBookPercent({ current_page, total_pages, percent }) {
  if (percent !== undefined && percent !== null && percent !== '') {
    const p = Number(percent);
    if (Number.isFinite(p)) {
      return Math.min(100, Math.max(0, Math.round(p * 10) / 10));
    }
  }
  if (
    current_page !== undefined &&
    current_page !== null &&
    current_page !== '' &&
    total_pages !== undefined &&
    total_pages !== null &&
    total_pages !== ''
  ) {
    const cp = Number(current_page);
    const tp = Number(total_pages);
    if (Number.isFinite(cp) && Number.isFinite(tp) && tp > 0) {
      return Math.min(100, Math.max(0, Math.round((cp / tp) * 1000) / 10));
    }
  }
  return null;
}

function parseOptionalNum(raw) {
  if (raw === '' || raw === undefined || raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function rowToBook(row, rowNumber) {
  return {
    rowNumber,
    id: row[0] || '',
    title: row[1] || '',
    author: row[2] || '',
    format: row[3] || 'other',
    location: row[4] || '',
    status: row[5] || 'unread',
    decision: row[6] || 'keep',
    current_page: parseOptionalNum(row[7]),
    total_pages: parseOptionalNum(row[8]),
    percent: parseOptionalNum(row[9]),
    current_chapter: row[10] || '',
    last_read_at: row[11] || '',
    last_summary: row[12] || '',
    rating: parseOptionalNum(row[13]),
    tags: row[14] || '',
    notes: row[15] || '',
    added_at: row[16] || '',
    updated_at: row[17] || '',
  };
}

function bookToRow(b) {
  return [
    b.id,
    b.title || '',
    b.author || '',
    b.format || 'other',
    b.location || '',
    b.status || 'unread',
    b.decision || 'keep',
    b.current_page === null || b.current_page === undefined ? '' : b.current_page,
    b.total_pages === null || b.total_pages === undefined ? '' : b.total_pages,
    b.percent === null || b.percent === undefined ? '' : b.percent,
    b.current_chapter || '',
    b.last_read_at || '',
    b.last_summary || '',
    b.rating === null || b.rating === undefined ? '' : b.rating,
    b.tags || '',
    b.notes || '',
    b.added_at,
    b.updated_at,
  ];
}

export async function getAllBooks() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/books!A2:R?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  return (data.values || [])
    .map((row, idx) => rowToBook(row, idx + 2))
    .filter((b) => b.id || b.title);
}

export async function appendBooks(list) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/books!A:R:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: list.map(bookToRow) }),
      }
    );
  });
}

export async function updateBookRow(rowNumber, expectedId, book) {
  return updateRowById({
    tab: 'books',
    lastCol: 'R',
    rowNumber,
    expectedId,
    rowValues: bookToRow(book),
    label: 'Book',
  });
}
