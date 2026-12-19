import { supabase, fetchAllRows, fetchAllRowsInChunks, fetchAllRowsWithCount, fetchRangeRowsWithCount } from '../supabase';
import { hasValidQtyPrecision, formatQty } from '../lib/qty';

const getTodayLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const IN_TXN_TYPES = ['OPEN_STOCK','IN_FACTORY','PRODUCTION_IN','TRANSFER_IN','ADJUSTMENT_IN','PURCHASE_IN','PURCHASE_IN(TPT)'];
const isInTxnType = (t) => IN_TXN_TYPES.includes(t);

// txn_at is the real moment a stock movement happened; every ledger order
// (running balance, edit/void checks) uses it instead of created_at, so editing
// an entry (void + re-insert) cannot reshuffle same-day order.
//  - same date as the original  -> keep the original txn_at
//  - IN entry on a new date     -> start of that day (IST)
//  - OUT entry, today           -> now
//  - OUT entry, earlier date    -> end of that day (IST)
// i.e. when the real time is unknown, stock-in counts before stock-out.
export const computeTxnAt = (txnDate, txnType, original = null) => {
  if (original?.txn_at && original.txn_date === txnDate) return original.txn_at;
  if (isInTxnType(txnType)) return `${txnDate}T00:00:00+05:30`;
  if (txnDate >= getTodayLocal()) return new Date().toISOString();
  return `${txnDate}T23:59:59+05:30`;
};

// Single ordering rule for the ledger: date, then txn_at, then stock-in first, then id.
const compareTxnOrder = (a, b) => {
  if (a.txn_date !== b.txn_date) return a.txn_date < b.txn_date ? -1 : 1;
  const av = Date.parse(a.txn_at || a.created_at || '') || 0;
  const bv = Date.parse(b.txn_at || b.created_at || '') || 0;
  if (av !== bv) return av - bv;
  const ai = isInTxnType(a.txn_type) ? 0 : 1;
  const bi = isInTxnType(b.txn_type) ? 0 : 1;
  if (ai !== bi) return ai - bi;
  return String(a.txn_id) < String(b.txn_id) ? -1 : 1;
};

export const getStockBalanceBeforeTxn = async (productId, godownId, txnId, txnDate) => {
  const { data, error } = await supabase
    .from('transactions')
    .select('txn_id, qty, txn_type, txn_date, txn_at, created_at')
    .eq('product_id', productId)
    .eq('godown_id', godownId)
    .eq('is_void', false)
    .lte('txn_date', txnDate);
  if (error) throw error;

  let balance = 0;
  for (const row of [...(data || [])].sort(compareTxnOrder)) {
    if (row.txn_id === txnId) return balance;
    const inc = ['OPEN_STOCK','IN_FACTORY','PRODUCTION_IN','TRANSFER_IN','ADJUSTMENT_IN','PURCHASE_IN','PURCHASE_IN(TPT)'].includes(row.txn_type) ? Number(row.qty) : -Number(row.qty);
    balance += inc;
  }
  return balance;
};

export const getStockBalance = async (productId, godownId) => {
  const { data, error } = await supabase
    .from('godown_stock')
    .select('current_stock')
    .eq('product_id', productId)
    .eq('godown_id', godownId)
    .maybeSingle();
  if (error) throw error;
  return data?.current_stock ?? 0;
};

export const getProduct = async (productId, { includeDeleted = false } = {}) => {
  let q = supabase
    .from('products')
    .select('*')
    .eq('product_id', productId);
  if (includeDeleted) q = q.in('is_deleted', [true, false]);
  const { data, error } = await q.single();
  if (error) throw error;
  return data;
};

export const getGodown = async (godownId) => {
  const { data, error } = await supabase
    .from('godowns')
    .select('*')
    .eq('godown_id', godownId)
    .single();
  if (error) throw error;
  return data;
};

// Shared by Factory Stock In (IN_FACTORY) and Production (PRODUCTION_IN) —
// same shape (Product, Godown, Qty, Date), only the recorded txn_type
// differs, so it's one insert path parameterized by type rather than two
// near-identical copies.
const addStockInTxn = async (txn_type, { product_id, godown_id, qty, txn_date, created_by }) => {
  if (!qty || Number(qty) <= 0) throw new Error('Quantity must be greater than zero.');
  if (!hasValidQtyPrecision(Number(qty))) throw new Error('Quantity can have at most two decimal places.');
  if (txn_date > getTodayLocal()) throw new Error('Transaction date cannot be in the future.');

  const { data: product, error: prodErr } = await supabase
    .from('products')
    .select('product_id')
    .eq('product_id', product_id)
    .single();
  if (prodErr) throw new Error('Product not found.');

  const { data: godown, error: godErr } = await supabase
    .from('godowns')
    .select('godown_id, is_active')
    .eq('godown_id', godown_id)
    .single();
  if (godErr) throw new Error('Godown not found.');
  if (!godown.is_active) throw new Error('Godown is inactive.');

  const back_dated = txn_date < getTodayLocal();
  const txn_at = computeTxnAt(txn_date, txn_type);

  const { data, error } = await supabase
    .from('transactions')
    .insert([{
      product_id, godown_id, txn_date, txn_type,
      qty: Number(qty), is_void: false, created_by, back_dated, txn_at,
    }])
    .select()
    .single();
  if (error) throw error;
  return data;
};

const bulkAddStockInTxn = async (txn_type, rows) => {
  if (!rows || rows.length === 0) return [];
  
  const today = getTodayLocal();
  const insertPayloads = [];

  for (let i = 0; i < rows.length; i++) {
    const { product_id, godown_id, qty, txn_date, created_by } = rows[i];
    
    if (!qty || Number(qty) <= 0) throw new Error(`Row ${i + 1}: Quantity must be greater than zero.`);
    if (!hasValidQtyPrecision(Number(qty))) throw new Error(`Row ${i + 1}: Quantity can have at most two decimal places.`);
    if (txn_date > today) throw new Error(`Row ${i + 1}: Transaction date cannot be in the future.`);

    const back_dated = txn_date < today;
    insertPayloads.push({
      product_id, godown_id, txn_date, txn_type,
      qty: Number(qty), is_void: false, created_by, back_dated,
    });
  }

  const { data, error } = await supabase
    .from('transactions')
    .insert(insertPayloads)
    .select();
    
  if (error) throw error;
  return data;
};

export const addFactoryStock = (payload) => addStockInTxn('IN_FACTORY', payload);
export const bulkAddFactoryStock = (rows) => bulkAddStockInTxn('IN_FACTORY', rows);

export const addProductionStock = (payload) => addStockInTxn('PRODUCTION_IN', payload);
export const bulkAddProductionStock = (rows) => bulkAddStockInTxn('PRODUCTION_IN', rows);

export const transferStock = async ({ product_id, from_product_id, to_product_id, from_godown_id, to_godown_id, qty, txn_date, created_by }) => {
  const srcProductId = from_product_id || product_id;
  const dstProductId = to_product_id || product_id;
  if (!srcProductId || !dstProductId) throw new Error('Source and destination products are required.');
  if (!qty || Number(qty) <= 0) throw new Error('Quantity must be greater than zero.');
  if (!hasValidQtyPrecision(Number(qty))) throw new Error('Quantity can have at most two decimal places.');
  if (txn_date > getTodayLocal()) throw new Error('Transaction date cannot be in the future.');
  if (srcProductId === dstProductId && from_godown_id === to_godown_id) {
    throw new Error('Source and destination godowns must be different.');
  }

  const { data: destGodown } = await supabase
    .from('godowns')
    .select('is_active')
    .eq('godown_id', to_godown_id)
    .single();
  if (!destGodown?.is_active) throw new Error('Destination godown is inactive.');

  const pair_id = crypto.randomUUID();
  const back_dated = txn_date < getTodayLocal();
  const outTxnAt = computeTxnAt(txn_date, 'TRANSFER_OUT');
  const inTxnAt  = computeTxnAt(txn_date, 'TRANSFER_IN');
  const now = new Date().toISOString();

  if (back_dated) {
    const fsgResult = await runFSG(srcProductId, from_godown_id, txn_date, {
      removeTxnIds: [],
      addRows: [{
        txn_id: 'new-transfer-out',
        product_id: srcProductId, godown_id: from_godown_id, txn_date,
        txn_type: 'TRANSFER_OUT', qty: Number(qty), created_at: now, txn_at: outTxnAt,
      }],
    });
    if (!fsgResult.passed) throw new Error(fsgResult.message);
  } else {
    const available = await getStockBalance(srcProductId, from_godown_id);
    if (available < Number(qty)) throw new Error(`Cannot transfer ${qty} units. Available stock: ${available}.`);
  }

  const { data, error } = await supabase
    .from('transactions')
    .insert([
      {
        product_id: srcProductId, godown_id: from_godown_id, txn_date,
        txn_type: 'TRANSFER_OUT', qty: Number(qty),
        is_void: false, pair_id, created_by, back_dated, txn_at: outTxnAt,
      },
      {
        product_id: dstProductId, godown_id: to_godown_id, txn_date,
        txn_type: 'TRANSFER_IN', qty: Number(qty),
        is_void: false, pair_id, created_by, back_dated, txn_at: inTxnAt,
      },
    ])
    .select();
  if (error) throw error;
  return data;
};

