import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { getCredentials } from './auth-handler.mjs';
import { getPublicOrigin, handleOAuthRoutes, verifyMcpBearerToken } from './mcp-oauth.mjs';
import {
  addDaysToYyyyMmDd,
  appendBooks,
  appendCareEntries,
  appendGymEquipment,
  appendItems,
  appendJournalEntries,
  appendKitchenTools,
  appendPurchases,
  appendReceipt,
  appendRecipe,
  appendSubscriptions,
  batchUpdateItems,
  computeBookPercent,
  computePurchaseDerivedDates,
  getAllBooks,
  getAllCareEntries,
  getAllGymEquipment,
  getAllItems,
  getAllJournalEntries,
  getAllKitchenTools,
  getAllPurchases,
  getAllRecipes,
  getAllSubscriptions,
  getBudgetDataset,
  getInventoryLogs,
  getItemsAndRecipes,
  getTorontoIsoNow,
  getTorontoToday,
  updateBookRow,
  updateCareEntryRow,
  updateGymEquipmentRow,
  updateItemRow,
  updateJournalEntryRow,
  updateKitchenToolRow,
  updatePurchaseRow,
  updateRecipeRow,
  updateSubscriptionRow,
  upsertBudget,
} from './sheets-client.mjs';

const CATEGORY_ENUM = z.enum([
  'protein',
  'produce',
  'dairy',
  'grain',
  'frozen_meal',
  'snack',
  'condiment',
  'other',
]);

const LOCATION_ENUM = z.enum(['fridge', 'freezer', 'pantry']);
const STATUS_ENUM = z.enum(['active', 'consumed', 'discarded']);
const RECEIPT_CATEGORY_ENUM = z.enum(['groceries', 'dining', 'supplements', 'other']);
const BUDGET_PERIOD_ENUM = z.enum(['weekly', 'monthly']);
const BUDGET_CATEGORY_ENUM = z.enum(['all', 'groceries', 'dining', 'supplements', 'other']);
const GYM_CATEGORY_ENUM = z.enum([
  'free_weights',
  'barbell_plates',
  'rack_bench',
  'cable_machine',
  'cardio',
  'bands_mobility',
  'bodyweight',
  'accessories',
  'other',
]);
const GYM_STATUS_ENUM = z.enum(['active', 'maintenance', 'retired']);
const KITCHEN_CATEGORY_ENUM = z.enum([
  'cookware',
  'pressure_cooker',
  'small_appliance',
  'bakeware',
  'knives_utensils',
  'thermometer_scale',
  'storage',
  'other',
]);
const KITCHEN_STATUS_ENUM = z.enum(['active', 'maintenance', 'retired']);
const PURCHASE_STATUS_ENUM = z.enum(['ordered', 'shipped', 'delivered', 'returned', 'cancelled']);
const SUB_BILLING_ENUM = z.enum(['monthly', 'yearly', 'other']);
const SUB_STATUS_ENUM = z.enum(['active', 'trial', 'paused', 'cancelled']);
const SUB_DECISION_ENUM = z.enum(['keep', 'review', 'cancel']);
const CARE_TYPE_ENUM = z.enum(['temperature', 'medication', 'symptom', 'fluids', 'note', 'call']);
const CARE_STATUS_ENUM = z.enum(['active', 'archived']);
const JOURNAL_KIND_ENUM = z.enum(['journal', 'reading', 'learning', 'idea']);
const JOURNAL_STATUS_ENUM = z.enum(['active', 'archived']);
const BOOK_FORMAT_ENUM = z.enum([
  'hardcover',
  'paperback',
  'epub',
  'kindle',
  'audiobook',
  'pdf',
  'other',
]);
const BOOK_STATUS_ENUM = z.enum(['unread', 'reading', 'paused', 'finished', 'dnf']);
const BOOK_DECISION_ENUM = z.enum(['keep', 'review', 'donate', 'sell', 'discard', 'gifted']);
const LAST4_SCHEMA = z
  .string()
  .trim()
  .regex(/^\d{4}$/, 'Must be exactly 4 digits (card last4 only, never full card numbers)')
  .optional();

const DATE_YYYY_MM_DD = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format')
  .refine((val) => {
    const [y, m, d] = val.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }, 'Invalid calendar date');

function textResult(obj, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
  };
}

function parseExpiryEndOfDayMs(dateStr) {
  if (!dateStr) return NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
  }
  return new Date(dateStr).getTime();
}

function formatNutritionNotes(input) {
  const parts = [];
  if (input.calories !== undefined) parts.push(`${input.calories} kcal`);
  if (input.protein_g !== undefined) parts.push(`${input.protein_g}g protein`);
  if (input.carbs_g !== undefined) parts.push(`${input.carbs_g}g carbs`);
  if (input.fat_g !== undefined) parts.push(`${input.fat_g}g fat`);
  const macroStr = parts.join(', ');
  if (macroStr && input.nutrition_notes) return `${macroStr} | ${input.nutrition_notes.trim()}`;
  return macroStr || (input.nutrition_notes ? input.nutrition_notes.trim() : '');
}

const RECIPE_INPUT_SHAPE = {
  rating: z.number().int().min(1).max(5).optional().describe('User rating 1 (hated) to 5 (loved)'),
  would_make_again: z.boolean().optional().describe('Whether the user wants to make this again'),
  tags: z
    .union([z.string().max(300), z.array(z.string().trim().min(1).max(60)).max(20)])
    .optional()
    .describe('Comma-separated tags or array (e.g. ["high-protein", "quick"])'),
  key_ingredients: z
    .union([z.string().max(500), z.array(z.string().trim().min(1).max(100)).max(40)])
    .optional()
    .describe('Comma-separated key ingredients or array'),
  calories: z.number().finite().nonnegative().max(50_000).optional(),
  protein_g: z.number().finite().nonnegative().max(5_000).optional(),
  carbs_g: z.number().finite().nonnegative().max(5_000).optional(),
  fat_g: z.number().finite().nonnegative().max(5_000).optional(),
  nutrition_notes: z.string().max(500).optional(),
  opinion_notes: z.string().max(1000).optional().describe('User opinion, tweaks, or feedback'),
};

function normalizeRecipeName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function normalizeCommaList(val) {
  if (val === undefined) return undefined;
  if (Array.isArray(val)) {
    return val
      .map((s) => String(s).trim())
      .filter(Boolean)
      .join(', ');
  }
  return String(val).trim();
}

function hasNutritionInput(input) {
  return (
    input.calories !== undefined ||
    input.protein_g !== undefined ||
    input.carbs_g !== undefined ||
    input.fat_g !== undefined ||
    input.nutrition_notes !== undefined
  );
}

async function upsertRecipe(input, { defaultIncrementTimesMade = false, now = new Date().toISOString() } = {}) {
  const all = await getAllRecipes();
  let existing = null;

  if (input.id) {
    existing = all.find((r) => r.id === input.id);
    if (!existing) {
      return { error: `No recipe found with id "${input.id}".` };
    }
  } else {
    const norm = normalizeRecipeName(input.name);
    existing = all.find((r) => normalizeRecipeName(r.name) === norm) || null;
  }

  const tags = normalizeCommaList(input.tags);
  const keyIngredients = normalizeCommaList(input.key_ingredients);
  const nutritionProvided = hasNutritionInput(input);
  const formattedNutrition = nutritionProvided ? formatNutritionNotes(input) : undefined;

  if (existing) {
    const inc = input.increment_times_made ?? defaultIncrementTimesMade;
    const updated = {
      ...existing,
      name: input.name ? input.name.trim() : existing.name,
      rating: input.rating !== undefined ? input.rating : existing.rating,
      would_make_again:
        input.would_make_again !== undefined ? input.would_make_again : existing.would_make_again,
      tags: tags !== undefined ? tags : existing.tags,
      key_ingredients: keyIngredients !== undefined ? keyIngredients : existing.key_ingredients,
      nutrition_notes:
        formattedNutrition !== undefined ? formattedNutrition : existing.nutrition_notes,
      opinion_notes:
        input.opinion_notes !== undefined ? input.opinion_notes.trim() : existing.opinion_notes,
      times_made: existing.times_made + (inc ? 1 : 0),
      last_made_at: inc ? now : existing.last_made_at || now,
      updated_at: now,
    };
    await updateRecipeRow(existing.rowNumber, existing.id, updated);
    return { action: 'updated', recipe: updated };
  }

  const created = {
    id: crypto.randomUUID().slice(0, 12),
    name: input.name.trim(),
    rating: input.rating ?? null,
    would_make_again: input.would_make_again ?? null,
    tags: tags ?? '',
    key_ingredients: keyIngredients ?? '',
    nutrition_notes: formattedNutrition ?? '',
    opinion_notes: input.opinion_notes ? input.opinion_notes.trim() : '',
    times_made: 1,
    last_made_at: now,
    created_at: now,
    updated_at: now,
  };
  await appendRecipe(created);
  return { action: 'created', recipe: created };
}

function resolveTargetItem(all, { id, name_query, includeInactive = false }) {
  if (id) {
    const match = all.find((item) => item.id === id && (includeInactive || item.status === 'active'));
    return match ? { target: match } : { error: `No active item found with id "${id}".` };
  }
  const q = name_query.trim().toLowerCase();
  const matches = all.filter(
    (item) =>
      (includeInactive || item.status === 'active') && item.name.toLowerCase().includes(q)
  );
  if (matches.length === 0) {
    return { error: `No active item found matching "${name_query}".` };
  }
  if (matches.length > 1) {
    const exact = matches.filter((m) => m.name.toLowerCase() === q);
    if (exact.length === 1) return { target: exact[0] };
    return {
      error: `Multiple active items match "${name_query}". Specify the exact id.`,
      matches: matches.slice(0, 10).map((m) => ({
        id: m.id,
        name: m.name,
        storage_location: m.storage_location,
        quantity: m.quantity,
        unit: m.unit,
      })),
    };
  }
  return { target: matches[0] };
}

export function computeDoseStatus(
  entries,
  { person, medication, max_per_24h, min_hours_between, now = new Date() }
) {
  const nowMs = now.getTime();
  const windowStartMs = nowMs - 24 * 3600 * 1000;
  const pNorm = person.trim().toLowerCase();
  const mNorm = medication.trim().toLowerCase();

  const matching = entries
    .map((e) => ({ entry: e, ms: Date.parse(e.logged_at) }))
    .filter(
      ({ entry, ms }) =>
        entry.status === 'active' &&
        entry.type === 'medication' &&
        entry.person.trim().toLowerCase() === pNorm &&
        entry.medication.trim().toLowerCase() === mNorm &&
        Number.isFinite(ms) &&
        ms >= windowStartMs &&
        ms <= nowMs
    )
    .sort((a, b) => a.ms - b.ms);

  const doses_taken = matching.length;
  if (doses_taken === 0) {
    return {
      person,
      medication,
      as_of_toronto: getTorontoIsoNow(now),
      window_start_toronto: getTorontoIsoNow(new Date(windowStartMs)),
      max_per_24h,
      min_hours_between,
      doses_taken: 0,
      last_dose_at: null,
      next_allowed_at: null,
      can_take_now: true,
    };
  }

  const last = matching[doses_taken - 1];
  const intervalAllowedMs =
    min_hours_between > 0 ? last.ms + min_hours_between * 3600 * 1000 : last.ms;
  const capAllowedMs =
    doses_taken >= max_per_24h
      ? matching[doses_taken - max_per_24h].ms + 24 * 3600 * 1000
      : 0;
  const nextAllowedMs = Math.max(intervalAllowedMs, capAllowedMs);
  const can_take_now = nowMs >= nextAllowedMs;

  return {
    person: last.entry.person,
    medication: last.entry.medication,
    as_of_toronto: getTorontoIsoNow(now),
    window_start_toronto: getTorontoIsoNow(new Date(windowStartMs)),
    max_per_24h,
    min_hours_between,
    doses_taken,
    last_dose_at: last.entry.logged_at,
    next_allowed_at: getTorontoIsoNow(new Date(nextAllowedMs)),
    can_take_now,
  };
}

