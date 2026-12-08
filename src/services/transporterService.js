import { supabase, fetchAllRows, fetchRangeRowsWithCount } from '../supabase';

export const getTransportersPage = async ({ page = 1, pageSize = 50, search = '' } = {}) => {
  const from = (Math.max(1, page) - 1) * pageSize;
  const to = from + pageSize - 1;
  const safeSearch = (search || '').trim().replace(/[,()]/g, ' ').trim();

  const buildQuery = () => {
    let q = supabase.from('transporters').select('*', { count: 'exact' }).order('name', { ascending: true });
    if (safeSearch) {
      q = q.or([
        `name.ilike.%${safeSearch}%`,
        `vehicle_number.ilike.%${safeSearch}%`,
        `driver_phone_number.ilike.%${safeSearch}%`,
      ].join(','));
    }
    return q;
  };

  const { data, count } = await fetchRangeRowsWithCount(buildQuery, from, to);
  return { data: data || [], total: count || 0 };
};

export const getAllTransporters = async () => {
  return fetchAllRows(() => supabase
    .from('transporters')
    .select('*')
    .order('name', { ascending: true }));
};

// Every transporter also needs a matching godown (Type = Transporter) so it shows
// up in the Godown Summary / Live Stock views like any other stock location. The
// godown row is created with the SAME id as the transporter (godown_id = transporter_id)
// so the two stay linked 1:1. Best-effort: a failure here shouldn't block the
// transporter itself from being saved.
const ensureTransporterGodown = async (transporterId, name) => {
  try {
    const { data: existing, error: lookupError } = await supabase
      .from('godowns')
      .select('godown_id')
      .eq('godown_id', transporterId)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (existing) return;

    const { error } = await supabase
      .from('godowns')
      .insert([{ godown_id: transporterId, name, is_active: true, godown_type: 'Transporter' }]);
    if (error) throw error;
  } catch (err) {
    console.error('Failed to auto-create matching godown for transporter:', err);
  }
};

// Turns off the linked godown when "Maintain Godown" is unchecked. Deactivates
// rather than deletes, since the godown_id may already be referenced by stock
// transactions.
const deactivateTransporterGodown = async (transporterId) => {
  try {
    const { error } = await supabase
      .from('godowns')
      .update({ is_active: false })
      .eq('godown_id', transporterId);
    if (error) throw error;
  } catch (err) {
    console.error('Failed to deactivate matching godown for transporter:', err);
  }
};

export const createTransporter = async ({ name, vehicle_number, driver_phone_number, maintainGodown = true }) => {
  const { data, error } = await supabase
    .from('transporters')
    .insert([{ name, vehicle_number, driver_phone_number }])
    .select()
    .single();
  if (error) throw error;
  if (maintainGodown) await ensureTransporterGodown(data.transporter_id, name);
  return data;
};

export const updateTransporter = async ({ transporter_id, name, vehicle_number, driver_phone_number, maintainGodown = true }) => {
  const { data, error } = await supabase
    .from('transporters')
    .update({ name, vehicle_number, driver_phone_number })
    .eq('transporter_id', transporter_id)
    .select()
    .single();
  if (error) throw error;
  if (maintainGodown) await ensureTransporterGodown(transporter_id, name);
  else await deactivateTransporterGodown(transporter_id);
  return data;
};

export const deleteTransporter = async (transporter_id) => {
  // The database foreign key used to refuse this; a soft delete would not.
  const { count, error: usedErr } = await supabase
    .from('purchase_deliveries')
    .select('delivery_id', { count: 'exact', head: true })
    .eq('transporter_id', transporter_id);
  if (usedErr) throw usedErr;
  if (count > 0) throw new Error(`This transporter can't be deleted because it is used in ${count} purchase deliver${count === 1 ? 'y' : 'ies'}.`);

  const { error } = await supabase
    .from('transporters')
    .delete()
    .eq('transporter_id', transporter_id);
  if (error) throw error;
};