// Bulk version of transferStock above — Transfer Stock's Grouping-picker
// checklist (multiple products, one shared From/To godown pair). Each row
// is validated the same way a single transferStock() call would be
// (positive qty, valid precision, not future-dated, source != destination,
// destination active, enough stock at the source), tracking a running
// per-(product, from_godown) deduction so two rows moving the same product
// out of the same source can't both "see" the same starting balance and
// jointly overdraw it.
export const bulkTransferStock = async (rows, created_by) => {
  const errors = [];
  const validEntries = [];
  if (!rows || rows.length === 0) return { successCount: 0, errorCount: 0, errors };

  const today = getTodayLocal();
  const productIds = [...new Set(rows.flatMap(r => [r.from_product_id || r.product_id, r.to_product_id || r.product_id]).filter(Boolean))];
  const godownIds = [...new Set(rows.flatMap(r => [r.from_godown_id, r.to_godown_id]).filter(Boolean))];

  const { data: stockRows, error: stockErr } = await supabase
    .from('godown_stock')
    .select('product_id, godown_id, current_stock')
    .in('product_id', productIds.length > 0 ? productIds : [null])
    .in('godown_id', godownIds.length > 0 ? godownIds : [null]);
  if (stockErr) throw stockErr;
  const stockMap = {};
  (stockRows || []).forEach(s => {
    stockMap[`${s.product_id}_${s.godown_id}`] = Number(s.current_stock) || 0;
  });

  const { data: godownRows, error: godownErr } = await supabase
    .from('godowns')
    .select('godown_id, is_active')
    .in('godown_id', godownIds.length > 0 ? godownIds : [null]);
  if (godownErr) throw godownErr;
  const activeMap = {};
  (godownRows || []).forEach(g => { activeMap[g.godown_id] = g.is_active; });

  const deductedMap = {};

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const fromProductId = row.from_product_id || row.product_id;
    const toProductId = row.to_product_id || row.product_id;
    const isSameProduct = fromProductId === toProductId;
    const label = `Row ${i + 1}${row.productName ? `: ${row.productName}` : ''}`;
    const qty = Number(row.qty);
    const txnDate = row.txn_date || today;

    if (!fromProductId || !toProductId) { errors.push({ row: label, message: 'Source and destination products are required' }); continue; }
    if (!row.from_godown_id) { errors.push({ row: label, message: 'Source godown is required' }); continue; }
    if (!row.to_godown_id) { errors.push({ row: label, message: 'Destination godown is required' }); continue; }
    if (isSameProduct && row.from_godown_id === row.to_godown_id) {
      errors.push({ row: label, message: 'Source and destination godowns must be different' });
      continue;
    }
    if (isNaN(qty) || qty <= 0 || !hasValidQtyPrecision(qty)) {
      errors.push({ row: label, message: 'Quantity must be a valid positive number with at most two decimal places' });
      continue;
    }
    if (txnDate > today) { errors.push({ row: label, message: 'Date cannot be in the future' }); continue; }
    if (!activeMap[row.to_godown_id]) { errors.push({ row: label, message: 'Destination godown is inactive' }); continue; }

    const stockKey = `${fromProductId}_${row.from_godown_id}`;
    const available = stockMap[stockKey] || 0;
    const alreadyDeducted = deductedMap[stockKey] || 0;
    const remaining = available - alreadyDeducted;
    if (remaining < qty) {
      errors.push({ row: label, message: `Insufficient stock. Available: ${remaining}, Requested: ${qty}` });
      continue;
    }
    deductedMap[stockKey] = alreadyDeducted + qty;

    const pair_id = crypto.randomUUID();
    const back_dated = txnDate < today;
    validEntries.push(
      { product_id: fromProductId, godown_id: row.from_godown_id, txn_date: txnDate, txn_type: 'TRANSFER_OUT', qty, is_void: false, pair_id, created_by, back_dated },
      { product_id: toProductId, godown_id: row.to_godown_id, txn_date: txnDate, txn_type: 'TRANSFER_IN', qty, is_void: false, pair_id, created_by, back_dated },
    );
  }

  let successCount = 0;
  if (validEntries.length > 0) {
    const CHUNK_SIZE = 1000;
    for (let i = 0; i < validEntries.length; i += CHUNK_SIZE) {
      const chunk = validEntries.slice(i, i + CHUNK_SIZE);
      const { error: txnError } = await supabase.from('transactions').insert(chunk);
      if (txnError) throw txnError;
    }
    successCount = validEntries.length / 2; // each transfer is a TRANSFER_OUT + TRANSFER_IN pair
  }

  return { successCount, errorCount: errors.length, errors };
};

export const dispatchStock = async ({ product_id, godown_id, qty, txn_date, created_by, dispatch_plan_id, dispatch_number }) => {
  if (!qty || Number(qty) <= 0) throw new Error('Quantity must be greater than zero.');
  if (!hasValidQtyPrecision(Number(qty))) throw new Error('Quantity can have at most two decimal places.');
  if (txn_date > getTodayLocal()) throw new Error('Transaction date cannot be in the future.');

  const product = await getProduct(product_id);
  const back_dated = txn_date < getTodayLocal();
  const txnAt = computeTxnAt(txn_date, 'OUT_GODOWN');

  if (back_dated) {
    // For back-dated dispatches, simulate the full timeline from txn_date to
    // catch cases where inserting here makes a future balance go negative
    // (current-balance check alone misses this when prior entries were added later).
    const fsgResult = await runFSG(product_id, godown_id, txn_date, {
      removeTxnIds: [],
      addRows: [{
        txn_id: 'new-dispatch',
        product_id, godown_id, txn_date, txn_type: 'OUT_GODOWN',
        qty: Number(qty), created_at: new Date().toISOString(), txn_at: txnAt,
      }],
    });
    if (!fsgResult.passed) throw new Error(fsgResult.message);
  } else {
    const available = await getStockBalance(product_id, godown_id);
    if (available < Number(qty) && !product.allow_negative_stock) {
      throw new Error(`Insufficient stock. Available: ${available}, Requested: ${qty}. Entry blocked.`);
    }
  }

  const insertPayload = {
    product_id, godown_id, txn_date, txn_type: 'OUT_GODOWN',
    qty: Number(qty), is_void: false, created_by, back_dated, txn_at: txnAt,
  };
  if (dispatch_plan_id) insertPayload.dispatch_plan_id = dispatch_plan_id;
  if (dispatch_number) insertPayload.dispatch_number = dispatch_number;

  const { data, error } = await supabase
    .from('transactions')
    .insert([insertPayload])
    .select()
    .single();
  if (error) throw error;
  return data;
};

