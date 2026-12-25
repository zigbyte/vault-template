import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addDaysToYyyyMmDd,
  addMonthsClamped,
  computePurchaseDerivedDates,
  ensureInitialized,
  getTorontoToday,
  GYM_EQUIPMENT_HEADERS,
  ITEMS_HEADERS,
  KITCHEN_TOOLS_HEADERS,
  PURCHASES_HEADERS,
  resetInitCacheForTest,
  SUBSCRIPTIONS_HEADERS,
} from '../sheets-client.mjs';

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

test('ensureInitialized is idempotent on a sheet with the 6 existing tabs', async () => {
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
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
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
            { values: [] }, // kitchen_tools missing
            { values: [] }, // purchases missing
            { values: [] }, // subscriptions missing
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
      ['kitchen_tools', 'purchases', 'subscriptions']
    );

    const valuesBatchUpdate = calls.find((c) => c.url.includes('/values:batchUpdate'));
    assert.ok(valuesBatchUpdate);
    assert.deepEqual(
      valuesBatchUpdate.body.data.map((d) => d.range),
      ['kitchen_tools!A1:M1', 'purchases!A1:U1', 'subscriptions!A1:O1']
    );
    assert.deepEqual(valuesBatchUpdate.body.data[0].values[0], KITCHEN_TOOLS_HEADERS);
    assert.deepEqual(valuesBatchUpdate.body.data[1].values[0], PURCHASES_HEADERS);
    assert.deepEqual(valuesBatchUpdate.body.data[2].values[0], SUBSCRIPTIONS_HEADERS);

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
