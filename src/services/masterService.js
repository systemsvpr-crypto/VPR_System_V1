import { supabase, fetchAllRows, fetchAllRowsInChunks, fetchAllRowsWithCount, fetchRangeRowsWithCount } from '../supabase';
import { hasValidQtyPrecision } from '../lib/qty';
import { normalizeGroupKey, isPpBrand, buildProductGroupName } from '../lib/productGrouping';

// Only these godowns read/write product assignments via public.godown_products;
// all other godowns keep using the legacy products.godown_id column.
const MULTI_PRODUCT_GODOWN_NAMES = new Set([
  'darba',
  'dp',
  'dusera',
  'pp',
  'pp godown',
  'pp factory',
]);

export const isMultiProductGodown = (godownOrName) => {
  const name = typeof godownOrName === 'string' ? godownOrName : godownOrName?.name;
  return MULTI_PRODUCT_GODOWN_NAMES.has((name || '').trim().toLowerCase());
};

export const getAllGodownProductLinks = async () => {
  return fetchAllRows(() => supabase
    .from('godown_products')
    .select('id, godown_id, product_id')
    .eq('is_active', true)
    .eq('is_deleted', false));
};

export const getAllGodowns = async () => {
  return fetchAllRows(() => supabase
    .from('godowns')
    .select('*')
    .order('name', { ascending: true }));
};

export const getGodownsPage = async ({ page = 1, pageSize = 50, search = '', typeFilter = 'Own' } = {}) => {
  const from = (Math.max(1, page) - 1) * pageSize;
  const to = from + pageSize - 1;
  const cleanSearch = (search || '').trim();

  const buildQuery = () => {
    let q = supabase
      .from('godowns')
      .select('*', { count: 'exact' })
      .order('name', { ascending: true });
    if (typeFilter === 'Own') {
      q = q.or('godown_type.eq.Own,godown_type.is.null');
    } else if (typeFilter === 'Transporter') {
      q = q.eq('godown_type', 'Transporter');
    }
    if (cleanSearch) {
      q = q.ilike('name', `%${cleanSearch}%`);
    }
    return q;
  };

  const { data, count } = await fetchRangeRowsWithCount(buildQuery, from, to);
  const rows = data || [];
  const multiGodownIds = rows.filter(isMultiProductGodown).map((g) => g.godown_id).filter(Boolean);
  const legacyGodownIds = rows.filter((g) => !isMultiProductGodown(g)).map((g) => g.godown_id).filter(Boolean);

  const productCounts = {};
  if (multiGodownIds.length > 0) {
    const gpRows = multiGodownIds.length <= 150
      ? await fetchAllRows(() => supabase.from('godown_products').select('godown_id').eq('is_active', true).eq('is_deleted', false).in('godown_id', multiGodownIds))
      : await fetchAllRowsInChunks(multiGodownIds, (chunk) => supabase.from('godown_products').select('godown_id').eq('is_active', true).eq('is_deleted', false).in('godown_id', chunk));
    for (const gp of gpRows) {
      if (gp.godown_id) productCounts[gp.godown_id] = (productCounts[gp.godown_id] || 0) + 1;
    }
  }
  if (legacyGodownIds.length > 0) {
    const prodRows = legacyGodownIds.length <= 150
      ? await fetchAllRows(() => supabase.from('products').select('godown_id').in('godown_id', legacyGodownIds))
      : await fetchAllRowsInChunks(legacyGodownIds, (chunk) => supabase.from('products').select('godown_id').in('godown_id', chunk));
    for (const p of prodRows) {
      if (p.godown_id) productCounts[p.godown_id] = (productCounts[p.godown_id] || 0) + 1;
    }
  }
  return { data: rows, total: count || 0, productCounts };
};

export const createGodown = async (name) => {
  const { data, error } = await supabase
    .from('godowns')
    .insert([{ name, is_active: true }])
    .select()
    .single();
  if (error) throw error;
  return data;
};

export const updateGodown = async (godownId, { name, godownType }) => {
  const { data, error } = await supabase
    .from('godowns')
    .update({ name, godown_type: godownType })
    .eq('godown_id', godownId)
    .select()
    .single();
  if (error) throw error;
  return data;
};