export const bulkAddManualDispatchStock = async (entries) => {
  if (!entries || entries.length === 0) throw new Error('No entries provided.');

  // Pre-fetch products to check for allow_negative_stock
  const productIds = [...new Set(entries.map(e => e.product_id))];
  const { data: productsData } = await supabase
    .from('products')
    .select('product_id, allow_negative_stock')
    .in('product_id', productIds);
  const productsMap = {};
  for (const p of productsData || []) productsMap[p.product_id] = p;

  // Pre-fetch all godown_stock to check balances
  const { data: stockData } = await supabase
    .from('godown_stock')
    .select('product_id, godown_id, current_stock')
    .in('product_id', productIds);
  
  const stockMap = {};
  for (const s of stockData || []) {
    stockMap[`${s.product_id}_${s.godown_id}`] = Number(s.current_stock) || 0;
  }

  const validEntries = [];
  const tempDispatchedMap = {};

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const qty = Number(entry.qty);
    if (!qty || qty <= 0 || !hasValidQtyPrecision(qty)) throw new Error(`Row ${i + 1}: Invalid quantity.`);
    if (entry.txn_date > getTodayLocal()) throw new Error(`Row ${i + 1}: Date cannot be in the future.`);

    const stockKey = `${entry.product_id}_${entry.godown_id}`;
    const available = stockMap[stockKey] || 0;
    const previouslyDispatched = tempDispatchedMap[stockKey] || 0;
    const remaining = available - previouslyDispatched;

    const product = productsMap[entry.product_id];
    if (remaining < qty && !product?.allow_negative_stock) {
      throw new Error(`Row ${i + 1}: Insufficient stock. Available: ${remaining}, Requested: ${qty}`);
    }

    tempDispatchedMap[stockKey] = previouslyDispatched + qty;

    validEntries.push({
      product_id: entry.product_id,
      godown_id: entry.godown_id,
      txn_date: entry.txn_date,
      txn_type: 'OUT_GODOWN',
      qty,
      is_void: false,
      created_by: entry.created_by,
      back_dated: entry.txn_date < getTodayLocal(),
    });
  }

  const { data, error } = await supabase
    .from('transactions')
    .insert(validEntries)
    .select();
  if (error) throw error;
  return data;
};

export const runFSG = async (productId, godownId, fromDate, { removeTxnIds = [], addRows = [] }) => {
  const product = await getProduct(productId, { includeDeleted: true });

  const { data: anchorRows } = await supabase
    .from('transactions')
    .select('qty, txn_type')
    .eq('product_id', productId)
    .eq('godown_id', godownId)
    .eq('is_void', false)
    .lt('txn_date', fromDate);

  const anchorBalance = (anchorRows || []).reduce((sum, r) => {
    return sum + (['OPEN_STOCK','IN_FACTORY','PRODUCTION_IN','TRANSFER_IN','ADJUSTMENT_IN','PURCHASE_IN','PURCHASE_IN(TPT)'].includes(r.txn_type) ? Number(r.qty) : -Number(r.qty));
  }, 0);

  const { data: futureRows } = await supabase
    .from('transactions')
    .select('*')
    .eq('product_id', productId)
    .eq('godown_id', godownId)
    .eq('is_void', false)
    .gte('txn_date', fromDate);

  const remaining = (futureRows || []).filter(r => !removeTxnIds.includes(r.txn_id));
  const merged = [...remaining, ...addRows];

  merged.sort(compareTxnOrder);

  let running = anchorBalance;
  for (const row of merged) {
    const inc = ['OPEN_STOCK','IN_FACTORY','PRODUCTION_IN','TRANSFER_IN','ADJUSTMENT_IN','PURCHASE_IN','PURCHASE_IN(TPT)'].includes(row.txn_type) ? Number(row.qty) : -Number(row.qty);
    running += inc;
    if (running < 0 && !product.allow_negative_stock) {
      return {
        passed: false,
        message: `This change would make txn #${String(row.txn_id).substring(0, 8)} (${row.txn_type.replace(/_/g, ' ')} of ${formatQty(row.qty)} on ${row.txn_date}) invalid — balance would reach ${formatQty(running)}. Please resolve that entry first.`,
        failingRow: { ...row, runningBalance: running },
      };
    }
  }

  return { passed: true };
};

export const getAffectedTransactionsImpact = async (productId, godownId, fromDate, { removeTxnIds = [], addRows = [] }) => {
  const product = await getProduct(productId, { includeDeleted: true });

  const { data: anchorRows } = await supabase
    .from('transactions')
    .select('qty, txn_type')
    .eq('product_id', productId)
    .eq('godown_id', godownId)
    .eq('is_void', false)
    .lt('txn_date', fromDate);

  const anchorBalance = (anchorRows || []).reduce((sum, r) => {
    return sum + (['OPEN_STOCK','IN_FACTORY','PRODUCTION_IN','TRANSFER_IN','ADJUSTMENT_IN','PURCHASE_IN','PURCHASE_IN(TPT)'].includes(r.txn_type) ? Number(r.qty) : -Number(r.qty));
  }, 0);

  const { data: futureRows } = await supabase
    .from('transactions')
    .select('*')
    .eq('product_id', productId)
    .eq('godown_id', godownId)
    .eq('is_void', false)
    .gte('txn_date', fromDate);

  const remaining = (futureRows || []).filter(r => !removeTxnIds.includes(r.txn_id));
  const merged = [...remaining, ...addRows];

  merged.sort(compareTxnOrder);

  const rows = [];
  let running = anchorBalance;
  for (const row of merged) {
    const inc = ['OPEN_STOCK','IN_FACTORY','PRODUCTION_IN','TRANSFER_IN','ADJUSTMENT_IN','PURCHASE_IN','PURCHASE_IN(TPT)'].includes(row.txn_type) ? Number(row.qty) : -Number(row.qty);
    running += inc;
    rows.push({
      txn_id: row.txn_id,
      txn_date: row.txn_date,
      txn_type: row.txn_type,
      qty: Number(row.qty),
      contribution: inc,
      simulatedBalance: running,
      wouldFail: running < 0 && !product.allow_negative_stock,
    });
  }

  return { anchorBalance, rows, godownId, productId };
};

export const getVoidTransactionImpact = async (txn) => {
  if (txn.pair_id) {
    const { data: pair } = await supabase
      .from('transactions')
      .select('*')
      .eq('pair_id', txn.pair_id)
      .eq('is_void', false);
    const allLegs = pair || [];
    const outLeg = allLegs.find(l => l.txn_type === 'TRANSFER_OUT') || txn;
    const inLeg = allLegs.find(l => l.txn_type === 'TRANSFER_IN') || txn;
    const [src, dst] = await Promise.all([
      getAffectedTransactionsImpact(outLeg.product_id, outLeg.godown_id, outLeg.txn_date, { removeTxnIds: [outLeg.txn_id], addRows: [] }),
      getAffectedTransactionsImpact(inLeg.product_id, inLeg.godown_id, inLeg.txn_date, { removeTxnIds: [inLeg.txn_id], addRows: [] }),
    ]);
    return [src, dst];
  }
  return [
    await getAffectedTransactionsImpact(txn.product_id, txn.godown_id, txn.txn_date, { removeTxnIds: [txn.txn_id], addRows: [] })
  ];
};

// The purchase lift a PURCHASE_IN stock entry belongs to (matched on Lifting No.).
const findLiftForPurchaseTxn = async (txn) => {
  if (txn.txn_type !== 'PURCHASE_IN' || !txn.lifting_number) return null;
  const { data, error } = await supabase
    .from('purchase_deliveries')
    .select('delivery_id, item_id, transporter_id, status')
    .eq('lifting_number', txn.lifting_number)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
};

// An entry sitting at the transporter's own godown is the "AT TPT GDN" stage;
// anything else is the real destination (Arrived).
const isTransporterStageTxn = (lift, txn) => !!lift?.transporter_id && txn.godown_id === lift.transporter_id;

// Mirrors an edited PURCHASE_IN entry back onto its lift so Purchase > Aawak
// Details / Dashboard and Ultimate IMS show the same date, qty and godown as
// the stock ledger: date → receiving_date, qty → received_quantity + godown
// allocation, godown → allocation (+ remembered destination when Arrived).
const syncLiftFromPurchaseTxn = async (lift, original, { txnDate, qty, godownId, lr_number, vehicle_number }) => {
  const { data: allocs, error: allocErr } = await supabase
    .from('purchase_delivery_godowns')
    .select('godown_id, qty')
    .eq('delivery_id', lift.delivery_id);
  if (allocErr) throw allocErr;

  const match = (allocs || []).find(a => a.godown_id === original.godown_id) || ((allocs || []).length === 1 ? allocs[0] : null);
  if (match) {
    const { error } = await supabase
      .from('purchase_delivery_godowns')
      .update({ godown_id: godownId, qty })
      .eq('delivery_id', lift.delivery_id)
      .eq('godown_id', match.godown_id);
    if (error) throw error;
  }
  const totalQty = (allocs || []).reduce((sum, a) => sum + (a === match ? qty : Number(a.qty) || 0), 0) || qty;

  const liftUpdate = { received_quantity: totalQty, receiving_date: txnDate };
  if (lr_number !== undefined) liftUpdate.lr_number = lr_number;
  if (vehicle_number !== undefined) liftUpdate.vehicle_number = vehicle_number;
  const { error: liftErr } = await supabase
    .from('purchase_deliveries')
    .update(liftUpdate)
    .eq('delivery_id', lift.delivery_id);
  if (liftErr) throw liftErr;

  if (!isTransporterStageTxn(lift, original) && godownId !== original.godown_id && lift.item_id) {
    const { error } = await supabase
      .from('purchase_indent_items')
      .update({ approved_godown_id: godownId })
      .eq('item_id', lift.item_id);
    if (error) throw error;
  }
};

