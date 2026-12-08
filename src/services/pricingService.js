import { supabase, fetchAllRows, fetchAllRowsInChunks, fetchRangeRowsWithCount } from '../supabase';

const enrichPricingGroups = (groups = [], items = [], historyList = []) => {
  const groupHistoryMap = new Map();
  for (const h of historyList) {
    if (!h.group_id) continue;
    if (!groupHistoryMap.has(h.group_id)) {
      groupHistoryMap.set(h.group_id, h.created_at || h.updated_at);
    }
  }

  const getEffectiveRate = (it) => {
    if (!it) return null;
    const appRate = Number(it.approved_rate);
    if (appRate > 0) return appRate;
    const r = Number(it.rate);
    return r > 0 ? r : null;
  };

  const groupItemsMap = new Map();
  for (const item of items) {
    if (item.purchase_indents?.is_void) continue;
    const effectiveRate = getEffectiveRate(item);
    if (!effectiveRate) continue;

    const gid = item.group_id || item.purchase_indents?.group_id;
    if (!gid) continue;
    if (!groupItemsMap.has(gid)) {
      groupItemsMap.set(gid, []);
    }
    groupItemsMap.get(gid).push(item);
  }

  return (groups || []).map((g) => {
    const groupItems = groupItemsMap.get(g.group_id) || [];

    groupItems.sort((a, b) => {
      const dateA = a.purchase_indents?.indent_date || '';
      const dateB = b.purchase_indents?.indent_date || '';
      const dateComp = dateB.localeCompare(dateA);
      if (dateComp !== 0) return dateComp;
      const timeA = a.created_at || '';
      const timeB = b.created_at || '';
      return timeB.localeCompare(timeA);
    });

    const distinctPurchases = [];
    const seenIndentIds = new Set();
    for (const it of groupItems) {
      const indentId = it.purchase_indents?.indent_id;
      if (indentId && !seenIndentIds.has(indentId)) {
        seenIndentIds.add(indentId);
        distinctPurchases.push(it);
      }
    }

    const currentPurchase = distinctPurchases[0] || null;
    const lastPurchase = distinctPurchases[1] || null;

    const currentPurchaseRate = getEffectiveRate(currentPurchase);
    const lastPurchaseRate = getEffectiveRate(lastPurchase);
    const currentPurchaseDate = currentPurchase?.purchase_indents?.indent_date || null;
    const lastPurchaseDate = lastPurchase?.purchase_indents?.indent_date || g.last_purchase || null;

    const rateChangedOn = lastPurchaseDate ? (currentPurchaseDate || lastPurchaseDate) : null;
    const hasAnyConfiguredRates = Boolean(
      g.rank_rates &&
      typeof g.rank_rates === 'object' &&
      Object.values(g.rank_rates).some(v => v !== null && v !== undefined && String(v).trim() !== '')
    );
    const abcUpdatedOn = groupHistoryMap.get(g.group_id) || (hasAnyConfiguredRates ? g.created_at : null);

    const hasRateChanged =
      currentPurchaseRate !== null &&
      lastPurchaseRate !== null &&
      Number(currentPurchaseRate) !== Number(lastPurchaseRate);

    let needsReview = false;
    if (hasRateChanged) {
      if (!hasAnyConfiguredRates || !abcUpdatedOn) {
        needsReview = true;
      } else if (rateChangedOn) {
        const rateChangedTime = new Date(rateChangedOn).getTime();
        const abcUpdatedTime = new Date(abcUpdatedOn).getTime();
        if (abcUpdatedTime < rateChangedTime) {
          needsReview = true;
        }
      }
    }

    return {
      ...g,
      current_purchase_rate: currentPurchaseRate,
      current_purchase_date: currentPurchaseDate,
      last_purchase_rate: lastPurchaseRate,
      last_purchase_date: lastPurchaseDate,
      rate_changed_on: rateChangedOn,
      abc_updated_on: abcUpdatedOn,
      has_rate_changed: hasRateChanged,
      needs_review: needsReview,
    };
  });
};

