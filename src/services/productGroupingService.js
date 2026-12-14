import { supabase, fetchAllRows, fetchAllRowsInChunks, fetchRangeRowsWithCount } from '../supabase';
import { normalizeGroupKey, isPpBrand, buildProductGroupName } from '../lib/productGrouping';

export const getGroupDropdownOptions = async () => {
  return fetchAllRows(() => supabase
    .from('product_groups')
    .select('group_id, group_name')
    .order('group_name', { ascending: true }));
};

export const getGroupsPage = async ({ page = 1, pageSize = 50, search = '' } = {}) => {
  const from = (Math.max(1, page) - 1) * pageSize;
  const to = from + pageSize - 1;
  const safeSearch = (search || '').trim().replace(/[,()]/g, ' ').trim();

  let matchingGroupIds = [];
  if (safeSearch) {
    const prodMatches = await fetchAllRows(() => supabase
      .from('products')
      .select('group_id')
      .not('group_id', 'is', null)
      .ilike('name', `%${safeSearch}%`));
    matchingGroupIds = [...new Set(prodMatches.map((p) => p.group_id).filter(Boolean))];
  }

  const buildQuery = () => {
    let q = supabase
      .from('product_groups')
      .select('*', { count: 'exact' })
      .order('group_name', { ascending: true });
    if (safeSearch) {
      const orParts = [`group_name.ilike.%${safeSearch}%`];
      if (matchingGroupIds.length > 0 && matchingGroupIds.length <= 100) {
        orParts.push(`group_id.in.(${matchingGroupIds.join(',')})`);
      }
      q = q.or(orParts.join(','));
    }
    return q;
  };

  const { data: groups, count } = await fetchRangeRowsWithCount(buildQuery, from, to);
  const groupIds = (groups || []).map((g) => g.group_id).filter(Boolean);
  if (groupIds.length === 0) {
    return { data: [], total: count || 0 };
  }

  const [members, linkedProducts] = await Promise.all([
    groupIds.length <= 150
      ? fetchAllRows(() => supabase.from('product_group_members').select('*, products:product_id(name, unit)').in('group_id', groupIds))
      : fetchAllRowsInChunks(groupIds, (chunk) => supabase.from('product_group_members').select('*, products:product_id(name, unit)').in('group_id', chunk)),
    groupIds.length <= 150
      ? fetchAllRows(() => supabase.from('products').select('product_id, name, unit, group_id').in('group_id', groupIds))
      : fetchAllRowsInChunks(groupIds, (chunk) => supabase.from('products').select('product_id, name, unit, group_id').in('group_id', chunk)),
  ]);

  const memberMap = {};
  for (const m of members || []) {
    if (!memberMap[m.group_id]) memberMap[m.group_id] = [];
    memberMap[m.group_id].push({
      id: m.id,
      product_id: m.product_id,
      product_name: m.products?.name || 'Unknown',
      unit: m.products?.unit || '',
    });
  }

  const linkedMap = {};
  for (const p of linkedProducts || []) {
    if (!linkedMap[p.group_id]) linkedMap[p.group_id] = [];
    linkedMap[p.group_id].push({
      id: `auto-${p.product_id}`,
      product_id: p.product_id,
      product_name: p.name || 'Unknown',
      unit: p.unit || '',
    });
  }

  const hydrated = (groups || []).map((g) => {
    const manualMembers = memberMap[g.group_id] || [];
    const linked = linkedMap[g.group_id] || [];
    const linkedIds = new Set(linked.map((p) => p.product_id));
    const allProducts = [...linked, ...manualMembers.filter((m) => !linkedIds.has(m.product_id))];
    return { ...g, members: manualMembers, allProducts };
  });

  return { data: hydrated, total: count || 0 };
};