export const updateGodownProductAssignments = async (godownId, selectedProductIds = [], previousProductIds = [], godownName = null) => {
  const selectedSet = new Set(selectedProductIds);
  const previousSet = new Set(previousProductIds);

  const toAssign = selectedProductIds.filter(id => !previousSet.has(id));
  const toUnassign = previousProductIds.filter(id => !selectedSet.has(id));
  if (toAssign.length === 0 && toUnassign.length === 0) return;

  let resolvedName = godownName;
  if (resolvedName === null || resolvedName === undefined) {
    const { data: godownRow, error: gErr } = await supabase
      .from('godowns')
      .select('name')
      .eq('godown_id', godownId)
      .maybeSingle();
    if (gErr) throw gErr;
    resolvedName = godownRow?.name || '';
  }

  const chunk = (arr, size = 100) => {
    const res = [];
    for (let i = 0; i < arr.length; i += size) res.push(arr.slice(i, i + size));
    return res;
  };

  if (isMultiProductGodown(resolvedName)) {
    for (const batch of chunk(toUnassign)) {
      if (batch.length === 0) continue;
      const { error } = await supabase
        .from('godown_products')
        .delete()
        .eq('godown_id', godownId)
        .in('product_id', batch)
        .eq('is_deleted', false);
      if (error) throw error;
    }

    if (toAssign.length > 0) {
      const existingRows = await fetchAllRows(() => supabase
        .from('godown_products')
        .select('product_id')
        .eq('godown_id', godownId)
        .eq('is_deleted', false));
      const existingSet = new Set((existingRows || []).map((r) => r.product_id));
      const missingAssign = toAssign.filter((id) => !existingSet.has(id));

      for (const batch of chunk(missingAssign)) {
        if (batch.length === 0) continue;
        const payload = batch.map((product_id) => ({
          godown_id: godownId,
          product_id,
          is_active: true,
        }));
        const { error } = await supabase
          .from('godown_products')
          .insert(payload);
        if (error) throw error;
      }
    }
    return;
  }

  for (const batch of chunk(toUnassign)) {
    if (batch.length === 0) continue;
    const { error } = await supabase
      .from('products')
      .update({ godown_id: null })
      .in('product_id', batch);
    if (error) throw error;
  }

  for (const batch of chunk(toAssign)) {
    if (batch.length === 0) continue;
    const { error } = await supabase
      .from('products')
      .update({ godown_id: godownId })
      .in('product_id', batch);
    if (error) throw error;
  }
};

export const toggleGodownStatus = async (godownId, isActive) => {
  const { error } = await supabase
    .from('godowns')
    .update({ is_active: isActive })
    .eq('godown_id', godownId);
  if (error) throw error;
};

// godown_stock holds one row per (product, godown) pair, so its row count is
// products × godowns — with a few hundred products across a handful of
// godowns this crosses Supabase's 1000-row-per-request cap easily, so it
// must page past it rather than fetch a single unbounded request.
export const getAllProductStock = async () => {
  return fetchAllRows(() => supabase
    .from('godown_stock')
    .select('*'));
};

export const getProductsPage = async ({
  page = 1,
  pageSize = 50,
  search = '',
  godownFilter = 'all',
  transporterFilter = 'all',
  groupingFilter = 'all',
  matchingGroupIds = [],
  all = false,
} = {}) => {
  let allowedProductIds = null;

  if (godownFilter !== 'all') {
    const rows = await fetchAllRows(() =>
      supabase.from('godown_stock').select('product_id').eq('godown_id', godownFilter)
    );
    allowedProductIds = new Set(rows.map((r) => r.product_id).filter(Boolean));
  }
  if (transporterFilter !== 'all') {
    const rows = await fetchAllRows(() =>
      supabase.from('godown_stock').select('product_id').eq('godown_id', transporterFilter)
    );
    const tSet = new Set(rows.map((r) => r.product_id).filter(Boolean));
    allowedProductIds = allowedProductIds
      ? new Set([...allowedProductIds].filter((id) => tSet.has(id)))
      : tSet;
  }

  if (allowedProductIds && allowedProductIds.size === 0) {
    return { data: [], total: 0, stockRows: [] };
  }

  const safeSearch = (search || '').trim().replace(/[,()]/g, ' ').trim();
  const buildBaseQuery = (withGroupJoin = true) => {
    const selectStr = withGroupJoin ? '*, product_groups:group_id(group_id, group_name, rank_rates)' : '*';
    let q = supabase.from('products').select(selectStr, { count: 'exact' }).order('name', { ascending: true });
    if (groupingFilter && groupingFilter !== 'all') {
      q = q.eq('group_id', groupingFilter);
    }
    if (safeSearch) {
      const orParts = [
        `name.ilike.%${safeSearch}%`,
        `unit.ilike.%${safeSearch}%`,
        `product_type.ilike.%${safeSearch}%`,
        `brand_name.ilike.%${safeSearch}%`,
        `category.ilike.%${safeSearch}%`,
        `mux.ilike.%${safeSearch}%`,
      ];
      if (matchingGroupIds.length > 0 && matchingGroupIds.length <= 100) {
        orParts.push(`group_id.in.(${matchingGroupIds.join(',')})`);
      }
      q = q.or(orParts.join(','));
    }
    return q;
  };

  const from = (Math.max(1, page) - 1) * pageSize;
  const to = from + pageSize - 1;

  let products = [];
  let total = 0;

  const runPaged = async (withGroupJoin) => {
    if (allowedProductIds) {
      const ids = [...allowedProductIds];
      if (ids.length <= 150) {
        const buildScoped = () => buildBaseQuery(withGroupJoin).in('product_id', ids);
        const res = all
          ? await fetchAllRowsWithCount(buildScoped)
          : await fetchRangeRowsWithCount(buildScoped, from, to);
        return { data: res.data, total: res.count };
      }
      const matched = await fetchAllRowsInChunks(ids, (chunk) => buildBaseQuery(withGroupJoin).in('product_id', chunk));
      matched.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
      return {
        data: all ? matched : matched.slice(from, to + 1),
        total: matched.length,
      };
    }
    const res = all
      ? await fetchAllRowsWithCount(() => buildBaseQuery(withGroupJoin))
      : await fetchRangeRowsWithCount(() => buildBaseQuery(withGroupJoin), from, to);
    return { data: res.data, total: res.count };
  };

  try {
    const res = await runPaged(true);
    products = res.data || [];
    total = res.total || 0;
  } catch (err) {
    console.warn('Fallback loading paged products without groups:', err);
    const res = await runPaged(false);
    products = res.data || [];
    total = res.total || 0;
  }

  const productIds = products.map((p) => p.product_id).filter(Boolean);
  let stockRows = [];
  if (productIds.length > 0) {
    stockRows = productIds.length <= 150
      ? await fetchAllRows(() => supabase.from('godown_stock').select('*').in('product_id', productIds))
      : await fetchAllRowsInChunks(productIds, (chunk) => supabase.from('godown_stock').select('*').in('product_id', chunk));
  }

  return { data: products, total, stockRows };
};