const fetchDetailsForGroupIds = async (groupIds) => {
  if (!groupIds || groupIds.length === 0) return { items: [], historyList: [] };

  const indentSelect = `
    group_id,
    rate,
    approved_rate,
    created_at,
    purchase_indents!inner (
      indent_id,
      indent_date,
      is_void,
      group_id
    )
  `;

  const [items, historyList] = await Promise.all([
    groupIds.length <= 150
      ? fetchAllRows(() => supabase.from('purchase_indent_items').select(indentSelect).in('group_id', groupIds).order('created_at', { ascending: false }))
      : fetchAllRowsInChunks(groupIds, (chunk) => supabase.from('purchase_indent_items').select(indentSelect).in('group_id', chunk).order('created_at', { ascending: false })),
    groupIds.length <= 150
      ? fetchAllRows(() => supabase.from('product_group_history').select('group_id, created_at, updated_at').in('group_id', groupIds).order('created_at', { ascending: false }))
      : fetchAllRowsInChunks(groupIds, (chunk) => supabase.from('product_group_history').select('group_id, created_at, updated_at').in('group_id', chunk).order('created_at', { ascending: false })),
  ]);
  return { items: items || [], historyList: historyList || [] };
};

export const getPricingGroupsPage = async ({
  page = 1,
  pageSize = 100,
  search = '',
  activeTab = 'all',
  rateFilter = 'all',
  ranks = [],
} = {}) => {
  const from = (Math.max(1, page) - 1) * pageSize;
  const to = from + pageSize - 1;
  const cleanSearch = (search || '').trim();

  const buildGroupsQuery = (withUserJoin = true) => {
    const selectStr = withUserJoin
      ? `group_id, group_name, created_at, created_by, second_last_purchase, last_purchase, rank_rates, created_by_user:created_by(user_id, full_name, username)`
      : '*';
    let q = supabase.from('product_groups').select(selectStr, { count: 'exact' }).order('group_name', { ascending: true });
    if (cleanSearch) q = q.ilike('group_name', `%${cleanSearch}%`);
    return q;
  };

  if (activeTab === 'all' && rateFilter === 'all') {
    let groupsRes;
    try {
      groupsRes = await fetchRangeRowsWithCount(() => buildGroupsQuery(true), from, to);
    } catch {
      groupsRes = await fetchRangeRowsWithCount(() => buildGroupsQuery(false), from, to);
    }
    const groups = groupsRes.data || [];
    const groupIds = groups.map((g) => g.group_id).filter(Boolean);
    const { items, historyList } = await fetchDetailsForGroupIds(groupIds);
    return {
      data: enrichPricingGroups(groups, items, historyList),
      total: groupsRes.count || 0,
    };
  }

  // Filtered by needs_review or rateFilter: fetch matching groups, enrich, filter, and slice
  let groups;
  try {
    groups = await fetchAllRows(() => buildGroupsQuery(true));
  } catch {
    groups = await fetchAllRows(() => buildGroupsQuery(false));
  }
  const groupIds = (groups || []).map((g) => g.group_id).filter(Boolean);
  const { items, historyList } = await fetchDetailsForGroupIds(groupIds);
  let enriched = enrichPricingGroups(groups || [], items, historyList);

  if (activeTab === 'needs_review') {
    enriched = enriched.filter((g) => {
      const hasRateChanged =
        g.last_purchase_rate !== null &&
        g.last_purchase_rate !== undefined &&
        g.current_purchase_rate !== null &&
        g.current_purchase_rate !== undefined &&
        Number(g.current_purchase_rate) !== Number(g.last_purchase_rate);
      if (!hasRateChanged) return false;

      const hasAllRankRates = ranks.length > 0 && ranks.every((r) => {
        const val = g.rank_rates?.[r.rank_name] ?? (
          r.rank_name === 'A' ? g.a_rate :
            r.rank_name === 'B' ? g.b_rate :
              r.rank_name === 'C' ? g.c_rate : null
        );
        return val !== null && val !== undefined && String(val).trim() !== '';
      });
      if (!hasAllRankRates || !g.abc_updated_on) return true;
      if (g.rate_changed_on) {
        return new Date(g.abc_updated_on).getTime() < new Date(g.rate_changed_on).getTime();
      }
      return false;
    });
  } else if (rateFilter !== 'all') {
    enriched = enriched.filter((g) => {
      const hasAnyRate = ranks.length > 0
        ? ranks.some((r) => {
          const val = g.rank_rates?.[r.rank_name] ?? (
            r.rank_name === 'A' ? g.a_rate :
              r.rank_name === 'B' ? g.b_rate :
                r.rank_name === 'C' ? g.c_rate : null
          );
          return val !== null && val !== undefined && String(val).trim() !== '';
        })
        : Boolean(g.rank_rates && Object.values(g.rank_rates).some(v => v !== null && v !== undefined && String(v).trim() !== ''));
      return rateFilter === 'configured' ? hasAnyRate : !hasAnyRate;
    });
  }

  return {
    data: enriched.slice(from, to + 1),
    total: enriched.length,
  };
};

