import { supabase, fetchAllRows, fetchAllRowsWithCount, fetchAllRowsInChunks, fetchRangeRowsWithCount } from '../supabase';

export const isDirectGodown = (name) => name?.trim().toLowerCase() === 'direct';
const DIRECT_SETTLEMENT_DATE = '2026-12-06';

export const getAllGodowns = async () => {
  const { data, error } = await supabase
    .from('godowns')
    .select('*')
    .eq('is_active', true)
    .order('name', { ascending: true });
  if (error) throw error;
  return data || [];
};

// product_ids of every product in a Product Group whose name contains "sheet"
// (case-insensitive). Two plain queries rather than an embedded join, so it
// doesn't depend on PostgREST resolving the products -> product_groups FK.
const getSheetProductIds = async (signal) => {
  const { data: groups, error } = await supabase
    .from('product_groups')
    .select('group_id')
    .ilike('group_name', '%sheet%')
    .abortSignal(signal);
  if (error) throw error;
  const groupIds = (groups || []).map(g => g.group_id);
  if (groupIds.length === 0) return [];
  const products = await fetchAllRows(() => supabase
    .from('products')
    .select('product_id')
    .in('group_id', groupIds)
    .in('is_deleted', [true, false])
    .abortSignal(signal));
  return (products || []).map(p => p.product_id);
};

export const getGodownSummary = async (date, signal) => {
  const prevDate = new Date(date);
  prevDate.setDate(prevDate.getDate() - 1);
  const prevDateStr = prevDate.toISOString().split('T')[0];

  const [
    godowns,
    balances,
    stockIns,
    stockOuts,
    openingStocks,
    transportDeliveries,
    sheetProducts,
  ] = await Promise.all([
    getAllGodowns(),
    fetchAllRows(() => supabase
      .from('transactions')
      .select('product_id, godown_id, qty, txn_type')
      .eq('is_void', false)
      .lte('txn_date', prevDateStr)
      .abortSignal(signal)),
    fetchAllRows(() => supabase
      .from('transactions')
      .select('product_id, godown_id, qty')
      .eq('is_void', false)
      .eq('txn_date', date)
      .in('txn_type', ['IN_FACTORY', 'PRODUCTION_IN', 'TRANSFER_IN', 'ADJUSTMENT_IN', 'PURCHASE_IN'])
      .abortSignal(signal)),
    fetchAllRows(() => supabase
      .from('transactions')
      .select('product_id, godown_id, qty')
      .eq('is_void', false)
      .eq('txn_date', date)
      .in('txn_type', ['OUT_GODOWN', 'TRANSFER_OUT', 'ADJUSTMENT_OUT'])
      .abortSignal(signal)),
    fetchAllRows(() => supabase
      .from('transactions')
      .select('product_id, godown_id, qty')
      .eq('is_void', false)
      .eq('txn_date', date)
      .eq('txn_type', 'OPEN_STOCK')
      .abortSignal(signal)),
    fetchAllRows(() => supabase
      .from('purchase_deliveries')
      .select('received_quantity, transporters:transporter_id(name)')
      .in('status', ['In Transport Godown', 'AT TPT GDN'])
      .abortSignal(signal)),
    getSheetProductIds(signal),
  ]);

  // Products whose Product Group name contains "sheet" are physically kept in
  // the "Godown" godown, but are reported as their own "Sheet" row here —
  // their Godown transactions are re-keyed onto a virtual godown id so the
  // Godown row no longer includes them. Totals are unaffected.
  const SHEET_GODOWN_ID = 'virtual-sheet';
  const sheetProductIds = new Set(sheetProducts);
  const mainGodown = godowns.find(g => g.name?.trim().toLowerCase() === 'godown');
  const godownKeyOf = (txn) => (
    mainGodown && txn.godown_id === mainGodown.godown_id && sheetProductIds.has(txn.product_id)
      ? SHEET_GODOWN_ID
      : txn.godown_id
  );

  const openingMap = {};
  for (const txn of balances || []) {
    const gid = godownKeyOf(txn);
    if (['OPEN_STOCK', 'IN_FACTORY', 'PRODUCTION_IN', 'TRANSFER_IN', 'ADJUSTMENT_IN', 'PURCHASE_IN'].includes(txn.txn_type)) {
      openingMap[gid] = (openingMap[gid] || 0) + Number(txn.qty);
    } else {
      openingMap[gid] = (openingMap[gid] || 0) - Number(txn.qty);
    }
  }
  for (const txn of openingStocks || []) {
    const gid = godownKeyOf(txn);
    openingMap[gid] = (openingMap[gid] || 0) + Number(txn.qty);
  }

  const stockInMap = {};
  for (const txn of stockIns || []) {
    const gid = godownKeyOf(txn);
    stockInMap[gid] = (stockInMap[gid] || 0) + Number(txn.qty);
  }

  const stockOutMap = {};
  for (const txn of stockOuts || []) {
    const gid = godownKeyOf(txn);
    stockOutMap[gid] = (stockOutMap[gid] || 0) + Number(txn.qty);
  }

  // "Direct" is not a physical godown — it tracks direct factory/transporter-to-customer
  // pass-through on the selected date without Opening/Closing.
  // On 2026-12-06, pre-settlement net balance (1,067) was closed via OUT_GODOWN, so
  // include opening on that day so Stock In (+1,067) matches Stock Out (-1,067).
  const buildRow = (godownId, godownName, godownType) => {
    const opening = openingMap[godownId] || 0;
    const stockIn = stockInMap[godownId] || 0;
    const stockOut = stockOutMap[godownId] || 0;
    if (isDirectGodown(godownName)) {
      return {
        godownId,
        godownName,
        godownType,
        isDirect: true,
        opening: null,
        stockIn: date === DIRECT_SETTLEMENT_DATE ? opening + stockIn : stockIn,
        stockOut,
        closing: null,
      };
    }
    return {
      godownId,
      godownName,
      godownType,
      opening,
      stockIn,
      stockOut,
      closing: opening + stockIn - stockOut,
    };
  };

  const rows = [];
  for (const g of godowns) {
    rows.push(buildRow(g.godown_id, g.name, g.godown_type || ''));
    // Sheet row sits directly under the Godown it was split out of.
    if (mainGodown && g.godown_id === mainGodown.godown_id) {
      rows.push(buildRow(SHEET_GODOWN_ID, 'Sheet', g.godown_type || 'Own'));
    }
  }

  // Transport Godown stock is shown on its own "Transport Godown Stock" tab —
  // it isn't a real godown, so it's excluded from this Godown Summary table/totals.
  let totalTransportQty = 0;
  for (const d of transportDeliveries || []) {
    totalTransportQty += Number(d.received_quantity || 0);
  }

  const totals = rows.reduce((acc, r) => {
    if (r.isDirect) return acc;
    return {
      opening: acc.opening + (r.opening || 0),
      stockIn: acc.stockIn + (r.stockIn || 0),
      stockOut: acc.stockOut + (r.stockOut || 0),
      closing: acc.closing + (r.closing || 0),
    };
  }, { opening: 0, stockIn: 0, stockOut: 0, closing: 0 });

  return { godowns: rows, totals, transportTotal: totalTransportQty };
};