export const getAllProducts = async () => {
  try {
    const [products, groupsRes] = await Promise.all([
      fetchAllRows(() => supabase.from('products').select('*, product_groups:group_id(group_id, group_name, rank_rates)').order('name', { ascending: true })).catch(() =>
        fetchAllRows(() => supabase.from('products').select('*').order('name', { ascending: true }))
      ),
      supabase.from('product_groups').select('group_id, group_name, rank_rates')
    ]);
    const groupsMap = new Map();
    (groupsRes?.data || []).forEach(g => {
      if (g.group_id) groupsMap.set(g.group_id, g);
    });
    return products.map(p => ({
      ...p,
      product_groups: p.product_groups || (p.group_id ? groupsMap.get(p.group_id) || null : null),
    }));
  } catch (err) {
    console.warn('Fallback loading products without groups:', err);
    return fetchAllRows(() => supabase
      .from('products')
      .select('*')
      .order('name', { ascending: true }));
  }
};

// The 4 fields that define a unique product: same Brand Name + Category + Product Type + Mux
// is always treated as the same product, regardless of Unit or spelling/case/whitespace differences.
const productMatchKey = (brandName, category, productType, mux) =>
  [brandName, category, productType, mux].map(v => (v || '').trim().toLowerCase()).join('|');

const getAllProductKeys = async () => {
  return fetchAllRows(() => supabase
    .from('products')
    .select('product_id, name, brand_name, category, product_type, mux, group_id, created_at'));
};

// Just the Brand Name + Category half of productMatchKey — what actually
// decides which product_groups row a product belongs to (Product Type/Mux
// don't factor into grouping). Normalized case- and whitespace-insensitively
// to stay aligned with normalizeGroupKey.
const groupKey = (brandName, category) =>
  isPpBrand(brandName)
    ? 'pp'
    : [brandName, category].map(v => normalizeGroupKey(v)).join('|');

// Brand Name / Category, spelling-locked to whichever casing was stored
// first: if any existing product already has this value (case-insensitively
// & whitespace-insensitively — "Aa" or "200G" matches an existing "AA" or
// "200 g"), reuse that exact spelling instead of letting a new product
// introduce its own casing/spacing variant of the same brand/category.
// `field` is 'brand_name' or 'category'; `excludeId` leaves out the product
// currently being edited, so fixing that product's own casing (e.g. a typo)
// isn't immediately reverted by matching its own pre-edit value.
const resolveExistingCasing = (value, field, allProducts, excludeId) => {
  const trimmed = (value || '').trim();
  const normalized = normalizeGroupKey(trimmed);
  if (!normalized) return trimmed;
  const matches = allProducts
    .filter(p => p.product_id !== excludeId && normalizeGroupKey(p[field]) === normalized)
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  return matches.length > 0 ? matches[0][field].trim() : trimmed;
};

