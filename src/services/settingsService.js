import { supabase, fetchAllRows, fetchRangeRowsWithCount } from '../supabase';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const fetchUsersPage = async ({ page = 1, pageSize = 10, search = '' } = {}) => {
  const from = (Math.max(1, page) - 1) * pageSize;
  const to = from + pageSize - 1;
  const safeSearch = (search || '').trim().replace(/[,()]/g, ' ').trim();

  const buildQuery = () => {
    let q = supabase.from('users').select('*', { count: 'exact' }).order('created_at', { ascending: false });
    if (safeSearch) {
      const orParts = [
        `full_name.ilike.%${safeSearch}%`,
        `email.ilike.%${safeSearch}%`,
        `designation.ilike.%${safeSearch}%`,
        `department.ilike.%${safeSearch}%`,
        `username.ilike.%${safeSearch}%`,
      ];
      if (UUID_REGEX.test(safeSearch)) {
        orParts.push(`user_id.eq.${safeSearch}`);
      }
      q = q.or(orParts.join(','));
    }
    return q;
  };

  const { data, count } = await fetchRangeRowsWithCount(buildQuery, from, to);
  return { data: data || [], total: count || 0 };
};

export const fetchAllUsers = async () => {
  return fetchAllRows(() => supabase
    .from('users')
    .select('*')
    .order('created_at', { ascending: false }));
};

export const createUser = async (userData) => {
  const { password, user_id, ...rest } = userData;
  const payload = { ...rest, password_hash: password };
  const { error } = await supabase.from('users').insert([payload]);
  if (error) throw error;
};

export const updateUser = async (userId, userData) => {
  const { password, ...rest } = userData;
  const payload = password ? { ...rest, password_hash: password } : rest;
  const { error } = await supabase
    .from('users')
    .update(payload)
    .eq('user_id', userId);

  if (error) throw error;
};

export const checkUsernameExists = async (username) => {
  const { data, error } = await supabase
    .from('users')
    .select('user_id')
    .eq('username', username);

  if (error) throw error;
  return data;
};

export const checkUserIdExists = async (userId) => {
  const { data, error } = await supabase
    .from('users')
    .select('user_id')
    .eq('user_id', userId);

  if (error) throw error;
  return data;
};

// ---------- Departments ----------
export const fetchDepartments = async () => {
  const { data, error } = await supabase
    .from('departments')
    .select('*')
    .order('name', { ascending: true });
  if (error) throw error;
  return data || [];
};

export const createDepartment = async ({ name, description }) => {
  const { error } = await supabase
    .from('departments')
    .insert([{ name: name.trim(), description: description?.trim() || null }]);
  if (error) throw error;
};

export const updateDepartment = async (id, { name, description, is_active }) => {
  const { error } = await supabase
    .from('departments')
    .update({ name: name.trim(), description: description?.trim() || null, is_active })
    .eq('id', id);
  if (error) throw error;
};

export const deleteDepartment = async (id) => {
  const { error } = await supabase.from('departments').delete().eq('id', id);
  if (error) throw error;
};

// ---------- Designations ----------
export const fetchDesignations = async () => {
  const { data, error } = await supabase
    .from('designations')
    .select('*')
    .order('name', { ascending: true });
  if (error) throw error;
  return data || [];
};

export const createDesignation = async ({ name, description }) => {
  const { error } = await supabase
    .from('designations')
    .insert([{ name: name.trim(), description: description?.trim() || null }]);
  if (error) throw error;
};

export const updateDesignation = async (id, { name, description, is_active }) => {
  const { error } = await supabase
    .from('designations')
    .update({ name: name.trim(), description: description?.trim() || null, is_active })
    .eq('id', id);
  if (error) throw error;
};

export const deleteDesignation = async (id) => {
  const { error } = await supabase.from('designations').delete().eq('id', id);
  if (error) throw error;
};