export const getDashboardData = async (date, signal, options = {}) => {
  const { page = 1, pageSize = 10, search, all = false } = options;

  const prevDate = new Date(date);
  prevDate.setDate(prevDate.getDate() - 1);
  const prevDateStr = prevDate.toISOString().split('T')[0];

  const todayStr = new Date().toISOString().split('T')[0];

  const buildProductsQuery = () => {
    let q = supabase
      .from('products')
      .select('*', { count: 'exact' })
      .order('name', { ascending: true });
    if (search) {
      q = q.ilike('name', `%${search}%`);
    }
    return q;
  };

  // `allBalances` (everything up to the day before the report date) and what
  // used to be a separate `currentBalances` query (everything up to today)
  // are near-duplicate full-history scans — todayStr is normally >= prevDateStr,
  // so the old currentBalances query re-fetched almost all of allBalances on
  // top of it. Fetching the wider range once (up to whichever cutoff is later)
  // and splitting it client-side by txn_date halves that transfer/scan cost.
  const balanceCutoffStr = prevDateStr > todayStr ? prevDateStr : todayStr;

  const runScopedTxnQuery = (productIds, makeQuery) => {
    if (!productIds) {
      return fetchAllRows(() => makeQuery(null).abortSignal(signal));
    }
    if (productIds.length <= 150) {
      return fetchAllRows(() => makeQuery(productIds).abortSignal(signal));
    }
    return fetchAllRowsInChunks(productIds, (chunk) => makeQuery(chunk).abortSignal(signal));
  };

  const buildTxnQueries = (productIds) => {
    const scope = (q, ids) => (ids ? q.in('product_id', ids) : q);
    return [
      runScopedTxnQuery(productIds, (ids) => scope(
        supabase
          .from('transactions')
          .select('product_id, godown_id, qty, txn_type, txn_date')
          .eq('is_void', false)
          .lte('txn_date', balanceCutoffStr),
        ids,
      )),
      runScopedTxnQuery(productIds, (ids) => scope(
        supabase
          .from('transactions')
          .select('product_id, godown_id, qty')
          .eq('is_void', false)
          .eq('txn_date', date)
          .in('txn_type', ['IN_FACTORY', 'PRODUCTION_IN', 'TRANSFER_IN', 'ADJUSTMENT_IN', 'PURCHASE_IN']),
        ids,
      )),
      runScopedTxnQuery(productIds, (ids) => scope(
        supabase
          .from('transactions')
          .select('product_id, godown_id, qty')
          .eq('is_void', false)
          .eq('txn_date', date)
          .in('txn_type', ['OUT_GODOWN', 'TRANSFER_OUT', 'ADJUSTMENT_OUT']),
        ids,
      )),
      runScopedTxnQuery(productIds, (ids) => scope(
        supabase
          .from('transactions')
          .select('product_id, godown_id, qty')
          .eq('is_void', false)
          .eq('txn_date', date)
          .eq('txn_type', 'OPEN_STOCK'),
        ids,
      )),
    ];
  };

  let godowns, products, count, allBalances, allStockIns, allStockOuts, openingStocks;

  if (all && !search) {
    // Export path: nothing downstream needs to wait on the product list, so
    // fire every query in one concurrent wave — cuts a full network
    // round-trip versus fetching products first, then transactions.
    const [godownsRes, productsRes, balancesRes, stockInsRes, stockOutsRes, openingRes] = await Promise.all([
      getAllGodowns(),
      fetchAllRowsWithCount(buildProductsQuery),
      ...buildTxnQueries(null),
    ]);
    godowns = godownsRes;
    products = productsRes.data;
    count = productsRes.count;
    allBalances = balancesRes;
    allStockIns = stockInsRes;
    allStockOuts = stockOutsRes;
    openingStocks = openingRes;
  } else {
    // Paginated view (with or without search) — fetch only the requested page
    // slice (chunked automatically if pageSize > 1000) and scope transaction
    // queries to just those product IDs.
    const from = (Math.max(1, page) - 1) * pageSize;
    const to = from + pageSize - 1;
    const productsPromise = all
      ? fetchAllRowsWithCount(buildProductsQuery)
      : fetchRangeRowsWithCount(buildProductsQuery, from, to);
    const [godownsRes, productsRes] = await Promise.all([getAllGodowns(), productsPromise]);
    godowns = godownsRes;
    products = productsRes.data;
    count = productsRes.count;

    if (!products || products.length === 0) {
      return { data: [], hasMore: false, total: count || 0 };
    }

    const productIds = products.map(p => p.product_id);
    const [balancesRes, stockInsRes, stockOutsRes, openingRes] = await Promise.all(buildTxnQueries(productIds));
    allBalances = balancesRes;
    allStockIns = stockInsRes;
    allStockOuts = stockOutsRes;
    openingStocks = openingRes;
  }

  if (!products || products.length === 0) {
    return { data: [], hasMore: false, total: 0 };
  }

  const balanceMap = {};
  const currentBalanceMap = {};
  for (const txn of allBalances || []) {
    const key = `${txn.product_id}|${txn.godown_id}`;
    const delta = ['OPEN_STOCK', 'IN_FACTORY', 'PRODUCTION_IN', 'TRANSFER_IN', 'ADJUSTMENT_IN', 'PURCHASE_IN'].includes(txn.txn_type)
      ? Number(txn.qty)
      : -Number(txn.qty);
    if (txn.txn_date <= prevDateStr) balanceMap[key] = (balanceMap[key] || 0) + delta;
    if (txn.txn_date <= todayStr) currentBalanceMap[key] = (currentBalanceMap[key] || 0) + delta;
  }

  for (const txn of openingStocks || []) {
    const key = `${txn.product_id}|${txn.godown_id}`;
    balanceMap[key] = (balanceMap[key] || 0) + Number(txn.qty);
  }

  const stockInMap = {};
  for (const txn of allStockIns || []) {
    const key = `${txn.product_id}|${txn.godown_id}`;
    stockInMap[key] = (stockInMap[key] || 0) + Number(txn.qty);
  }

  const stockOutMap = {};
  for (const txn of allStockOuts || []) {
    const key = `${txn.product_id}|${txn.godown_id}`;
    stockOutMap[key] = (stockOutMap[key] || 0) + Number(txn.qty);
  }

  const result = [];
  for (const product of products) {
    const godownRows = [];
    let totalOpening = 0;
    let totalStockIn = 0;
    let totalStockOut = 0;
    let totalCurrent = 0;

    for (const godown of godowns) {
      const key = `${product.product_id}|${godown.godown_id}`;
      const opening = balanceMap[key] || 0;
      const stockIn = stockInMap[key] || 0;
      const stockOut = stockOutMap[key] || 0;
      const closing = opening + stockIn - stockOut;
      const current = currentBalanceMap[key] || 0;
      const direct = isDirectGodown(godown.name);

      godownRows.push({
        godownId: godown.godown_id,
        godownName: godown.name,
        godownType: godown.godown_type || '',
        ...(direct ? {
          isDirect: true,
          directStockIn: date === DIRECT_SETTLEMENT_DATE ? opening + stockIn : stockIn,
          directStockOut: stockOut,
        } : {}),
        opening,
        stockIn,
        stockOut,
        closing,
        current,
      });

      totalOpening += opening;
      totalStockIn += stockIn;
      totalStockOut += stockOut;
      totalCurrent += current;
    }

    result.push({
      productId: product.product_id,
      productName: product.name,
      unit: product.unit,
      category: product.category || '',
      brandName: product.brand_name || '',
      productType: product.product_type || '',
      mux: product.mux || '',
      godowns: godownRows,
      totals: {
        opening: totalOpening,
        stockIn: totalStockIn,
        stockOut: totalStockOut,
        closing: totalOpening + totalStockIn - totalStockOut,
        current: totalCurrent,
      },
    });
  }

  return {
    data: result,
    hasMore: page * pageSize < count,
    total: count,
  };
};