export const editTransaction = async (txnId, updates, created_by) => {
  const { data: original, error: fetchErr } = await supabase
    .from('transactions')
    .select('*')
    .eq('txn_id', txnId)
    .single();
  if (fetchErr) throw new Error('Transaction not found.');
  if (original.is_void) throw new Error('This transaction has already been voided and cannot be modified.');

  const qty = Number(updates.qty);
  if (!qty || qty <= 0) throw new Error('Quantity must be greater than zero.');
  if (!hasValidQtyPrecision(qty)) throw new Error('Quantity can have at most two decimal places.');

  // A dispatch-plan-linked OUT_GODOWN txn's "Date" here really means its
  // Dispatch Date, which — like in Dispatch Planning — is allowed to be in
  // the future. That belongs on dispatch_plans.dispatch_date, not on this
  // row's txn_date (DB-constrained to <= today): the ledger entry keeps
  // posting on (at latest) today, same rule saveDispatchPlan uses.
  const requestedDate = updates.txn_date || original.txn_date;
  const today = getTodayLocal();
  const isLinkedDispatch = !!original.dispatch_plan_id;
  const txnDate = isLinkedDispatch && requestedDate > today ? today : requestedDate;
  if (!isLinkedDispatch && txnDate > today) throw new Error('Transaction date cannot be in the future.');
  const productId = (updates.product_id && updates.product_id !== original.product_id) ? updates.product_id : original.product_id;
  const productChanged = productId !== original.product_id;

  const godownId = updates.godown_id || original.godown_id;
  if (godownId !== original.godown_id) {
    const { data: g } = await supabase.from('godowns').select('is_active').eq('godown_id', godownId).single();
    if (!g?.is_active) throw new Error('Selected godown is inactive.');
  }

  // A Purchase In entry is linked to its lift — checked up front so a
  // disallowed change fails before anything in the ledger moves.
  const linkedLift = await findLiftForPurchaseTxn(original);
  if (linkedLift && isTransporterStageTxn(linkedLift, original) && godownId !== original.godown_id) {
    throw new Error("This stock is still at the transporter's godown (AT TPT GDN). Change its godown from Purchase > Aawak Details instead.");
  }

  const fromDate = txnDate < original.txn_date ? txnDate : original.txn_date;
  const now = new Date().toISOString();
  const txnAt = computeTxnAt(txnDate, original.txn_type, original);
  const newRow = {
    txn_id: 'new-correction',
    product_id: productId,
    godown_id: godownId,
    txn_date: txnDate,
    txn_type: original.txn_type,
    qty,
    created_at: now,
    txn_at: txnAt,
  };

  if (productChanged || godownId !== original.godown_id) {
    const oldRes = await runFSG(original.product_id, original.godown_id, original.txn_date, { removeTxnIds: [txnId], addRows: [] });
    if (!oldRes.passed) throw new Error(oldRes.message);
    const newRes = await runFSG(productId, godownId, txnDate, { removeTxnIds: [], addRows: [newRow] });
    if (!newRes.passed) throw new Error(newRes.message);
  } else {
    const res = await runFSG(original.product_id, godownId, fromDate, { removeTxnIds: [txnId], addRows: [newRow] });
    if (!res.passed) throw new Error(res.message);
  }

  const voidReason = updates.void_reason || 'Edited via correction';
  const back_dated = txnDate < today;

  const { error: voidErr } = await supabase
    .from('transactions')
    .update({ is_void: true, void_reason: voidReason })
    .eq('txn_id', txnId);
  if (voidErr) throw voidErr;

  const newTxnPayload = {
    product_id: productId,
    godown_id: godownId,
    txn_date: txnDate,
    txn_at: txnAt,
    updated_at: now,
    txn_type: original.txn_type,
    qty,
    is_void: false,
    ref_txn_id: txnId,
    created_by,
    back_dated,
  };
  if (original.dispatch_plan_id) newTxnPayload.dispatch_plan_id = original.dispatch_plan_id;
  if (original.dispatch_number) newTxnPayload.dispatch_number = original.dispatch_number;
  if (original.lifting_number) newTxnPayload.lifting_number = original.lifting_number;
  if (updates.lr_number !== undefined) newTxnPayload.lr_number = updates.lr_number;
  else if (original.lr_number) newTxnPayload.lr_number = original.lr_number;
  if (updates.vehicle_number !== undefined) newTxnPayload.vehicle_number = updates.vehicle_number;
  else if (original.vehicle_number) newTxnPayload.vehicle_number = original.vehicle_number;

  const { data: newTxn, error: insertErr } = await supabase
    .from('transactions')
    .insert([newTxnPayload])
    .select()
    .single();
  if (insertErr) throw insertErr;

  if (linkedLift) {
    try {
      await syncLiftFromPurchaseTxn(linkedLift, original, {
        txnDate, qty, godownId, lr_number: updates.lr_number, vehicle_number: updates.vehicle_number,
      });
    } catch (err) {
      throw new Error(`Stock entry updated, but lift ${original.lifting_number} could not be updated: ${err.message}`);
    }
  }

  if (isLinkedDispatch) {
    const planUpdate = {};
    if (godownId !== original.godown_id) planUpdate.godown_id = godownId;
    if (qty !== Number(original.qty)) planUpdate.quantity = qty;
    // Always mirror the requested date onto the plan's dispatch_date — it's
    // the one place that actually holds the real (possibly future) date;
    // this row's own txn_date may have been capped at today above.
    if (updates.txn_date) planUpdate.dispatch_date = updates.txn_date;
    if (Object.keys(planUpdate).length > 0) {
      planUpdate.updated_at = new Date().toISOString();
      await supabase
        .from('dispatch_plans')
        .update(planUpdate)
        .eq('plan_id', original.dispatch_plan_id);
    }
  }

  return newTxn;
};