const duplicateProductError = (name) => {
  const err = new Error(`Already in database: "${name}" has the same Brand Name, Category, Product Type & Mux.`);
  err.code = 'DUPLICATE_PRODUCT';
  return err;
};

export { normalizeGroupKey };

// Every product belongs to a product_groups row keyed by its own Brand Name +
// Category, concatenated as typed (Brand "AA" + Category "BB" ->
// group_name "AABB") — reused case-insensitively and whitespace-insensitively,
// so "Aa"+"BB" or "AA "+"BB" resolves to that same "AABB" row instead of creating
// a near-duplicate group. Returns null when both fields are blank (nothing to group by).
const PG_UNIQUE_VIOLATION = '23505';

const resolveProductGroupId = async (brand_name, category) => {
  const candidateGroupName = buildProductGroupName(brand_name, category);
  if (!candidateGroupName) return null;

  const groups = await fetchAllRows(() => supabase
    .from('product_groups')
    .select('group_id, group_name'));

  const existing = (groups || []).find(g =>
    normalizeGroupKey(g.group_name) === normalizeGroupKey(candidateGroupName)
  );
  if (existing) return existing.group_id;

  // created_by is intentionally left unset: product_groups.created_by has a
  // foreign key onto Supabase Auth's user table, but this app authenticates
  // against its own public.users table (see authService.loginUser) rather
  // than Supabase Auth, so every real logged-in user's id violates that FK —
  // passing it silently failed every "create a new group" path (Add Product,
  // every "+ Add New Product" quick-add, Bulk Import) with a 409 the UI only
  // showed as a stuck/failed save.
  const { data: created, error: createErr } = await supabase
    .from('product_groups')
    .insert([{ group_name: candidateGroupName }])
    .select('group_id')
    .single();
  if (createErr) {
    // Another request created the exact same group in the gap between our
    // lookup and insert — fall back to using theirs instead of failing.
    if (createErr.code === PG_UNIQUE_VIOLATION) {
      const { data: retryGroups } = await supabase.from('product_groups').select('group_id, group_name');
      const retryMatch = (retryGroups || []).find(g =>
        normalizeGroupKey(g.group_name) === normalizeGroupKey(candidateGroupName)
      );
      if (retryMatch) return retryMatch.group_id;
    }
    throw createErr;
  }
  return created.group_id;
};

// Lead Time / Safety Factor are optional numbers — blank is stored as NULL.
const toOptionalNumber = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : Number(v));

export const createProduct = async ({ name, unit, allow_negative_stock, product_type, brand_name, category, mux, openingEntries, as_of_date, created_by, group_id, lead_time, safety_factor }) => {
  const allProducts = await getAllProductKeys();

  // Lock Brand Name / Category to whichever casing is already on record
  // (case-insensitively) — "Aa" after "AA" already exists keeps storing
  // "AA", here and in the auto-generated Product Name below, instead of
  // adding "Aa" as a second spelling of the same brand/category.
  const normalizedBrand = resolveExistingCasing(brand_name, 'brand_name', allProducts);
  const normalizedCategory = resolveExistingCasing(category, 'category', allProducts);

  const newKey = productMatchKey(normalizedBrand, normalizedCategory, product_type, mux);
  const duplicate = allProducts.find(p => productMatchKey(p.brand_name, p.category, p.product_type, p.mux) === newKey);
  if (duplicate) {
    throw duplicateProductError(duplicate.name);
  }

  const finalGroupId = group_id || await resolveProductGroupId(normalizedBrand, normalizedCategory);
  // Re-derived from the normalized Brand/Category rather than trusting the
  // popup's own live preview verbatim — that preview is built from whatever
  // was actually typed, which may not be the casing that ends up stored.
  const resolvedName = bulkImportProductName(normalizedBrand, normalizedCategory, product_type, mux) || name;

  const { data: product, error: productError } = await supabase
    .from('products')
    .insert([{ name: resolvedName, unit, allow_negative_stock: !!allow_negative_stock, product_type: product_type || '', brand_name: normalizedBrand, category: normalizedCategory, mux: mux || '', group_id: finalGroupId, lead_time: toOptionalNumber(lead_time), safety_factor: toOptionalNumber(safety_factor) }])
    .select()
    .single();
  if (productError) throw productError;

  if (openingEntries && openingEntries.length > 0) {
    const openingRows = openingEntries
      .filter(e => e.godown_id && Number(e.qty) > 0 && hasValidQtyPrecision(Number(e.qty)))
      .map(e => ({
        product_id: product.product_id,
        godown_id: e.godown_id,
        txn_date: as_of_date,
        txn_type: 'OPEN_STOCK',
        qty: Number(e.qty),
        is_void: false,
        created_by,
        back_dated: new Date(as_of_date) < new Date(new Date().toDateString()),
      }));

    if (openingRows.length > 0) {
      const { error: txnError } = await supabase
        .from('transactions')
        .insert(openingRows);
      if (txnError) throw txnError;
    }
  }

  return product;
};