export const bulkImportTransporters = async (rows) => {
  const results = { successCount: 0, errorCount: 0, errors: [] };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row.name) {
      results.errorCount++;
      results.errors.push({ row: i + 2, message: 'Name is required' });
      continue;
    }
    try {
      const { data, error } = await supabase.from('transporters').insert([{
        name: row.name,
        vehicle_number: row.vehicle_number || null,
        driver_phone_number: row.driver_phone_number || null,
      }]).select().single();
      if (error) throw error;
      await ensureTransporterGodown(data.transporter_id, row.name);
      results.successCount++;
    } catch (err) {
      results.errorCount++;
      results.errors.push({ row: i + 2, message: err.message });
    }
  }
  return results;
};


// Lifting numbers of lifts that sat in a transporter's godown and were then
// moved on to our own godown. Leaving "In Transport Godown" for Arrived voids
// the lift's stock-in at the transporter godown with exactly this reason
// (see purchaseService), so that voided entry is the record of the lift
// having passed through the transporter godown. Used by Transporter
// Transactions for its Inward / Outward / Remaining figures.
export const getLiftsMovedOutOfTransporterGodown = async () => {
  const rows = await fetchAllRows(() => supabase
    .from('transactions')
    .select('lifting_number, godown_id')
    .eq('txn_type', 'PURCHASE_IN')
    .eq('is_void', true)
    .eq('void_reason', 'Moved to destination godown on Arrived'));
  return new Set((rows || []).map(r => r.lifting_number).filter(Boolean));
};

// ─── Freight Rate Functions ───────────────────────────────────────────────────

export const getFreightRates = async () => {
  return fetchAllRows(() => supabase
    .from('freight_rates')
    .select(`
      *,
      transporters:transporter_id(transporter_id, name)
    `)
    .order('created_at', { ascending: false }));
};

export const getFreightRatesPage = async ({ page = 1, pageSize = 50, search = '' } = {}) => {
  const from = (Math.max(1, page) - 1) * pageSize;
  const to = from + pageSize - 1;
  const safeSearch = (search || '').trim().replace(/[,()]/g, ' ').trim();

  let matchingTransporterIds = [];
  if (safeSearch) {
    const tRows = await fetchAllRows(() => supabase
      .from('transporters')
      .select('transporter_id')
      .ilike('name', `%${safeSearch}%`));
    matchingTransporterIds = tRows.map((t) => t.transporter_id).filter(Boolean);
  }

  const buildQuery = () => {
    let q = supabase
      .from('freight_rates')
      .select(`
        *,
        transporters:transporter_id(transporter_id, name)
      `, { count: 'exact' })
      .order('created_at', { ascending: false });
    if (safeSearch) {
      const orParts = [`city.ilike.%${safeSearch}%`];
      if (matchingTransporterIds.length > 0 && matchingTransporterIds.length <= 100) {
        orParts.push(`transporter_id.in.(${matchingTransporterIds.join(',')})`);
      }
      q = q.or(orParts.join(','));
    }
    return q;
  };

  const { data, count } = await fetchRangeRowsWithCount(buildQuery, from, to);
  return { data: data || [], total: count || 0 };
};

export const createFreightRate = async ({ transporter_id, city, rate_with_gst, rate_without_gst }) => {
  const { data, error } = await supabase
    .from('freight_rates')
    .insert([{ transporter_id, city: city.trim(), rate_with_gst, rate_without_gst }])
    .select()
    .single();
  if (error) throw error;
  return data;
};

export const updateFreightRate = async ({ rate_id, city, rate_with_gst, rate_without_gst }) => {
  const { data, error } = await supabase
    .from('freight_rates')
    .update({ city: city.trim(), rate_with_gst, rate_without_gst, updated_at: new Date().toISOString() })
    .eq('rate_id', rate_id)
    .select()
    .single();
  if (error) throw error;
  return data;
};

export const deleteFreightRate = async (rate_id) => {
  const { error } = await supabase
    .from('freight_rates')
    .delete()
    .eq('rate_id', rate_id);
  if (error) throw error;
};

/** Save freight billing data for one Hisab Sheet row */
export const updateHisabRow = async (delivery_id, { freight_rate, freight_rate_type, freight_amount, freight_payment_status, remarks }) => {
  const patch = { freight_rate, freight_rate_type, freight_amount, freight_payment_status };
  if (remarks !== undefined) patch.remarks = remarks;
  const { error } = await supabase
    .from('purchase_deliveries')
    .update(patch)
    .eq('delivery_id', delivery_id);
  if (error) throw error;
};