export const editTransfer = async (pairId, updates, created_by) => {
  const { data: legs, error: fetchErr } = await supabase
    .from('transactions')
    .select('*')
    .eq('pair_id', pairId)
    .eq('is_void', false);
  if (fetchErr) throw fetchErr;
  if (!legs || legs.length !== 2) throw new Error('Transfer pair not found.');

  const outLeg = legs.find(l => l.txn_type === 'TRANSFER_OUT');
  const inLeg = legs.find(l => l.txn_type === 'TRANSFER_IN');
  if (!outLeg || !inLeg) throw new Error('Invalid transfer pair.');

  const qty = Number(updates.qty);
  if (!qty || qty <= 0) throw new Error('Quantity must be greater than zero.');
  if (!hasValidQtyPrecision(qty)) throw new Error('Quantity can have at most two decimal places.');

  const txnDate = updates.txn_date || outLeg.txn_date;
  if (txnDate > getTodayLocal()) throw new Error('Transaction date cannot be in the future.');
  // Determine effective product IDs — allow changing them on edit.
  const isSameProduct = outLeg.product_id === inLeg.product_id;
  const newOutProductId = updates.from_product_id || (isSameProduct && updates.product_id ? updates.product_id : outLeg.product_id);
  const newInProductId = updates.to_product_id || (isSameProduct && updates.product_id ? updates.product_id : inLeg.product_id);
  const outProductChanged = newOutProductId !== outLeg.product_id;
  const inProductChanged = newInProductId !== inLeg.product_id;

  const fromGodownId = updates.from_godown_id || outLeg.godown_id;
  const toGodownId = updates.to_godown_id || inLeg.godown_id;
  if (outLeg.product_id === inLeg.product_id && fromGodownId === toGodownId) {
    throw new Error('Source and destination must be different.');
  }

  if (fromGodownId !== outLeg.godown_id) {
    const { data: g } = await supabase.from('godowns').select('is_active').eq('godown_id', fromGodownId).single();
    if (!g?.is_active) throw new Error('Source godown is inactive.');
  }
  if (toGodownId !== inLeg.godown_id) {
    const { data: g } = await supabase.from('godowns').select('is_active').eq('godown_id', toGodownId).single();
    if (!g?.is_active) throw new Error('Destination godown is inactive.');
  }

  const fromDate = txnDate < outLeg.txn_date ? txnDate : outLeg.txn_date;
  const now = new Date().toISOString();

  const outTxnAt = computeTxnAt(txnDate, 'TRANSFER_OUT', outLeg);
  const inTxnAt = computeTxnAt(txnDate, 'TRANSFER_IN', inLeg);
  const newOut = {
    txn_id: 'new-out',
    product_id: newOutProductId,
    godown_id: fromGodownId,
    txn_date: txnDate,
    txn_type: 'TRANSFER_OUT',
    qty,
    created_at: now,
    txn_at: outTxnAt,
  };
  const newIn = {
    txn_id: 'new-in',
    product_id: newInProductId,
    godown_id: toGodownId,
    txn_date: txnDate,
    txn_type: 'TRANSFER_IN',
    qty,
    created_at: now,
    txn_at: inTxnAt,
  };

  if (outProductChanged || fromGodownId !== outLeg.godown_id) {
    const oldSrc = await runFSG(outLeg.product_id, outLeg.godown_id, outLeg.txn_date, { removeTxnIds: [outLeg.txn_id], addRows: [] });
    if (!oldSrc.passed) throw new Error(oldSrc.message);
    const newSrc = await runFSG(newOutProductId, fromGodownId, txnDate, { removeTxnIds: [], addRows: [newOut] });
    if (!newSrc.passed) throw new Error(newSrc.message);
  } else {
    const src = await runFSG(newOutProductId, fromGodownId, fromDate, { removeTxnIds: [outLeg.txn_id], addRows: [newOut] });
    if (!src.passed) throw new Error(src.message);
  }

  if (inProductChanged || toGodownId !== inLeg.godown_id) {
    const oldDst = await runFSG(inLeg.product_id, inLeg.godown_id, inLeg.txn_date, { removeTxnIds: [inLeg.txn_id], addRows: [] });
    if (!oldDst.passed) throw new Error(oldDst.message);
    const newDst = await runFSG(newInProductId, toGodownId, txnDate, { removeTxnIds: [], addRows: [newIn] });
    if (!newDst.passed) throw new Error(newDst.message);
  } else {
    const dst = await runFSG(newInProductId, toGodownId, fromDate, { removeTxnIds: [inLeg.txn_id], addRows: [newIn] });
    if (!dst.passed) throw new Error(dst.message);
  }

  const voidReason = updates.void_reason || 'Transfer edited via correction';
  const back_dated = txnDate < getTodayLocal();
  const newPairId = crypto.randomUUID();

  const { error: voidErr } = await supabase
    .from('transactions')
    .update({ is_void: true, void_reason: voidReason })
    .in('txn_id', [outLeg.txn_id, inLeg.txn_id]);
  if (voidErr) throw voidErr;

  const { data: newTxns, error: insertErr } = await supabase
    .from('transactions')
    .insert([
      {
        product_id: newOutProductId,
        godown_id: fromGodownId,
        txn_date: txnDate,
        txn_at: outTxnAt,
        updated_at: now,
        txn_type: 'TRANSFER_OUT',
        qty,
        is_void: false,
        pair_id: newPairId,
        ref_txn_id: outLeg.txn_id,
        created_by,
        back_dated,
      },
      {
        product_id: newInProductId,
        godown_id: toGodownId,
        txn_date: txnDate,
        txn_at: inTxnAt,
        updated_at: now,
        txn_type: 'TRANSFER_IN',
        qty,
        is_void: false,
        pair_id: newPairId,
        ref_txn_id: inLeg.txn_id,
        created_by,
        back_dated,
      },
    ])
    .select();
  if (insertErr) throw insertErr;

  return newTxns;
};

export const EDITABLE_TXN_TYPES = [
  'IN_FACTORY',
  'PRODUCTION_IN',
  'OUT_GODOWN',
  'TRANSFER_OUT',
  'TRANSFER_IN',
  'ADJUSTMENT_IN',
  'ADJUSTMENT_OUT',
  'OPEN_STOCK',
  'PURCHASE_IN',
];

export const isEditableTxnType = (txnType) => EDITABLE_TXN_TYPES.includes(txnType);

const getShiftOrderPriority = (item) => {
  if (item.kind === 'transfer') return 2;
  const t = item.txn.txn_type;
  if (t === 'OPEN_STOCK') return 0;
  if (['IN_FACTORY', 'PRODUCTION_IN', 'PURCHASE_IN', 'ADJUSTMENT_IN'].includes(t)) return 1;
  return 3;
};

