import { supabase, fetchAllRows, fetchRangeRowsWithCount } from '../supabase';

export const getRanksPage = async ({ page = 1, pageSize = 50, search = '' } = {}) => {
  const from = (Math.max(1, page) - 1) * pageSize;
  const to = from + pageSize - 1;
  const safeSearch = (search || '').trim();

  const buildQuery = () => {
    let q = supabase.from('ranks').select('*', { count: 'exact' }).order('rank_name', { ascending: true });
    if (safeSearch) {
      q = q.ilike('rank_name', `%${safeSearch}%`);
    }
    return q;
  };

  const { data, count } = await fetchRangeRowsWithCount(buildQuery, from, to);
  return { data: data || [], total: count || 0 };
};

export const getAllRanks = async () => {
  return fetchAllRows(() => supabase
    .from('ranks')
    .select('*')
    .order('rank_name', { ascending: true }));
};

export const createRank = async (rank_name, is_active = true) => {
  const { data, error } = await supabase
    .from('ranks')
    .insert([{ rank_name, is_active }])
    .select()
    .single();
  if (error) throw error;
  return data;
};

export const updateRank = async (rank_id, rank_name, is_active = true) => {
  const { data, error } = await supabase
    .from('ranks')
    .update({ rank_name, is_active, updated_at: new Date().toISOString() })
    .eq('rank_id', rank_id)
    .select()
    .single();
  if (error) throw error;
  return data;
};

export const deleteRank = async (rank_id) => {
  const { error } = await supabase
    .from('ranks')
    .delete()
    .eq('rank_id', rank_id);
  if (error) throw error;
};