export const getAllGroups = async () => {
  // The three reads below don't depend on each other — they go out together.
  const [groupRes, memberRes, linkedProducts] = await Promise.all([
    supabase
      .from('product_groups')
      .select('*')
      .order('group_name', { ascending: true }),
    // Manually-curated members — someone building a group by hand via this
    // page's own Add/Edit Group form (the product_group_members join table).
    supabase
      .from('product_group_members')
      .select('*, products:product_id(name, unit)'),
    // Auto-linked members — every product whose own group_id already points
    // here (see masterService.js's resolveProductGroupId, which links a
    // product to its Brand+Category group the moment it's created/edited).
    // This is how a product actually ends up "in" a group day to day; the
    // join table above only ever gets rows from a deliberate manual pick.
    fetchAllRows(() => supabase
      .from('products')
      .select('product_id, name, unit, group_id')
      .not('group_id', 'is', null)),
  ]);
  const { data: groups, error: groupErr } = groupRes;
  if (groupErr) throw groupErr;
  const { data: members, error: memberErr } = memberRes;
  if (memberErr) throw memberErr;

  const memberMap = {};
  for (const m of members || []) {
    if (!memberMap[m.group_id]) memberMap[m.group_id] = [];
    memberMap[m.group_id].push({
      id: m.id,
      product_id: m.product_id,
      product_name: m.products?.name || 'Unknown',
      unit: m.products?.unit || '',
    });
  }

  const linkedMap = {};
  for (const p of linkedProducts || []) {
    if (!linkedMap[p.group_id]) linkedMap[p.group_id] = [];
    linkedMap[p.group_id].push({
      id: `auto-${p.product_id}`,
      product_id: p.product_id,
      product_name: p.name || 'Unknown',
      unit: p.unit || '',
    });
  }

  return (groups || []).map(g => {
    const manualMembers = memberMap[g.group_id] || [];
    const linked = linkedMap[g.group_id] || [];
    // Combined, de-duplicated view for display (Products count + expanded
    // list) — every auto-linked product, plus any manually-added member not
    // already covered by that link.
    const linkedIds = new Set(linked.map(p => p.product_id));
    const allProducts = [...linked, ...manualMembers.filter(m => !linkedIds.has(m.product_id))];
    return {
      ...g,
      members: manualMembers, // unchanged — still exactly what Edit Group's checkboxes use
      allProducts,            // what the table's Products count + expanded list show
    };
  });
};

export const createGroup = async ({ group_name, product_ids, created_by, production_factory_id }) => {
  const trimmedName = (group_name || '').trim();
  if (!trimmedName) throw new Error('Group name is required.');

  const { data: existing, error: fetchErr } = await supabase
    .from('product_groups')
    .select('group_id, group_name');
  if (fetchErr) throw fetchErr;

  const clash = (existing || []).find(g =>
    normalizeGroupKey(g.group_name) === normalizeGroupKey(trimmedName)
  );
  if (clash) {
    throw new Error(`A group named "${clash.group_name}" already exists.`);
  }

  const { data: group, error: groupErr } = await supabase
    .from('product_groups')
    .insert([{ group_name: trimmedName, created_by, ...(production_factory_id ? { production_factory_id } : {}) }])
    .select()
    .single();
  if (groupErr) throw groupErr;

  if (product_ids && product_ids.length > 0) {
    const memberRows = product_ids.map(product_id => ({
      group_id: group.group_id,
      product_id,
    }));
    const { error: memberErr } = await supabase
      .from('product_group_members')
      .insert(memberRows);
    if (memberErr) throw memberErr;
  }

  return group;
};

// Mirrors masterService's product naming: "Brand Category Size (Mux)".
const buildProductName = (brandName, category, productType, mux) => {
  const base = [brandName, category, productType].map(v => (v || '').trim()).filter(Boolean).join(' ');
  return mux?.trim() ? `${base} (${mux.trim()})` : base;
};

const productMatchKey = (brandName, category, productType, mux) =>
  [brandName, category, productType, mux].map(v => (v || '').trim().toLowerCase()).join('|');

// Renames a Brand+Category group: the group_name becomes Brand+Category
// (concatenated, same as masterService.resolveProductGroupId) and every
// product auto-linked to it via group_id gets its Brand Name / Category
// updated and its name rebuilt from the new values.
export const renameGroupBrandCategory = async (group_id, { brand_name, category }) => {
  const brand = (brand_name || '').trim();
  const cat = (category || '').trim();
  const group_name = buildProductGroupName(brand, cat);
  if (!group_name) throw new Error('Brand name or category is required.');

  const { data: groups, error: groupsErr } = await supabase
    .from('product_groups')
    .select('group_id, group_name');
  if (groupsErr) throw groupsErr;
  const clash = (groups || []).find(g =>
    g.group_id !== group_id && normalizeGroupKey(g.group_name) === normalizeGroupKey(group_name));
  if (clash) throw new Error(`A group named "${clash.group_name}" already exists.`);

  const allProducts = await fetchAllRows(() => supabase
    .from('products')
    .select('product_id, name, brand_name, category, product_type, mux, group_id'));
  const linked = allProducts.filter(p => p.group_id === group_id);
  const others = allProducts.filter(p => p.group_id !== group_id);

  // A group can hold products with different Brand/Category (e.g. "PP" holds
  // PP 51 mic, PP 150g, PP 120g). Renaming would give them all one Brand +
  // Category and wipe the rest, so only allow it when they all share one.
  const combos = new Set(linked.map(p =>
    `${(p.brand_name || '').trim().toLowerCase()}|${(p.category || '').trim().toLowerCase()}`));
  if (combos.size > 1) {
    throw new Error(
      `This group has products with ${combos.size} different Brand Name / Category combinations. ` +
      'Renaming would overwrite all of them. Edit those products individually instead.');
  }

  // Block the rename if any renamed product would collide with an existing
  // product outside this group (same Brand + Category + Size + Mux).
  const otherKeys = new Map(others.map(p => [productMatchKey(p.brand_name, p.category, p.product_type, p.mux), p]));
  for (const p of linked) {
    const dup = otherKeys.get(productMatchKey(brand, cat, p.product_type, p.mux));
    if (dup) throw new Error(`Already in database: "${dup.name}" has the same Brand Name, Category, Size & Mux.`);
  }

  const { error: groupErr } = await supabase
    .from('product_groups')
    .update({ group_name })
    .eq('group_id', group_id);
  if (groupErr) throw groupErr;

  await Promise.all(linked.map(async p => {
    const { error } = await supabase
      .from('products')
      .update({ brand_name: brand, category: cat, name: buildProductName(brand, cat, p.product_type, p.mux) })
      .eq('product_id', p.product_id);
    if (error) throw error;
  }));

  return { group_name, updatedCount: linked.length };
};