const prepareBulkShiftPlan = async (txnIds, targetDate) => {
  const uniqueIds = [...new Set((txnIds || []).filter(Boolean))];
  if (uniqueIds.length === 0) throw new Error('You have not picked any row. Please tick at least one row and try again.');
  if (!targetDate || !/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
    throw new Error('The date is not correct. Please pick a date again.');
  }
  const today = getTodayLocal();
  if (targetDate > today) throw new Error('You cannot pick a date that has not come yet. Please pick today or an older date.');

  const selectedRows = await fetchAllRowsInChunks(uniqueIds, (chunk) =>
    supabase
      .from('transactions')
      .select(`
        *,
        products ( name, unit, allow_negative_stock ),
        godowns ( name ),
        dispatch_plans ( dispatch_date )
      `)
      .in('txn_id', chunk)
      .eq('is_void', false)
  );

  if (selectedRows.length === 0) throw new Error('We could not find the rows you picked. They may have been cancelled (voided) or removed. Please refresh the page and try again.');

  const pairIds = [...new Set(selectedRows.map((r) => r.pair_id).filter(Boolean))];
  let allRows = [...selectedRows];
  if (pairIds.length > 0) {
    const pairRows = await fetchAllRowsInChunks(pairIds, (chunk) =>
      supabase
        .from('transactions')
        .select(`
          *,
          products ( name, unit, allow_negative_stock ),
          godowns ( name ),
          dispatch_plans ( dispatch_date )
        `)
        .in('pair_id', chunk)
        .eq('is_void', false)
    );
    const seen = new Set(allRows.map((r) => r.txn_id));
    for (const r of pairRows) {
      if (!seen.has(r.txn_id)) {
        seen.add(r.txn_id);
        allRows.push(r);
      }
    }
  }

  for (const row of allRows) {
    if (!isEditableTxnType(row.txn_type)) {
      throw new Error(`The row type "${row.txn_type.replace(/_/g, ' ')}" cannot be moved to a new date here. Please un-tick it and try again.`);
    }
  }

  const transferMap = new Map();
  const items = [];

  for (const row of allRows) {
    if (row.pair_id) {
      if (!transferMap.has(row.pair_id)) transferMap.set(row.pair_id, []);
      transferMap.get(row.pair_id).push(row);
    } else {
      items.push({
        kind: 'single',
        key: row.txn_id,
        txn: row,
        currentDate: row.txn_date,
        displayDate: row.dispatch_plans?.dispatch_date || row.txn_date,
        createdAt: row.created_at || '',
      });
    }
  }

  for (const [pairId, legs] of transferMap.entries()) {
    const outLeg = legs.find((l) => l.txn_type === 'TRANSFER_OUT');
    const inLeg = legs.find((l) => l.txn_type === 'TRANSFER_IN');
    if (!outLeg || !inLeg) {
      // The other half of this transfer is gone (for example its product was
      // deleted, which also deletes that product's stock entries). Nothing is
      // left to keep in step, so move the lone entry on its own, like any
      // single stock entry, instead of blocking the date change.
      for (const leg of legs) {
        items.push({
          kind: 'single',
          key: leg.txn_id,
          txn: leg,
          currentDate: leg.txn_date,
          displayDate: leg.txn_date,
          createdAt: leg.created_at || '',
        });
      }
      continue;
    }
    items.push({
      kind: 'transfer',
      key: pairId,
      pair_id: pairId,
      outLeg,
      inLeg,
      currentDate: outLeg.txn_date,
      displayDate: outLeg.txn_date,
      createdAt: outLeg.created_at || '',
    });
  }

  const itemsToShift = [];
  const skippedItems = [];

  for (const item of items) {
    const needsShift = item.kind === 'transfer'
      ? (item.outLeg.txn_date !== targetDate || item.inLeg.txn_date !== targetDate)
      : (item.txn.txn_date !== targetDate || (item.txn.dispatch_plan_id && item.displayDate !== targetDate));
    if (needsShift) {
      itemsToShift.push(item);
    } else {
      skippedItems.push(item);
    }
  }

  // Order INs before Transfers before OUTs so same-day running balances on
  // targetDate never transiently dip below zero when shifting both IN and OUT.
  itemsToShift.sort((a, b) => {
    const pDiff = getShiftOrderPriority(a) - getShiftOrderPriority(b);
    if (pDiff !== 0) return pDiff;
    if (a.currentDate !== b.currentDate) return a.currentDate < b.currentDate ? -1 : 1;
    return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
  });

  const baseMs = Date.now();
  let step = 0;
  const groupMap = new Map();

  const registerRowForFsg = (oldRow, simCreatedAt) => {
    const key = `${oldRow.product_id}|${oldRow.godown_id}`;
    if (!groupMap.has(key)) {
      groupMap.set(key, {
        product_id: oldRow.product_id,
        godown_id: oldRow.godown_id,
        productName: oldRow.products?.name || 'Product',
        godownName: oldRow.godowns?.name || 'Godown',
        minOldDate: oldRow.txn_date,
        removeTxnIds: [],
        addRows: [],
      });
    }
    const g = groupMap.get(key);
    if (oldRow.txn_date < g.minOldDate) g.minOldDate = oldRow.txn_date;
    g.removeTxnIds.push(oldRow.txn_id);
    g.addRows.push({
      txn_id: `new-shift-${oldRow.txn_id}`,
      product_id: oldRow.product_id,
      godown_id: oldRow.godown_id,
      txn_date: targetDate,
      txn_type: oldRow.txn_type,
      qty: Number(oldRow.qty),
      created_at: simCreatedAt,
      txn_at: computeTxnAt(targetDate, oldRow.txn_type, oldRow),
    });
  };

  for (const item of itemsToShift) {
    if (item.kind === 'transfer') {
      item.simCreatedAtOut = new Date(baseMs + step * 10).toISOString();
      step += 1;
      item.simCreatedAtIn = new Date(baseMs + step * 10).toISOString();
      step += 1;
      registerRowForFsg(item.outLeg, item.simCreatedAtOut);
      registerRowForFsg(item.inLeg, item.simCreatedAtIn);
    } else {
      item.simCreatedAt = new Date(baseMs + step * 10).toISOString();
      step += 1;
      registerRowForFsg(item.txn, item.simCreatedAt);
    }
  }

  const fsgResults = await Promise.all(
    Array.from(groupMap.values()).map(async (g) => {
      const fromDate = targetDate < g.minOldDate ? targetDate : g.minOldDate;
      const res = await runFSG(g.product_id, g.godown_id, fromDate, {
        removeTxnIds: g.removeTxnIds,
        addRows: g.addRows,
      });
      return { ...res, productName: g.productName, godownName: g.godownName };
    })
  );

  const fsgErrors = fsgResults
    .filter((r) => !r.passed)
    .map((r) => ({
      productName: r.productName,
      godownName: r.godownName,
      message: `${r.productName} (${r.godownName}): ${r.message}`,
    }));

  return {
    items,
    itemsToShift,
    skippedItems,
    fsgErrors,
    passed: fsgErrors.length === 0,
  };
};

export const previewBulkDateShift = async (txnIds, targetDate) => {
  return prepareBulkShiftPlan(txnIds, targetDate);
};

export const bulkShiftTransactionDates = async (txnIds, targetDate, created_by) => {
  const plan = await prepareBulkShiftPlan(txnIds, targetDate);
  if (!plan.passed) {
    throw new Error(plan.fsgErrors[0]?.message || 'On the date you picked, the stock would go below zero. Please pick a different date.');
  }
  if (plan.itemsToShift.length === 0) {
    return { shiftedCount: 0, shiftedRows: 0, skippedCount: plan.skippedItems.length };
  }

  const today = getTodayLocal();
  const back_dated = targetDate < today;
  const voidReason = 'Bulk date shift via correction';

  // Pre-fetch linked purchase lifts before mutating anything
  const purchaseRows = plan.itemsToShift
    .filter((i) => i.kind === 'single' && i.txn.txn_type === 'PURCHASE_IN' && i.txn.lifting_number)
    .map((i) => i.txn);
  const linkedLiftDeliveryIds = new Set();
  for (const row of purchaseRows) {
    const lift = await findLiftForPurchaseTxn(row);
    if (lift?.delivery_id) linkedLiftDeliveryIds.add(lift.delivery_id);
  }

  const oldIdsToVoid = [];
  const newPayloads = [];
  const dispatchPlanIds = new Set();

  // PostgREST bulk inserts require every row in a batch to have identical keys.
  const buildShiftedTxnPayload = (orig, { txnType = orig.txn_type, pairId = null, createdAt }) => ({
    product_id: orig.product_id,
    godown_id: orig.godown_id,
    txn_date: targetDate,
    txn_type: txnType,
    qty: Number(orig.qty),
    is_void: false,
    pair_id: pairId,
    ref_txn_id: orig.txn_id,
    created_by: created_by ?? null,
    back_dated,
    created_at: createdAt,
    txn_at: computeTxnAt(targetDate, txnType, orig),
    updated_at: new Date().toISOString(),
    dispatch_plan_id: orig.dispatch_plan_id ?? null,
    dispatch_number: orig.dispatch_number ?? null,
    lifting_number: orig.lifting_number ?? null,
    lr_number: orig.lr_number ?? null,
    vehicle_number: orig.vehicle_number ?? null,
  });

  for (const item of plan.itemsToShift) {
    if (item.kind === 'transfer') {
      const newPairId = crypto.randomUUID();
      oldIdsToVoid.push(item.outLeg.txn_id, item.inLeg.txn_id);
      newPayloads.push(
        buildShiftedTxnPayload(item.outLeg, { txnType: 'TRANSFER_OUT', pairId: newPairId, createdAt: item.simCreatedAtOut }),
        buildShiftedTxnPayload(item.inLeg, { txnType: 'TRANSFER_IN', pairId: newPairId, createdAt: item.simCreatedAtIn }),
      );
    } else {
      const orig = item.txn;
      oldIdsToVoid.push(orig.txn_id);
      if (orig.dispatch_plan_id) {
        dispatchPlanIds.add(orig.dispatch_plan_id);
      }
      newPayloads.push(buildShiftedTxnPayload(orig, { createdAt: item.simCreatedAt }));
    }
  }

  const VOID_CHUNK = 150;
  const voidedChunks = [];
  try {
    for (let i = 0; i < oldIdsToVoid.length; i += VOID_CHUNK) {
      const chunk = oldIdsToVoid.slice(i, i + VOID_CHUNK);
      const { error: voidErr } = await supabase
        .from('transactions')
        .update({ is_void: true, void_reason: voidReason })
        .in('txn_id', chunk);
      if (voidErr) throw voidErr;
      voidedChunks.push(chunk);
    }

    const INSERT_CHUNK = 500;
    for (let i = 0; i < newPayloads.length; i += INSERT_CHUNK) {
      const chunk = newPayloads.slice(i, i + INSERT_CHUNK);
      const { error: insertErr } = await supabase
        .from('transactions')
        .insert(chunk);
      if (insertErr) throw insertErr;
    }
  } catch (err) {
    // Best-effort rollback of voided rows if insert failed
    for (const chunk of voidedChunks) {
      await supabase
        .from('transactions')
        .update({ is_void: false, void_reason: null })
        .in('txn_id', chunk);
    }
    throw err;
  }

  if (linkedLiftDeliveryIds.size > 0) {
    const deliveryIds = [...linkedLiftDeliveryIds];
    for (let i = 0; i < deliveryIds.length; i += VOID_CHUNK) {
      const chunk = deliveryIds.slice(i, i + VOID_CHUNK);
      const { error: liftErr } = await supabase
        .from('purchase_deliveries')
        .update({ receiving_date: targetDate })
        .in('delivery_id', chunk);
      if (liftErr) throw new Error(`Transactions shifted, but linked lift dates failed to update: ${liftErr.message}`);
    }
  }

  if (dispatchPlanIds.size > 0) {
    const planIds = [...dispatchPlanIds];
    const nowIso = new Date().toISOString();
    for (let i = 0; i < planIds.length; i += VOID_CHUNK) {
      const chunk = planIds.slice(i, i + VOID_CHUNK);
      const { error: planErr } = await supabase
        .from('dispatch_plans')
        .update({ dispatch_date: targetDate, updated_at: nowIso })
        .in('plan_id', chunk);
      if (planErr) throw new Error(`Transactions shifted, but linked dispatch plan dates failed to update: ${planErr.message}`);
    }
  }

  return {
    shiftedCount: plan.itemsToShift.length,
    shiftedRows: newPayloads.length,
    skippedCount: plan.skippedItems.length,
  };
};