// Saves just a product's Lead Time / Safety Factor (edited inline on Ultimate IMS).
export const updateProductPlanning = async (product_id, { lead_time, safety_factor, avg_daily_consumption }) => {
  const payload = {};
  if (lead_time !== undefined) payload.lead_time = toOptionalNumber(lead_time);
  if (safety_factor !== undefined) payload.safety_factor = toOptionalNumber(safety_factor);
  if (avg_daily_consumption !== undefined) payload.avg_daily_consumption = toOptionalNumber(avg_daily_consumption);
  if (Object.keys(payload).length === 0) return;
  const { error } = await supabase.from('products').update(payload).eq('product_id', product_id);
  if (error) throw error;
};

export const updateProduct = async ({ product_id, name, unit, allow_negative_stock, product_type, brand_name, category, mux, group_id, lead_time, safety_factor }) => {
  const allProducts = await getAllProductKeys();
  const self = allProducts.find(p => p.product_id === product_id);

  // Lock Brand Name / Category to whichever casing is already on record
  // elsewhere (case-insensitively) — this product's own current (pre-edit)
  // value is excluded from that check, so deliberately fixing this
  // product's own casing (e.g. a typo) isn't immediately reverted by
  // matching itself.
  const normalizedBrand = resolveExistingCasing(brand_name, 'brand_name', allProducts, product_id);
  const normalizedCategory = resolveExistingCasing(category, 'category', allProducts, product_id);

  const newKey = productMatchKey(normalizedBrand, normalizedCategory, product_type, mux);
  const oldKey = self ? productMatchKey(self.brand_name, self.category, self.product_type, self.mux) : null;

  // Only block when this edit actually changes the identity fields into a collision with
  // another product — a pre-existing duplicate elsewhere shouldn't lock out unrelated edits
  // (e.g. fixing Unit) on a product whose own Brand/Category/Type/Mux hasn't changed.
  if (newKey !== oldKey) {
    const duplicate = allProducts.find(p => p.product_id !== product_id && productMatchKey(p.brand_name, p.category, p.product_type, p.mux) === newKey);
    if (duplicate) {
      throw duplicateProductError(duplicate.name);
    }
  }

  // Re-resolve the group only when Brand/Category themselves actually change
  // (Product Type/Mux edits don't affect grouping) — so an edit that renames
  // either one moves the product into the right group instead of leaving it
  // linked to its old one, without spending an extra lookup on every save.
  const oldGroupKey = self ? groupKey(self.brand_name, self.category) : null;
  const finalGroupId = group_id
    ? group_id
    : (groupKey(normalizedBrand, normalizedCategory) !== oldGroupKey || !self?.group_id
        ? await resolveProductGroupId(normalizedBrand, normalizedCategory)
        : self?.group_id ?? await resolveProductGroupId(normalizedBrand, normalizedCategory));
  const resolvedName = bulkImportProductName(normalizedBrand, normalizedCategory, product_type, mux) || name;

  const { data, error } = await supabase
    .from('products')
    .update({ name: resolvedName, unit, allow_negative_stock: !!allow_negative_stock, product_type: product_type || '', brand_name: normalizedBrand, category: normalizedCategory, mux: mux || '', group_id: finalGroupId,
      ...(lead_time !== undefined && { lead_time: toOptionalNumber(lead_time) }),
      ...(safety_factor !== undefined && { safety_factor: toOptionalNumber(safety_factor) }) })
    .eq('product_id', product_id)
    .select()
    .single();
  if (error) throw error;
  return data;
};

const IN_CHUNK_SIZE = 150;

const mutateInChunks = async (ids, chunkFn) => {
  for (let i = 0; i < ids.length; i += IN_CHUNK_SIZE) {
    const { error } = await chunkFn(ids.slice(i, i + IN_CHUNK_SIZE));
    if (error) throw error;
  }
};

// Removes product_groups rows once nothing references them any more: no
// product is still auto-linked via group_id, AND it has no manual
// membership via product_group_members either — that join table backs the
// separate, manually-curated "Product Grouping" tab, so a group someone set
// up there is never deleted out from under them just because its
// auto-linked products happened to all get deleted.
const deleteOrphanedGroups = async (groupIds) => {
  const uniqueGroupIds = [...new Set(groupIds)].filter(Boolean);
  if (uniqueGroupIds.length === 0) return;

  const [linkedProducts, groupMembers] = await Promise.all([
    fetchAllRowsInChunks(uniqueGroupIds, (chunk) =>
      supabase.from('products').select('group_id').in('group_id', chunk)
    ),
    fetchAllRowsInChunks(uniqueGroupIds, (chunk) =>
      supabase.from('product_group_members').select('group_id').in('group_id', chunk)
    ),
  ]);

  const activeGroupIds = new Set([
    ...linkedProducts.map(p => p.group_id),
    ...groupMembers.map(m => m.group_id),
  ]);
  const orphanedIds = uniqueGroupIds.filter(gid => !activeGroupIds.has(gid));
  if (orphanedIds.length > 0) {
    await mutateInChunks(orphanedIds, (chunk) =>
      supabase.from('product_groups').delete().in('group_id', chunk)
    );
  }
};

