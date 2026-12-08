import { supabase, fetchAllRows, fetchRangeRowsWithCount } from '../supabase';

export const getCustomersPage = async ({ page = 1, pageSize = 50, search = '', rankFilter = 'all', matchingRankIds = [] } = {}) => {
  const from = (Math.max(1, page) - 1) * pageSize;
  const to = from + pageSize - 1;
  const safeSearch = (search || '').trim().replace(/[,()]/g, ' ').trim();

  const buildQuery = (withRanksJoin = true) => {
    const selectStr = withRanksJoin ? '*, ranks(rank_id, rank_name)' : '*';
    let q = supabase.from('customers').select(selectStr, { count: 'exact' }).order('name', { ascending: true });
    if (rankFilter && rankFilter !== 'all') {
      q = q.eq('rank_id', rankFilter);
    }
    if (safeSearch) {
      const orParts = [
        `name.ilike.%${safeSearch}%`,
        `location.ilike.%${safeSearch}%`,
        `phone_number.ilike.%${safeSearch}%`,
        `email.ilike.%${safeSearch}%`,
        `gst_number.ilike.%${safeSearch}%`,
        `crm_follow_up.ilike.%${safeSearch}%`,
      ];
      if (matchingRankIds.length > 0 && matchingRankIds.length <= 100) {
        orParts.push(`rank_id.in.(${matchingRankIds.join(',')})`);
      }
      q = q.or(orParts.join(','));
    }
    return q;
  };

  try {
    const { data, count } = await fetchRangeRowsWithCount(() => buildQuery(true), from, to);
    return { data: data || [], total: count || 0 };
  } catch {
    const { data, count } = await fetchRangeRowsWithCount(() => buildQuery(false), from, to);
    return { data: data || [], total: count || 0 };
  }
};

export const getAllCustomers = async () => {
  try {
    return await fetchAllRows(() => supabase
      .from('customers')
      .select(`
        *,
        ranks (
          rank_id,
          rank_name
        )
      `)
      .order('name', { ascending: true }));
  } catch {
    return fetchAllRows(() => supabase
      .from('customers')
      .select('*')
      .order('name', { ascending: true }));
  }
};

export const createCustomer = async ({ name, location, phone_number, email, gst_number, crm_follow_up, rank_id }) => {
  const { data, error } = await supabase
    .from('customers')
    .insert([{
      name,
      location,
      phone_number,
      email,
      gst_number,
      crm_follow_up,
      rank_id: rank_id || null,
    }])
    .select()
    .single();
  if (error) throw error;
  return data;
};

export const updateCustomer = async ({ customer_id, name, location, phone_number, email, gst_number, crm_follow_up, rank_id }) => {
  const { data, error } = await supabase
    .from('customers')
    .update({
      name,
      location,
      phone_number,
      email,
      gst_number,
      crm_follow_up,
      rank_id: rank_id || null,
    })
    .eq('customer_id', customer_id)
    .select()
    .single();
  if (error) throw error;
  return data;
};

export const deleteCustomer = async (customer_id) => {
  const { error } = await supabase
    .from('customers')
    .delete()
    .eq('customer_id', customer_id);
  if (error) throw error;
};

export const bulkImportCustomers = async (rows) => {
  const results = { successCount: 0, errorCount: 0, errors: [] };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row.name) {
      results.errorCount++;
      results.errors.push({ row: i + 2, message: 'Name is required' });
      continue;
    }
    try {
      const { error } = await supabase.from('customers').insert([{
        name: row.name,
        phone_number: row.phone_number || null,
        email: row.email || null,
        location: row.location || null,
        gst_number: row.gst_number || null,
        crm_follow_up: row.crm_follow_up || null,
        rank_id: row.rank_id || null,
      }]);
      if (error) throw error;
      results.successCount++;
    } catch (err) {
      results.errorCount++;
      results.errors.push({ row: i + 2, message: err.message });
    }
  }
  return results;
};