export const updateGroup = async (group_id, { group_name, product_ids }) => {
  const trimmedName = (group_name || '').trim();
  if (!trimmedName) throw new Error('Group name is required.');

  const { data: existing, error: fetchErr } = await supabase
    .from('product_groups')
    .select('group_id, group_name');
  if (fetchErr) throw fetchErr;

  const clash = (existing || []).find(g =>
    g.group_id !== group_id && normalizeGroupKey(g.group_name) === normalizeGroupKey(trimmedName)
  );
  if (clash) {
    throw new Error(`A group named "${clash.group_name}" already exists.`);
  }

  const { error: groupErr } = await supabase
    .from('product_groups')
    .update({ group_name: trimmedName })
    .eq('group_id', group_id);
  if (groupErr) throw groupErr;

  const { error: delErr } = await supabase
    .from('product_group_members')
    .delete()
    .eq('group_id', group_id);
  if (delErr) throw delErr;

  if (product_ids && product_ids.length > 0) {
    const memberRows = product_ids.map(product_id => ({
      group_id,
      product_id,
    }));
    const { error: memberErr } = await supabase
      .from('product_group_members')
      .insert(memberRows);
    if (memberErr) throw memberErr;
  }
};

// group_id -> production_factory_id for groups that have a factory. Returns []
// (legacy planning behaviour) if the column isn't deployed yet.
export const getGroupProductionFactories = async () => {
  try {
    const rows = await fetchAllRows(() => supabase
      .from('product_groups')
      .select('group_id, production_factory_id')
      .not('production_factory_id', 'is', null));
    return rows || [];
  } catch {
    return [];
  }
};

// Sets (or clears, with null) the factory a product group is produced in.
// Stock is unaffected — this only drives Production Planning's tab/shortage.
export const updateGroupProductionFactory = async (group_id, production_factory_id) => {
  const { error } = await supabase
    .from('product_groups')
    .update({ production_factory_id: production_factory_id || null })
    .eq('group_id', group_id);
  if (error) throw error;
};

export const deleteGroup = async (group_id) => {
  const { error: delErr } = await supabase
    .from('product_group_members')
    .delete()
    .eq('group_id', group_id);
  if (delErr) throw delErr;

  const { error } = await supabase
    .from('product_groups')
    .delete()
    .eq('group_id', group_id);
  if (error) throw error;
};

/**
 * Resolves the display group_name for any purchase/inventory record.
 * Checks direct join (product_groups.group_name), products join,
 * group_id lookup in groups array, and fallback to brand_name + category.
 */
export const getGroupNameFromItem = (item, groups = []) => {
  if (!item) return '—';
  if (item.group_name && item.group_name !== '—') return item.group_name;
  if (item.product_groups?.group_name) return item.product_groups.group_name;
  if (item.products?.product_groups?.group_name) return item.products.product_groups.group_name;
  if (item.purchase_indents?.product_groups?.group_name) return item.purchase_indents.product_groups.group_name;

  const gId = item.group_id || item.products?.group_id || item.purchase_indents?.group_id;
  if (gId && groups && groups.length > 0) {
    const matched = groups.find(g => String(g.group_id) === String(gId));
    if (matched?.group_name) return matched.group_name;
  }

  const brand = item.products?.brand_name || item.brand_name;
  const cat = item.products?.category || item.category;
  if (isPpBrand(brand)) return 'PP';
  if (brand && cat) return `${brand} ${cat}`.trim();

  return '—';
};