export const voidTransaction = async (txnId, reason, created_by) => {
  if (!reason || !reason.trim()) throw new Error('A reason is required to void a transaction.');

  const { data: original, error: fetchErr } = await supabase
    .from('transactions')
    .select('*')
    .eq('txn_id', txnId)
    .single();
  if (fetchErr) throw new Error('Transaction not found.');
  if (original.is_void) throw new Error('This transaction has already been voided.');

  if (original.pair_id) {
    const { data: pair } = await supabase
      .from('transactions')
      .select('*')
      .eq('pair_id', original.pair_id)
      .eq('is_void', false);

    const allLegs = pair || [];
    const outLeg = allLegs.find(l => l.txn_type === 'TRANSFER_OUT') || original;
    const inLeg = allLegs.find(l => l.txn_type === 'TRANSFER_IN') || original;
    const bothIds = [...new Set([outLeg.txn_id, inLeg.txn_id])];

    const srcResult = await runFSG(outLeg.product_id, outLeg.godown_id, outLeg.txn_date, { removeTxnIds: [outLeg.txn_id], addRows: [] });
    if (!srcResult.passed) throw new Error(srcResult.message);

    const dstResult = await runFSG(inLeg.product_id, inLeg.godown_id, inLeg.txn_date, { removeTxnIds: [inLeg.txn_id], addRows: [] });
    if (!dstResult.passed) throw new Error(dstResult.message);

    const { error: voidErr } = await supabase
      .from('transactions')
      .update({ is_void: true, void_reason: reason.trim() })
      .in('txn_id', bothIds);
    if (voidErr) throw voidErr;

    if (original.dispatch_plan_id) {
      await supabase
        .from('dispatch_plans')
        .update({ dispatch_status: 'Cancelled', cancelled_at: new Date().toISOString(), cancelled_reason: reason.trim(), updated_at: new Date().toISOString() })
        .eq('plan_id', original.dispatch_plan_id);
    }

    return { voided: bothIds };
  }

  const result = await runFSG(original.product_id, original.godown_id, original.txn_date, { removeTxnIds: [txnId], addRows: [] });
  if (!result.passed) throw new Error(result.message);

  const { error: voidErr } = await supabase
    .from('transactions')
    .update({ is_void: true, void_reason: reason.trim() })
    .eq('txn_id', txnId);
  if (voidErr) throw voidErr;

  if (original.dispatch_plan_id) {
    await supabase
      .from('dispatch_plans')
      .update({ dispatch_status: 'Cancelled', cancelled_at: new Date().toISOString(), cancelled_reason: reason.trim(), updated_at: new Date().toISOString() })
      .eq('plan_id', original.dispatch_plan_id);
  }

  return { voided: [txnId] };
};

// Stock Management's "Transaction History" delete action — a genuine hard
// delete (the row is gone from the transactions table for good, no
// void_reason/audit trail kept), unlike voidTransaction above which is a
// soft void used internally (e.g. salesService's dispatch-cancellation
// flow). Deliberately touches ONLY the transactions table — no linked
// dispatch_plans status update — so a dispatch-linked row left behind after
// its transaction is deleted may go stale; the confirm dialog warns about
// that rather than this function silently fixing it up.
export const deleteTransactionRow = async (txnId) => {
  const { data: original, error: fetchErr } = await supabase
    .from('transactions')
    .select('*')
    .eq('txn_id', txnId)
    .single();
  if (fetchErr) throw new Error('Transaction not found.');

  // A transfer's two legs (TRANSFER_OUT/TRANSFER_IN) share a pair_id and
  // both live in this same table — deleting only one would silently leave
  // stock moved into/out of nowhere, so both go together.
  const rowsToDelete = [original];
  if (original.pair_id) {
    const { data: pair } = await supabase
      .from('transactions')
      .select('*')
      .eq('pair_id', original.pair_id)
      .eq('is_void', false);
    for (const leg of pair || []) {
      if (!rowsToDelete.some(r => r.txn_id === leg.txn_id)) rowsToDelete.push(leg);
    }
  }
  const idsToDelete = rowsToDelete.map(r => r.txn_id);

  // Same future-stock guard used before voiding — deleting a transaction
  // that a later transaction's balance depends on could push it negative.
  const checked = new Set();
  for (const row of rowsToDelete) {
    const key = `${row.product_id}|${row.godown_id}`;
    if (checked.has(key)) continue;
    checked.add(key);
    const result = await runFSG(row.product_id, row.godown_id, row.txn_date, { removeTxnIds: idsToDelete, addRows: [] });
    if (!result.passed) throw new Error(result.message);
  }

  const { error: delErr } = await supabase.from('transactions').delete().in('txn_id', idsToDelete);
  if (delErr) throw delErr;

  return { deleted: idsToDelete };
};

export const getTransactionsPage = async ({
  product_id,
  godown_id,
  txn_type,
  from_date,
  to_date,
  search = '',
  page = 1,
  pageSize = 50,
  all = false,
} = {}) => {
  const safeSearch = (search || '').trim().replace(/[,()]/g, ' ').trim();
  let matchingProductIds = [];
  let matchingGodownIds = [];

  if (safeSearch) {
    const [pRows, gRows] = await Promise.all([
      fetchAllRows(() => supabase.from('products').select('product_id').ilike('name', `%${safeSearch}%`).in('is_deleted', [true, false])),
      fetchAllRows(() => supabase.from('godowns').select('godown_id').ilike('name', `%${safeSearch}%`)),
    ]);
    matchingProductIds = pRows.map((p) => p.product_id).filter(Boolean);
    matchingGodownIds = gRows.map((g) => g.godown_id).filter(Boolean);
  }

  const buildQuery = () => {
    let query = supabase
      .from('transactions')
      .select(`
        *,
        products ( name, unit ),
        godowns ( name ),
        dispatch_plans ( dispatch_date, sales_order_items ( sales_orders ( customers ( name ) ) ) )
      `, { count: 'exact' })
      .eq('is_void', false)
      .order('txn_date', { ascending: false })
      .order('txn_at', { ascending: false });

    if (product_id && product_id !== 'all') query = query.eq('product_id', product_id);
    if (godown_id && godown_id !== 'all') query = query.eq('godown_id', godown_id);
    if (txn_type && txn_type !== 'all') query = query.eq('txn_type', txn_type);
    if (from_date) query = query.gte('txn_date', from_date);
    if (to_date) query = query.lte('txn_date', to_date);

    if (safeSearch) {
      const orParts = [
        `lifting_number.ilike.%${safeSearch}%`,
        `dispatch_number.ilike.%${safeSearch}%`,
        `lr_number.ilike.%${safeSearch}%`,
      ];
      const upperSearch = safeSearch.toUpperCase().replace(/\s+/g, '_');
      if (/^[A-Z0-9_()]+$/.test(upperSearch)) {
        // Match enum-like text via known txn_type values
        const KNOWN_TYPES = ['OPEN_STOCK', 'IN_FACTORY', 'PRODUCTION_IN', 'TRANSFER_IN', 'TRANSFER_OUT', 'OUT_GODOWN', 'ADJUSTMENT_IN', 'ADJUSTMENT_OUT', 'PURCHASE_IN', 'PURCHASE_IN(TPT)'];
        const matchedTypes = KNOWN_TYPES.filter((t) =>
          t.includes(upperSearch) || (t === 'IN_FACTORY' && 'GODOWN_IN'.includes(upperSearch))
        );
        matchedTypes.forEach((t) => orParts.push(`txn_type.eq.${t}`));
      }
      if (/^\d{4}-\d{2}-\d{2}$/.test(safeSearch)) {
        orParts.push(`txn_date.eq.${safeSearch}`);
      }
      if (/^\d+(\.\d+)?$/.test(safeSearch)) {
        orParts.push(`qty.eq.${Number(safeSearch)}`);
      }
      if (matchingProductIds.length > 0 && matchingProductIds.length <= 100) {
        orParts.push(`product_id.in.(${matchingProductIds.join(',')})`);
      }
      if (matchingGodownIds.length > 0 && matchingGodownIds.length <= 100) {
        orParts.push(`godown_id.in.(${matchingGodownIds.join(',')})`);
      }
      query = query.or(orParts.join(','));
    }
    return query;
  };

  if (all) {
    const { data, count } = await fetchAllRowsWithCount(buildQuery);
    return { data: data || [], total: count || 0 };
  }

  const from = (Math.max(1, page) - 1) * pageSize;
  const to = from + pageSize - 1;
  const { data, count } = await fetchRangeRowsWithCount(buildQuery, from, to);
  return { data: data || [], total: count || 0 };
};