// Soft-deletes products while preserving all historical records (transactions,
// purchase indents, sales orders, daily snapshots). Only active assignment
// links (product_group_members, godown_products) are removed; the DB's
// `soft_delete_row` trigger marks `products.is_deleted = true` instead of
// removing rows so foreign keys and embedded history names remain intact.
const softDeleteProducts = async (productIds, groupIds = []) => {
  // 1. Clean up active manual Product Grouping & Godown Product memberships
  await mutateInChunks(productIds, (chunk) =>
    supabase.from('product_group_members').delete().in('product_id', chunk)
  );

  await mutateInChunks(productIds, (chunk) =>
    supabase.from('godown_products').delete().in('product_id', chunk).eq('is_deleted', false)
  );

  // 2. Soft-delete product records themselves (stock transactions, purchase
  //    indents, and sales orders are intentionally preserved as history)
  await mutateInChunks(productIds, (chunk) =>
    supabase.from('products').delete().in('product_id', chunk)
  );

  // 3. Clean up orphaned product groups if no active products remain in them
  if (groupIds.length > 0) {
    try {
      await deleteOrphanedGroups(groupIds);
    } catch (err) {
      console.error('Failed to clean up orphaned product group:', err.message);
    }
  }
};

export const deleteProduct = async (product_id) => {
  const { data: product, error } = await supabase
    .from('products')
    .select('group_id')
    .eq('product_id', product_id)
    .maybeSingle();
  if (error) throw error;

  await softDeleteProducts([product_id], [product?.group_id]);
};

export const deleteProductsBulk = async (productIds) => {
  const ids = [...new Set(productIds)].filter(Boolean);
  if (ids.length === 0) return { deletedCount: 0, blockedProducts: [] };

  const productRows = await fetchAllRowsInChunks(ids, (chunk) =>
    supabase.from('products').select('product_id, group_id').in('product_id', chunk)
  );

  const deletableIds = productRows.map(p => p.product_id).filter(Boolean);
  if (deletableIds.length === 0) return { deletedCount: 0, blockedProducts: [] };

  const groupIds = productRows.map(p => p.group_id).filter(Boolean);
  await softDeleteProducts(deletableIds, groupIds);

  return { deletedCount: deletableIds.length, blockedProducts: [] };
};

export const deleteGodown = async (godown_id) => {
  // The database foreign key used to refuse this; a soft delete would not.
  const [{ count: allocCount, error: allocErr }, { count: txnCount, error: txnErr }] = await Promise.all([
    supabase.from('purchase_delivery_godowns').select('delivery_id', { count: 'exact', head: true }).eq('godown_id', godown_id),
    supabase.from('transactions').select('txn_id', { count: 'exact', head: true }).eq('godown_id', godown_id),
  ]);
  if (allocErr) throw allocErr;
  if (txnErr) throw txnErr;
  if ((allocCount || 0) > 0 || (txnCount || 0) > 0) {
    throw new Error("This godown can't be deleted because it already has stock entries or deliveries.");
  }

  const { error: gpDelErr } = await supabase
    .from('godown_products')
    .delete()
    .eq('godown_id', godown_id)
    .eq('is_deleted', false);
  if (gpDelErr) throw gpDelErr;

  const { error } = await supabase
    .from('godowns')
    .delete()
    .eq('godown_id', godown_id);
  if (error) throw error;
};

export const getProductStockByDate = async (date) => {
  const { data: godowns } = await supabase
    .from('godowns')
    .select('*')
    .order('name', { ascending: true });

  const transactions = await fetchAllRows(() => supabase
    .from('transactions')
    .select('product_id, godown_id, qty, txn_type')
    .eq('is_void', false)
    .lte('txn_date', date));

  const balanceMap = {};
  for (const txn of transactions || []) {
    const key = `${txn.product_id}|${txn.godown_id}`;
    if (['OPEN_STOCK', 'IN_FACTORY', 'PRODUCTION_IN', 'TRANSFER_IN', 'ADJUSTMENT_IN', 'PURCHASE_IN', 'PURCHASE_IN(TPT)'].includes(txn.txn_type)) {
      balanceMap[key] = (balanceMap[key] || 0) + Number(txn.qty);
    } else {
      balanceMap[key] = (balanceMap[key] || 0) - Number(txn.qty);
    }
  }

  return { godowns: godowns || [], balanceMap };
};