export function createVaultServer() {
  const server = new McpServer({
    name: 'vault',
    version: '0.6.0',
  });

  // 1. add_items
  server.registerTool(
    'add_items',
    {
      description:
        'Batch-add one or more food items or frozen meals to the cloud Google Sheet inventory, optionally logging the trip receipt total.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        items: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(200),
              category: CATEGORY_ENUM.default('other'),
              storage_location: LOCATION_ENUM.default('pantry'),
              quantity: z.number().finite().positive().max(100_000).default(1),
              unit: z.string().trim().min(1).max(50).default('count'),
              expires_at: DATE_YYYY_MM_DD.optional().describe('ISO date YYYY-MM-DD (optional)'),
              calories: z.number().finite().nonnegative().max(50_000).optional(),
              protein_g: z.number().finite().nonnegative().max(5_000).optional(),
              carbs_g: z.number().finite().nonnegative().max(5_000).optional(),
              fat_g: z.number().finite().nonnegative().max(5_000).optional(),
              nutrition_notes: z.string().max(500).optional(),
              total_cost: z
                .number()
                .finite()
                .nonnegative()
                .max(100_000)
                .optional()
                .describe('Optional line-item price paid'),
              store: z.string().trim().max(100).optional().describe('Optional store name'),
            })
          )
          .min(1)
          .max(100),
        trip: z
          .object({
            store: z.string().trim().min(1).max(100),
            total_paid: z.number().finite().positive().max(100_000),
            date: DATE_YYYY_MM_DD.optional(),
            category: RECEIPT_CATEGORY_ENUM.default('groceries'),
            note: z.string().max(300).optional(),
          })
          .optional()
          .describe('Optional receipt-level total to log in the receipts tab for budgeting.'),
      },
    },
    async ({ items, trip }) => {
      const now = new Date().toISOString();
      const newRows = [];
      const logEntries = [];

      for (const input of items) {
        const id = crypto.randomUUID().slice(0, 12);
        const item = {
          id,
          name: input.name,
          category: input.category,
          storage_location: input.storage_location,
          quantity: input.quantity,
          unit: input.unit,
          expires_at: input.expires_at || null,
          nutrition_notes: formatNutritionNotes(input),
          added_at: now,
          updated_at: now,
          status: 'active',
          total_cost: input.total_cost !== undefined ? input.total_cost : null,
          store: input.store || trip?.store || '',
        };
        newRows.push(item);
        logEntries.push({
          id: crypto.randomUUID().slice(0, 12),
          item_id: id,
          item_name: item.name,
          action: 'added',
          delta_quantity: item.quantity,
          timestamp: now,
          note: `Added to ${item.storage_location}${item.store ? ` (${item.store})` : ''}`,
        });
      }

      await appendItems(newRows, logEntries);

      let receiptResult;
      let receiptWarning;
      if (trip) {
        try {
          const receipt = {
            id: crypto.randomUUID().slice(0, 12),
            date: trip.date || now.slice(0, 10),
            store: trip.store,
            total_paid: trip.total_paid,
            category: trip.category,
            note: trip.note || `${newRows.length} items logged`,
          };
          await appendReceipt(receipt);
          receiptResult = receipt;
        } catch (err) {
          receiptWarning = err?.message || String(err);
        }
      }

      return textResult({
        added_count: newRows.length,
        items: newRows,
        ...(receiptResult ? { receipt: receiptResult } : {}),
        ...(receiptWarning ? { receipt_warning: receiptWarning } : {}),
      });
    }
  );

  // 2. list_inventory
  server.registerTool(
    'list_inventory',
    {
      description:
        'List food inventory items with optional filters for location, category, expiration window, frozen age, sorting, and limit.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        storage_location: LOCATION_ENUM.optional(),
        category: CATEGORY_ENUM.optional(),
        status: STATUS_ENUM.default('active'),
        expiring_within_days: z.number().int().nonnegative().max(3650).optional(),
        frozen_older_than_days: z.number().int().nonnegative().max(3650).optional(),
        sort_by: z.enum(['expires_at', 'added_at', 'name']).default('expires_at'),
        limit: z.number().int().positive().max(500).default(100),
      },
    },
    async ({
      storage_location,
      category,
      status,
      expiring_within_days,
      frozen_older_than_days,
      sort_by,
      limit,
    }) => {
      const all = await getAllItems();
      const nowMs = Date.now();

      const filtered = all.filter((item) => {
        if (status && item.status !== status) return false;
        if (storage_location && item.storage_location !== storage_location) return false;
        if (category && item.category !== category) return false;

        if (expiring_within_days !== undefined) {
          if (!item.expires_at) return false;
          const expMs = parseExpiryEndOfDayMs(item.expires_at);
          if (isNaN(expMs)) return false;
          const cutoffMs = nowMs + expiring_within_days * 86_400_000;
          if (expMs > cutoffMs) return false;
        }

        if (frozen_older_than_days !== undefined) {
          if (item.storage_location !== 'freezer' || !item.added_at) return false;
          const addedMs = new Date(item.added_at).getTime();
          if (isNaN(addedMs)) return false;
          const ageDays = (nowMs - addedMs) / 86_400_000;
          if (ageDays < frozen_older_than_days) return false;
        }

        return true;
      });

      filtered.sort((a, b) => {
        if (sort_by === 'name') return a.name.localeCompare(b.name);
        if (sort_by === 'added_at') return (a.added_at || '').localeCompare(b.added_at || '');
        if (!a.expires_at && !b.expires_at) return 0;
        if (!a.expires_at) return 1;
        if (!b.expires_at) return -1;
        return a.expires_at.localeCompare(b.expires_at);
      });

      return textResult({
        total_matching: filtered.length,
        returned: Math.min(filtered.length, limit),
        items: filtered.slice(0, limit),
      });
    }
  );

  // 3. consume_or_update_item
  server.registerTool(
    'consume_or_update_item',
    {
      description:
        'Consume (subtract) quantity, update details, move between fridge/freezer/pantry, or mark an active item consumed/discarded.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        id: z.string().trim().min(1).optional().describe('Item ID (preferred if known)'),
        name_query: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe('Case-insensitive name match if ID is not provided'),
        consume_quantity: z.number().finite().positive().max(100_000).optional(),
        new_quantity: z.number().finite().nonnegative().max(100_000).optional(),
        storage_location: LOCATION_ENUM.optional(),
        expires_at: z.union([DATE_YYYY_MM_DD, z.literal('')]).optional(),
        nutrition_notes: z.string().max(500).optional(),
        total_cost: z.number().finite().nonnegative().max(100_000).optional(),
        store: z.string().trim().max(100).optional(),
        status: STATUS_ENUM.optional(),
        note: z.string().max(300).optional(),
      },
    },
    async ({
      id,
      name_query,
      consume_quantity,
      new_quantity,
      storage_location,
      expires_at,
      nutrition_notes,
      total_cost,
      store,
      status,
      note,
    }) => {
      if (!id && !name_query) {
        return textResult({ error: 'Provide either id or name_query.' }, true);
      }
      if (consume_quantity !== undefined && new_quantity !== undefined) {
        return textResult({ error: 'Provide either consume_quantity or new_quantity, not both.' }, true);
      }
      const all = await getAllItems();
      const resolved = resolveTargetItem(all, { id, name_query });
      if (resolved.error) {
        return textResult(resolved, true);
      }

      const target = resolved.target;
      const now = new Date().toISOString();
      let delta = 0;
      const actions = [];
      const updated = { ...target, updated_at: now };

      if (consume_quantity !== undefined) {
        const nextQty = Math.max(0, Number((target.quantity - consume_quantity).toFixed(3)));
        delta = Number((nextQty - target.quantity).toFixed(3));
        updated.quantity = nextQty;
        actions.push('consumed');
        if (nextQty === 0 && !status) {
          updated.status = 'consumed';
        }
      } else if (new_quantity !== undefined) {
        delta = Number((new_quantity - target.quantity).toFixed(3));
        updated.quantity = new_quantity;
        actions.push('updated');
        if (new_quantity === 0 && !status) {
          updated.status = 'consumed';
        }
      }

      if (storage_location && storage_location !== target.storage_location) {
        updated.storage_location = storage_location;
        actions.push('moved');
      }
      if (expires_at !== undefined) {
        updated.expires_at = expires_at === '' ? null : expires_at;
      }
      if (nutrition_notes !== undefined) updated.nutrition_notes = nutrition_notes.trim();
      if (total_cost !== undefined) updated.total_cost = total_cost;
      if (store !== undefined) updated.store = store;
      if (status) {
        updated.status = status;
        if (status === 'discarded') actions.push('discarded');
      }

      const action = actions[0] || 'updated';
      const logEntry = {
        id: crypto.randomUUID().slice(0, 12),
        item_id: updated.id,
        item_name: updated.name,
        action,
        delta_quantity: delta,
        timestamp: now,
        note: note || `${actions.join('+') || 'updated'}${storage_location ? ` -> ${storage_location}` : ''}`,
      };

      await updateItemRow(target.rowNumber, target.id, updated, logEntry);
      return textResult({ updated: true, item: updated, log: logEntry });
    }
  );

  // 4. consume_batch (multi-ingredient recipe consumption)
  server.registerTool(
    'consume_batch',
    {
      description:
        'Consume multiple ingredients in a single atomic batch when cooking a recipe.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        items: z
          .array(
            z
              .object({
                id: z.string().trim().min(1).optional(),
                name_query: z.string().trim().min(1).max(200).optional(),
                consume_quantity: z.number().finite().positive().max(100_000),
                note: z.string().max(300).optional(),
              })
              .refine((v) => Boolean(v.id || v.name_query), {
                message: 'Each item requires id or name_query.',
              })
          )
          .min(1)
          .max(50),
        recipe_note: z.string().max(300).optional(),
        recipe: z
          .object({
            id: z.string().trim().min(1).optional(),
            name: z.string().trim().min(1).max(200),
            ...RECIPE_INPUT_SHAPE,
          })
          .optional()
          .describe(
            'Optional tested recipe to log/increment in the recipes tab after deducting ingredients.'
          ),
        yield_items: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(200),
              category: CATEGORY_ENUM.default('frozen_meal'),
              storage_location: LOCATION_ENUM.default('freezer'),
              quantity: z.number().finite().positive().max(100_000).default(1),
              unit: z.string().trim().min(1).max(50).default('portions'),
              expires_at: DATE_YYYY_MM_DD.optional(),
              calories: z.number().finite().nonnegative().max(50_000).optional(),
              protein_g: z.number().finite().nonnegative().max(5_000).optional(),
              carbs_g: z.number().finite().nonnegative().max(5_000).optional(),
              fat_g: z.number().finite().nonnegative().max(5_000).optional(),
              nutrition_notes: z.string().max(500).optional(),
            })
          )
          .max(20)
          .optional()
          .describe(
            'Optional cooked leftovers or meal-prep portions produced by this batch to add back into inventory.'
          ),
      },
    },
    async ({ items, recipe_note, recipe, yield_items }) => {
      const all = await getAllItems();
      const now = new Date().toISOString();
      const updates = [];
      const logEntries = [];
      const seenRowIds = new Set();

      for (const reqItem of items) {
        const resolved = resolveTargetItem(all, reqItem);
        if (resolved.error) {
          return textResult({ error: resolved.error, matches: resolved.matches }, true);
        }
        const target = resolved.target;
        if (seenRowIds.has(target.id)) {
          return textResult(
            { error: `Duplicate target item "${target.name}" (${target.id}) in batch.` },
            true
          );
        }
        seenRowIds.add(target.id);

        const nextQty = Math.max(0, Number((target.quantity - reqItem.consume_quantity).toFixed(3)));
        const delta = Number((nextQty - target.quantity).toFixed(3));
        const updated = {
          ...target,
          quantity: nextQty,
          updated_at: now,
          status: nextQty === 0 ? 'consumed' : target.status,
        };

        updates.push({ rowNumber: target.rowNumber, expectedId: target.id, item: updated });
        logEntries.push({
          id: crypto.randomUUID().slice(0, 12),
          item_id: updated.id,
          item_name: updated.name,
          action: 'consumed',
          delta_quantity: delta,
          timestamp: now,
          note: reqItem.note || recipe_note || recipe?.name || 'Recipe batch consumption',
        });
      }

      await batchUpdateItems(updates, logEntries);

      let yieldedRows;
      let yieldWarning;
      if (yield_items && yield_items.length > 0) {
        try {
          const newRows = [];
          const yieldLogs = [];
          for (const y of yield_items) {
            const id = crypto.randomUUID().slice(0, 12);
            const row = {
              id,
              name: y.name,
              category: y.category,
              storage_location: y.storage_location,
              quantity: y.quantity,
              unit: y.unit,
              expires_at: y.expires_at || null,
              nutrition_notes: formatNutritionNotes(y),
              added_at: now,
              updated_at: now,
              status: 'active',
              total_cost: null,
              store: '',
            };
            newRows.push(row);
            yieldLogs.push({
              id: crypto.randomUUID().slice(0, 12),
              item_id: id,
              item_name: row.name,
              action: 'added',
              delta_quantity: row.quantity,
              timestamp: now,
              note: `Yield from ${recipe?.name || recipe_note || 'batch cooking'}`,
            });
          }
          await appendItems(newRows, yieldLogs);
          yieldedRows = newRows;
        } catch (err) {
          yieldWarning = err?.message || String(err);
        }
      }

      let recipeResult;
      let recipeWarning;
      if (recipe) {
        try {
          const res = await upsertRecipe(
            {
              ...recipe,
              key_ingredients:
                recipe.key_ingredients !== undefined
                  ? recipe.key_ingredients
                  : updates.map((u) => u.item.name),
            },
            { defaultIncrementTimesMade: true, now }
          );
          if (res.error) {
            recipeWarning = res.error;
          } else {
            recipeResult = res;
          }
        } catch (err) {
          recipeWarning = err?.message || String(err);
        }
      }

      return textResult({
        consumed_count: updates.length,
        items: updates.map((u) => u.item),
        ...(yieldedRows ? { yielded_items: yieldedRows } : {}),
        ...(yieldWarning ? { yield_warning: yieldWarning } : {}),
        ...(recipeResult ? { recipe: recipeResult } : {}),
        ...(recipeWarning ? { recipe_warning: recipeWarning } : {}),
      });
    }
  );

  // 5. search_inventory
  server.registerTool(
    'search_inventory',
    {
      description:
        'Search food inventory by keyword across item names, categories, and nutrition notes, optionally including full 12+ month history.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        query: z.string().trim().min(1).max(200),
        include_history: z.boolean().default(false),
        limit: z.number().int().positive().max(500).default(50),
      },
    },
    async ({ query, include_history, limit }) => {
      const q = query.toLowerCase();
      const all = await getAllItems();
      const matches = all.filter((item) => {
        if (!include_history && item.status !== 'active') return false;
        return (
          item.name.toLowerCase().includes(q) ||
          item.category.toLowerCase().includes(q) ||
          (item.nutrition_notes || '').toLowerCase().includes(q)
        );
      });

      const recent_logs = include_history
        ? (await getInventoryLogs())
            .filter(
              (l) =>
                l.item_name.toLowerCase().includes(q) ||
                (l.note || '').toLowerCase().includes(q)
            )
            .slice(0, limit)
        : undefined;

      return textResult({
        count: matches.length,
        items: matches.slice(0, limit),
        recent_logs,
      });
    }
  );

  // 6. get_inventory_summary
  server.registerTool(
    'get_inventory_summary',
    {
      description:
        'Get a compact summary of active inventory by storage location, expired items, items expiring within 7 days, stale undated fridge perishables, frozen meals, recent waste, and disliked recipes to avoid.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {},
    },
    async () => {
      const { items: all, recipes } = await getItemsAndRecipes();
      const active = all.filter((i) => i.status === 'active');
      const nowMs = Date.now();
      const sevenDaysMs = nowMs + 7 * 86_400_000;
      const thirtyDaysAgoMs = nowMs - 30 * 86_400_000;

      const byLocation = { fridge: 0, freezer: 0, pantry: 0 };
      const expiredItems = [];
      const expiringSoon = [];
      const staleUndatedPerishables = [];
      const frozenMeals = [];

      for (const item of active) {
        if (byLocation[item.storage_location] !== undefined) {
          byLocation[item.storage_location] += 1;
        }
        if (item.expires_at) {
          const expMs = parseExpiryEndOfDayMs(item.expires_at);
          if (!isNaN(expMs)) {
            const entry = {
              id: item.id,
              name: item.name,
              quantity: item.quantity,
              unit: item.unit,
              storage_location: item.storage_location,
              expires_at: item.expires_at,
            };
            if (expMs < nowMs) {
              expiredItems.push(entry);
            } else if (expMs <= sevenDaysMs) {
              expiringSoon.push(entry);
            }
          }
        } else if (
          item.storage_location === 'fridge' &&
          ['produce', 'protein', 'dairy'].includes(item.category) &&
          item.added_at
        ) {
          const addedMs = new Date(item.added_at).getTime();
          if (!isNaN(addedMs)) {
            const ageDays = Math.floor((nowMs - addedMs) / 86_400_000);
            if (ageDays >= 5) {
              staleUndatedPerishables.push({
                id: item.id,
                name: item.name,
                category: item.category,
                quantity: item.quantity,
                unit: item.unit,
                fridge_days: ageDays,
              });
            }
          }
        }
        if (item.storage_location === 'freezer' || item.category === 'frozen_meal') {
          const addedMs = item.added_at ? new Date(item.added_at).getTime() : NaN;
          const ageDays = !isNaN(addedMs) ? Math.floor((nowMs - addedMs) / 86_400_000) : null;
          frozenMeals.push({
            id: item.id,
            name: item.name,
            quantity: item.quantity,
            unit: item.unit,
            storage_location: item.storage_location,
            frozen_days: ageDays,
            nutrition_notes: item.nutrition_notes || undefined,
          });
        }
      }

      const discardedLast30d = all.filter((i) => {
        if (i.status !== 'discarded' || !i.updated_at) return false;
        const ms = new Date(i.updated_at).getTime();
        return !isNaN(ms) && ms >= thirtyDaysAgoMs;
      });

      const dislikedRecipes = recipes
        .filter(
          (r) =>
            r.would_make_again === false ||
            (r.would_make_again === null && r.rating !== null && r.rating <= 2)
        )
        .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''))
        .slice(0, 50)
        .map((r) => ({ name: r.name, rating: r.rating }));

      return textResult({
        total_active_items: active.length,
        by_location: byLocation,
        expired_items: expiredItems.slice(0, 50),
        expiring_within_7_days: expiringSoon.slice(0, 50),
        stale_undated_perishables: staleUndatedPerishables.slice(0, 30),
        freezer_items: frozenMeals.slice(0, 50),
        waste_last_30d: {
          discarded_count: discardedLast30d.length,
          discarded_sample: discardedLast30d.slice(0, 20).map((i) => ({
            name: i.name,
            category: i.category,
            quantity: i.quantity,
            unit: i.unit,
          })),
        },
        total_historical_records: all.length,
        recipes_summary: {
          total_recipes: recipes.length,
          disliked_recipes: dislikedRecipes,
        },
      });
    }
  );

  // 7. log_recipe
  server.registerTool(
    'log_recipe',
    {
      description:
        'Log a tested recipe and the user rating/opinion to the recipes worksheet, or update an existing recipe in place. Check list_recipes first if unsure of exact recipe name.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        id: z.string().trim().min(1).optional().describe('Recipe ID (preferred if updating)'),
        name: z.string().trim().min(1).max(200).optional().describe('Recipe name'),
        increment_times_made: z
          .boolean()
          .default(false)
          .describe(
            'Set true only when logging another cook of an existing recipe; defaults to false for rating/opinion edits.'
          ),
        ...RECIPE_INPUT_SHAPE,
      },
    },
    async (input) => {
      if (!input.id && !input.name) {
        return textResult({ error: 'Provide either id or name.' }, true);
      }
      const result = await upsertRecipe(input, { defaultIncrementTimesMade: false });
      if (result.error) {
        return textResult(result, true);
      }
      return textResult(result);
    }
  );

  // 8. list_recipes
  server.registerTool(
    'list_recipes',
    {
      description:
        'List or search tested recipes with user ratings, opinions, tags, and nutrition notes. Call before suggesting recipes to find favorites and avoid disliked meals.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        query: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe('Keyword search across name, tags, key_ingredients, and opinion_notes'),
        min_rating: z.number().int().min(1).max(5).optional(),
        max_rating: z.number().int().min(1).max(5).optional(),
        would_make_again: z.boolean().optional(),
        tag: z.string().trim().min(1).max(60).optional(),
        sort_by: z.enum(['last_made_at', 'rating', 'times_made', 'name']).default('last_made_at'),
        limit: z.number().int().positive().max(200).default(25),
      },
    },
    async ({ query, min_rating, max_rating, would_make_again, tag, sort_by, limit }) => {
      const all = await getAllRecipes();
      const q = query ? query.toLowerCase() : null;
      const t = tag ? tag.toLowerCase() : null;

      const filtered = all.filter((r) => {
        if (min_rating !== undefined && (r.rating === null || r.rating < min_rating)) return false;
        if (max_rating !== undefined && (r.rating === null || r.rating > max_rating)) return false;
        if (would_make_again !== undefined && r.would_make_again !== would_make_again) return false;
        if (t) {
          const tagList = (r.tags || '')
            .split(',')
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean);
          if (!tagList.includes(t)) return false;
        }
        if (q) {
          const hay = `${r.name} ${r.tags} ${r.key_ingredients} ${r.opinion_notes}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      filtered.sort((a, b) => {
        if (sort_by === 'name') return a.name.localeCompare(b.name);
        if (sort_by === 'times_made') return b.times_made - a.times_made;
        if (sort_by === 'rating') {
          if (a.rating === null && b.rating === null) return 0;
          if (a.rating === null) return 1;
          if (b.rating === null) return -1;
          return b.rating - a.rating;
        }
        return (b.last_made_at || '').localeCompare(a.last_made_at || '');
      });

      return textResult({
        total_matching: filtered.length,
        returned: Math.min(filtered.length, limit),
        recipes: filtered.slice(0, limit),
      });
    }
  );

  // 9. log_receipt
  server.registerTool(
    'log_receipt',
    {
      description:
        'Log a grocery or food trip receipt total to the receipts tab for low-friction weekly/monthly budget tracking.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        store: z.string().trim().min(1).max(100),
        total_paid: z.number().finite().positive().max(100_000),
        date: DATE_YYYY_MM_DD.optional().describe('Receipt date YYYY-MM-DD (defaults to today)'),
        category: RECEIPT_CATEGORY_ENUM.default('groceries'),
        note: z.string().max(300).optional(),
      },
    },
    async ({ store, total_paid, date, category, note }) => {
      const receipt = {
        id: crypto.randomUUID().slice(0, 12),
        date: date || new Date().toISOString().slice(0, 10),
        store,
        total_paid: Number(total_paid.toFixed(2)),
        category,
        note: note ? note.trim() : '',
      };
      await appendReceipt(receipt);
      return textResult({ logged: true, receipt });
    }
  );

  // 10. set_budget
  server.registerTool(
    'set_budget',
    {
      description:
        'Set or update a weekly or monthly food spending cap in the budgets tab.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        period: BUDGET_PERIOD_ENUM.default('monthly'),
        category: BUDGET_CATEGORY_ENUM.default('all'),
        cap_amount: z.number().finite().positive().max(1_000_000),
      },
    },
    async ({ period, category, cap_amount }) => {
      const now = new Date().toISOString();
      const res = await upsertBudget({
        id: crypto.randomUUID().slice(0, 12),
        period,
        category,
        cap_amount: Number(cap_amount.toFixed(2)),
        updated_at: now,
      });
      return textResult(res);
    }
  );

  // 11. get_budget_report
  server.registerTool(
    'get_budget_report',
    {
      description:
        'Get weekly/monthly spend vs. budget caps from receipts, store spend breakdown, discarded food waste cost with price coverage, and optional store price comparison.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        period: BUDGET_PERIOD_ENUM.default('monthly'),
        store: z.string().trim().min(1).max(100).optional(),
        item_query: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe('Optional keyword to compare unit prices across stores'),
      },
    },
    async ({ period, store, item_query }) => {
      const { receipts, budgets, items } = await getBudgetDataset();
      const now = new Date();
      let startDateStr;
      let endDateStr;

      if (period === 'weekly') {
        const utcDay = now.getUTCDay();
        const diffToMon = (utcDay + 6) % 7;
        const mon = new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diffToMon)
        );
        const sun = new Date(mon.getTime() + 6 * 86_400_000);
        startDateStr = mon.toISOString().slice(0, 10);
        endDateStr = sun.toISOString().slice(0, 10);
      } else {
        const y = now.getUTCFullYear();
        const m = now.getUTCMonth();
        startDateStr = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
        endDateStr = new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);
      }

      const storeFilter = store ? store.toLowerCase() : null;
      const periodReceipts = receipts.filter((r) => {
        if (!r.date || r.date < startDateStr || r.date > endDateStr) return false;
        if (storeFilter && !r.store.toLowerCase().includes(storeFilter)) return false;
        return true;
      });

      const totalSpent = Number(
        periodReceipts.reduce((sum, r) => sum + (Number(r.total_paid) || 0), 0).toFixed(2)
      );

      const spendByCategory = {};
      const spendByStoreMap = new Map();
      for (const r of periodReceipts) {
        spendByCategory[r.category] = Number(
          ((spendByCategory[r.category] || 0) + (Number(r.total_paid) || 0)).toFixed(2)
        );
        const storeKey = r.store || 'Unknown';
        const prev = spendByStoreMap.get(storeKey) || { store: storeKey, total_paid: 0, trips: 0 };
        prev.total_paid = Number((prev.total_paid + (Number(r.total_paid) || 0)).toFixed(2));
        prev.trips += 1;
        spendByStoreMap.set(storeKey, prev);
      }

      const activeBudgets = budgets.filter((b) => b.period === period);
      const budgetStatus = activeBudgets.map((b) => {
        const spent = b.category === 'all' ? totalSpent : spendByCategory[b.category] || 0;
        const remaining = Number((b.cap_amount - spent).toFixed(2));
        const pctUsed = b.cap_amount > 0 ? Number(((spent / b.cap_amount) * 100).toFixed(1)) : 0;
        return {
          category: b.category,
          cap_amount: b.cap_amount,
          spent,
          remaining,
          pct_used: pctUsed,
          over_budget: spent > b.cap_amount,
        };
      });

      const periodDiscarded = items.filter((i) => {
        if (i.status !== 'discarded' || !i.updated_at) return false;
        const d = i.updated_at.slice(0, 10);
        return d >= startDateStr && d <= endDateStr;
      });
      const pricedDiscarded = periodDiscarded.filter((i) => i.total_cost !== null);
      const wastedCost = Number(
        pricedDiscarded.reduce((sum, i) => sum + (i.total_cost || 0), 0).toFixed(2)
      );

      const pricedItems = items.filter((i) => i.total_cost !== null && i.store);
      const itemQueryLower = item_query ? item_query.toLowerCase() : null;
      const comparisonMap = new Map();
      for (const item of pricedItems) {
        if (itemQueryLower && !item.name.toLowerCase().includes(itemQueryLower)) continue;
        if (storeFilter && !item.store.toLowerCase().includes(storeFilter)) continue;
        const qty = item.quantity > 0 ? item.quantity : 1;
        const unitCost = item.total_cost / qty;
        const key = `${normalizeRecipeName(item.name)}__${item.unit.toLowerCase()}`;
        let entry = comparisonMap.get(key);
        if (!entry) {
          entry = {
            name: item.name,
            unit: item.unit,
            stores: new Map(),
          };
          comparisonMap.set(key, entry);
        }
        const storeName = item.store;
        const sEntry = entry.stores.get(storeName) || {
          store: storeName,
          total_cost_sum: 0,
          unit_cost_sum: 0,
          samples: 0,
          last_cost: item.total_cost,
        };
        sEntry.total_cost_sum += item.total_cost;
        sEntry.unit_cost_sum += unitCost;
        sEntry.samples += 1;
        sEntry.last_cost = item.total_cost;
        entry.stores.set(storeName, sEntry);
      }

      const itemPriceComparison = Array.from(comparisonMap.values())
        .map((entry) => {
          const stores = Array.from(entry.stores.values())
            .map((s) => ({
              store: s.store,
              avg_unit_cost: Number((s.unit_cost_sum / s.samples).toFixed(4)),
              last_cost: Number(s.last_cost.toFixed(2)),
              samples: s.samples,
            }))
            .sort((a, b) => a.avg_unit_cost - b.avg_unit_cost);
          return {
            name: entry.name,
            unit: entry.unit,
            cheapest_store: stores[0]?.store || null,
            stores,
          };
        })
        .slice(0, 30);

      return textResult({
        period,
        window: { start: startDateStr, end: endDateStr },
        receipt_count: periodReceipts.length,
        total_spent: totalSpent,
        spend_by_category: spendByCategory,
        spend_by_store: Array.from(spendByStoreMap.values()).sort(
          (a, b) => b.total_paid - a.total_paid
        ),
        budget_status: budgetStatus,
        waste_summary: {
          discarded_count: periodDiscarded.length,
          priced_discarded_count: pricedDiscarded.length,
          price_coverage_pct:
            periodDiscarded.length > 0
              ? Number(((pricedDiscarded.length / periodDiscarded.length) * 100).toFixed(1))
              : 100,
          estimated_wasted_cost: wastedCost,
        },
        item_pricing_coverage: {
          priced_items: items.filter((i) => i.total_cost !== null).length,
          total_items: items.length,
        },
        item_price_comparison: itemPriceComparison,
      });
    }
  );

  // 12. get_shopping_list
  server.registerTool(
    'get_shopping_list',
    {
      description:
        'Generate a restock and meal-plan shopping list from recently depleted/discarded items and optional planned recipe names without duplicating items already in stock.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        lookback_days: z.number().int().min(1).max(90).default(14),
        recipe_names: z
          .array(z.string().trim().min(1).max(200))
          .max(20)
          .optional()
          .describe('Optional planned recipe names to check key_ingredients against active stock'),
      },
    },
    async ({ lookback_days, recipe_names }) => {
      const { items, recipes } = await getItemsAndRecipes();
      const activeItems = items.filter((i) => i.status === 'active');
      const activeNamesNorm = new Set(activeItems.map((i) => normalizeRecipeName(i.name)));
      const nowMs = Date.now();
      const cutoffMs = nowMs - lookback_days * 86_400_000;

      const depletedMap = new Map();
      for (const item of items) {
        if (item.status === 'active' || !item.updated_at) continue;
        const updatedMs = new Date(item.updated_at).getTime();
        if (isNaN(updatedMs) || updatedMs < cutoffMs) continue;
        const norm = normalizeRecipeName(item.name);
        if (activeNamesNorm.has(norm)) continue;
        if (!depletedMap.has(norm)) {
          depletedMap.set(norm, {
            name: item.name,
            category: item.category,
            last_status: item.status,
            preferred_store: item.store || undefined,
            unit: item.unit,
            depleted_at: item.updated_at.slice(0, 10),
          });
        }
      }

      const recipeGaps = [];
      if (recipe_names && recipe_names.length > 0) {
        for (const reqName of recipe_names) {
          const normReq = normalizeRecipeName(reqName);
          const match =
            recipes.find((r) => normalizeRecipeName(r.name) === normReq) ||
            recipes.find((r) => normalizeRecipeName(r.name).includes(normReq));
          if (!match) {
            recipeGaps.push({ recipe_query: reqName, found: false });
            continue;
          }
          const ingredients = (match.key_ingredients || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          const available = [];
          const missing = [];
          for (const ing of ingredients) {
            const ingLow = ing.toLowerCase();
            const inStock = activeItems.some(
              (a) =>
                a.name.toLowerCase().includes(ingLow) || ingLow.includes(a.name.toLowerCase())
            );
            if (inStock) available.push(ing);
            else missing.push(ing);
          }
          recipeGaps.push({
            recipe_name: match.name,
            found: true,
            available_ingredients: available,
            missing_ingredients: missing,
          });
        }
      }

      const sevenDaysMs = nowMs + 7 * 86_400_000;
      const expiringSoon = activeItems
        .filter((i) => {
          if (!i.expires_at) return false;
          const ms = parseExpiryEndOfDayMs(i.expires_at);
          return !isNaN(ms) && ms >= nowMs && ms <= sevenDaysMs;
        })
        .slice(0, 20)
        .map((i) => ({ name: i.name, quantity: i.quantity, unit: i.unit, expires_at: i.expires_at }));

      return textResult({
        lookback_days,
        depleted_recently: Array.from(depletedMap.values()).slice(0, 50),
        recipe_gaps: recipeGaps,
        expiring_soon_to_use_first: expiringSoon,
      });
    }
  );

  // 13. add_gym_equipment
  server.registerTool(
    'add_gym_equipment',
    {
      description:
        'Batch-add gym or home workout equipment to the gym_equipment worksheet so the AI can generate equipment-aware workouts. Use physical unit count for quantity (e.g. 2 for a pair of dumbbells, 1 for a single kettlebell).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        items: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(200),
              category: GYM_CATEGORY_ENUM.default('other'),
              location: z
                .string()
                .trim()
                .min(1)
                .max(60)
                .default('home_gym')
                .describe('e.g. home_gym, garage, commercial_gym, travel'),
              quantity: z
                .number()
                .int()
                .positive()
                .max(1000)
                .default(1)
                .describe('Physical count of individual units (e.g. 2 for a pair of dumbbells)'),
              weight_or_resistance: z
                .string()
                .trim()
                .max(200)
                .optional()
                .describe('e.g. "5-50 lb per hand", "45 lb bar + 2x45/25/10/5 lb plates"'),
              increments: z
                .string()
                .trim()
                .max(100)
                .optional()
                .describe('e.g. "2.5 lb", "5 lb", "10 lb stack"'),
              attachments_or_notes: z
                .string()
                .trim()
                .max(500)
                .optional()
                .describe('Bench angles (flat/incline/decline), cable pulley ratio (1:1 or 2:1) & attachments, or space/injury notes'),
              status: GYM_STATUS_ENUM.default('active'),
            })
          )
          .min(1)
          .max(50),
      },
    },
    async ({ items }) => {
      const now = new Date().toISOString();
      const newRows = items.map((input) => ({
        id: crypto.randomUUID().slice(0, 12),
        name: input.name,
        category: input.category,
        location: input.location.toLowerCase(),
        quantity: input.quantity,
        weight_or_resistance: input.weight_or_resistance || '',
        increments: input.increments || '',
        attachments_or_notes: input.attachments_or_notes || '',
        status: input.status,
        added_at: now,
        updated_at: now,
      }));
      await appendGymEquipment(newRows);
      return textResult({ added_count: newRows.length, equipment: newRows });
    }
  );

  // 14. update_gym_equipment
  server.registerTool(
    'update_gym_equipment',
    {
      description:
        'Update gym equipment specs, location, quantity, attachments/notes, or status (active | maintenance | retired).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        id: z.string().trim().min(1).optional().describe('Equipment ID (preferred if known)'),
        name_query: z.string().trim().min(1).max(200).optional(),
        name: z.string().trim().min(1).max(200).optional(),
        category: GYM_CATEGORY_ENUM.optional(),
        location: z.string().trim().min(1).max(60).optional(),
        quantity: z.number().int().positive().max(1000).optional(),
        weight_or_resistance: z.string().trim().max(200).optional(),
        increments: z.string().trim().max(100).optional(),
        attachments_or_notes: z.string().trim().max(500).optional(),
        status: GYM_STATUS_ENUM.optional(),
      },
    },
    async ({
      id,
      name_query,
      name,
      category,
      location,
      quantity,
      weight_or_resistance,
      increments,
      attachments_or_notes,
      status,
    }) => {
      if (!id && !name_query) {
        return textResult({ error: 'Provide either id or name_query.' }, true);
      }
      const all = await getAllGymEquipment();
      let target = null;
      if (id) {
        target = all.find((e) => e.id === id);
        if (!target) return textResult({ error: `No gym equipment found with id "${id}".` }, true);
      } else {
        const q = name_query.trim().toLowerCase();
        const matches = all.filter((e) => e.name.toLowerCase().includes(q));
        if (matches.length === 0) {
          return textResult({ error: `No gym equipment found matching "${name_query}".` }, true);
        }
        if (matches.length > 1) {
          const exact = matches.filter((m) => m.name.toLowerCase() === q);
          if (exact.length === 1) {
            target = exact[0];
          } else {
            return textResult(
              {
                error: `Multiple gym equipment items match "${name_query}". Specify the exact id.`,
                matches: matches.slice(0, 10).map((m) => ({
                  id: m.id,
                  name: m.name,
                  location: m.location,
                  status: m.status,
                })),
              },
              true
            );
          }
        } else {
          target = matches[0];
        }
      }

      const now = new Date().toISOString();
      const updated = {
        ...target,
        name: name !== undefined ? name : target.name,
        category: category !== undefined ? category : target.category,
        location: location !== undefined ? location.toLowerCase() : target.location,
        quantity: quantity !== undefined ? quantity : target.quantity,
        weight_or_resistance:
          weight_or_resistance !== undefined ? weight_or_resistance : target.weight_or_resistance,
        increments: increments !== undefined ? increments : target.increments,
        attachments_or_notes:
          attachments_or_notes !== undefined ? attachments_or_notes : target.attachments_or_notes,
        status: status !== undefined ? status : target.status,
        updated_at: now,
      };
      await updateGymEquipmentRow(target.rowNumber, target.id, updated);
      return textResult({ updated: true, equipment: updated });
    }
  );

  // 15. list_gym_equipment
  server.registerTool(
    'list_gym_equipment',
    {
      description:
        'List gym equipment for workout generation, optionally filtered by location, category, status, or keyword. Also surfaces maintenance_items so broken gear is excluded.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        location: z.string().trim().min(1).max(60).optional(),
        category: GYM_CATEGORY_ENUM.optional(),
        status: z.enum(['active', 'maintenance', 'retired', 'all']).default('active'),
        query: z.string().trim().min(1).max(200).optional(),
        limit: z.number().int().positive().max(200).default(100),
      },
    },
    async ({ location, category, status, query, limit }) => {
      const all = await getAllGymEquipment();
      const locFilter = location ? location.trim().toLowerCase() : null;
      const q = query ? query.trim().toLowerCase() : null;

      const filtered = all.filter((e) => {
        if (status !== 'all' && e.status !== status) return false;
        if (locFilter && e.location !== locFilter) return false;
        if (category && e.category !== category) return false;
        if (q) {
          const hay = `${e.name} ${e.category} ${e.weight_or_resistance} ${e.attachments_or_notes}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      const byLocation = {};
      const byCategory = {};
      for (const e of filtered) {
        byLocation[e.location] = (byLocation[e.location] || 0) + 1;
        byCategory[e.category] = (byCategory[e.category] || 0) + 1;
      }

      const maintenanceItems = all
        .filter((e) => e.status === 'maintenance' && (!locFilter || e.location === locFilter))
        .slice(0, 20)
        .map((e) => ({ id: e.id, name: e.name, notes: e.attachments_or_notes || undefined }));

      return textResult({
        total_matching: filtered.length,
        returned: Math.min(filtered.length, limit),
        by_location: byLocation,
        by_category: byCategory,
        maintenance_items: maintenanceItems,
        equipment: filtered.slice(0, limit),
      });
    }
  );

  // 16. add_kitchen_tools
  server.registerTool(
    'add_kitchen_tools',
    {
      description:
        'Batch-add cookware, appliances, knives, thermometers, or storage tools to the kitchen_tools worksheet.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        items: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(200),
              category: KITCHEN_CATEGORY_ENUM.default('other'),
              brand: z.string().trim().max(100).optional(),
              model: z.string().trim().max(100).optional(),
              size_or_capacity: z.string().trim().max(100).optional(),
              material: z.string().trim().max(100).optional(),
              quantity: z.number().int().positive().max(1000).default(1),
              location: z.string().trim().min(1).max(60).default('kitchen'),
              care_notes: z.string().trim().max(500).optional(),
              status: KITCHEN_STATUS_ENUM.default('active'),
            })
          )
          .min(1)
          .max(50),
      },
    },
    async ({ items }) => {
      const now = new Date().toISOString();
      const newRows = items.map((input) => ({
        id: crypto.randomUUID().slice(0, 12),
        name: input.name,
        category: input.category,
        brand: input.brand || '',
        model: input.model || '',
        size_or_capacity: input.size_or_capacity || '',
        material: input.material || '',
        quantity: input.quantity,
        location: input.location.toLowerCase(),
        care_notes: input.care_notes || '',
        status: input.status,
        added_at: now,
        updated_at: now,
      }));
      await appendKitchenTools(newRows);
      return textResult({ added_count: newRows.length, kitchen_tools: newRows });
    }
  );

  // 17. update_kitchen_tool
  server.registerTool(
    'update_kitchen_tool',
    {
      description:
        'Update kitchen tool details, location, care_notes, or status (active | maintenance | retired). No hard deletes.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        id: z.string().trim().min(1).optional(),
        name_query: z.string().trim().min(1).max(200).optional(),
        name: z.string().trim().min(1).max(200).optional(),
        category: KITCHEN_CATEGORY_ENUM.optional(),
        brand: z.string().trim().max(100).optional(),
        model: z.string().trim().max(100).optional(),
        size_or_capacity: z.string().trim().max(100).optional(),
        material: z.string().trim().max(100).optional(),
        quantity: z.number().int().positive().max(1000).optional(),
        location: z.string().trim().min(1).max(60).optional(),
        care_notes: z.string().trim().max(500).optional(),
        status: KITCHEN_STATUS_ENUM.optional(),
      },
    },
    async ({ id, name_query, ...patch }) => {
      if (!id && !name_query) {
        return textResult({ error: 'Provide either id or name_query.' }, true);
      }
      const all = await getAllKitchenTools();
      let target = null;
      if (id) {
        target = all.find((t) => t.id === id);
        if (!target) return textResult({ error: `No kitchen tool found with id "${id}".` }, true);
      } else {
        const q = name_query.trim().toLowerCase();
        const matches = all.filter((t) => t.name.toLowerCase().includes(q));
        if (matches.length === 0) {
          return textResult({ error: `No kitchen tool found matching "${name_query}".` }, true);
        }
        if (matches.length > 1) {
          const exact = matches.filter((m) => m.name.toLowerCase() === q);
          if (exact.length === 1) target = exact[0];
          else {
            return textResult(
              {
                error: `Multiple kitchen tools match "${name_query}". Specify the exact id.`,
                matches: matches.slice(0, 10).map((m) => ({ id: m.id, name: m.name, status: m.status })),
              },
              true
            );
          }
        } else {
          target = matches[0];
        }
      }

      const updated = {
        ...target,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.category !== undefined ? { category: patch.category } : {}),
        ...(patch.brand !== undefined ? { brand: patch.brand } : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.size_or_capacity !== undefined ? { size_or_capacity: patch.size_or_capacity } : {}),
        ...(patch.material !== undefined ? { material: patch.material } : {}),
        ...(patch.quantity !== undefined ? { quantity: patch.quantity } : {}),
        ...(patch.location !== undefined ? { location: patch.location.toLowerCase() } : {}),
        ...(patch.care_notes !== undefined ? { care_notes: patch.care_notes } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        updated_at: new Date().toISOString(),
      };
      await updateKitchenToolRow(target.rowNumber, target.id, updated);
      return textResult({ updated: true, kitchen_tool: updated });
    }
  );

  // 18. list_kitchen_tools
  server.registerTool(
    'list_kitchen_tools',
    {
      description:
        'List kitchen tools filtered by location, category, status (default active), or keyword.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        location: z.string().trim().min(1).max(60).optional(),
        category: KITCHEN_CATEGORY_ENUM.optional(),
        status: z.enum(['active', 'maintenance', 'retired', 'all']).default('active'),
        query: z.string().trim().min(1).max(200).optional(),
        limit: z.number().int().positive().max(200).default(100),
      },
    },
    async ({ location, category, status, query, limit }) => {
      const all = await getAllKitchenTools();
      const locFilter = location ? location.trim().toLowerCase() : null;
      const q = query ? query.trim().toLowerCase() : null;

      const filtered = all.filter((t) => {
        if (status !== 'all' && t.status !== status) return false;
        if (locFilter && t.location !== locFilter) return false;
        if (category && t.category !== category) return false;
        if (q) {
          const hay = `${t.name} ${t.category} ${t.brand} ${t.model} ${t.material} ${t.care_notes}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      const byLocation = {};
      const byCategory = {};
      for (const t of filtered) {
        byLocation[t.location] = (byLocation[t.location] || 0) + 1;
        byCategory[t.category] = (byCategory[t.category] || 0) + 1;
      }
      const maintenanceItems = all
        .filter((t) => t.status === 'maintenance' && (!locFilter || t.location === locFilter))
        .slice(0, 20)
        .map((t) => ({ id: t.id, name: t.name, care_notes: t.care_notes || undefined }));

      return textResult({
        total_matching: filtered.length,
        returned: Math.min(filtered.length, limit),
        by_location: byLocation,
        by_category: byCategory,
        maintenance_items: maintenanceItems,
        kitchen_tools: filtered.slice(0, limit),
      });
    }
  );

  // 19. add_purchases
  server.registerTool(
    'add_purchases',
    {
      description:
        'Batch-add durable/non-grocery purchases to the purchases worksheet. Auto-computes return_by and warranty_until from delivered_date (else order_date). Store card last4 only.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        items: z
          .array(
            z.object({
              item: z.string().trim().min(1).max(200),
              store: z.string().trim().max(100).optional(),
              order_number: z.string().trim().max(100).optional(),
              order_date: DATE_YYYY_MM_DD.optional().describe('Defaults to today in America/Toronto'),
              total: z.number().finite().nonnegative().max(1_000_000).optional(),
              currency: z.string().trim().min(3).max(5).optional(),
              payment_last4: LAST4_SCHEMA,
              status: PURCHASE_STATUS_ENUM.default('ordered'),
              carrier: z.string().trim().max(60).optional(),
              tracking_number: z.string().trim().max(120).optional(),
              delivered_date: DATE_YYYY_MM_DD.optional(),
              return_window_days: z.number().int().nonnegative().max(3650).optional(),
              warranty_months: z.number().int().nonnegative().max(600).optional(),
              credits_note: z.string().trim().max(300).optional(),
              linked_id: z.string().trim().max(60).optional(),
              notes: z.string().trim().max(500).optional(),
            })
          )
          .min(1)
          .max(50),
      },
    },
    async ({ items }) => {
      const nowIso = new Date().toISOString();
      const todayToronto = getTorontoToday();
      const newRows = items.map((input) => {
        const orderDate = input.order_date || todayToronto;
        const deliveredDate = input.delivered_date || '';
        const { return_by, warranty_until } = computePurchaseDerivedDates({
          order_date: orderDate,
          delivered_date: deliveredDate,
          return_window_days: input.return_window_days,
          warranty_months: input.warranty_months,
        });
        return {
          id: crypto.randomUUID().slice(0, 12),
          item: input.item,
          store: input.store || '',
          order_number: input.order_number || '',
          order_date: orderDate,
          total: input.total !== undefined ? input.total : null,
          currency: input.currency ? input.currency.toUpperCase() : '',
          payment_last4: input.payment_last4 || '',
          status: input.status,
          carrier: input.carrier || '',
          tracking_number: input.tracking_number || '',
          delivered_date: deliveredDate,
          return_window_days: input.return_window_days !== undefined ? input.return_window_days : null,
          return_by,
          warranty_months: input.warranty_months !== undefined ? input.warranty_months : null,
          warranty_until,
          credits_note: input.credits_note || '',
          linked_id: input.linked_id || '',
          notes: input.notes || '',
          added_at: nowIso,
          updated_at: nowIso,
        };
      });
      await appendPurchases(newRows);
      return textResult({ added_count: newRows.length, purchases: newRows });
    }
  );

  // 20. update_purchase
  server.registerTool(
    'update_purchase',
    {
      description:
        'Update a purchase (status, delivery date, tracking, return/warranty windows, credits_note, linked_id). Automatically recomputes return_by and warranty_until.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        id: z.string().trim().min(1).optional(),
        order_number: z.string().trim().min(1).max(100).optional(),
        item_query: z.string().trim().min(1).max(200).optional(),
        item: z.string().trim().min(1).max(200).optional(),
        store: z.string().trim().max(100).optional(),
        order_date: DATE_YYYY_MM_DD.optional(),
        total: z.number().finite().nonnegative().max(1_000_000).optional(),
        currency: z.string().trim().min(3).max(5).optional(),
        payment_last4: LAST4_SCHEMA,
        status: PURCHASE_STATUS_ENUM.optional(),
        carrier: z.string().trim().max(60).optional(),
        tracking_number: z.string().trim().max(120).optional(),
        delivered_date: z.union([DATE_YYYY_MM_DD, z.literal('')]).optional(),
        return_window_days: z.number().int().nonnegative().max(3650).optional(),
        warranty_months: z.number().int().nonnegative().max(600).optional(),
        credits_note: z.string().trim().max(300).optional(),
        linked_id: z.string().trim().max(60).optional(),
        notes: z.string().trim().max(500).optional(),
      },
    },
    async ({ id, order_number, item_query, ...patch }) => {
      if (!id && !order_number && !item_query) {
        return textResult({ error: 'Provide id, order_number, or item_query.' }, true);
      }
      const all = await getAllPurchases();
      let target = null;
      if (id) {
        target = all.find((p) => p.id === id);
        if (!target) return textResult({ error: `No purchase found with id "${id}".` }, true);
      } else if (order_number) {
        const matches = all.filter((p) => p.order_number.toLowerCase() === order_number.trim().toLowerCase());
        if (matches.length === 1) target = matches[0];
        else if (matches.length === 0) {
          return textResult({ error: `No purchase found with order_number "${order_number}".` }, true);
        } else {
          return textResult(
            {
              error: `Multiple purchases share order_number "${order_number}". Specify the exact id.`,
              matches: matches.slice(0, 10).map((m) => ({ id: m.id, item: m.item, status: m.status })),
            },
            true
          );
        }
      } else {
        const q = item_query.trim().toLowerCase();
        const matches = all.filter((p) => p.item.toLowerCase().includes(q));
        if (matches.length === 0) {
          return textResult({ error: `No purchase found matching "${item_query}".` }, true);
        }
        if (matches.length > 1) {
          const exact = matches.filter((m) => m.item.toLowerCase() === q);
          if (exact.length === 1) target = exact[0];
          else {
            return textResult(
              {
                error: `Multiple purchases match "${item_query}". Specify the exact id.`,
                matches: matches.slice(0, 10).map((m) => ({ id: m.id, item: m.item, order_date: m.order_date })),
              },
              true
            );
          }
        } else {
          target = matches[0];
        }
      }

      const merged = {
        ...target,
        ...(patch.item !== undefined ? { item: patch.item } : {}),
        ...(patch.store !== undefined ? { store: patch.store } : {}),
        ...(patch.order_date !== undefined ? { order_date: patch.order_date } : {}),
        ...(patch.total !== undefined ? { total: patch.total } : {}),
        ...(patch.currency !== undefined ? { currency: patch.currency.toUpperCase() } : {}),
        ...(patch.payment_last4 !== undefined ? { payment_last4: patch.payment_last4 } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.carrier !== undefined ? { carrier: patch.carrier } : {}),
        ...(patch.tracking_number !== undefined ? { tracking_number: patch.tracking_number } : {}),
        ...(patch.delivered_date !== undefined ? { delivered_date: patch.delivered_date } : {}),
        ...(patch.return_window_days !== undefined ? { return_window_days: patch.return_window_days } : {}),
        ...(patch.warranty_months !== undefined ? { warranty_months: patch.warranty_months } : {}),
        ...(patch.credits_note !== undefined ? { credits_note: patch.credits_note } : {}),
        ...(patch.linked_id !== undefined ? { linked_id: patch.linked_id } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
        updated_at: new Date().toISOString(),
      };
      const { return_by, warranty_until } = computePurchaseDerivedDates(merged);
      merged.return_by = return_by;
      merged.warranty_until = warranty_until;

      await updatePurchaseRow(target.rowNumber, target.id, merged);
      return textResult({ updated: true, purchase: merged });
    }
  );

  // 21. list_purchases
  server.registerTool(
    'list_purchases',
    {
      description: 'List purchases filtered by status, store, or keyword.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        status: z.enum(['ordered', 'shipped', 'delivered', 'returned', 'cancelled', 'all']).default('all'),
        store: z.string().trim().min(1).max(100).optional(),
        query: z.string().trim().min(1).max(200).optional(),
        limit: z.number().int().positive().max(200).default(100),
      },
    },
    async ({ status, store, query, limit }) => {
      const all = await getAllPurchases();
      const storeFilter = store ? store.trim().toLowerCase() : null;
      const q = query ? query.trim().toLowerCase() : null;

      const filtered = all
        .filter((p) => {
          if (status !== 'all' && p.status !== status) return false;
          if (storeFilter && !p.store.toLowerCase().includes(storeFilter)) return false;
          if (q) {
            const hay = `${p.item} ${p.store} ${p.order_number} ${p.credits_note} ${p.notes}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        })
        .sort((a, b) => (b.order_date || '').localeCompare(a.order_date || ''));

      return textResult({
        total_matching: filtered.length,
        returned: Math.min(filtered.length, limit),
        purchases: filtered.slice(0, limit),
      });
    }
  );

  // 22. get_purchase_alerts
  server.registerTool(
    'get_purchase_alerts',
    {
      description:
        'Check purchase alerts in America/Toronto time: return windows closing, warranties ending, credits_note dates, and orders not delivered after 21 days.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        days_ahead: z.number().int().min(1).max(365).default(14),
      },
    },
    async ({ days_ahead }) => {
      const all = await getAllPurchases();
      const today = getTorontoToday();
      const cutoff = addDaysToYyyyMmDd(today, days_ahead);
      const staleOrderCutoff = addDaysToYyyyMmDd(today, -21);

      const returnWindowsClosing = [];
      const warrantiesEnding = [];
      const creditsNoteDates = [];
      const notDeliveredOver21d = [];

      for (const p of all) {
        if (p.status === 'returned' || p.status === 'cancelled') continue;

        if (p.return_by && p.return_by >= today && p.return_by <= cutoff) {
          returnWindowsClosing.push({
            id: p.id,
            item: p.item,
            store: p.store,
            return_by: p.return_by,
            status: p.status,
          });
        }
        if (p.warranty_until && p.warranty_until >= today && p.warranty_until <= cutoff) {
          warrantiesEnding.push({
            id: p.id,
            item: p.item,
            store: p.store,
            warranty_until: p.warranty_until,
          });
        }
        if (p.credits_note) {
          const dates = p.credits_note.match(/\b\d{4}-\d{2}-\d{2}\b/g) || [];
          const matchingDates = dates.filter((d) => d >= today && d <= cutoff);
          if (matchingDates.length > 0 || dates.length > 0) {
            creditsNoteDates.push({
              id: p.id,
              item: p.item,
              store: p.store,
              credits_note: p.credits_note,
              dates_in_window: matchingDates,
            });
          }
        }
        if ((p.status === 'ordered' || p.status === 'shipped') && p.order_date && p.order_date <= staleOrderCutoff) {
          notDeliveredOver21d.push({
            id: p.id,
            item: p.item,
            store: p.store,
            order_number: p.order_number,
            order_date: p.order_date,
            status: p.status,
            tracking_number: p.tracking_number || undefined,
          });
        }
      }

      return textResult({
        as_of_toronto: today,
        days_ahead,
        cutoff_date: cutoff,
        return_windows_closing: returnWindowsClosing,
        warranties_ending: warrantiesEnding,
        credits_note_dates: creditsNoteDates,
        not_delivered_after_21_days: notDeliveredOver21d,
      });
    }
  );

  // 23. add_subscriptions
  server.registerTool(
    'add_subscriptions',
    {
      description:
        'Batch-add recurring subscriptions/memberships to the subscriptions worksheet. Store card last4 only.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        items: z
          .array(
            z.object({
              service: z.string().trim().min(1).max(200),
              plan: z.string().trim().max(100).optional(),
              price: z.number().finite().nonnegative().max(100_000),
              currency: z.string().trim().min(3).max(5).optional(),
              billing_cycle: SUB_BILLING_ENUM.default('monthly'),
              next_renewal: DATE_YYYY_MM_DD.optional(),
              auto_renew: z.boolean().default(true),
              payment_last4: LAST4_SCHEMA,
              cancel_url: z.string().trim().max(300).optional(),
              status: SUB_STATUS_ENUM.default('active'),
              decision: SUB_DECISION_ENUM.default('keep'),
              notes: z.string().trim().max(500).optional(),
            })
          )
          .min(1)
          .max(50),
      },
    },
    async ({ items }) => {
      const nowIso = new Date().toISOString();
      const newRows = items.map((input) => ({
        id: crypto.randomUUID().slice(0, 12),
        service: input.service,
        plan: input.plan || '',
        price: input.price,
        currency: input.currency ? input.currency.toUpperCase() : '',
        billing_cycle: input.billing_cycle,
        next_renewal: input.next_renewal || '',
        auto_renew: input.auto_renew,
        payment_last4: input.payment_last4 || '',
        cancel_url: input.cancel_url || '',
        status: input.status,
        decision: input.decision,
        notes: input.notes || '',
        added_at: nowIso,
        updated_at: nowIso,
      }));
      await appendSubscriptions(newRows);
      return textResult({ added_count: newRows.length, subscriptions: newRows });
    }
  );

  // 24. update_subscription
  server.registerTool(
    'update_subscription',
    {
      description:
        'Update a subscription (price, next_renewal, auto_renew, status, decision, notes). No hard deletes.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        id: z.string().trim().min(1).optional(),
        service_query: z.string().trim().min(1).max(200).optional(),
        service: z.string().trim().min(1).max(200).optional(),
        plan: z.string().trim().max(100).optional(),
        price: z.number().finite().nonnegative().max(100_000).optional(),
        currency: z.string().trim().min(3).max(5).optional(),
        billing_cycle: SUB_BILLING_ENUM.optional(),
        next_renewal: z.union([DATE_YYYY_MM_DD, z.literal('')]).optional(),
        auto_renew: z.boolean().optional(),
        payment_last4: LAST4_SCHEMA,
        cancel_url: z.string().trim().max(300).optional(),
        status: SUB_STATUS_ENUM.optional(),
        decision: SUB_DECISION_ENUM.optional(),
        notes: z.string().trim().max(500).optional(),
      },
    },
    async ({ id, service_query, ...patch }) => {
      if (!id && !service_query) {
        return textResult({ error: 'Provide either id or service_query.' }, true);
      }
      const all = await getAllSubscriptions();
      let target = null;
      if (id) {
        target = all.find((s) => s.id === id);
        if (!target) return textResult({ error: `No subscription found with id "${id}".` }, true);
      } else {
        const q = service_query.trim().toLowerCase();
        const matches = all.filter((s) => s.service.toLowerCase().includes(q));
        if (matches.length === 0) {
          return textResult({ error: `No subscription found matching "${service_query}".` }, true);
        }
        if (matches.length > 1) {
          const exact = matches.filter((m) => m.service.toLowerCase() === q);
          if (exact.length === 1) target = exact[0];
          else {
            return textResult(
              {
                error: `Multiple subscriptions match "${service_query}". Specify the exact id.`,
                matches: matches.slice(0, 10).map((m) => ({ id: m.id, service: m.service, plan: m.plan, status: m.status })),
              },
              true
            );
          }
        } else {
          target = matches[0];
        }
      }

      const updated = {
        ...target,
        ...(patch.service !== undefined ? { service: patch.service } : {}),
        ...(patch.plan !== undefined ? { plan: patch.plan } : {}),
        ...(patch.price !== undefined ? { price: patch.price } : {}),
        ...(patch.currency !== undefined ? { currency: patch.currency.toUpperCase() } : {}),
        ...(patch.billing_cycle !== undefined ? { billing_cycle: patch.billing_cycle } : {}),
        ...(patch.next_renewal !== undefined ? { next_renewal: patch.next_renewal } : {}),
        ...(patch.auto_renew !== undefined ? { auto_renew: patch.auto_renew } : {}),
        ...(patch.payment_last4 !== undefined ? { payment_last4: patch.payment_last4 } : {}),
        ...(patch.cancel_url !== undefined ? { cancel_url: patch.cancel_url } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.decision !== undefined ? { decision: patch.decision } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
        updated_at: new Date().toISOString(),
      };
      await updateSubscriptionRow(target.rowNumber, target.id, updated);
      return textResult({ updated: true, subscription: updated });
    }
  );

  // 25. list_subscriptions
  server.registerTool(
    'list_subscriptions',
    {
      description: 'List subscriptions filtered by status, decision, billing_cycle, or keyword.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        status: z.enum(['active', 'trial', 'paused', 'cancelled', 'all']).default('all'),
        decision: z.enum(['keep', 'review', 'cancel', 'all']).default('all'),
        billing_cycle: z.enum(['monthly', 'yearly', 'other', 'all']).default('all'),
        query: z.string().trim().min(1).max(200).optional(),
        limit: z.number().int().positive().max(200).default(100),
      },
    },
    async ({ status, decision, billing_cycle, query, limit }) => {
      const all = await getAllSubscriptions();
      const q = query ? query.trim().toLowerCase() : null;
      const filtered = all.filter((s) => {
        if (status !== 'all' && s.status !== status) return false;
        if (decision !== 'all' && s.decision !== decision) return false;
        if (billing_cycle !== 'all' && s.billing_cycle !== billing_cycle) return false;
        if (q) {
          const hay = `${s.service} ${s.plan} ${s.notes}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      return textResult({
        total_matching: filtered.length,
        returned: Math.min(filtered.length, limit),
        subscriptions: filtered.slice(0, limit),
      });
    }
  );

  // 26. get_subscription_report
  server.registerTool(
    'get_subscription_report',
    {
      description:
        'Report upcoming subscription renewals in America/Toronto time, monthly + yearly totals per currency, and items marked decision=review or cancel.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        days_ahead: z.number().int().min(1).max(365).default(30),
      },
    },
    async ({ days_ahead }) => {
      const all = await getAllSubscriptions();
      const today = getTorontoToday();
      const cutoff = addDaysToYyyyMmDd(today, days_ahead);

      const upcomingRenewals = [];
      const totalsByCurrency = {};
      const flaggedDecision = [];

      for (const s of all) {
        const isLive = s.status === 'active' || s.status === 'trial';
        if (isLive) {
          const cur = s.currency || 'UNKNOWN';
          if (!totalsByCurrency[cur]) {
            totalsByCurrency[cur] = { monthly_equivalent: 0, yearly_equivalent: 0, active_count: 0 };
          }
          totalsByCurrency[cur].active_count += 1;
          if (s.billing_cycle === 'monthly') {
            totalsByCurrency[cur].monthly_equivalent += s.price;
            totalsByCurrency[cur].yearly_equivalent += s.price * 12;
          } else if (s.billing_cycle === 'yearly') {
            totalsByCurrency[cur].monthly_equivalent += s.price / 12;
            totalsByCurrency[cur].yearly_equivalent += s.price;
          }
          if (s.next_renewal && s.next_renewal >= today && s.next_renewal <= cutoff) {
            upcomingRenewals.push({
              id: s.id,
              service: s.service,
              plan: s.plan,
              price: s.price,
              currency: cur,
              next_renewal: s.next_renewal,
              auto_renew: s.auto_renew,
              decision: s.decision,
            });
          }
        }
        if (s.status !== 'cancelled' && (s.decision === 'review' || s.decision === 'cancel')) {
          flaggedDecision.push({
            id: s.id,
            service: s.service,
            plan: s.plan,
            price: s.price,
            currency: s.currency || 'UNKNOWN',
            billing_cycle: s.billing_cycle,
            decision: s.decision,
            cancel_url: s.cancel_url || undefined,
          });
        }
      }

      for (const cur of Object.keys(totalsByCurrency)) {
        totalsByCurrency[cur].monthly_equivalent = Number(totalsByCurrency[cur].monthly_equivalent.toFixed(2));
        totalsByCurrency[cur].yearly_equivalent = Number(totalsByCurrency[cur].yearly_equivalent.toFixed(2));
      }

      upcomingRenewals.sort((a, b) => a.next_renewal.localeCompare(b.next_renewal));

      return textResult({
        as_of_toronto: today,
        days_ahead,
        cutoff_date: cutoff,
        upcoming_renewals: upcomingRenewals,
        totals_by_currency: totalsByCurrency,
        review_or_cancel: flaggedDecision,
      });
    }
  );

  // 27. add_care_entries
  server.registerTool(
    'add_care_entries',
    {
      description:
        'Batch-add household care log entries (temperature, medication, symptom, fluids, note, call) for family members to the care_log worksheet.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        items: z
          .array(
            z.object({
              person: z.string().trim().min(1).max(100),
              logged_at: z.string().trim().min(1).max(50).optional(),
              type: CARE_TYPE_ENUM,
              value: z.union([z.string().trim().max(200), z.number()]).optional(),
              unit: z.string().trim().max(40).optional(),
              medication: z.string().trim().max(200).optional(),
              dose: z.string().trim().max(100).optional(),
              notes: z.string().trim().max(1000).optional(),
              episode: z.string().trim().max(100).optional(),
              status: CARE_STATUS_ENUM.default('active'),
            })
          )
          .min(1)
          .max(50),
      },
    },
    async ({ items }) => {
      const nowIso = new Date().toISOString();
      const defaultLoggedAt = getTorontoIsoNow();
      const newRows = [];
      for (let i = 0; i < items.length; i++) {
        const input = items[i];
        const loggedAt = input.logged_at || defaultLoggedAt;
        if (Number.isNaN(Date.parse(loggedAt))) {
          return textResult(
            { error: `Invalid logged_at timestamp at items[${i}]: "${loggedAt}".` },
            true
          );
        }
        newRows.push({
          id: crypto.randomUUID().slice(0, 12),
          person: input.person,
          logged_at: loggedAt,
          type: input.type,
          value: input.value === undefined ? '' : String(input.value),
          unit: input.unit || '',
          medication: input.medication || '',
          dose: input.dose || '',
          notes: input.notes || '',
          episode: input.episode || '',
          status: input.status,
          added_at: nowIso,
          updated_at: nowIso,
        });
      }
      await appendCareEntries(newRows);
      return textResult({ added_count: newRows.length, care_entries: newRows });
    }
  );

  // 28. update_care_entry
  server.registerTool(
    'update_care_entry',
    {
      description:
        'Update an existing care_log entry by id (e.g. fix logged_at, dose, notes, episode, or archive). No hard deletes.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        id: z.string().trim().min(1),
        person: z.string().trim().min(1).max(100).optional(),
        logged_at: z.string().trim().min(1).max(50).optional(),
        type: CARE_TYPE_ENUM.optional(),
        value: z.union([z.string().trim().max(200), z.number()]).optional(),
        unit: z.string().trim().max(40).optional(),
        medication: z.string().trim().max(200).optional(),
        dose: z.string().trim().max(100).optional(),
        notes: z.string().trim().max(1000).optional(),
        episode: z.string().trim().max(100).optional(),
        status: CARE_STATUS_ENUM.optional(),
      },
    },
    async ({ id, ...patch }) => {
      const hasPatch = Object.values(patch).some((v) => v !== undefined);
      if (!hasPatch) {
        return textResult({ error: 'Provide at least one field to update.' }, true);
      }
      if (patch.logged_at !== undefined && Number.isNaN(Date.parse(patch.logged_at))) {
        return textResult({ error: `Invalid logged_at timestamp: "${patch.logged_at}".` }, true);
      }
      const all = await getAllCareEntries();
      const target = all.find((c) => c.id === id);
      if (!target) {
        return textResult({ error: `No care entry found with id "${id}".` }, true);
      }
      const updated = {
        ...target,
        ...(patch.person !== undefined ? { person: patch.person } : {}),
        ...(patch.logged_at !== undefined ? { logged_at: patch.logged_at } : {}),
        ...(patch.type !== undefined ? { type: patch.type } : {}),
        ...(patch.value !== undefined ? { value: String(patch.value) } : {}),
        ...(patch.unit !== undefined ? { unit: patch.unit } : {}),
        ...(patch.medication !== undefined ? { medication: patch.medication } : {}),
        ...(patch.dose !== undefined ? { dose: patch.dose } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
        ...(patch.episode !== undefined ? { episode: patch.episode } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        updated_at: new Date().toISOString(),
      };
      await updateCareEntryRow(target.rowNumber, target.id, updated);
      return textResult({ updated: true, care_entry: updated });
    }
  );

  // 29. list_care_entries
  server.registerTool(
    'list_care_entries',
    {
      description:
        'List household care_log entries, optionally filtered by person, episode, type, status, or since (YYYY-MM-DD or ISO timestamp).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        person: z.string().trim().min(1).max(100).optional(),
        episode: z.string().trim().min(1).max(100).optional(),
        type: CARE_TYPE_ENUM.optional(),
        since: z.string().trim().min(1).max(50).optional(),
        status: z.enum(['active', 'archived', 'all']).default('active'),
        limit: z.number().int().positive().max(200).default(50),
      },
    },
    async ({ person, episode, type, since, status, limit }) => {
      let sinceMs = null;
      let sinceDateOnly = null;
      if (since) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(since)) {
          sinceDateOnly = since;
        } else {
          const parsed = Date.parse(since);
          if (Number.isNaN(parsed)) {
            return textResult({ error: `Invalid since value: "${since}".` }, true);
          }
          sinceMs = parsed;
        }
      }

      const all = await getAllCareEntries();
      const pFilter = person ? person.trim().toLowerCase() : null;
      const eFilter = episode ? episode.trim().toLowerCase() : null;

      const filtered = all.filter((c) => {
        if (status !== 'all' && c.status !== status) return false;
        if (pFilter && c.person.trim().toLowerCase() !== pFilter) return false;
        if (eFilter && c.episode.trim().toLowerCase() !== eFilter) return false;
        if (type && c.type !== type) return false;
        if (sinceDateOnly) {
          const ms = Date.parse(c.logged_at);
          if (Number.isFinite(ms)) {
            if (getTorontoToday(new Date(ms)) < sinceDateOnly) return false;
          } else if (c.logged_at.slice(0, 10) < sinceDateOnly) {
            return false;
          }
        } else if (sinceMs !== null) {
          const ms = Date.parse(c.logged_at);
          if (!Number.isFinite(ms) || ms < sinceMs) return false;
        }
        return true;
      });

      filtered.sort((a, b) => {
        const ma = Date.parse(a.logged_at) || Date.parse(a.added_at) || 0;
        const mb = Date.parse(b.logged_at) || Date.parse(b.added_at) || 0;
        return mb - ma;
      });

      return textResult({
        total_matching: filtered.length,
        returned: Math.min(filtered.length, limit),
        care_entries: filtered.slice(0, limit),
      });
    }
  );

  // 30. get_dose_status
  server.registerTool(
    'get_dose_status',
    {
      description:
        'Pure read over the rolling 24h America/Toronto window for medication entries: returns doses_taken, last_dose_at, next_allowed_at, and can_take_now. Never provides medical advice.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        person: z.string().trim().min(1).max(100),
        medication: z.string().trim().min(1).max(200),
        max_per_24h: z.number().int().positive().max(100),
        min_hours_between: z.number().nonnegative().max(168),
      },
    },
    async ({ person, medication, max_per_24h, min_hours_between }) => {
      const all = await getAllCareEntries();
      return textResult(
        computeDoseStatus(all, { person, medication, max_per_24h, min_hours_between })
      );
    }
  );

  // 31. add_journal_entries
  server.registerTool(
    'add_journal_entries',
    {
      description:
        'Batch-add personal journal, reading, learning, or idea entries to the journal worksheet. entry_date defaults to today in America/Toronto.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        items: z
          .array(
            z.object({
              entry_date: DATE_YYYY_MM_DD.optional(),
              kind: JOURNAL_KIND_ENUM.default('journal'),
              title: z.string().trim().min(1).max(200),
              body: z.string().trim().max(5000).optional(),
              mood: z.number().int().min(1).max(5).optional(),
              tags: z.string().trim().max(300).optional(),
              source: z.string().trim().max(200).optional(),
              progress: z.string().trim().max(100).optional(),
              status: JOURNAL_STATUS_ENUM.default('active'),
            })
          )
          .min(1)
          .max(50),
      },
    },
    async ({ items }) => {
      const nowIso = new Date().toISOString();
      const todayToronto = getTorontoToday();
      const newRows = items.map((input) => ({
        id: crypto.randomUUID().slice(0, 12),
        entry_date: input.entry_date || todayToronto,
        kind: input.kind,
        title: input.title,
        body: input.body || '',
        mood: input.mood ?? null,
        tags: input.tags || '',
        source: input.source || '',
        progress: input.progress || '',
        status: input.status,
        added_at: nowIso,
        updated_at: nowIso,
      }));
      await appendJournalEntries(newRows);
      return textResult({ added_count: newRows.length, journal_entries: newRows });
    }
  );

  // 32. update_journal_entry
  server.registerTool(
    'update_journal_entry',
    {
      description:
        'Update a journal entry by id (title, body, mood 1-5, tags, source, progress, kind, entry_date, or status active/archived). No hard deletes.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        id: z.string().trim().min(1),
        entry_date: DATE_YYYY_MM_DD.optional(),
        kind: JOURNAL_KIND_ENUM.optional(),
        title: z.string().trim().min(1).max(200).optional(),
        body: z.string().trim().max(5000).optional(),
        mood: z.number().int().min(1).max(5).nullable().optional(),
        tags: z.string().trim().max(300).optional(),
        source: z.string().trim().max(200).optional(),
        progress: z.string().trim().max(100).optional(),
        status: JOURNAL_STATUS_ENUM.optional(),
      },
    },
    async ({ id, ...patch }) => {
      const hasPatch = Object.values(patch).some((v) => v !== undefined);
      if (!hasPatch) {
        return textResult({ error: 'Provide at least one field to update.' }, true);
      }
      const all = await getAllJournalEntries();
      const target = all.find((j) => j.id === id);
      if (!target) {
        return textResult({ error: `No journal entry found with id "${id}".` }, true);
      }
      const updated = {
        ...target,
        ...(patch.entry_date !== undefined ? { entry_date: patch.entry_date } : {}),
        ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.body !== undefined ? { body: patch.body } : {}),
        ...(patch.mood !== undefined ? { mood: patch.mood } : {}),
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        ...(patch.source !== undefined ? { source: patch.source } : {}),
        ...(patch.progress !== undefined ? { progress: patch.progress } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        updated_at: new Date().toISOString(),
      };
      await updateJournalEntryRow(target.rowNumber, target.id, updated);
      return textResult({ updated: true, journal_entry: updated });
    }
  );

  // 33. list_journal_entries
  server.registerTool(
    'list_journal_entries',
    {
      description:
        'List journal/reading/learning/idea entries filtered by kind, tag, keyword query (searches title/body/tags), since/until (YYYY-MM-DD), and status.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        kind: JOURNAL_KIND_ENUM.optional(),
        tag: z.string().trim().min(1).max(100).optional(),
        query: z.string().trim().min(1).max(200).optional(),
        since: DATE_YYYY_MM_DD.optional(),
        until: DATE_YYYY_MM_DD.optional(),
        status: z.enum(['active', 'archived', 'all']).default('active'),
        limit: z.number().int().positive().max(200).default(50),
      },
    },
    async ({ kind, tag, query, since, until, status, limit }) => {
      const all = await getAllJournalEntries();
      const tagFilter = tag ? tag.trim().toLowerCase() : null;
      const q = query ? query.trim().toLowerCase() : null;

      const filtered = all.filter((j) => {
        if (status !== 'all' && j.status !== status) return false;
        if (kind && j.kind !== kind) return false;
        if (since && (!j.entry_date || j.entry_date < since)) return false;
        if (until && (!j.entry_date || j.entry_date > until)) return false;
        if (tagFilter && !j.tags.toLowerCase().includes(tagFilter)) return false;
        if (q) {
          const hay = `${j.title} ${j.body} ${j.tags}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      filtered.sort((a, b) => {
        const dCmp = (b.entry_date || '').localeCompare(a.entry_date || '');
        if (dCmp !== 0) return dCmp;
        return (b.added_at || '').localeCompare(a.added_at || '');
      });

      return textResult({
        total_matching: filtered.length,
        returned: Math.min(filtered.length, limit),
        journal_entries: filtered.slice(0, limit),
      });
    }
  );

  // 34. add_books
  server.registerTool(
    'add_books',
    {
      description:
        'Batch-add up to 50 books (physical or digital) to the books worksheet with format, location, reading status, keep/cull decision, page progress, and last_summary.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        items: z
          .array(
            z.object({
              title: z.string().trim().min(1).max(300),
              author: z.string().trim().max(200).optional(),
              format: BOOK_FORMAT_ENUM.default('other'),
              location: z.string().trim().max(200).optional(),
              status: BOOK_STATUS_ENUM.default('unread'),
              decision: BOOK_DECISION_ENUM.default('keep'),
              current_page: z.number().int().min(0).max(50000).optional(),
              total_pages: z.number().int().min(0).max(50000).optional(),
              percent: z.number().min(0).max(100).optional(),
              current_chapter: z.string().trim().max(100).optional(),
              last_read_at: DATE_YYYY_MM_DD.optional(),
              last_summary: z.string().trim().max(1000).optional(),
              rating: z.number().int().min(1).max(5).optional(),
              tags: z.string().trim().max(300).optional(),
              notes: z.string().trim().max(1000).optional(),
            })
          )
          .min(1)
          .max(50),
      },
    },
    async ({ items }) => {
      const nowIso = new Date().toISOString();
      const todayToronto = getTorontoToday();
      const newRows = items.map((input) => {
        const hasProgressOrSummary =
          input.current_page !== undefined ||
          input.percent !== undefined ||
          input.current_chapter !== undefined ||
          input.last_summary !== undefined;
        const pct = computeBookPercent({
          current_page: input.current_page,
          total_pages: input.total_pages,
          percent: input.percent,
        });
        return {
          id: crypto.randomUUID().slice(0, 12),
          title: input.title,
          author: input.author || '',
          format: input.format,
          location: input.location || '',
          status: input.status,
          decision: input.decision,
          current_page: input.current_page ?? null,
          total_pages: input.total_pages ?? null,
          percent: pct,
          current_chapter: input.current_chapter || '',
          last_read_at: input.last_read_at || (hasProgressOrSummary ? todayToronto : ''),
          last_summary: input.last_summary || '',
          rating: input.rating ?? null,
          tags: input.tags || '',
          notes: input.notes || '',
          added_at: nowIso,
          updated_at: nowIso,
        };
      });
      await appendBooks(newRows);
      return textResult({ added_count: newRows.length, books: newRows });
    }
  );

  // 35. update_book
  server.registerTool(
    'update_book',
    {
      description:
        'Update a book by id or title_query (progress, chapter, last_summary, status, decision, location, rating, tags, notes). Auto-computes percent and auto-stamps last_read_at (America/Toronto) when progress or last_summary is updated.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        id: z.string().trim().min(1).optional(),
        title_query: z.string().trim().min(1).max(300).optional(),
        title: z.string().trim().min(1).max(300).optional(),
        author: z.string().trim().max(200).optional(),
        format: BOOK_FORMAT_ENUM.optional(),
        location: z.string().trim().max(200).optional(),
        status: BOOK_STATUS_ENUM.optional(),
        decision: BOOK_DECISION_ENUM.optional(),
        current_page: z.number().int().min(0).max(50000).optional(),
        total_pages: z.number().int().min(0).max(50000).optional(),
        percent: z.number().min(0).max(100).optional(),
        current_chapter: z.string().trim().max(100).optional(),
        last_read_at: DATE_YYYY_MM_DD.optional(),
        last_summary: z.string().trim().max(1000).optional(),
        rating: z.number().int().min(1).max(5).nullable().optional(),
        tags: z.string().trim().max(300).optional(),
        notes: z.string().trim().max(1000).optional(),
      },
    },
    async ({ id, title_query, ...patch }) => {
      if (!id && !title_query) {
        return textResult({ error: 'Provide either id or title_query.' }, true);
      }
      const hasPatch = Object.values(patch).some((v) => v !== undefined);
      if (!hasPatch) {
        return textResult({ error: 'Provide at least one field to update.' }, true);
      }

      const all = await getAllBooks();
      let target = null;
      if (id) {
        target = all.find((b) => b.id === id);
        if (!target) return textResult({ error: `No book found with id "${id}".` }, true);
      } else {
        const q = title_query.trim().toLowerCase();
        const matches = all.filter((b) => b.title.toLowerCase().includes(q));
        if (matches.length === 0) {
          return textResult({ error: `No book found matching "${title_query}".` }, true);
        }
        if (matches.length > 1) {
          const exact = matches.filter((m) => m.title.toLowerCase() === q);
          if (exact.length === 1) target = exact[0];
          else {
            return textResult(
              {
                error: `Multiple books match "${title_query}". Specify the exact id.`,
                matches: matches.slice(0, 10).map((m) => ({
                  id: m.id,
                  title: m.title,
                  author: m.author,
                  format: m.format,
                  status: m.status,
                })),
              },
              true
            );
          }
        } else {
          target = matches[0];
        }
      }

      const nextCurrentPage =
        patch.current_page !== undefined ? patch.current_page : target.current_page;
      const nextTotalPages =
        patch.total_pages !== undefined ? patch.total_pages : target.total_pages;

      let nextPercent = target.percent;
      if (patch.percent !== undefined) {
        nextPercent = computeBookPercent({ percent: patch.percent });
      } else if (patch.current_page !== undefined || patch.total_pages !== undefined) {
        const computed = computeBookPercent({
          current_page: nextCurrentPage,
          total_pages: nextTotalPages,
        });
        if (computed !== null) nextPercent = computed;
      }

      const progressOrSummaryUpdated =
        patch.current_page !== undefined ||
        patch.total_pages !== undefined ||
        patch.percent !== undefined ||
        patch.current_chapter !== undefined ||
        patch.last_summary !== undefined;

      const nextLastReadAt =
        patch.last_read_at !== undefined
          ? patch.last_read_at
          : progressOrSummaryUpdated
            ? getTorontoToday()
            : target.last_read_at;

      const updated = {
        ...target,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.author !== undefined ? { author: patch.author } : {}),
        ...(patch.format !== undefined ? { format: patch.format } : {}),
        ...(patch.location !== undefined ? { location: patch.location } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.decision !== undefined ? { decision: patch.decision } : {}),
        current_page: nextCurrentPage,
        total_pages: nextTotalPages,
        percent: nextPercent,
        ...(patch.current_chapter !== undefined ? { current_chapter: patch.current_chapter } : {}),
        last_read_at: nextLastReadAt,
        ...(patch.last_summary !== undefined ? { last_summary: patch.last_summary } : {}),
        ...(patch.rating !== undefined ? { rating: patch.rating } : {}),
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
        updated_at: new Date().toISOString(),
      };
      await updateBookRow(target.rowNumber, target.id, updated);
      return textResult({ updated: true, book: updated });
    }
  );

  // 36. list_books
  server.registerTool(
    'list_books',
    {
      description:
        'List books from the books worksheet filtered by status, decision, format, location, tag, or keyword query (searches title/author/tags/notes/last_summary).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        status: BOOK_STATUS_ENUM.optional(),
        decision: BOOK_DECISION_ENUM.optional(),
        format: BOOK_FORMAT_ENUM.optional(),
        location: z.string().trim().min(1).max(200).optional(),
        tag: z.string().trim().min(1).max(100).optional(),
        query: z.string().trim().min(1).max(200).optional(),
        limit: z.number().int().positive().max(200).default(100),
      },
    },
    async ({ status, decision, format, location, tag, query, limit }) => {
      const all = await getAllBooks();
      const locFilter = location ? location.trim().toLowerCase() : null;
      const tagFilter = tag ? tag.trim().toLowerCase() : null;
      const q = query ? query.trim().toLowerCase() : null;

      const filtered = all.filter((b) => {
        if (status && b.status !== status) return false;
        if (decision && b.decision !== decision) return false;
        if (format && b.format !== format) return false;
        if (locFilter && !b.location.toLowerCase().includes(locFilter)) return false;
        if (tagFilter && !b.tags.toLowerCase().includes(tagFilter)) return false;
        if (q) {
          const hay = `${b.title} ${b.author} ${b.tags} ${b.notes} ${b.last_summary}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      const byStatus = {};
      const byDecision = {};
      const byFormat = {};
      for (const b of filtered) {
        byStatus[b.status] = (byStatus[b.status] || 0) + 1;
        byDecision[b.decision] = (byDecision[b.decision] || 0) + 1;
        byFormat[b.format] = (byFormat[b.format] || 0) + 1;
      }

      return textResult({
        total_matching: filtered.length,
        returned: Math.min(filtered.length, limit),
        by_status: byStatus,
        by_decision: byDecision,
        by_format: byFormat,
        books: filtered.slice(0, limit),
      });
    }
  );

  return server;
}

function timingSafeBearerMatch(authHeader, expectedToken) {
  const expected = `Bearer ${expectedToken}`;
  const a = crypto.createHash('sha256').update(authHeader || '').digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const rawPort = process.env.PORT;
  if (rawPort !== undefined && rawPort !== '') {
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[vault] Invalid PORT="${rawPort}". Must be an integer 1..65535.`);
    process.exit(1);
  }

  const { mcpAuthToken } = getCredentials();
  const allowDevNoAuth = process.env.ALLOW_UNAUTHENTICATED_DEV === '1';
  if (!mcpAuthToken && !allowDevNoAuth) {
    console.error(
      '[vault] Refusing to start HTTP mode without MCP_AUTH_TOKEN (set ALLOW_UNAUTHENTICATED_DEV=1 for local dev).'
    );
    process.exit(1);
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);

      if (req.method === 'GET' && (url.pathname === '/healthz' || url.pathname === '/health')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (mcpAuthToken && (await handleOAuthRoutes(req, res, url, { mcpAuthToken, fallbackPort: port }))) {
        return;
      }

      if (url.pathname !== '/mcp') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not Found' }));
        return;
      }

      if (mcpAuthToken && !verifyMcpBearerToken(req.headers.authorization, mcpAuthToken)) {
        const origin = getPublicOrigin(req, port);
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      if (req.method !== 'POST') {
        res.writeHead(405, {
          'Content-Type': 'application/json',
          Allow: 'POST',
        });
        res.end(JSON.stringify({ error: 'Method Not Allowed. Use POST /mcp.' }));
        return;
      }

      const mcpServer = createVaultServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      res.on('close', () => {
        transport.close().catch(() => {});
        mcpServer.close().catch(() => {});
      });
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      if (err instanceof TypeError && String(err.message).includes('Invalid URL')) {
        if (!res.headersSent) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Bad Request: Invalid URL' }));
        }
        return;
      }
      console.error('[mcp-http] Error handling request:', err?.message || err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal Server Error' }));
      }
    }
  });

  httpServer.requestTimeout = 30_000;
  httpServer.headersTimeout = 10_000;
  httpServer.on('error', (err) => {
    console.error('[mcp-http] Server error:', err?.message || err);
    process.exit(1);
  });

  const shutdown = () => {
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`[vault] HTTP MCP server listening on port ${port} (/mcp)`);
  });
  } else {
    const server = createVaultServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
  }
}
