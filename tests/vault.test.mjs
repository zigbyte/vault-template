import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { computeDoseStatus, createVaultServer } from '../index.mjs';
import {
  addDaysToYyyyMmDd,
  addMonthsClamped,
  BOOKS_HEADERS,
  CARE_LOG_HEADERS,
  computeBookPercent,
  computePurchaseDerivedDates,
  ensureInitialized,
  getTorontoIsoNow,
  getTorontoToday,
  GYM_EQUIPMENT_HEADERS,
  ITEMS_HEADERS,
  JOURNAL_HEADERS,
  KITCHEN_TOOLS_HEADERS,
  PURCHASES_HEADERS,
  resetInitCacheForTest,
  SUBSCRIPTIONS_HEADERS,
} from '../sheets-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VAULT_ROOT = path.resolve(__dirname, '..');

test('return_by & warranty_until math including month-end clamping and leap years', () => {
  // Leap year Jan 31 + 1 month -> Feb 29
  assert.equal(addMonthsClamped('2024-01-31', 1), '2024-02-29');
  // Non-leap year Jan 31 + 1 month -> Feb 28
  assert.equal(addMonthsClamped('2025-01-31', 1), '2025-02-28');
  // Leap day + 12 months -> Feb 28
  assert.equal(addMonthsClamped('2024-02-29', 12), '2025-02-28');

  // Anchor uses delivered_date when present, else order_date
  const fromOrder = computePurchaseDerivedDates({
    order_date: '2024-01-31',
    delivered_date: '',
    return_window_days: 30,
    warranty_months: 1,
  });
  assert.equal(fromOrder.return_by, '2024-03-01');
  assert.equal(fromOrder.warranty_until, '2024-02-29');

  // Recomputed when delivered_date arrives later
  const fromDelivered = computePurchaseDerivedDates({
    order_date: '2024-01-31',
    delivered_date: '2024-02-10',
    return_window_days: 30,
    warranty_months: 12,
  });
  assert.equal(fromDelivered.return_by, '2024-03-11');
  assert.equal(fromDelivered.warranty_until, '2025-02-10');
});

test('Toronto date at 23:30 local (04:30 UTC next day) and DST edges', () => {
  // 2026-12-25 23:30 America/Toronto (EST UTC-5) == 2026-12-26T04:30:00Z
  const dec25Late = new Date('2026-12-26T04:30:00Z');
  assert.equal(getTorontoToday(dec25Late), '2026-12-25');

  // 2026-07-15 23:30 America/Toronto (EDT UTC-4) == 2026-07-16T03:30:00Z
  const jul15Late = new Date('2026-07-16T03:30:00Z');
  assert.equal(getTorontoToday(jul15Late), '2026-07-15');

  // DST spring-forward (2026-03-08) & fall-back (2026-11-01) at 23:30 local
  assert.equal(getTorontoToday(new Date('2026-03-09T03:30:00Z')), '2026-03-08');
  assert.equal(getTorontoToday(new Date('2026-11-02T04:30:00Z')), '2026-11-01');
});

test('renewal window across month and year boundaries (including leap year)', () => {
  assert.equal(addDaysToYyyyMmDd('2026-12-20', 30), '2027-01-19');
  assert.equal(addDaysToYyyyMmDd('2024-02-28', 2), '2024-03-01');
  assert.equal(addDaysToYyyyMmDd('2025-02-28', 2), '2025-03-02');
});