export const getProductOpeningStock = async (productId) => {
  const { data, error } = await supabase
    .from('transactions')
    .select('*')
    .eq('product_id', productId)
    .eq('txn_type', 'OPEN_STOCK')
    .eq('is_void', false);
  if (error) throw error;
  return data || [];
};

// Syncs a product's opening stock (OPEN_STOCK transactions) with the
// godown/qty rows entered in the Product popup: updates a godown's existing
// row, inserts rows for newly added godowns, and voids rows for godowns that
// were removed. Used on Edit Product (Add Product goes through createProduct).
export const saveProductOpeningStock = async ({ product_id, entries, as_of_date, created_by }) => {
  const existing = await getProductOpeningStock(product_id);
  const wanted = new Map();
  for (const e of entries || []) {
    const qty = Number(e.qty);
    if (!e.godown_id || !(qty > 0)) continue;
    if (!hasValidQtyPrecision(qty)) throw new Error('Opening stock quantity can have at most two decimal places.');
    wanted.set(e.godown_id, (wanted.get(e.godown_id) || 0) + qty);
  }
  const backDated = new Date(as_of_date) < new Date(new Date().toDateString());
  const inserts = [];

  for (const [godown_id, qty] of wanted) {
    const rows = existing.filter(r => r.godown_id === godown_id);
    if (rows.length === 0) {
      inserts.push({ product_id, godown_id, txn_date: as_of_date, txn_type: 'OPEN_STOCK', qty, is_void: false, created_by, back_dated: backDated });
      continue;
    }
    const [keep, ...dupes] = rows;
    if (Number(keep.qty) !== qty || String(keep.txn_date).slice(0, 10) !== String(as_of_date).slice(0, 10)) {
      const { error } = await supabase.from('transactions').update({ qty, txn_date: as_of_date, back_dated: backDated }).eq('txn_id', keep.txn_id);
      if (error) throw error;
    }
    for (const d of dupes) {
      const { error } = await supabase.from('transactions').update({ is_void: true, void_reason: 'Replaced via Edit Product' }).eq('txn_id', d.txn_id);
      if (error) throw error;
    }
  }
  for (const r of existing.filter(r => !wanted.has(r.godown_id))) {
    const { error } = await supabase.from('transactions').update({ is_void: true, void_reason: 'Removed via Edit Product' }).eq('txn_id', r.txn_id);
    if (error) throw error;
  }
  if (inserts.length > 0) {
    const { error } = await supabase.from('transactions').insert(inserts);
    if (error) throw error;
  }
};

const bulkImportProductName = (brandName, category, productType, mux) => {
  const base = [brandName, category, productType].map(v => (v || '').trim()).filter(Boolean).join(' ');
  return mux?.trim() ? `${base} (${mux.trim()})` : base;
};