export const getTransactionByPairId = async (pair_id) => {
  const { data, error } = await supabase
    .from('transactions')
    .select('*')
    .eq('pair_id', pair_id)
    .eq('is_void', false);
  if (error) throw error;
  return data || [];
};

export const getAllTransactions = async ({ product_id, godown_id, txn_type, from_date, to_date } = {}) => {
  const buildQuery = () => {
    let query = supabase
      .from('transactions')
      .select(`
        *,
        products ( name, unit ),
        godowns ( name ),
        dispatch_plans ( dispatch_date, sales_order_items ( sales_orders ( customers ( name ) ) ) )
      `)
      .eq('is_void', false)
      .order('txn_date', { ascending: false })
      .order('txn_at', { ascending: false });

    if (product_id && product_id !== 'all') query = query.eq('product_id', product_id);
    if (godown_id && godown_id !== 'all') query = query.eq('godown_id', godown_id);
    if (txn_type && txn_type !== 'all') query = query.eq('txn_type', txn_type);
    if (from_date) query = query.gte('txn_date', from_date);
    if (to_date) query = query.lte('txn_date', to_date);
    return query;
  };

  return fetchAllRows(buildQuery);
};

// Every live ledger row (optionally for one product or a list of product_ids), oldest first — same
// order the Transaction History table uses, just reversed — so a running
// Balance can be built over the product's full history, whatever date /
// type / search filters are applied to the table itself.
export const getLedgerForBalances = async ({ product_id, product_ids } = {}) => {
  const makeQuery = (ids) => {
    let query = supabase
      .from('transactions')
      .select('txn_id, product_id, godown_id, txn_type, qty, txn_date, txn_at, created_at')
      .eq('is_void', false)
      .order('txn_date', { ascending: true })
      .order('txn_at', { ascending: true })
      .order('txn_id', { ascending: true });
    if (ids && ids.length > 0) {
      query = query.in('product_id', ids);
    } else if (product_id && product_id !== 'all') {
      query = query.eq('product_id', product_id);
    }
    return query;
  };

  if (Array.isArray(product_ids)) {
    if (product_ids.length === 0) return [];
    if (product_ids.length <= 150) {
      return fetchAllRows(() => makeQuery(product_ids));
    }
    return fetchAllRowsInChunks(product_ids, (chunk) => makeQuery(chunk));
  }

  return fetchAllRows(() => makeQuery(null));
};

export const bulkDispatchStock = async ({ rows, created_by }) => {
  const { data: allGodowns, error: godownErr } = await supabase
    .from('godowns')
    .select('godown_id, name, is_active');
  if (godownErr) throw godownErr;

  const godownMap = {};
  for (const g of allGodowns || []) {
    if (g.is_active) {
      godownMap[g.name.toLowerCase().trim()] = g.godown_id;
    }
  }

  const allProducts = await fetchAllRows(() => supabase
    .from('products')
    .select('product_id, name, allow_negative_stock'));

  const productMap = {};
  const productInfoMap = {};
  for (const p of allProducts || []) {
    productMap[p.name.toLowerCase().trim()] = p.product_id;
    productInfoMap[p.product_id] = p;
  }

  // godown_stock is one row per (product, godown) pair — products × godowns
  // crosses the 1000-row cap well before either list alone would.
  const allStock = await fetchAllRows(() => supabase
    .from('godown_stock')
    .select('product_id, godown_id, current_stock'));

  const stockMap = {};
  for (const s of allStock || []) {
    stockMap[`${s.product_id}_${s.godown_id}`] = Number(s.current_stock) || 0;
  }

  const errors = [];
  const validEntries = [];
  const tempDispatchedMap = {};

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const productKey = row.productName?.trim().toLowerCase();
    const godownKey = row.godownName?.trim().toLowerCase();
    const qty = Number(row.qty);
    const txnDate = row.date || getTodayLocal();

    if (!productKey || !row.productName?.trim()) {
      errors.push({ row: `Row ${i + 1}`, message: 'Product name is empty' });
      continue;
    }
    if (!godownKey || !row.godownName?.trim()) {
      errors.push({ row: `Row ${i + 1}: ${row.productName}`, message: 'Godown name is empty' });
      continue;
    }
    if (row.dateInvalid) {
      errors.push({ row: `Row ${i + 1}: ${row.productName} → ${row.godownName}`, message: "Date column has a value that couldn't be read — check its format (expected dd/mm/yyyy)." });
      continue;
    }
    if (isNaN(qty) || qty <= 0 || !hasValidQtyPrecision(qty)) {
      errors.push({ row: `Row ${i + 1}: ${row.productName} → ${row.godownName}`, message: 'Quantity must be a valid positive number with at most two decimal places' });
      continue;
    }
    if (txnDate > getTodayLocal()) {
      errors.push({ row: `Row ${i + 1}: ${row.productName} → ${row.godownName}`, message: 'Transaction date cannot be in the future' });
      continue;
    }

    const productId = productMap[productKey];
    if (!productId) {
      errors.push({ row: `Row ${i + 1}: ${row.productName}`, message: 'Product not found' });
      continue;
    }

    const godownId = godownMap[godownKey];
    if (!godownId) {
      errors.push({ row: `Row ${i + 1}: ${row.productName} → ${row.godownName}`, message: `Active Godown "${row.godownName}" not found` });
      continue;
    }

    const stockKey = `${productId}_${godownId}`;
    const available = stockMap[stockKey] || 0;
    const previouslyDispatched = tempDispatchedMap[stockKey] || 0;
    const remaining = available - previouslyDispatched;

    const product = productInfoMap[productId];

    if (remaining < qty && !product.allow_negative_stock) {
      errors.push({ row: `Row ${i + 1}: ${row.productName} → ${row.godownName}`, message: `Insufficient stock. Available: ${remaining}, Requested: ${qty}` });
      continue;
    }

    tempDispatchedMap[stockKey] = previouslyDispatched + qty;

    validEntries.push({
      product_id: productId,
      godown_id: godownId,
      txn_date: txnDate,
      txn_type: 'OUT_GODOWN',
      qty,
      is_void: false,
      created_by,
      back_dated: txnDate < getTodayLocal(),
    });
  }

  let successCount = 0;
  if (validEntries.length > 0) {
    const CHUNK_SIZE = 1000;
    for (let i = 0; i < validEntries.length; i += CHUNK_SIZE) {
      const chunk = validEntries.slice(i, i + CHUNK_SIZE);
      const { error: txnError } = await supabase.from('transactions').insert(chunk);
      if (txnError) throw txnError;
      successCount += chunk.length;
    }
  }

  return {
    successCount,
    errorCount: errors.length,
    errors,
  };
};