test('ensureInitialized is idempotent on a sheet with all 11 existing tabs', async () => {
  resetInitCacheForTest();
  const prevSheetId = process.env.GOOGLE_SPREADSHEET_ID;
  const prevSa = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  const prevClientId = process.env.GOOGLE_CLIENT_ID;
  const prevClientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const prevRefresh = process.env.GOOGLE_REFRESH_TOKEN;
  const origFetch = globalThis.fetch;

  process.env.GOOGLE_SPREADSHEET_ID = '1TestSheetId1234567890';
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
  process.env.GOOGLE_REFRESH_TOKEN = 'test-refresh-token';

  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    let body = null;
    if (init.body && u.startsWith('https://sheets.googleapis.com')) {
      body = JSON.parse(String(init.body));
    }
    calls.push({ url: u, method: init.method || 'GET', body });

    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'mock-token', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('?fields=sheets.properties.title')) {
      return new Response(
        JSON.stringify({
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
            { properties: { title: 'care_log' } },
            { properties: { title: 'journal' } },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('ranges=books!A2:A2')) {
      return new Response(JSON.stringify({ valueRanges: [{ values: [['bk-001']] }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('/values:batchGet')) {
      return new Response(
        JSON.stringify({
          valueRanges: [
            { values: [ITEMS_HEADERS] },
            { values: [['id', 'item_id']] },
            { values: [['id', 'name']] },
            { values: [['id', 'date']] },
            { values: [['id', 'period']] },
            { values: [GYM_EQUIPMENT_HEADERS] },
            { values: [KITCHEN_TOOLS_HEADERS] },
            { values: [PURCHASES_HEADERS] },
            { values: [SUBSCRIPTIONS_HEADERS] },
            { values: [CARE_LOG_HEADERS] },
            { values: [JOURNAL_HEADERS] },
            { values: [] }, // books missing
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const id1 = await ensureInitialized();
    assert.equal(id1, '1TestSheetId1234567890');

    const batchUpdateCall = calls.find((c) => c.url.includes(':batchUpdate'));
    assert.ok(batchUpdateCall);
    assert.deepEqual(
      batchUpdateCall.body.requests.map((r) => r.addSheet.properties.title),
      ['books']
    );

    const valuesBatchUpdate = calls.find((c) => c.url.includes('/values:batchUpdate'));
    assert.ok(valuesBatchUpdate);
    assert.deepEqual(
      valuesBatchUpdate.body.data.map((d) => d.range),
      ['books!A1:R1']
    );
    assert.deepEqual(valuesBatchUpdate.body.data[0].values[0], BOOKS_HEADERS);

    // Second call is idempotent (cached, no extra Sheets calls)
    const countAfterFirst = calls.length;
    const id2 = await ensureInitialized();
    assert.equal(id2, id1);
    assert.equal(calls.length, countAfterFirst);
  } finally {
    globalThis.fetch = origFetch;
    resetInitCacheForTest();
    if (prevSheetId === undefined) delete process.env.GOOGLE_SPREADSHEET_ID;
    else process.env.GOOGLE_SPREADSHEET_ID = prevSheetId;
    if (prevSa !== undefined) process.env.GOOGLE_SERVICE_ACCOUNT_JSON = prevSa;
    if (prevClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevClientId;
    if (prevClientSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevClientSecret;
    if (prevRefresh === undefined) delete process.env.GOOGLE_REFRESH_TOKEN;
    else process.env.GOOGLE_REFRESH_TOKEN = prevRefresh;
  }
});

test('stdio MCP server exports non-empty inputSchema.properties for all 35 parameterized tools', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(VAULT_ROOT, 'index.mjs')],
    cwd: VAULT_ROOT,
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(transport);

  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 36);

    const emptySchemaTools = tools.filter(
      (t) => !t.inputSchema?.properties || Object.keys(t.inputSchema.properties).length === 0
    );
    assert.deepEqual(
      emptySchemaTools.map((t) => t.name),
      ['get_inventory_summary'],
      'Only get_inventory_summary should have empty properties; all other 35 tools must expose parameters'
    );

    const checkedTools = [
      'consume_or_update_item',
      'log_recipe',
      'update_gym_equipment',
      'update_kitchen_tool',
      'update_purchase',
      'update_subscription',
      'add_care_entries',
      'update_care_entry',
      'list_care_entries',
      'get_dose_status',
      'add_journal_entries',
      'update_journal_entry',
      'list_journal_entries',
      'add_books',
      'update_book',
      'list_books',
    ];
    for (const name of checkedTools) {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool, `Missing tool ${name}`);
      const keys = Object.keys(tool.inputSchema?.properties || {});
      assert.ok(keys.length > 0, `Expected non-empty properties for ${name}`);
    }
  } finally {
    await client.close();
  }
});

test('update_purchase works by id and order_number, rejects missing identifier, and currency defaults to UNKNOWN in report', async () => {
  resetInitCacheForTest();
  const prevSheetId = process.env.GOOGLE_SPREADSHEET_ID;
  const prevSa = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  const prevClientId = process.env.GOOGLE_CLIENT_ID;
  const prevClientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const prevRefresh = process.env.GOOGLE_REFRESH_TOKEN;
  const origFetch = globalThis.fetch;

  process.env.GOOGLE_SPREADSHEET_ID = '1TestSheetId1234567890';
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
  process.env.GOOGLE_REFRESH_TOKEN = 'test-refresh-token';

  const purchaseRow2 = [
    'pur-001',
    'Cast Iron Tagine',
    'KitchenStuff',
    'ORD-9988',
    '2026-12-20',
    129.99,
    '',
    '1234',
    'ordered',
    'UPS',
    '1Z999',
    '',
    30,
    '2027-01-19',
    12,
    '2027-12-20',
    '',
    '',
    '',
    '2026-12-20T12:00:00Z',
    '2026-12-20T12:00:00Z',
  ];

  const subRows = [
    ['sub-1', 'Cloud Backup', 'Basic', 10, '', 'monthly', '2026-12-30', 'true', '1234', '', 'active', 'keep', '', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'],
    ['sub-2', 'Gym Pass', 'Monthly', 50, 'CAD', 'monthly', '2026-12-30', 'true', '1234', '', 'active', 'keep', '', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'],
  ];

  const writtenUpdates = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'mock-token', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('?fields=sheets.properties.title')) {
      return new Response(
        JSON.stringify({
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
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('/values:batchGet') && decodeURIComponent(u).includes('purchases!A2:A2')) {
      return new Response(
        JSON.stringify({ valueRanges: [{ values: [['pur-001']] }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('ranges=books!A2:A2')) {
      return new Response(JSON.stringify({ valueRanges: [{ values: [['bk-001']] }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('/values:batchGet')) {
      return new Response(
        JSON.stringify({
          valueRanges: [
            { values: [ITEMS_HEADERS] },
            { values: [['id']] },
            { values: [['id']] },
            { values: [['id']] },
            { values: [['id']] },
            { values: [GYM_EQUIPMENT_HEADERS] },
            { values: [KITCHEN_TOOLS_HEADERS] },
            { values: [PURCHASES_HEADERS] },
            { values: [SUBSCRIPTIONS_HEADERS] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('/values/purchases!A2:U')) {
      return new Response(JSON.stringify({ values: [purchaseRow2] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('/values/subscriptions!A2:O')) {
      return new Response(JSON.stringify({ values: subRows }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('/values:batchUpdate')) {
      const body = JSON.parse(String(init.body));
      writtenUpdates.push(body);
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const server = createVaultServer();
  const client = new Client({ name: 'inmem-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. Missing identifier returns clean error
    const missingRes = await client.callTool({
      name: 'update_purchase',
      arguments: { status: 'delivered' },
    });
    assert.equal(missingRes.isError, true);
    assert.match(missingRes.content[0].text, /Provide id, order_number, or item_query/);

    // 2. Update by id (setting delivered_date + linked_id)
    const byIdRes = await client.callTool({
      name: 'update_purchase',
      arguments: {
        id: 'pur-001',
        status: 'delivered',
        delivered_date: '2026-12-24',
        linked_id: 'kit-42',
      },
    });
    assert.equal(byIdRes.isError, undefined, byIdRes.content[0].text);
    const byIdJson = JSON.parse(byIdRes.content[0].text);
    assert.equal(byIdJson.updated, true);
    assert.equal(byIdJson.purchase.linked_id, 'kit-42');
    assert.equal(byIdJson.purchase.return_by, '2027-01-23');
    assert.equal(byIdJson.purchase.warranty_until, '2027-12-24');
    assert.equal(byIdJson.purchase.currency, '');

    // 3. Update by order_number (setting linked_id)
    const byOrderRes = await client.callTool({
      name: 'update_purchase',
      arguments: {
        order_number: 'ORD-9988',
        linked_id: 'kit-99',
      },
    });
    assert.equal(byOrderRes.isError, undefined);
    const byOrderJson = JSON.parse(byOrderRes.content[0].text);
    assert.equal(byOrderJson.updated, true);
    assert.equal(byOrderJson.purchase.linked_id, 'kit-99');

    // 4. get_subscription_report buckets empty currency under UNKNOWN, not CAD
    const subReportRes = await client.callTool({
      name: 'get_subscription_report',
      arguments: { days_ahead: 30 },
    });
    const subReportJson = JSON.parse(subReportRes.content[0].text);
    assert.equal(subReportJson.totals_by_currency.CAD.monthly_equivalent, 50);
    assert.equal(subReportJson.totals_by_currency.UNKNOWN.monthly_equivalent, 10);
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = origFetch;
    resetInitCacheForTest();
    if (prevSheetId === undefined) delete process.env.GOOGLE_SPREADSHEET_ID;
    else process.env.GOOGLE_SPREADSHEET_ID = prevSheetId;
    if (prevSa !== undefined) process.env.GOOGLE_SERVICE_ACCOUNT_JSON = prevSa;
    if (prevClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevClientId;
    if (prevClientSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevClientSecret;
    if (prevRefresh === undefined) delete process.env.GOOGLE_REFRESH_TOKEN;
    else process.env.GOOGLE_REFRESH_TOKEN = prevRefresh;
  }
});

test('rolling 24h dose window across midnight and DST + next_allowed_at math', () => {
  // 1. Across midnight EST: dose at 22:00 Dec 24, check at 02:30 Dec 25 (4.5h later)
  const midnightEntries = [
    {
      id: 'c1',
      person: 'Leo',
      logged_at: '2026-12-24T22:00:00-05:00',
      type: 'medication',
      medication: 'Acetaminophen',
      status: 'active',
    },
    {
      // Archived entry must be ignored
      id: 'c2',
      person: 'Leo',
      logged_at: '2026-12-25T01:00:00-05:00',
      type: 'medication',
      medication: 'Acetaminophen',
      status: 'archived',
    },
  ];
  const resMidnight = computeDoseStatus(midnightEntries, {
    person: 'leo',
    medication: 'acetaminophen',
    max_per_24h: 4,
    min_hours_between: 6,
    now: new Date('2026-12-25T02:30:00-05:00'),
  });
  assert.equal(resMidnight.doses_taken, 1);
  assert.equal(resMidnight.last_dose_at, '2026-12-24T22:00:00-05:00');
  assert.equal(resMidnight.next_allowed_at, '2026-12-25T04:00:00-05:00');
  assert.equal(resMidnight.can_take_now, false);

  // 2. Across DST spring-forward (2026-03-08 02:00 EST -> 03:00 EDT):
  // Dose at 00:30 EST, min_hours_between = 4 -> 05:30 EDT (4 real hours later)
  const dstEntries = [
    {
      id: 'c3',
      person: 'Leo',
      logged_at: '2026-03-08T00:30:00-05:00',
      type: 'medication',
      medication: 'Ibuprofen',
      status: 'active',
    },
  ];
  const resDstSpring = computeDoseStatus(dstEntries, {
    person: 'Leo',
    medication: 'Ibuprofen',
    max_per_24h: 4,
    min_hours_between: 4,
    now: new Date('2026-03-08T04:30:00-04:00'),
  });
  assert.equal(resDstSpring.doses_taken, 1);
  assert.equal(resDstSpring.next_allowed_at, '2026-03-08T05:30:00-04:00');
  assert.equal(resDstSpring.can_take_now, false);

  // 3. Max doses per 24h cap reached: 4 doses spaced 4h apart, min_hours_between = 4,
  // 5th dose is blocked until oldest dose in window ages out at +24h.
  const capEntries = [
    {
      id: 'd1',
      person: 'Leo',
      logged_at: '2026-12-24T08:00:00-05:00',
      type: 'medication',
      medication: 'Ibuprofen',
      status: 'active',
    },
    {
      id: 'd2',
      person: 'Leo',
      logged_at: '2026-12-24T12:00:00-05:00',
      type: 'medication',
      medication: 'Ibuprofen',
      status: 'active',
    },
    {
      id: 'd3',
      person: 'Leo',
      logged_at: '2026-12-24T16:00:00-05:00',
      type: 'medication',
      medication: 'Ibuprofen',
      status: 'active',
    },
    {
      id: 'd4',
      person: 'Leo',
      logged_at: '2026-12-24T20:00:00-05:00',
      type: 'medication',
      medication: 'Ibuprofen',
      status: 'active',
    },
  ];
  const resCap = computeDoseStatus(capEntries, {
    person: 'Leo',
    medication: 'Ibuprofen',
    max_per_24h: 4,
    min_hours_between: 4,
    now: new Date('2026-12-25T01:00:00-05:00'),
  });
  assert.equal(resCap.doses_taken, 4);
  assert.equal(resCap.can_take_now, false);
  assert.equal(resCap.next_allowed_at, '2026-12-25T08:00:00-05:00');
});

test('journal entry_date defaults to Toronto today at 23:30 local and keyword search works', async () => {
  // Verify Toronto ISO & date helpers at 23:30 local (04:30 UTC next day in EST)
  assert.equal(getTorontoIsoNow(new Date('2026-12-26T04:30:00Z')), '2026-12-25T23:30:00-05:00');
  assert.equal(getTorontoToday(new Date('2026-12-26T04:30:00Z')), '2026-12-25');

  resetInitCacheForTest();
  const prevSheetId = process.env.GOOGLE_SPREADSHEET_ID;
  const prevSa = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  const prevClientId = process.env.GOOGLE_CLIENT_ID;
  const prevClientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const prevRefresh = process.env.GOOGLE_REFRESH_TOKEN;
  const origFetch = globalThis.fetch;

  process.env.GOOGLE_SPREADSHEET_ID = '1TestSheetId1234567890';
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
  process.env.GOOGLE_REFRESH_TOKEN = 'test-refresh-token';

  const journalRows = [
    [
      'jrn-001',
      '2026-12-24',
      'reading',
      'Designing Data-Intensive Applications',
      'Notes on replication lag and read-your-writes consistency.',
      4,
      'systems, distributed',
      'ZigReader',
      'ch 5',
      'active',
      '2026-12-24T15:00:00Z',
      '2026-12-24T15:00:00Z',
    ],
    [
      'jrn-002',
      '2026-12-25',
      'idea',
      'Weekend sourdough hydration test',
      'Try 78% hydration with autolyse.',
      5,
      'baking, bread',
      '',
      '',
      'active',
      '2026-12-25T15:00:00Z',
      '2026-12-25T15:00:00Z',
    ],
  ];
  let appendedJournal = null;

  globalThis.fetch = async (url, init = {}) => {
    const u = decodeURIComponent(String(url));
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'mock-token', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('?fields=sheets.properties.title')) {
      return new Response(
        JSON.stringify({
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
            { properties: { title: 'care_log' } },
            { properties: { title: 'journal' } },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('ranges=books!A2:A2')) {
      return new Response(JSON.stringify({ valueRanges: [{ values: [['bk-001']] }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('/values:batchGet')) {
      return new Response(
        JSON.stringify({
          valueRanges: [
            { values: [ITEMS_HEADERS] },
            { values: [['id']] },
            { values: [['id']] },
            { values: [['id']] },
            { values: [['id']] },
            { values: [GYM_EQUIPMENT_HEADERS] },
            { values: [KITCHEN_TOOLS_HEADERS] },
            { values: [PURCHASES_HEADERS] },
            { values: [SUBSCRIPTIONS_HEADERS] },
            { values: [CARE_LOG_HEADERS] },
            { values: [JOURNAL_HEADERS] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('/values/journal!A2:L')) {
      return new Response(JSON.stringify({ values: journalRows }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('/values/journal!A:L:append')) {
      appendedJournal = JSON.parse(String(init.body));
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const server = createVaultServer();
  const client = new Client({ name: 'journal-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // Keyword search matches body
    const bodySearch = await client.callTool({
      name: 'list_journal_entries',
      arguments: { query: 'replication' },
    });
    const bodyJson = JSON.parse(bodySearch.content[0].text);
    assert.equal(bodyJson.total_matching, 1);
    assert.equal(bodyJson.journal_entries[0].id, 'jrn-001');

    // Keyword search matches tags
    const tagSearch = await client.callTool({
      name: 'list_journal_entries',
      arguments: { query: 'baking' },
    });
    const tagJson = JSON.parse(tagSearch.content[0].text);
    assert.equal(tagJson.total_matching, 1);
    assert.equal(tagJson.journal_entries[0].id, 'jrn-002');

    // add_journal_entries defaults entry_date to Toronto today
    const addRes = await client.callTool({
      name: 'add_journal_entries',
      arguments: {
        items: [{ kind: 'learning', title: 'Test Note', source: 'ElevenReader', progress: '62%' }],
      },
    });
    assert.equal(addRes.isError, undefined);
    const addJson = JSON.parse(addRes.content[0].text);
    assert.equal(addJson.journal_entries[0].entry_date, getTorontoToday());
    assert.ok(appendedJournal);

    // update_journal_entry with no patch fields returns clean error
    const emptyPatchRes = await client.callTool({
      name: 'update_journal_entry',
      arguments: { id: 'jrn-001' },
    });
    assert.equal(emptyPatchRes.isError, true);
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = origFetch;
    resetInitCacheForTest();
    if (prevSheetId === undefined) delete process.env.GOOGLE_SPREADSHEET_ID;
    else process.env.GOOGLE_SPREADSHEET_ID = prevSheetId;
    if (prevSa !== undefined) process.env.GOOGLE_SERVICE_ACCOUNT_JSON = prevSa;
    if (prevClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevClientId;
    if (prevClientSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevClientSecret;
    if (prevRefresh === undefined) delete process.env.GOOGLE_REFRESH_TOKEN;
    else process.env.GOOGLE_REFRESH_TOKEN = prevRefresh;
  }
});

test('books percent auto-calc, explicit override, last_read_at Toronto auto-stamp, and filters', async () => {
  assert.equal(computeBookPercent({ current_page: 125, total_pages: 300 }), 41.7);
  assert.equal(computeBookPercent({ current_page: 125, total_pages: 300, percent: 55.4 }), 55.4);
  assert.equal(computeBookPercent({ current_page: 50, total_pages: 0 }), null);

  resetInitCacheForTest();
  const prevSheetId = process.env.GOOGLE_SPREADSHEET_ID;
  const prevSa = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  const prevClientId = process.env.GOOGLE_CLIENT_ID;
  const prevClientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const prevRefresh = process.env.GOOGLE_REFRESH_TOKEN;
  const origFetch = globalThis.fetch;

  process.env.GOOGLE_SPREADSHEET_ID = '1TestSheetId1234567890';
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
  process.env.GOOGLE_REFRESH_TOKEN = 'test-refresh-token';

  const bookRows = [
    [
      'bk-001',
      'Designing Data-Intensive Applications',
      'Martin Kleppmann',
      'epub',
      'ZigReader',
      'reading',
      'keep',
      150,
      600,
      25,
      'Ch 4',
      '2026-12-20',
      'Covered replication.',
      5,
      'systems, distributed',
      'Highlight ch 5',
      '2026-12-01T12:00:00Z',
      '2026-12-20T12:00:00Z',
    ],
    [
      'bk-002',
      'The Art of Fermentation',
      'Sandor Katz',
      'hardcover',
      'bedroom shelf',
      'paused',
      'donate',
      40,
      500,
      8,
      'Ch 2',
      '2026-11-10',
      'Wild yeast starters.',
      4,
      'cooking, fermentation',
      'Heavy hardcover',
      '2026-11-01T12:00:00Z',
      '2026-11-10T12:00:00Z',
    ],
  ];

  globalThis.fetch = async (url, init = {}) => {
    const u = decodeURIComponent(String(url));
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'mock-token', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('?fields=sheets.properties.title')) {
      return new Response(
        JSON.stringify({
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
            { properties: { title: 'care_log' } },
            { properties: { title: 'journal' } },
            { properties: { title: 'books' } },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('ranges=books!A2:A2')) {
      return new Response(JSON.stringify({ valueRanges: [{ values: [['bk-001']] }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('/values:batchGet')) {
      return new Response(
        JSON.stringify({
          valueRanges: [
            { values: [ITEMS_HEADERS] },
            { values: [['id']] },
            { values: [['id']] },
            { values: [['id']] },
            { values: [['id']] },
            { values: [GYM_EQUIPMENT_HEADERS] },
            { values: [KITCHEN_TOOLS_HEADERS] },
            { values: [PURCHASES_HEADERS] },
            { values: [SUBSCRIPTIONS_HEADERS] },
            { values: [CARE_LOG_HEADERS] },
            { values: [JOURNAL_HEADERS] },
            { values: [BOOKS_HEADERS] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('/values/books!A2:R')) {
      return new Response(JSON.stringify({ values: bookRows }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const server = createVaultServer();
  const client = new Client({ name: 'books-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. add_books auto-calculates percent & respects explicit override
    const addRes = await client.callTool({
      name: 'add_books',
      arguments: {
        items: [
          {
            title: 'Page Calc Book',
            format: 'paperback',
            current_page: 50,
            total_pages: 200,
          },
          {
            title: 'Kindle Override Book',
            format: 'kindle',
            location: 'Kindle',
            current_page: 50,
            total_pages: 200,
            percent: 62.5,
          },
        ],
      },
    });
    assert.equal(addRes.isError, undefined, addRes.content[0].text);
    const addJson = JSON.parse(addRes.content[0].text);
    assert.equal(addJson.books[0].percent, 25);
    assert.equal(addJson.books[0].last_read_at, getTorontoToday());
    assert.equal(addJson.books[1].percent, 62.5);

    // 2. update_book by title_query recomputes percent and auto-stamps last_read_at
    const updRes = await client.callTool({
      name: 'update_book',
      arguments: {
        title_query: 'Designing Data-Intensive',
        current_page: 300,
        current_chapter: 'Ch 7',
        last_summary: 'Finished transactions chapter.',
      },
    });
    assert.equal(updRes.isError, undefined, updRes.content[0].text);
    const updJson = JSON.parse(updRes.content[0].text);
    assert.equal(updJson.book.percent, 50);
    assert.equal(updJson.book.current_chapter, 'Ch 7');
    assert.equal(updJson.book.last_read_at, getTorontoToday());

    // 3. update_book missing identifier returns clean error
    const missingIdRes = await client.callTool({
      name: 'update_book',
      arguments: { decision: 'donate' },
    });
    assert.equal(missingIdRes.isError, true);

    // 4. list_books filters by decision, format, location, and query (last_summary)
    const byDecision = await client.callTool({
      name: 'list_books',
      arguments: { decision: 'donate', format: 'hardcover', location: 'bedroom' },
    });
    const decJson = JSON.parse(byDecision.content[0].text);
    assert.equal(decJson.total_matching, 1);
    assert.equal(decJson.books[0].id, 'bk-002');

    const bySummaryQuery = await client.callTool({
      name: 'list_books',
      arguments: { query: 'Wild yeast' },
    });
    const sumJson = JSON.parse(bySummaryQuery.content[0].text);
    assert.equal(sumJson.total_matching, 1);
    assert.equal(sumJson.books[0].id, 'bk-002');
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = origFetch;
    resetInitCacheForTest();
    if (prevSheetId === undefined) delete process.env.GOOGLE_SPREADSHEET_ID;
    else process.env.GOOGLE_SPREADSHEET_ID = prevSheetId;
    if (prevSa !== undefined) process.env.GOOGLE_SERVICE_ACCOUNT_JSON = prevSa;
    if (prevClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevClientId;
    if (prevClientSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevClientSecret;
    if (prevRefresh === undefined) delete process.env.GOOGLE_REFRESH_TOKEN;
    else process.env.GOOGLE_REFRESH_TOKEN = prevRefresh;
  }
});