export const bulkImportProducts = async ({ rows, as_of_date, created_by }) => {
  const { data: allGodowns, error: godownErr } = await supabase
    .from('godowns')
    .select('godown_id, name');
  if (godownErr) throw godownErr;

  const godownMap = {};
  for (const g of allGodowns || []) {
    godownMap[g.name.toLowerCase().trim()] = g.godown_id;
  }

  const allProducts = await fetchAllRows(() => supabase
    .from('products')
    .select('product_id, name, brand_name, category, product_type, unit, mux'));

  const productMap = {};
  for (const p of allProducts || []) {
    productMap[productMatchKey(p.brand_name, p.category, p.product_type, p.mux)] = p.product_id;
  }

  const uniqueProducts = [];
  const seen = new Set();
  for (const r of rows) {
    if (r.productId && !r.isNew) continue;
    const key = productMatchKey(r.brandName, r.category, r.productType, r.mux);
    if ((r.brandName?.trim() || r.category?.trim()) && !seen.has(key)) {
      seen.add(key);
      uniqueProducts.push({ key, ...r });
    }
  }
  const errors = [];
  const newProducts = [];

  for (const row of uniqueProducts) {
    if (!productMap[row.key]) {
      const name = bulkImportProductName(row.brandName, row.category, row.productType, row.mux);
      // Same Brand Name + Category grouping as the single-product Add Product
      // form (see createProduct) — without this, bulk-imported products were
      // left with no group_id and never showed up in Product Grouping.
      const groupId = await resolveProductGroupId(row.brandName, row.category);
      const { data: created, error: createErr } = await supabase
        .from('products')
        .insert([{
          name,
          unit: row.unit?.trim() || 'pcs',
          allow_negative_stock: false,
          product_type: row.productType?.trim() || '',
          brand_name: row.brandName?.trim() || '',
          category: row.category?.trim() || '',
          mux: row.mux?.trim() || '',
          group_id: groupId,
          lead_time: toOptionalNumber(row.leadTime),
          safety_factor: toOptionalNumber(row.safetyFactor),
        }])
        .select()
        .single();
      if (createErr) {
        for (const r of rows.filter(r => productMatchKey(r.brandName, r.category, r.productType, r.mux) === row.key)) {
          errors.push({ row: `${name} → ${r.godownName}`, message: `Failed to create product: ${createErr.message}` });
        }
      } else {
        productMap[row.key] = created.product_id;
        newProducts.push(created);
      }
    }
  }

  const openingEntries = [];
  const today = new Date();
  const todayStr = new Date(today.getFullYear(), today.getMonth(), today.getDate()).toISOString();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const displayName = row.productName || bulkImportProductName(row.brandName, row.category, row.productType, row.mux);
    const productKey = productMatchKey(row.brandName, row.category, row.productType, row.mux);
    const godownKey = row.godownName?.trim().toLowerCase();
    const qty = Number(row.qty);

    if (!row.productId && !row.brandName?.trim() && !row.category?.trim()) {
      errors.push({ row: `Row ${i + 1}`, message: 'Brand Name / Category is empty' });
      continue;
    }
    if (!godownKey) {
      errors.push({ row: `Row ${i + 1}: ${displayName}`, message: 'Godown name is empty' });
      continue;
    }
    if (isNaN(qty) || qty < 0 || !hasValidQtyPrecision(qty)) {
      errors.push({ row: `Row ${i + 1}: ${displayName} → ${row.godownName}`, message: 'Quantity must be a valid non-negative number with at most two decimal places' });
      continue;
    }

    const productId = (row.productId && !row.isNew) ? row.productId : productMap[productKey];
    if (!productId) {
      errors.push({ row: `Row ${i + 1}: ${displayName}`, message: 'Product could not be resolved' });
      continue;
    }

    const godownId = godownMap[godownKey];
    if (!godownId) {
      errors.push({ row: `Row ${i + 1}: ${displayName} → ${row.godownName}`, message: `Godown "${row.godownName}" not found` });
      continue;
    }

    openingEntries.push({
      product_id: productId,
      godown_id: godownId,
      txn_date: as_of_date,
      txn_type: 'OPEN_STOCK',
      qty,
      is_void: false,
      created_by,
      back_dated: new Date(as_of_date) < new Date(todayStr),
    });
  }

  if (openingEntries.length > 0) {
    const { error: txnError } = await supabase
      .from('transactions')
      .insert(openingEntries);
    if (txnError) throw txnError;
  }

  return {
    successCount: openingEntries.length,
    errorCount: errors.length,
    newProductCount: newProducts.length,
    errors,
  };
};

// Opening stock import for products/godowns that already exist — unlike
// bulkImportProducts, this never creates a product: product_id/godown_id are
// resolved client-side (by matching the file's Product Name / Godown text
// against the current lists) and rows arrive here already carrying them, or
// blank when nothing matched. Writes the same OPEN_STOCK transaction shape
// bulkImportProducts/createProduct do, so opening balances land identically
// regardless of which import path set them.
export const bulkImportOpeningStock = async ({ rows, as_of_date, created_by }) => {
  const errors = [];
  const openingEntries = [];
  const today = new Date();
  const todayStr = new Date(today.getFullYear(), today.getMonth(), today.getDate()).toISOString();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const label = row.rawProductName || `Row ${i + 1}`;
    const qty = Number(row.qty);

    if (!row.product_id) {
      errors.push({ row: label, message: `Product "${row.rawProductName || ''}" could not be matched` });
      continue;
    }
    if (!row.godown_id) {
      errors.push({ row: `${label} → ${row.rawGodownName || ''}`, message: `Godown "${row.rawGodownName || ''}" could not be matched` });
      continue;
    }
    if (isNaN(qty) || qty < 0 || !hasValidQtyPrecision(qty)) {
      errors.push({ row: `${label} → ${row.rawGodownName || ''}`, message: 'Quantity must be a valid non-negative number with at most two decimal places' });
      continue;
    }

    openingEntries.push({
      product_id: row.product_id,
      godown_id: row.godown_id,
      txn_date: as_of_date,
      txn_type: 'OPEN_STOCK',
      qty,
      is_void: false,
      created_by,
      back_dated: new Date(as_of_date) < new Date(todayStr),
    });
  }

  if (openingEntries.length > 0) {
    const { error: txnError } = await supabase
      .from('transactions')
      .insert(openingEntries);
    if (txnError) throw txnError;
  }

  return {
    successCount: openingEntries.length,
    errorCount: errors.length,
    errors,
  };
};