/**
 * Fetch all product groups with pricing information
 */
export const getAllPricingGroups = async () => {
  try {
    const [groups, items, historyList] = await Promise.all([
      fetchAllRows(() => supabase
        .from('product_groups')
        .select(`
          group_id,
          group_name,
          created_at,
          created_by,
          second_last_purchase,
          last_purchase,
          rank_rates,
          created_by_user:created_by(user_id, full_name, username)
        `)
        .order('group_name', { ascending: true })).catch(() =>
        fetchAllRows(() => supabase.from('product_groups').select('*').order('group_name', { ascending: true }))
      ),
      fetchAllRows(() => supabase
        .from('purchase_indent_items')
        .select(`
          group_id,
          rate,
          approved_rate,
          created_at,
          purchase_indents!inner (
            indent_id,
            indent_date,
            is_void,
            group_id
          )
        `)
        .order('created_at', { ascending: false })),
      fetchAllRows(() => supabase
        .from('product_group_history')
        .select('group_id, created_at, updated_at')
        .order('created_at', { ascending: false })),
    ]);

    return enrichPricingGroups(groups, items, historyList);
  } catch (error) {
    console.error('Error fetching pricing groups:', error);
    throw error;
  }
};

/**
 * Create a new product group with rank_rates jsonb
 */
export const createPricingGroup = async ({
  group_name,
  rank_rates,
  second_last_purchase,
  last_purchase,
  created_by,
}) => {
  try {
    const payload = {
      group_name: group_name?.trim(),
      rank_rates: rank_rates || {},
      second_last_purchase: second_last_purchase || null,
      last_purchase: last_purchase || null,
      created_by: created_by || null,
    };

    const { data, error } = await supabase
      .from('product_groups')
      .insert([payload])
      .select()
      .single();

    if (error) throw error;

    // Record initial rates in product_group_history
    if (data?.group_id && payload.rank_rates && Object.keys(payload.rank_rates).length > 0) {
      try {
        const { error: histErr } = await supabase.from('product_group_history').insert([
          {
            group_id: data.group_id,
            rank_rates: payload.rank_rates,
            second_last_purchase: payload.second_last_purchase,
            last_purchase: payload.last_purchase,
            updated_at: new Date().toISOString(),
          },
        ]);
        if (histErr) {
          console.warn('Initial product_group_history insert failed:', histErr.message, histErr);
        }
      } catch (err) {
        console.warn('Initial product_group_history insert note:', err.message);
      }
    }

    return data;
  } catch (error) {
    console.error('Error creating product group:', error);
    throw error;
  }
};

/**
 * Update rates or details for an existing product group
 */
export const updatePricingGroup = async (
  group_id,
  {
    group_name,
    rank_rates,
    second_last_purchase,
    last_purchase,
    updated_by,
  }
) => {
  try {
    const payload = {};
    if (group_name !== undefined) {
      payload.group_name = group_name?.trim();
    }
    if (rank_rates !== undefined) {
      payload.rank_rates = rank_rates || {};
    }
    if (second_last_purchase !== undefined) {
      payload.second_last_purchase = second_last_purchase || null;
    }
    if (last_purchase !== undefined) {
      payload.last_purchase = last_purchase || null;
    }

    const { data, error } = await supabase
      .from('product_groups')
      .update(payload)
      .eq('group_id', group_id)
      .select()
      .single();

    if (error) throw error;

    // Log the change in product_group_history with foreign key group_id and rank_rates
    try {
      const { error: histErr } = await supabase.from('product_group_history').insert([
        {
          group_id: data?.group_id || group_id,
          rank_rates: data?.rank_rates || payload.rank_rates || {},
          second_last_purchase: data?.second_last_purchase || null,
          last_purchase: data?.last_purchase || null,
          updated_at: new Date().toISOString(),
        },
      ]);
      if (histErr) {
        console.warn('product_group_history insert failed:', histErr.message, histErr);
      }
    } catch (historyErr) {
      console.warn('product_group_history insert note:', historyErr.message);
    }

    return data;
  } catch (error) {
    console.error('Error updating product group:', error);
    throw error;
  }
};

/**
 * Delete a product group
 */
export const deletePricingGroup = async (group_id) => {
  try {
    const { error } = await supabase
      .from('product_groups')
      .delete()
      .eq('group_id', group_id);

    if (error) throw error;
    return true;
  } catch (error) {
    console.error('Error deleting product group:', error);
    throw error;
  }
};

/**
 * Bulk delete multiple product groups
 */
export const bulkDeletePricingGroups = async (groupIds) => {
  try {
    if (!groupIds || groupIds.length === 0) return true;
    const { error } = await supabase
      .from('product_groups')
      .delete()
      .in('group_id', groupIds);

    if (error) throw error;
    return true;
  } catch (error) {
    console.error('Error deleting product groups in bulk:', error);
    throw error;
  }
};

/**
 * Bulk update rates for multiple product groups and log changes in product_group_history
 */
export const bulkUpdatePricingGroups = async (updates) => {
  try {
    if (!updates || updates.length === 0) return [];

    const results = await Promise.all(
      updates.map(async ({ group_id, rank_rates, group_name }) => {
        const payload = {
          rank_rates: rank_rates || {},
        };
        if (group_name?.trim()) {
          payload.group_name = group_name.trim();
        }

        const { data, error } = await supabase
          .from('product_groups')
          .update(payload)
          .eq('group_id', group_id)
          .select()
          .single();

        if (error) throw error;

        // Log the change in product_group_history
        try {
          const { error: histErr } = await supabase.from('product_group_history').insert([
            {
              group_id: data?.group_id || group_id,
              rank_rates: data?.rank_rates || payload.rank_rates,
              second_last_purchase: data?.second_last_purchase || null,
              last_purchase: data?.last_purchase || null,
              updated_at: new Date().toISOString(),
            },
          ]);
          if (histErr) {
            console.warn('product_group_history bulk insert failed:', histErr.message, histErr);
          }
        } catch (historyErr) {
          console.warn('product_group_history insert note:', historyErr.message);
        }

        return data;
      })
    );

    return results;
  } catch (error) {
    console.error('Error updating pricing groups in bulk:', error);
    throw error;
  }
};

/**
 * Fetch rate change history for a product group
 */
export const getGroupRateHistory = async (group_id) => {
  try {
    const { data, error } = await supabase
      .from('product_group_history')
      .select('*')
      .eq('group_id', group_id)
      .order('created_at', { ascending: false });

    if (error) throw error;
    return data || [];
  } catch (error) {
    console.error('Error fetching rate history:', error);
    return [];
  }
};
