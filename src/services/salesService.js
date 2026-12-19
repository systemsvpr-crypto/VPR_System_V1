import { supabase, fetchAllRows, fetchAllRowsInChunks, fetchAllRowsWithCount, fetchRangeRowsWithCount, runLimited } from '../supabase';
import { voidTransaction as stockVoidTransaction } from './stockService';
import { sendOrderConfirmationWhatsapp, sendDispatchConfirmationWhatsapp } from './whatsappService';
import { getPackagingSize } from './purchaseService';
import { roundQty } from '../lib/qty';
import { getGroupNameFromItem } from './productGroupingService';
import { toWhatsappSafeName, stripGroupPrefix, formatWaNumber, numberLabel, formatNumberedProductList } from '../lib/whatsappFormat';

// Bag <-> Kg conversion for dispatch planning. `product.unit` is the
// master unit ('bag' or 'kg'); `product.mux` (e.g. "32 Kg") gives the
// kg-per-bag packaging size. Converting INTO the master unit is what
// drives stock deduction and pending-qty math, so it stays correct no
// matter which unit a given dispatch was actually recorded in.
export const convertQtyToMasterUnit = (qty, fromUnit, product) => {
  const amount = Number(qty) || 0;
  const masterUnit = (product?.unit || '').toLowerCase();
  const entryUnit = (fromUnit || masterUnit).toLowerCase();
  if (!masterUnit || entryUnit === masterUnit) return amount;
  const mux = getPackagingSize(product);
  if (masterUnit === 'bag' && entryUnit === 'kg') return mux > 0 ? amount / mux : amount;
  if (masterUnit === 'kg' && entryUnit === 'bag') return amount * mux;
  return amount;
};

export const convertQtyFromMasterUnit = (qty, toUnit, product) => {
  const amount = Number(qty) || 0;
  const masterUnit = (product?.unit || '').toLowerCase();
  const targetUnit = (toUnit || masterUnit).toLowerCase();
  if (!masterUnit || targetUnit === masterUnit) return amount;
  const mux = getPackagingSize(product);
  if (masterUnit === 'bag' && targetUnit === 'kg') return amount * mux;
  if (masterUnit === 'kg' && targetUnit === 'bag') return mux > 0 ? amount / mux : amount;
  return amount;
};

/**
 * Resolve the weight in KG used for pricing when unit_price is quoted per KG.
 * Prefers raw KG input when available so partial-bag entries (e.g. 2 kg -> 0.07 bag)
 * are billed on the exact KG entered; falls back to masterQty if packaging size is missing.
 */
export const getQtyInKgForPricing = (masterQty, product, rawUnit = null, rawQty = null) => {
  const unit = (rawUnit || '').toLowerCase();
  if (unit === 'kg' && rawQty !== null && rawQty !== undefined && rawQty !== '') {
    return Number(rawQty) || 0;
  }
  const amount = Number(masterQty) || 0;
  const masterUnit = (product?.unit || '').toLowerCase();
  if (!masterUnit || masterUnit === 'kg') return amount;
  const mux = getPackagingSize(product);
  if (masterUnit === 'bag') return mux > 0 ? amount * mux : amount;
  return amount;
};

/**
 * Calculate line amount (₹) when unit_price is per KG.
 */
export const calcKgLineAmount = (unitPrice, masterQty, product, rawUnit = null, rawQty = null) => {
  const rate = Number(unitPrice) || 0;
  const kgQty = getQtyInKgForPricing(masterQty, product, rawUnit, rawQty);
  return Math.round(rate * kgQty * 100) / 100;
};

const fetchProductsForItems = async (items = []) => {
  const ids = [...new Set(items.map(i => i.product_id).filter(Boolean))];
  if (ids.length === 0) return {};
  const { data } = await supabase
    .from('products')
    .select('product_id, name, unit, mux')
    .in('product_id', ids)
    .in('is_deleted', [true, false]);
  const map = {};
  (data || []).forEach(p => { map[p.product_id] = p; });
  return map;
};

const calcOrderTotalInKg = async (items = []) => {
  const missingProd = items.some(i => i.product_id && !i.product && !i.products);
  const prodMap = missingProd ? await fetchProductsForItems(items) : {};
  const total = items.reduce((sum, item) => {
    const product = item.product || item.products || prodMap[item.product_id] || null;
    return sum + calcKgLineAmount(item.unit_price, item.quantity, product, item.Selected_Unit, item.sales_qty);
  }, 0);
  return Math.round(total * 100) / 100;
};

export const generateMultipleOrderNumbers = async (count) => {
  if (!count || count <= 0) return [];

  // Sort by created_at descending to find the highest existing numeric order number,
  // avoiding alphabetical string sort issues where 'VPR/OR-999' > 'VPR/OR-1043'.
  const { data, error } = await supabase
    .from('sales_orders')
    .select('order_number')
    .in('is_deleted', [true, false])
    .order('created_at', { ascending: false })
    .limit(100);

  if (error) throw error;

  let maxNum = 0;
  if (data && data.length > 0) {
    for (const r of data) {
      const match = r.order_number?.match(/VPR\/OR-(\d+)/);
      if (match) {
        const n = parseInt(match[1], 10);
        if (n > maxNum) maxNum = n;
      }
    }
  }

  // Generate non-conflicting consecutive order numbers
  let next = maxNum + 1;
  const numbers = [];
  while (numbers.length < count) {
    const candidate = `VPR/OR-${String(next).padStart(3, '0')}`;
    const { data: exists } = await supabase
      .from('sales_orders')
      .select('order_number')
      .in('is_deleted', [true, false])
      .eq('order_number', candidate)
      .limit(1);

    if (!exists || exists.length === 0) {
      numbers.push(candidate);
    }
    next++;
  }

  return numbers;
};

export const generateNextOrderNumber = async () => {
  const numbers = await generateMultipleOrderNumbers(1);
  return numbers[0] || 'VPR/OR-001';
};

export const getProductCurrentStockAndTransit = async (productIds) => {
  if (!productIds || productIds.length === 0) return { stockMap: {}, transitMap: {} };
  
  // Current Stock (from transactions) — the ledger can hold far more than
  // 1000 rows across these product ids, so this must page past Supabase's
  // per-request cap rather than fetch a single unbounded request.
  // Chunked: with "All Customers" selected this can be hundreds of ids,
  // which would overflow the request URL in a single .in() filter.
  const txns = await fetchAllRowsInChunks(productIds, (ids) => supabase
    .from('transactions')
    .select('product_id, qty, txn_type')
    .eq('is_void', false)
    .in('product_id', ids));

  const stockMap = {};
  for (const txn of txns || []) {
    if (!stockMap[txn.product_id]) stockMap[txn.product_id] = 0;
    if (['OPEN_STOCK', 'IN_FACTORY', 'PRODUCTION_IN', 'TRANSFER_IN', 'ADJUSTMENT_IN', 'PURCHASE_IN', 'PURCHASE_IN(TPT)'].includes(txn.txn_type)) {
      stockMap[txn.product_id] += Number(txn.qty);
    } else {
      stockMap[txn.product_id] -= Number(txn.qty);
    }
  }

  // In Transit — lifts not yet Arrived/Received. purchase_deliveries has no
  // product_id/dispatch_qty/arrived_qty columns of its own; product comes
  // through purchase_indent_items, and the lift's qty is received_quantity.
  const transit = await fetchAllRowsInChunks(productIds, (ids) => supabase
    .from('purchase_deliveries')
    .select('received_quantity, status, delivery_date, expected_delivery_date, purchase_indent_items!inner(product_id)')
    .in('status', ['In Transit', 'In Transport Godown', 'AT TPT GDN'])
    .in('purchase_indent_items.product_id', ids));

  const transitMap = {};
  const transitDateMap = {};
  for (const t of transit || []) {
    const pid = t.purchase_indent_items?.product_id;
    if (!pid) continue;
    transitMap[pid] = (transitMap[pid] || 0) + Number(t.received_quantity || 0);
    const dateVal = t.delivery_date || t.expected_delivery_date;
    if (dateVal) {
      if (!transitDateMap[pid] || dateVal > transitDateMap[pid]) {
        transitDateMap[pid] = dateVal;
      }
    }
  }

  return { stockMap, transitMap, transitDateMap };
};

const formatOrders = (orders = []) => {
  return orders.map(o => {
    const items = (o.sales_order_items || []).map(i => ({
      ...i,
      dispatch_plans: (i.dispatch_plans || []).map(p => {
        const { transactions, ...plan } = p;
        const liveTxns = (transactions || []).filter(t => !t.is_void);
        const already_dispatched = liveTxns.reduce((sum, t) => sum + Number(t.qty), 0);
        const dispatched_godown_ids = [...new Set(liveTxns.map(t => t.godown_id).filter(Boolean))];
        return { ...plan, already_dispatched, dispatched_godown_ids };
      }),
    }));
    const computedTotal = items.length > 0
      ? Math.round(
          items.reduce((sum, i) => sum + calcKgLineAmount(i.unit_price, i.quantity, i.products, i.Selected_Unit, i.sales_qty), 0) * 100
        ) / 100
      : Number(o.total_amount || 0);
    return {
      ...o,
      total_amount: computedTotal,
      sales_order_items: items,
    };
  });
};

const isOrderFullyDispatchedServer = (order) => {
  const items = order.sales_order_items || [];
  if (items.length === 0) return false;
  return items.every((item) => {
    const effectiveQty = Math.max(0, Number(item.quantity || 0) - Number(item.cancelled_quantity || 0));
    const totalDispatched = (item.dispatch_plans || [])
      .filter((p) => p.dispatch_status !== 'Cancelled')
      .reduce((sum, p) => sum + Number(p.already_dispatched || 0), 0);
    return totalDispatched >= effectiveQty;
  });
};

export const getOrdersPage = async ({
  page = 1,
  pageSize = 50,
  search = '',
  godownFilter = '',
  typeFilter = '',
  statusFilter = 'pending',
  dateFrom = '',
  dateTo = '',
  all = false,
} = {}) => {
  const safeSearch = (search || '').trim().replace(/[,()]/g, ' ').trim();

  let matchingCustomerIds = [];
  let matchingProductOrderIds = [];
  if (safeSearch) {
    const custRows = await fetchAllRows(() => supabase
      .from('customers')
      .select('customer_id')
      .or(`name.ilike.%${safeSearch}%,phone_number.ilike.%${safeSearch}%,location.ilike.%${safeSearch}%`));
    matchingCustomerIds = custRows.map((c) => c.customer_id).filter(Boolean);

    // Product-name search: find matching products, then the orders containing them
    const prodRows = await fetchAllRows(() => supabase
      .from('products')
      .select('product_id')
      .ilike('name', `%${safeSearch}%`));
    const prodIds = prodRows.map((p) => p.product_id).filter(Boolean);
    if (prodIds.length > 0) {
      const itemRows = await fetchAllRowsInChunks(prodIds, (chunk) => supabase
        .from('sales_order_items')
        .select('order_id')
        .in('product_id', chunk));
      matchingProductOrderIds = [...new Set(itemRows.map((r) => r.order_id).filter(Boolean))];
    }
  }

  let allowedOrderIds = null;
  if (godownFilter) {
    const itemRows = await fetchAllRows(() => supabase
      .from('sales_order_items')
      .select('order_id')
      .eq('godown_id', godownFilter));
    allowedOrderIds = [...new Set(itemRows.map((r) => r.order_id).filter(Boolean))];
    if (allowedOrderIds.length === 0) {
      return { data: [], total: 0 };
    }
  }

  const buildQuery = () => {
    let q = supabase
      .from('sales_orders')
      .select(`*, process_type, customers:customer_id(name),
        sales_order_items!inner(*, products:product_id!inner(name, unit, mux), godowns:godown_id(name),
          dispatch_plans(*, godowns:godown_id(name), transactions(qty, is_void, godown_id)))`, { count: 'exact' })
      // Items of deleted products (and orders left with none) are not shown on Sales.
      .eq('sales_order_items.products.is_deleted', false)
      .order('created_at', { ascending: false });

    if (typeFilter) {
      q = q.eq('process_type', typeFilter);
    }
    if (dateFrom) q = q.gte('order_date', dateFrom);
    if (dateTo) q = q.lte('order_date', dateTo);
    if (safeSearch) {
      const orParts = [`order_number.ilike.%${safeSearch}%`];
      if (matchingCustomerIds.length > 0 && matchingCustomerIds.length <= 100) {
        orParts.push(`customer_id.in.(${matchingCustomerIds.join(',')})`);
      }
      if (matchingProductOrderIds.length > 0 && matchingProductOrderIds.length <= 100) {
        orParts.push(`order_id.in.(${matchingProductOrderIds.join(',')})`);
      }
      q = q.or(orParts.join(','));
    }
    if (allowedOrderIds && allowedOrderIds.length <= 150) {
      q = q.in('order_id', allowedOrderIds);
    }
    return q;
  };

  const from = (Math.max(1, page) - 1) * pageSize;
  const to = from + pageSize - 1;

  // Direct DB range pagination when statusFilter === 'all' and godown filter fits in .in()
  if (statusFilter === 'all' && (!allowedOrderIds || allowedOrderIds.length <= 150)) {
    const res = all
      ? await fetchAllRowsWithCount(buildQuery)
      : await fetchRangeRowsWithCount(buildQuery, from, to);
    return { data: formatOrders(res.data || []), total: res.count || 0 };
  }

  const rawOrders = (allowedOrderIds && allowedOrderIds.length > 150)
    ? await fetchAllRowsInChunks(allowedOrderIds, (chunk) => buildQuery().in('order_id', chunk))
    : await fetchAllRows(buildQuery);

  let formatted = formatOrders(rawOrders);
  if (allowedOrderIds && allowedOrderIds.length > 150) {
    formatted.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
  }

  if (statusFilter === 'completed') {
    formatted = formatted.filter(isOrderFullyDispatchedServer);
  } else if (statusFilter === 'pending' && !safeSearch) {
    formatted = formatted.filter((o) => !isOrderFullyDispatchedServer(o));
  }

  return {
    data: all ? formatted : formatted.slice(from, to + 1),
    total: formatted.length,
  };
};

export const getAllOrders = async () => {
  // One round-trip instead of three: dispatch_plans and their transactions
  // are pulled in the same nested select as the orders/items themselves
  // (PostgREST follows the FK relationships), instead of separately fetching
  // dispatch_plans for every item's id and then transactions for every
  // plan's id as two more sequential round-trips. Each round-trip costs a
  // full network RTT on top of query time, so collapsing 3 into 1 is a large
  // win regardless of data volume — this was the main cause of the Orders
  // tab's slow load.
  const orders = await fetchAllRows(() => supabase
    .from('sales_orders')
    .select(`*, process_type, customers:customer_id(name),
      sales_order_items!inner(*, products:product_id!inner(name, unit, mux), godowns:godown_id(name),
        dispatch_plans(*, godowns:godown_id(name), transactions(qty, is_void, godown_id)))`)
    .eq('sales_order_items.products.is_deleted', false)
    .order('created_at', { ascending: false }));
  if (!orders || orders.length === 0) return [];

  return formatOrders(orders);
};

export const createOrder = async ({ order_date, order_number, customer_id, items, created_by, process_type, notify_customer = true }) => {
  const total = await calcOrderTotalInKg(items);

  const { data: order, error: orderErr } = await supabase
    .from('sales_orders')
    .insert([{ order_date, order_number, customer_id, total_amount: total, created_by, process_type: process_type || 'order_process' }])
    .select()
    .single();
  if (orderErr) throw orderErr;

  if (items.length > 0) {
    const itemRows = items.map(item => ({
      order_id: order.order_id,
      product_id: item.product_id,
      godown_id: item.godown_id || null,
      unit_price: Number(item.unit_price),
      quantity: Number(item.quantity),
      // Selected_Unit/sales_qty are just a record of what was actually
      // picked/typed on Create Order's own Unit + Qty inputs — quantity
      // above is always the converted, product-master-unit figure that
      // drives the rest of the sales/dispatch pipeline.
      Selected_Unit: item.Selected_Unit || null,
      sales_qty: item.sales_qty != null ? Number(item.sales_qty) : null,
    }));
    const { error: itemErr } = await supabase
      .from('sales_order_items')
      .insert(itemRows);
    if (itemErr) throw itemErr;
  }

  if (notify_customer) {
    notifyOrderConfirmation(customer_id, items, order_date).catch(err => {
      console.error('WhatsApp order confirmation failed:', err.message);
    });
  }

  return order;
};

// "Direct" order — the Dispatch Planning page's Direct button. Same shape as
// createOrder (sales_orders + sales_order_items), except process_type is
// always 'direct' and every item's dispatch is auto-planned right away via
// saveDispatchPlan, instead of leaving the order sitting in Dispatch
// Planning's Pending list for someone to plan later — that's the whole point
// of "Direct": one popup takes it from order straight to a planned dispatch
// (dispatch_plans row), same as checking a row and clicking "Dispatch"
// there, just skipping the separate trip. Like every plan, it waits in
// Dispatch Completed, where the godown is picked and stock goes out.
// A per-item planning failure never rolls back the
// order/item itself — that item is simply left pending, exactly like any
// other order item, and can still be planned normally from Dispatch
// Planning later. Failures are returned (not thrown) so the caller can
// surface them without losing the order that was otherwise created fine.
export const createDirectOrder = async ({ order_date, order_number, customer_id, items, created_by, notify_customer = true }) => {
  const total = await calcOrderTotalInKg(items);

  const { data: order, error: orderErr } = await supabase
    .from('sales_orders')
    .insert([{ order_date, order_number, customer_id, total_amount: total, created_by, process_type: 'direct' }])
    .select()
    .single();
  if (orderErr) throw orderErr;

  let createdItems = [];
  if (items.length > 0) {
    const itemRows = items.map(item => ({
      order_id: order.order_id,
      product_id: item.product_id,
      godown_id: item.godown_id || null,
      unit_price: Number(item.unit_price),
      quantity: Number(item.quantity),
      Selected_Unit: item.Selected_Unit || null,
      sales_qty: item.sales_qty != null ? Number(item.sales_qty) : null,
    }));
    // .select() here (unlike createOrder) so each row comes back with its
    // real item_id — saveDispatchPlan needs it right below.
    const { data: insertedItems, error: itemErr } = await supabase
      .from('sales_order_items')
      .insert(itemRows)
      .select();
    if (itemErr) throw itemErr;
    createdItems = insertedItems || [];
  }

  const planErrors = [];
  for (const item of createdItems) {
    try {
      await saveDispatchPlan({
        order_item_id: item.item_id,
        quantity: item.quantity,
        unit: item.Selected_Unit,
        converted_qty: item.sales_qty,
        godown_id: item.godown_id || null,
        unit_price: item.unit_price,
        dispatch_date: order_date,
        created_by,
      });
    } catch (err) {
      planErrors.push({ item_id: item.item_id, product_id: item.product_id, message: err.message });
    }
  }

  // Only confirm the items that actually got planned. If every item
  // failed, no WhatsApp message goes out at all.
  const failedItemIds = new Set(planErrors.map(e => e.item_id));
  const dispatchedItems = createdItems.filter(item => !failedItemIds.has(item.item_id));

  if (notify_customer && dispatchedItems.length > 0) {
    notifyOrderConfirmation(customer_id, dispatchedItems, order_date).catch(err => {
      console.error('WhatsApp order confirmation failed:', err.message);
    });
  }

  return { order, items: createdItems, planErrors };
};

const formatOrderReceivedDate = (dateStr) => {
  if (!dateStr) return new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  try {
    if (typeof dateStr === 'string' && /^\d{4}-\d{2}-\d{2}/.test(dateStr)) {
      const [year, month, day] = dateStr.slice(0, 10).split('-').map(Number);
      return new Date(year, month - 1, day).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
    }
    const d = new Date(dateStr);
    return isNaN(d.getTime()) ? String(dateStr) : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  } catch {
    return String(dateStr);
  }
};

const formatSize = (s) => (s || '').replace(/\s*[\*×x]\s*/gi, ' × ').trim();

const formatUnitPlural = (unit, qty) => {
  const u = (unit || '').trim().toLowerCase();
  if (u === 'bag' || u === 'bags') return Number(qty) === 1 ? 'bag' : 'bags';
  return unit || '';
};

const convertSalesQty = (qty, fromUnit, targetUnit, pkgSize) => {
  const amount = Number(qty) || 0;
  const mux = Number(pkgSize) || 0;
  const from = (fromUnit || '').toLowerCase();
  const target = (targetUnit || from).toLowerCase();
  if (!from || target === from) return amount;
  if (from === 'bag' && target === 'kg') return mux > 0 ? amount * mux : 0;
  if (from === 'kg' && target === 'bag') return mux > 0 ? amount / mux : 0;
  return amount;
};

// One entry per product group: the first item's full name, later items
// without the repeated group prefix. Bags always come before the rate.
// Single product:  "test amit 12×12 (40 Kg) - Bags: 45 | ₹46 | KG: 1800"
// Several products: each with its own bags then rate, followed by the group totals:
// "Darla xoxo 1×2 - 5 Bags - ₹1 | 2×3 - 5 Bags - ₹1 | Total Bags: 10 | KG: 300"
export const buildOrderProductEntries = (items, prodMap = {}) => {
  const byGroup = new Map();
  items.forEach(item => {
    const product = prodMap[item.product_id] || {};
    const gName = getGroupNameFromItem({ products: product });
    const key = gName && gName !== '—' ? gName : (product.name || 'Product');
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push({ item, product });
  });

  return [...byGroup.entries()].map(([gName, groupRows]) => {
    const safeGroup = toWhatsappSafeName(gName);
    let bags = 0;
    let kg = 0;
    let hasKg = false;
    const lines = groupRows.map(({ item, product }, idx) => {
      const name = toWhatsappSafeName(product.name || 'Product');
      const label = idx > 0 ? stripGroupPrefix(name, safeGroup) : name;
      const pkgSize = getPackagingSize(product);
      const unit = (item.Selected_Unit || product.unit || 'bag').toLowerCase();
      const qty = item.sales_qty != null ? Number(item.sales_qty) : (Number(item.quantity) || 0);
      const itemBags = convertSalesQty(qty, unit, 'bag', pkgSize);
      bags += itemBags;
      const itemKg = convertSalesQty(qty, unit, 'kg', pkgSize);
      const hasMux = pkgSize > 0 || unit === 'kg';
      if (hasMux && itemKg > 0) {
        kg += itemKg;
        hasKg = true;
      }
      const rate = Number(item.unit_price) || 0;
      return { label, itemBags, rate, itemKg, hasMux };
    });

    if (lines.length === 1) {
      const { label, itemBags, rate, itemKg, hasMux } = lines[0];
      const ratePart = rate > 0 ? ` | ₹${formatWaNumber(rate)}` : '';
      const kgPart = hasMux && itemKg > 0 ? ` | KG: ${formatWaNumber(itemKg)}` : '';
      return `${label} - Bags: ${formatWaNumber(itemBags)}${ratePart}${kgPart}`;
    }

    const parts = lines.map(({ label, itemBags, rate }) => (
      `${label} - ${formatWaNumber(itemBags)} Bags${rate > 0 ? ` - ₹${formatWaNumber(rate)}` : ''}`
    ));
    const kgPart = hasKg && kg > 0 ? ` | KG: ${formatWaNumber(kg)}` : '';
    return `${parts.join(' | ')} | Total Bags: ${formatWaNumber(bags)}${kgPart}`;
  });
};

const notifyOrderConfirmation = async (customer_id, items, order_date) => {
  const { data: customer } = await supabase
    .from('customers')
    .select('name, phone_number')
    .eq('customer_id', customer_id)
    .single();
  if (!customer?.phone_number) return;

  const productIds = [...new Set(items.map(i => i.product_id))];
  const { data: productRows } = await supabase
    .from('products')
    .select('product_id, name, unit, brand_name, category, product_type, mux, group_id, product_groups:group_id(group_id, group_name)')
    .in('product_id', productIds);
  const prodMap = {};
  (productRows || []).forEach(p => { prodMap[p.product_id] = p; });

  const entries = buildOrderProductEntries(items, prodMap);
  const itemDetails = formatNumberedProductList(entries, { heading: '' });

  const totalQtyNum = items.reduce((sum, i) => sum + (Number(i.quantity) || 0), 0);
  const distinctUnits = [...new Set(items.map(i => (i.Selected_Unit || prodMap[i.product_id]?.unit || '').trim()).filter(Boolean))];
  const totalUnitLabel = distinctUnits.length === 1 ? formatUnitPlural(distinctUnits[0], totalQtyNum) : '';
  const totalQty = totalUnitLabel ? `${formatWaNumber(totalQtyNum)} ${totalUnitLabel}` : String(formatWaNumber(totalQtyNum));
  const formattedOrderDate = formatOrderReceivedDate(order_date);

  await sendOrderConfirmationWhatsapp({
    phone: customer.phone_number,
    customerName: customer.name,
    itemDetails,
    totalQty,
    orderDate: formattedOrderDate,
  });
};

export const updateOrder = async (order_id, { order_date, order_number, customer_id, items, process_type, notify_customer = false }) => {
  const total = await calcOrderTotalInKg(items);

  const updateFields = { order_date, order_number, customer_id, total_amount: total };
  if (process_type) updateFields.process_type = process_type;
  const { error: orderErr } = await supabase
    .from('sales_orders')
    .update(updateFields)
    .eq('order_id', order_id);
  if (orderErr) throw orderErr;

  const { data: existingIds, error: fetchErr } = await supabase
    .from('sales_order_items')
    .select('item_id')
    .eq('order_id', order_id);
  if (fetchErr) throw fetchErr;

  const allItemIds = (existingIds || []).map(i => i.item_id);
  const { data: plans } = await supabase
    .from('dispatch_plans')
    .select('order_item_id')
    .in('order_item_id', allItemIds.length > 0 ? allItemIds : [null]);
  const planItemIds = new Set((plans || []).map(p => p.order_item_id));

  const incomingIds = new Set(items.filter(i => i.item_id).map(i => i.item_id));

  for (const item of items) {
    if (item.item_id && incomingIds.has(item.item_id)) {
      if (planItemIds.has(item.item_id)) continue;
      const { error: updErr } = await supabase
        .from('sales_order_items')
        .update({
          product_id: item.product_id,
          godown_id: item.godown_id || null,
          unit_price: Number(item.unit_price),
          quantity: Number(item.quantity),
          Selected_Unit: item.Selected_Unit || null,
          sales_qty: item.sales_qty != null ? Number(item.sales_qty) : null,
        })
        .eq('item_id', item.item_id);
      if (updErr) throw updErr;
    } else {
      const { error: insErr } = await supabase
        .from('sales_order_items')
        .insert({
          order_id,
          product_id: item.product_id,
          godown_id: item.godown_id || null,
          unit_price: Number(item.unit_price),
          quantity: Number(item.quantity),
          Selected_Unit: item.Selected_Unit || null,
          sales_qty: item.sales_qty != null ? Number(item.sales_qty) : null,
        });
      if (insErr) throw insErr;
    }
  }

  for (const existing of existingIds || []) {
    if (incomingIds.has(existing.item_id)) continue;
    if (planItemIds.has(existing.item_id)) continue;
    const { error: delErr } = await supabase
      .from('sales_order_items')
      .delete()
      .eq('item_id', existing.item_id);
    if (delErr) throw delErr;
  }

  if (notify_customer) {
    notifyOrderConfirmation(customer_id, items, order_date).catch(err => {
      console.error('WhatsApp order confirmation failed:', err.message);
    });
  }
};

// PostgREST (Supabase's REST layer) can reject a GET with a "400 Bad Request"
// once its URL gets too long — an .in() filter built from every id in a
// large/growing table (e.g. every sales order item ever created, or every
// dispatch plan tied to them) can cross that line silently as the business
// scales, with no useful error surfaced to the page. Batch such lookups into
// bounded chunks and merge the results so the id list handed to any single
// request always stays well under that limit.
const IN_CHUNK_SIZE = 150;
// The chunks are requested in parallel (a few at a time), not one by one.
const fetchInChunks = async (ids, chunkFn) => {
  const tasks = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + IN_CHUNK_SIZE);
    tasks.push(async () => {
      const { data, error } = await chunkFn(chunk);
      if (error) throw error;
      return data || [];
    });
  }
  return (await runLimited(tasks)).flat();
};

// A plan's live (non-void) transactions, embedded in the same request, summed
// into already_dispatched — the embed key itself is dropped so callers get the
// same plan shape as before.
const withAlreadyDispatched = ({ transactions: txns, ...plan }) => ({
  ...plan,
  already_dispatched: (txns || []).reduce((sum, t) => sum + Number(t.qty), 0),
});

// One request (paged in parallel) instead of three dependent rounds
// (items -> their dispatch plans -> those plans' transactions): the plans and
// their transactions come embedded in each order item.
export const getAllOrderItemsForDispatch = async () => {
  const items = await fetchAllRows(() => supabase
    .from('sales_order_items')
    .select(`
      *,
      sales_orders!inner(
        order_id, order_number, order_date, customer_id, process_type,
        customers:customer_id(customer_id, name)
      ),
      products:product_id!inner(name, unit, mux),
      godowns:godown_id(name),
      dispatch_plans(*, transactions(qty))
    `)
    // Deleted products are left out of dispatch / production planning.
    .eq('products.is_deleted', false)
    .eq('dispatch_plans.transactions.is_void', false)
    .order('created_at', { ascending: false }));
  if (!items || items.length === 0) return [];

  return items.map(item => ({
    ...item,
    dispatch_plans: (item.dispatch_plans || []).map(withAlreadyDispatched),
  }));
};

export const getSkipDeliveredItems = async () => {
  // Items (with their plans + transactions embedded) and the user names are
  // independent, so both requests go out together.
  const [items, usersRes] = await Promise.all([
    fetchAllRows(() => supabase
      .from('sales_order_items')
      .select(`
        *,
        sales_orders!inner(
          order_number, order_date, process_type, created_by, customer_id,
          customers:customer_id(name)
        ),
        products:product_id!inner(name, unit, mux),
        dispatch_plans(*, users:created_by(full_name), transactions(qty))
      `)
      .eq('products.is_deleted', false)
      .eq('sales_orders.process_type', 'skip_delivered')
      .eq('dispatch_plans.transactions.is_void', false)
      .order('created_at', { ascending: false })),
    supabase.from('users').select('user_id, full_name'),
  ]);
  if (!items || items.length === 0) return [];

  const userMap = {};
  (usersRes?.data || []).forEach(u => { userMap[u.user_id] = u.full_name; });

  return items
    .map(item => ({
      ...item,
      dispatch_plans: (item.dispatch_plans || []).map(withAlreadyDispatched),
      person_name: userMap[item.sales_orders?.created_by] || '—',
    }))
    .filter(item => {
      const allPlans = item.dispatch_plans || [];
      const totalClaimed = allPlans
        .filter(p => p.dispatch_status !== 'Cancelled')
        .reduce((sum, p) => sum + Number(p.already_dispatched || 0), 0);
      const cancelled = Number(item.cancelled_quantity || 0);
      return Number(item.quantity) - totalClaimed - cancelled > 0;
    });
};

export const getAllDispatchPlans = async ({ statuses = null, informAfterDispatch = null } = {}) => {
  const data = await fetchAllRows(() => {
    let q = supabase
      .from('dispatch_plans')
      .select(`
        *,
        sales_order_items!inner(
          item_id,
          product_id,
          quantity,
          godown_id,
          products:product_id!inner(name, unit, mux),
          godowns:godown_id(name),
          sales_orders!inner(
            order_number, order_date, process_type,
            customers:customer_id(name)
          )
        ),
        godowns:godown_id(name),
        users:created_by(full_name),
        transactions(qty)
      `)
      .eq('transactions.is_void', false)
      // Dispatches of deleted products are not shown on Sales.
      .eq('sales_order_items.products.is_deleted', false)
      .order('created_at', { ascending: false });
    if (Array.isArray(statuses) && statuses.length > 0) {
      q = q.in('dispatch_status', statuses);
    }
    if (informAfterDispatch === 'informed') {
      q = q.eq('inform_after_dispatch', 'Informed');
    } else if (informAfterDispatch === 'pending') {
      q = q.or('inform_after_dispatch.is.null,inform_after_dispatch.neq.Informed');
    }
    return q;
  });

  // Each plan's live transactions come embedded in the same request.
  return (data || []).map(withAlreadyDispatched);
};

// Every live (non-void) dispatch that has actually gone out, in the
// product's master unit — Sales dispatch plans (dispatch_plan_id set) and
// Stock Management's manual Dispatch Out entries (no plan), which all post
// as OUT_GODOWN. txn_date is never in the future for either.
// A plan not yet completed (Pending/Planned) can still carry the OUT_GODOWN
// entry older plans made at planning time — that's a reservation, not a
// dispatch, so it's left out (it would otherwise inflate Total Dispatched /
// AVG Daily Consumption in Ultimate IMS).
export const getDispatchTransactions = async () => {
  // The plan's status rides along embedded in the same request (a deleted
  // plan comes back as null, so its entries are left out as before).
  const txns = await fetchAllRows(() => supabase
    .from('transactions')
    .select('txn_id, product_id, godown_id, qty, txn_date, dispatch_plan_id, plan:dispatch_plans(dispatch_status)')
    .eq('txn_type', 'OUT_GODOWN')
    .eq('is_void', false)
    .order('txn_id', { ascending: true }));

  const isCompleted = (status) => status === 'Dispatch Done' || status === 'Partially Dispatched';
  return txns
    .filter(t => !t.dispatch_plan_id || isCompleted(t.plan?.dispatch_status))
    .map(({ plan: _plan, ...t }) => t);
};

// Reserves `count` dispatch numbers by finding the highest existing numeric DN
// across all records (including soft-deleted ones) and verifying non-collision.
export const generateNextDispatchNumbers = async (count) => {
  if (!count || count <= 0) return [];

  // Query dispatch_plans including soft-deleted rows so deleted DN numbers are never reused.
  const { data, error } = await supabase
    .from('dispatch_plans')
    .select('dispatch_number')
    .in('is_deleted', [true, false])
    .like('dispatch_number', 'DN-%')
    .order('created_at', { ascending: false })
    .limit(100);

  if (error) throw error;

  let maxNum = 0;
  if (data && data.length > 0) {
    for (const r of data) {
      const match = r.dispatch_number?.match(/DN-(\d+)/);
      if (match) {
        const n = parseInt(match[1], 10);
        if (n > maxNum) maxNum = n;
      }
    }
  }

  // Also query descending by dispatch_number to catch any out-of-order creations
  const { data: dnData } = await supabase
    .from('dispatch_plans')
    .select('dispatch_number')
    .in('is_deleted', [true, false])
    .like('dispatch_number', 'DN-%')
    .order('dispatch_number', { ascending: false })
    .limit(20);

  if (dnData && dnData.length > 0) {
    for (const r of dnData) {
      const match = r.dispatch_number?.match(/DN-(\d+)/);
      if (match) {
        const n = parseInt(match[1], 10);
        if (n > maxNum) maxNum = n;
      }
    }
  }

  const numbers = [];
  let next = maxNum + 1;
  while (numbers.length < count) {
    const candidate = `DN-${String(next).padStart(4, '0')}`;
    const { data: exists } = await supabase
      .from('dispatch_plans')
      .select('dispatch_number')
      .in('is_deleted', [true, false])
      .eq('dispatch_number', candidate)
      .limit(1);

    if (!exists || exists.length === 0) {
      numbers.push(candidate);
    }
    next++;
  }

  return numbers;
};

export const generateNextDispatchNumber = async () => {
  const numbers = await generateNextDispatchNumbers(1);
  return numbers[0] || 'DN-0001';
};

const PG_UNIQUE_VIOLATION = '23505';

// `stock_out` — false (default) only books the plan: no stock check and no
// stock-ledger entry; godown stock is checked and deducted later, when the
// plan is completed (completeDispatchWithStockOut), which is also where the
// godown is chosen — so godown_id may be null here. true checks stock and
// posts the OUT_GODOWN transaction right away (needs a godown_id).
export const saveDispatchPlan = async ({ plan_id, order_item_id, quantity, unit, converted_qty, godown_id, unit_price, dispatch_date, created_by, dispatch_status, stock_out = false }) => {
  // `quantity` is already the master-unit dispatch amount (the caller
  // converts it before calling this) — it keeps its original,
  // pre-conversion-feature meaning and is what drives stock deduction and
  // pending-qty math, same as every other row. Quantities may carry up to
  // two decimal places (see src/lib/qty.js), so this rounds to that
  // precision rather than to a whole number. `converted_qty`, if passed, is purely a
  // record of what was actually typed on screen, in whichever unit `unit`
  // names — it never feeds stock math. Callers that only pass `quantity`
  // (older flows that never leave the master unit) get converted_value
  // mirroring quantity, unchanged from before this feature.
  const stockQty = roundQty(quantity);
  const payload = {
    order_item_id,
    quantity: stockQty,
    // dispatch_plans' actual columns are named convert_unit / converted_value
    // (added via the Supabase table editor), not unit / converted_qty.
    convert_unit: unit || null,
    converted_value: (converted_qty !== undefined && converted_qty !== null && converted_qty !== '') ? Number(converted_qty) : stockQty,
    godown_id,
    unit_price: Number(unit_price),
    dispatch_date,
    is_planned: true,
    updated_at: new Date().toISOString(),
    dispatch_status: dispatch_status || 'Pending',
    created_by,
  };

  const { data: item } = await supabase.from('sales_order_items').select('product_id').eq('item_id', order_item_id).single();
  if (!item) throw new Error('Order item not found.');
  const product_id = item.product_id;

  const { data: product } = await supabase.from('products').select('allow_negative_stock').eq('product_id', product_id).in('is_deleted', [true, false]).maybeSingle();

  const getTodayLocal = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const back_dated = new Date(dispatch_date) < new Date(getTodayLocal());
  // When stock goes out here (stock_out), the stock-ledger transaction
  // always posts on (at latest) today. A future dispatch_date is kept as-is
  // on the plan itself (drives the "Dispatch Date" column/planning), but the
  // linked transaction's txn_date is capped at today so the deduction shows
  // up immediately in Stock Management / Live Stock Dashboard instead of
  // sitting invisible on a future date nobody's looking at yet. A
  // back-dated dispatch_date (in the past) still posts on that same past
  // date, unchanged from before.
  const txnDate = dispatch_date > getTodayLocal() ? getTodayLocal() : dispatch_date;

  if (plan_id) {
    const { data: existing } = await supabase.from('dispatch_plans').select('dispatch_number, quantity, godown_id, dispatch_status').eq('plan_id', plan_id).single();
    payload.dispatch_number = existing?.dispatch_number;
    if (created_by) {
      payload.created_by = created_by;
    } else if (existing?.created_by) {
      payload.created_by = existing.created_by;
    }

    // Editing a plan that hasn't been completed yet: just update the plan.
    // Plans made before stock moved to the completion step still carry
    // their planning-time OUT_GODOWN entry — remove it so the stock comes
    // back now and is checked/deducted again on completion.
    if (!stock_out && existing?.dispatch_status !== 'Dispatch Done') {
      const { data, error } = await supabase
        .from('dispatch_plans')
        .update(payload)
        .eq('plan_id', plan_id)
        .select()
        .single();
      if (error) throw error;
      const { error: txnErr } = await supabase.from('transactions').delete().eq('dispatch_plan_id', plan_id).eq('is_void', false);
      if (txnErr) throw txnErr;
      return data;
    }

    const { data: stockRow } = await supabase.from('godown_stock').select('current_stock').eq('product_id', product_id).eq('godown_id', godown_id).maybeSingle();
    const available = stockRow?.current_stock ?? 0;

    const { data: existingTxn } = await supabase.from('transactions').select('txn_id, qty, godown_id').eq('dispatch_plan_id', plan_id).eq('is_void', false).maybeSingle();

    let diff = stockQty;
    if (existingTxn && existingTxn.godown_id === godown_id) {
       diff = stockQty - existingTxn.qty;
    }

    if (diff > 0 && available < diff && !product?.allow_negative_stock) {
      throw new Error(`Insufficient stock. Available: ${available}, Required diff: ${diff}.`);
    }

    const { data, error } = await supabase
      .from('dispatch_plans')
      .update(payload)
      .eq('plan_id', plan_id)
      .select()
      .single();
    if (error) throw error;

    if (existingTxn) {
      await supabase.from('transactions').update({
        qty: stockQty,
        godown_id: payload.godown_id,
        txn_date: txnDate,
        back_dated
      }).eq('txn_id', existingTxn.txn_id);
    } else {
       await supabase.from('transactions').insert([{
         product_id,
         godown_id,
         txn_date: txnDate,
         txn_type: 'OUT_GODOWN',
         qty: stockQty,
         is_void: false,
         created_by,
         back_dated,
         dispatch_plan_id: plan_id,
         dispatch_number: payload.dispatch_number,
       }]);
    }

    return data;
  }

  if (stock_out) {
    const { data: stockRow } = await supabase.from('godown_stock').select('current_stock').eq('product_id', product_id).eq('godown_id', godown_id).maybeSingle();
    const available = stockRow?.current_stock ?? 0;
    if (available < stockQty && !product?.allow_negative_stock) {
      throw new Error(`Insufficient stock. Available: ${available}, Required: ${stockQty}.`);
    }
  }

  payload.dispatch_number = await generateNextDispatchNumber();
  let planData = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, error } = await supabase
      .from('dispatch_plans')
      .insert([payload])
      .select()
      .single();

    if (!error) {
       planData = data;
       break;
    }

    if (error.code === PG_UNIQUE_VIOLATION) {
      payload.dispatch_number = await generateNextDispatchNumber();
      continue;
    }
    throw error;
  }

  if (!planData) {
    throw new Error('Failed to save dispatch plan after multiple attempts');
  }

  if (!stock_out) return planData;

  await supabase.from('transactions').insert([{
    product_id,
    godown_id,
    txn_date: txnDate,
    txn_type: 'OUT_GODOWN',
    qty: stockQty,
    is_void: false,
    created_by,
    back_dated,
    dispatch_plan_id: planData.plan_id,
    dispatch_number: payload.dispatch_number,
  }]);

  return planData;
};

// Cancels part (or all) of an order item's still-pending, never-planned
// quantity straight from Dispatch Planning's Pending tab. Unlike
// cancelOrderItems (which unwinds an already-created dispatch plan's stock
// transaction), there's no stock or transaction to unwind here — the qty was
// never dispatched — so this only bumps sales_order_items.cancelled_quantity
// and records a dispatch_plans row for the History tab, flagged
// is_planned: false so it's recognizable as this lightweight cancellation
// (vs. a real plan that got voided) and stays out of Dispatch Complete
// (whose Pending/Dispatch Done tabs only match those two statuses). No
// transactions row is inserted, so no sales value ever posts to the ledger.
//
// `dispatch_number` and `current_cancelled_quantity` are optional — a caller
// cancelling several rows at once (e.g. Dispatch Planning's bulk Cancel
// Order) can reserve numbers in one batch via generateNextDispatchNumbers()
// and pass each item's already-loaded cancelled_quantity, so every row's
// cancellation runs as exactly 2 round trips (insert + update) instead of 4,
// and the whole batch can run in parallel. Omit either and this falls back
// to fetching them itself, for standalone/single-row use.
export const cancelPendingQty = async ({ order_item_id, cancel_qty, godown_id, unit_price, created_by, dispatch_number, current_cancelled_quantity, reason }) => {
  const qty = roundQty(cancel_qty);
  if (!qty || qty <= 0) throw new Error('Enter a valid cancel quantity.');

  let baseCancelled = current_cancelled_quantity;
  if (baseCancelled === undefined) {
    const { data: itemRow } = await supabase
      .from('sales_order_items')
      .select('cancelled_quantity')
      .eq('item_id', order_item_id)
      .single();
    if (!itemRow) throw new Error('Order item not found.');
    baseCancelled = itemRow.cancelled_quantity;
  }

  const payload = {
    order_item_id,
    quantity: qty,
    godown_id: godown_id || null,
    unit_price: Number(unit_price) || 0,
    is_planned: false,
    dispatch_date: new Date().toISOString().split('T')[0],
    dispatch_status: 'Cancelled',
    created_by,
    cancelled_at: new Date().toISOString(),
    cancelled_by: created_by,
    cancelled_reason: reason || 'Cancelled from Dispatch Planning (pending quantity)',
    converted_value: qty,
  };

  payload.dispatch_number = dispatch_number || await generateNextDispatchNumber();
  let planData = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, error } = await supabase.from('dispatch_plans').insert([payload]).select().single();
    if (!error) { planData = data; break; }
    if (error.code === PG_UNIQUE_VIOLATION) { payload.dispatch_number = await generateNextDispatchNumber(); continue; }
    throw error;
  }
  if (!planData) throw new Error('Failed to record cancellation after multiple attempts.');

  const newCancelled = Number(baseCancelled || 0) + qty;
  const { error: updErr } = await supabase
    .from('sales_order_items')
    .update({ cancelled_quantity: newCancelled })
    .eq('item_id', order_item_id);
  if (updErr) throw updErr;

  return planData;
};

export const batchUpdateInformBeforeDispatch = async (planIds, inform_before_dispatch) => {
  if (!planIds || planIds.length === 0) return [];
  const { data, error } = await supabase
    .from('dispatch_plans')
    .update({ inform_before_dispatch, updated_at: new Date().toISOString() })
    .in('plan_id', planIds)
    .select();
  if (error) throw error;
  return data;
};

// `qtyByPlan` ({ [plan_id]: qty }, optional) — the qty that actually went
// out in this dispatch, used in the WhatsApp message instead of the plan's
// full qty (a partial dispatch only reports what was sent this time).
// `notify` (default true) — the caller's WhatsApp on/off toggle; false skips
// the actual send but still marks the plans Informed.
export const batchUpdateInformAfterDispatch = async (planIds, inform_after_dispatch, qtyByPlan = {}, notify = true) => {
  if (!planIds || planIds.length === 0) return { plans: [], notifyResults: [] };
  const { data, error } = await supabase
    .from('dispatch_plans')
    .update({ inform_after_dispatch, updated_at: new Date().toISOString() })
    .in('plan_id', planIds)
    .select();
  if (error) throw error;

  // Real WhatsApp sends — awaited (not fire-and-forget) so callers can see
  // and surface which notifications actually went out, instead of the
  // "Informed" flag silently disagreeing with what the customer actually
  // received. One result per plan.
  let notifyResults = [];
  if (inform_after_dispatch === 'Informed' && notify) {
    notifyResults = await notifyDispatchConfirmations(planIds, qtyByPlan);
  }

  return { plans: data, notifyResults };
};

export const updateDispatchPlan = async (plan_id, { dispatch_date, godown_id, quantity, dispatch_status }) => {
  const updateData = {
    dispatch_date,
    godown_id,
    quantity: Number(quantity),
    updated_at: new Date().toISOString(),
  };
  if (dispatch_status) updateData.dispatch_status = dispatch_status;
  const { error } = await supabase
    .from('dispatch_plans')
    .update(updateData)
    .eq('plan_id', plan_id);
  if (error) throw error;
};


export const updatePendingDispatchOrderItem = async ({
  item_id,
  order_id,
  order_date,
  customer_id,
  process_type,
  product_id,
  quantity,
  unit,
  unit_price,
  godown_id,
}) => {
  // 1. Update sales_orders if order fields were modified
  if (order_id) {
    const orderUpdates = {};
    if (order_date) orderUpdates.order_date = order_date;
    if (customer_id) orderUpdates.customer_id = customer_id;
    if (process_type) orderUpdates.process_type = process_type;
    if (Object.keys(orderUpdates).length > 0) {
      const { error: ordErr } = await supabase
        .from('sales_orders')
        .update(orderUpdates)
        .eq('order_id', order_id);
      if (ordErr) throw ordErr;
    }
  }

  // 2. Update sales_order_items
  const itemUpdates = { updated_at: new Date().toISOString() };
  if (product_id) itemUpdates.product_id = product_id;
  if (quantity != null) {
    itemUpdates.quantity = Number(quantity);
    let targetProd = null;
    if (product_id) {
      const { data: prodRow } = await supabase
        .from('products')
        .select('product_id, name, unit, mux')
        .eq('product_id', product_id)
        .in('is_deleted', [true, false])
        .maybeSingle();
      targetProd = prodRow;
    }
    itemUpdates.sales_qty = unit && targetProd
      ? roundQty(convertQtyFromMasterUnit(Number(quantity), unit, targetProd))
      : Number(quantity);
  }
  if (unit) {
    itemUpdates.Selected_Unit = unit;
  }
  if (unit_price != null) itemUpdates.unit_price = Number(unit_price);
  if (godown_id !== undefined) itemUpdates.godown_id = godown_id || null;

  const { error: itemErr } = await supabase
    .from('sales_order_items')
    .update(itemUpdates)
    .eq('item_id', item_id);
  if (itemErr) throw itemErr;

  // 3. Recalculate order total_amount (unit_price is per KG)
  if (order_id) {
    const { data: allItems } = await supabase
      .from('sales_order_items')
      .select('quantity, unit_price, Selected_Unit, sales_qty, products:product_id(name, unit, mux)')
      .eq('order_id', order_id);
    const newTotal = await calcOrderTotalInKg(allItems || []);
    await supabase.from('sales_orders').update({ total_amount: newTotal }).eq('order_id', order_id);
  }
};
export const updateOrderItemFields = async (item_id, fields) => {
  const { error } = await supabase
    .from('sales_order_items')
    .update(fields)
    .eq('item_id', item_id);
  if (error) throw error;
};

export const updateOrderCustomer = async (order_id, customer_id) => {
  const { error } = await supabase
    .from('sales_orders')
    .update({ customer_id })
    .eq('order_id', order_id);
  if (error) throw error;
};

export const voidOrder = async (order_id) => {
  const { error } = await supabase
    .from('sales_orders')
    .update({ is_void: true })
    .eq('order_id', order_id);
  if (error) throw error;
};

// Dev-only hard delete: wipes an order and everything derived from it
// (dispatch plans, stock transactions, order items) so test data can be cleaned up.
export const deleteOrder = async (order_id) => {
  const { data: items, error: itemsErr } = await supabase
    .from('sales_order_items')
    .select('item_id')
    .eq('order_id', order_id);
  if (itemsErr) throw itemsErr;

  const itemIds = (items || []).map(i => i.item_id);

  if (itemIds.length > 0) {
    const { data: plans, error: plansErr } = await supabase
      .from('dispatch_plans')
      .select('plan_id')
      .in('order_item_id', itemIds);
    if (plansErr) throw plansErr;

    const planIds = (plans || []).map(p => p.plan_id);

    if (planIds.length > 0) {
      const { error: txnErr } = await supabase
        .from('transactions')
        .delete()
        .in('dispatch_plan_id', planIds);
      if (txnErr) throw txnErr;

      const { error: planDelErr } = await supabase
        .from('dispatch_plans')
        .delete()
        .in('plan_id', planIds);
      if (planDelErr) throw planDelErr;
    }

    const { error: itemDelErr } = await supabase
      .from('sales_order_items')
      .delete()
      .in('item_id', itemIds);
    if (itemDelErr) throw itemDelErr;
  }

  const { error: orderDelErr } = await supabase
    .from('sales_orders')
    .delete()
    .eq('order_id', order_id);
  if (orderDelErr) throw orderDelErr;
};

// Bulk version of deleteOrder above — the Orders tab's multi-select "Delete
// Selected". Same full cascade (transactions -> dispatch_plans ->
// sales_order_items -> sales_orders), just batched via fetchInChunks so
// selecting many whole orders at once doesn't send one round trip per order.
// Unlike deleteOrderItemsBulk (which only removes an order once every one of
// its items is gone), this always deletes every selected order outright,
// including whichever of its items it still has.
export const deleteOrdersBulk = async (orderIds) => {
  const ids = [...new Set(orderIds)].filter(Boolean);
  if (ids.length === 0) return { deletedOrderCount: 0 };

  const items = await fetchInChunks(ids, (chunk) =>
    supabase.from('sales_order_items').select('item_id').in('order_id', chunk)
  );
  const itemIds = items.map(i => i.item_id).filter(Boolean);

  if (itemIds.length > 0) {
    const plans = await fetchInChunks(itemIds, (chunk) =>
      supabase.from('dispatch_plans').select('plan_id').in('order_item_id', chunk)
    );
    const planIds = plans.map(p => p.plan_id).filter(Boolean);

    if (planIds.length > 0) {
      await fetchInChunks(planIds, (chunk) => supabase.from('transactions').delete().in('dispatch_plan_id', chunk));
      await fetchInChunks(planIds, (chunk) => supabase.from('dispatch_plans').delete().in('plan_id', chunk));
    }

    await fetchInChunks(itemIds, (chunk) => supabase.from('sales_order_items').delete().in('item_id', chunk));
  }

  await fetchInChunks(ids, (chunk) => supabase.from('sales_orders').delete().in('order_id', chunk));

  return { deletedOrderCount: ids.length };
};

// Deletes specific order-item rows (Dispatch Planning's "Delete Selected") —
// and everything derived from just those items (their dispatch plans, stock
// transactions) — rather than a whole order, so removing a few selected rows
// never touches sibling items on the same order that weren't selected. Once
// an order has no items left, its sales_orders row is removed too, mirroring
// deleteOrder's full cleanup but scoped down to the rows actually picked.
export const deleteOrderItemsBulk = async (itemIds) => {
  const ids = [...new Set(itemIds)].filter(Boolean);
  if (ids.length === 0) return { deletedItemCount: 0, deletedOrderCount: 0 };

  const items = await fetchInChunks(ids, (chunk) =>
    supabase.from('sales_order_items').select('item_id, order_id').in('item_id', chunk)
  );
  const orderIds = [...new Set(items.map(i => i.order_id).filter(Boolean))];

  const plans = await fetchInChunks(ids, (chunk) =>
    supabase.from('dispatch_plans').select('plan_id').in('order_item_id', chunk)
  );
  const planIds = plans.map(p => p.plan_id).filter(Boolean);

  if (planIds.length > 0) {
    await fetchInChunks(planIds, (chunk) => supabase.from('transactions').delete().in('dispatch_plan_id', chunk));
    await fetchInChunks(planIds, (chunk) => supabase.from('dispatch_plans').delete().in('plan_id', chunk));
  }

  await fetchInChunks(ids, (chunk) => supabase.from('sales_order_items').delete().in('item_id', chunk));

  // Clean up any parent order left with zero items after this deletion.
  let deletedOrderCount = 0;
  if (orderIds.length > 0) {
    const remaining = await fetchInChunks(orderIds, (chunk) =>
      supabase.from('sales_order_items').select('order_id').in('order_id', chunk)
    );
    const ordersWithItemsLeft = new Set(remaining.map(r => r.order_id));
    const emptyOrderIds = orderIds.filter(id => !ordersWithItemsLeft.has(id));
    if (emptyOrderIds.length > 0) {
      await fetchInChunks(emptyOrderIds, (chunk) =>
        supabase.from('sales_orders').delete().in('order_id', chunk).setHeader('x-audit-skip', 'true')
      );
      deletedOrderCount = emptyOrderIds.length;
    }
  }

  return { deletedItemCount: ids.length, deletedOrderCount };
};

// Permanently removes selected dispatch_plans rows and their stock
// transactions — Dispatch Completed's "Delete Selected", for undoing a
// wrongly created/planned dispatch. Unlike deleteOrderItemsBulk this never
// touches sales_order_items/sales_orders, so the order item itself is
// untouched and simply becomes pending/re-plannable again once its plan
// (and the stock that plan took out) is gone.
//
// A Partially Dispatched plan isn't removed: what already went out stays a
// real dispatch (its stock entries are kept) — the plan is closed at that
// qty as Dispatch Done, and only the undispatched rest is dropped, which
// sends it back to Dispatch Planning's Pending list like any deleted plan.
export const deleteDispatchPlansBulk = async (planIds) => {
  const ids = [...new Set(planIds)].filter(Boolean);
  if (ids.length === 0) return { deletedCount: 0, closedCount: 0 };

  const plans = await fetchInChunks(ids, (chunk) =>
    supabase.from('dispatch_plans').select('plan_id, dispatch_status').in('plan_id', chunk)
  );
  const partialIds = plans.filter(p => p.dispatch_status === 'Partially Dispatched').map(p => p.plan_id);
  const partialSet = new Set(partialIds);
  const deleteIds = ids.filter(id => !partialSet.has(id));

  if (partialIds.length > 0) {
    const txns = await fetchInChunks(partialIds, (chunk) =>
      supabase.from('transactions').select('dispatch_plan_id, qty').in('dispatch_plan_id', chunk).eq('is_void', false)
    );
    const dispatchedMap = {};
    txns.forEach(t => { dispatchedMap[t.dispatch_plan_id] = (dispatchedMap[t.dispatch_plan_id] || 0) + Number(t.qty); });
    for (const plan_id of partialIds) {
      const { error } = await supabase
        .from('dispatch_plans')
        .update({
          quantity: roundQty(dispatchedMap[plan_id] || 0),
          dispatch_status: 'Dispatch Done',
          updated_at: new Date().toISOString(),
        })
        .eq('plan_id', plan_id);
      if (error) throw error;
    }
  }

  if (deleteIds.length > 0) {
    await fetchInChunks(deleteIds, (chunk) => supabase.from('transactions').delete().in('dispatch_plan_id', chunk));
    await fetchInChunks(deleteIds, (chunk) => supabase.from('dispatch_plans').delete().in('plan_id', chunk));
  }

  return { deletedCount: deleteIds.length, closedCount: partialIds.length };
};

// Dispatch Completed's "Close Dispatch" — for a plan (fully pending, planned,
// or Partially Dispatched) the customer won't take the rest of. Whatever
// already went out stays a real dispatch (its stock entries are kept) and
// the plan is closed at that qty as Dispatch Done; the undispatched rest is
// CANCELLED on the order item (cancelPendingQty: cancelled_quantity + a
// Cancelled history row), so it does not come back to Dispatch Planning.
// Unlike Delete, which sends the rest back to Dispatch Planning. Plans that
// are already Dispatch Done or Cancelled don't qualify.
export const closePartialDispatches = async (planIds, created_by) => {
  const ids = [...new Set(planIds)].filter(Boolean);
  if (ids.length === 0) return { closedCount: 0 };

  const plans = await fetchInChunks(ids, (chunk) =>
    supabase.from('dispatch_plans')
      .select('plan_id, order_item_id, quantity, godown_id, unit_price, dispatch_status')
      .in('plan_id', chunk)
  );
  const notClosable = plans.filter(p => p.dispatch_status === 'Dispatch Done' || p.dispatch_status === 'Cancelled');
  if (notClosable.length > 0) {
    throw new Error('Close Dispatch cannot be used on plans that are already Dispatch Done or Cancelled.');
  }

  const txns = await fetchInChunks(ids, (chunk) =>
    supabase.from('transactions').select('dispatch_plan_id, qty').in('dispatch_plan_id', chunk).eq('is_void', false)
  );
  const dispatchedMap = {};
  txns.forEach(t => { dispatchedMap[t.dispatch_plan_id] = (dispatchedMap[t.dispatch_plan_id] || 0) + Number(t.qty); });

  for (const plan of plans) {
    const dispatched = roundQty(dispatchedMap[plan.plan_id] || 0);
    const leftover = roundQty(Number(plan.quantity) - dispatched);

    if (dispatched > 0) {
      const { error } = await supabase
        .from('dispatch_plans')
        .update({ quantity: dispatched, dispatch_status: 'Dispatch Done', updated_at: new Date().toISOString() })
        .eq('plan_id', plan.plan_id);
      if (error) throw error;

      if (leftover > 0) {
        await cancelPendingQty({
          order_item_id: plan.order_item_id,
          cancel_qty: leftover,
          godown_id: plan.godown_id,
          unit_price: plan.unit_price,
          created_by,
          reason: 'Closed from Dispatch Completed (rest of a partial dispatch)',
        });
      }
    } else {
      // Fully pending plan (dispatched === 0): cancel the entire plan directly
      await supabase.from('transactions').delete().eq('dispatch_plan_id', plan.plan_id).eq('is_void', false);

      const { error } = await supabase
        .from('dispatch_plans')
        .update({
          dispatch_status: 'Cancelled',
          cancelled_at: new Date().toISOString(),
          cancelled_by: created_by,
          cancelled_reason: 'Closed from Dispatch Completed (cancelled full pending dispatch)',
          updated_at: new Date().toISOString(),
        })
        .eq('plan_id', plan.plan_id);
      if (error) throw error;

      if (leftover > 0) {
        const { data: itemRow } = await supabase
          .from('sales_order_items')
          .select('cancelled_quantity')
          .eq('item_id', plan.order_item_id)
          .single();
        const baseCancelled = Number(itemRow?.cancelled_quantity || 0);
        const { error: updErr } = await supabase
          .from('sales_order_items')
          .update({ cancelled_quantity: baseCancelled + leftover })
          .eq('item_id', plan.order_item_id);
        if (updErr) throw updErr;
      }
    }
  }

  return { closedCount: plans.length };
};

export const closeDispatches = closePartialDispatches;

export const completeDispatchWithStockOut = async ({ plan_id, product_id, godown_id, quantity, dispatch_date, dispatch_number, created_by }) => {
  const getTodayLocal = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  // Dispatch Planning already allows a future dispatch_date (stock is
  // reduced immediately at planning time, whatever date is picked) — this
  // used to reject completing that same plan with its own future date;
  // now it accepts it, same as planning did.
  const todayLocal = getTodayLocal();
  // Same rule as saveDispatchPlan: the linked transaction's txn_date is
  // capped at today, even if this plan's dispatch_date is still in the
  // future, so it always shows up in Stock Management / Live Stock
  // Dashboard right away instead of sitting on an unreached future date.
  const txnDate = dispatch_date > todayLocal ? todayLocal : dispatch_date;

  // Godown stock is checked and deducted here, at completion — planning
  // only books the dispatch. `quantity` is what actually leaves now, and may
  // be less than the plan (partial dispatch): each completion posts its own
  // OUT_GODOWN entry for just that qty, so stock only ever drops by what was
  // really dispatched. The plan stays "Partially Dispatched" (still listed
  // under Dispatch Completed → Pending) until its full qty has gone out.
  const qty = roundQty(quantity);
  if (!qty || qty <= 0) throw new Error('Enter a valid dispatch quantity.');

  const [{ data: plan, error: planFetchErr }, { data: txns, error: txnFetchErr }] = await Promise.all([
    supabase.from('dispatch_plans').select('quantity, dispatch_status').eq('plan_id', plan_id).single(),
    supabase.from('transactions').select('txn_id, qty, godown_id').eq('dispatch_plan_id', plan_id).eq('is_void', false),
  ]);
  if (planFetchErr) throw planFetchErr;
  if (txnFetchErr) throw txnFetchErr;

  // A plan that hasn't been completed even once can still carry an
  // OUT_GODOWN entry made when it was planned (Direct orders, and plans made
  // before stock moved to this step). That entry was only a reservation —
  // it's replaced below by the real dispatched qty, and counts as available
  // again for the stock check. Once a plan is Partially Dispatched, its
  // entries are real dispatches.
  const isFirstCompletion = plan.dispatch_status !== 'Partially Dispatched';
  const reservedTxns = isFirstCompletion ? (txns || []) : [];
  const dispatchedSoFar = isFirstCompletion ? 0 : (txns || []).reduce((s, t) => s + Number(t.qty), 0);
  const planQty = Number(plan.quantity) || 0;
  const remaining = roundQty(planQty - dispatchedSoFar);
  if (qty > remaining) {
    throw new Error(`Dispatch qty (${qty}) is more than the qty still to dispatch on this plan (${remaining}).`);
  }

  const [{ data: stockRow }, { data: product }] = await Promise.all([
    supabase.from('godown_stock').select('current_stock').eq('product_id', product_id).eq('godown_id', godown_id).maybeSingle(),
    supabase.from('products').select('allow_negative_stock').eq('product_id', product_id).in('is_deleted', [true, false]).maybeSingle(),
  ]);
  const reservedHere = reservedTxns
    .filter(t => t.godown_id === godown_id)
    .reduce((s, t) => s + Number(t.qty), 0);
  const available = roundQty((Number(stockRow?.current_stock) || 0) + reservedHere);
  if (qty > available && !product?.allow_negative_stock) {
    throw new Error(`Not enough stock in selected godown. Available: ${available}, Required: ${qty}.`);
  }

  if (reservedTxns.length > 0) {
    const { error: delErr } = await supabase.from('transactions').delete().in('txn_id', reservedTxns.map(t => t.txn_id));
    if (delErr) throw delErr;
  }

  const { data: transaction, error: txnErr } = await supabase.from('transactions').insert([{
    product_id,
    godown_id,
    txn_date: txnDate,
    txn_type: 'OUT_GODOWN',
    qty,
    is_void: false,
    created_by,
    back_dated: new Date(dispatch_date) < new Date(new Date().toDateString()),
    dispatch_plan_id: plan_id,
    dispatch_number,
  }]).select().single();
  if (txnErr) throw txnErr;

  const totalDispatched = roundQty(dispatchedSoFar + qty);
  const isFullyDone = totalDispatched >= planQty;
  const { error: planErr } = await supabase
    .from('dispatch_plans')
    .update({
      dispatch_status: isFullyDone ? 'Dispatch Done' : 'Partially Dispatched',
      godown_id,
      updated_at: new Date().toISOString(),
    })
    .eq('plan_id', plan_id);
  if (planErr) throw planErr;

  return { transaction, plan_id, dispatched_qty: qty, total_dispatched: totalDispatched, is_fully_done: isFullyDone };
};

// One "dispatch_confirmation" WhatsApp per customer + dispatch date, listing
// every product dispatched to them that day grouped by product group.
// Returns one { plan_id, sent, reason? } per plan.
const notifyDispatchConfirmations = async (planIds, qtyByPlan = {}) => {
  const { data: rawPlans, error } = await supabase
    .from('dispatch_plans')
    .select(`
      plan_id, quantity, dispatch_date,
      sales_order_items!inner(
        unit_price, Selected_Unit,
        products:product_id(name, unit, mux, brand_name, category, group_id, product_groups:group_id(group_name)),
        sales_orders!inner(customer_id, customers:customer_id(name, phone_number))
      )
    `)
    .in('plan_id', planIds);
  if (error) {
    console.error('WhatsApp dispatch confirmation failed:', error.message);
    return planIds.map(plan_id => ({ plan_id, sent: false, reason: error.message }));
  }
  const plans = (rawPlans || []).map(p =>
    qtyByPlan[p.plan_id] != null ? { ...p, quantity: qtyByPlan[p.plan_id] } : p
  );

  const byCustomerDate = new Map();
  (plans || []).forEach(plan => {
    const order = plan.sales_order_items?.sales_orders;
    const key = `${order?.customer_id || ''}|${plan.dispatch_date || ''}`;
    if (!byCustomerDate.has(key)) byCustomerDate.set(key, []);
    byCustomerDate.get(key).push(plan);
  });

  const results = [];
  const found = new Set((plans || []).map(p => p.plan_id));
  planIds.filter(id => !found.has(id)).forEach(plan_id => results.push({ plan_id, sent: false, reason: 'Dispatch plan not found' }));

  for (const group of byCustomerDate.values()) {
    const customer = group[0].sales_order_items?.sales_orders?.customers;
    const markAll = (result) => group.forEach(p => results.push({ plan_id: p.plan_id, ...result }));
    if (!customer?.phone_number) { markAll({ sent: false, reason: 'no_phone' }); continue; }
    try {
      const { entries, totalLabel } = buildDispatchEntries(group);
      const dispatchDate = group[0].dispatch_date;
      await sendDispatchConfirmationWhatsapp({
        phone: customer.phone_number,
        date: formatLongDate(new Date()),
        customerName: customer.name,
        lotQty: totalLabel,
        dispatchDate: dispatchDate ? formatLongDate(new Date(dispatchDate)) : '-',
        productEntries: entries,
        totalQty: totalLabel,
      });
      markAll({ sent: true });
    } catch (err) {
      console.error('WhatsApp dispatch confirmation failed:', err.message);
      markAll({ sent: false, reason: err.message });
    }
  }
  return results;
};

// "30 September 2026"
const formatLongDate = (d) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

// Plan quantity is in the product's master unit; Bag/Kg products are shown in
// bags (Kg converted via the product's Pkg/Bag size), anything else in its own
// unit. One entry per product group — the first product with its full name,
// later ones without the repeated group prefix:
// Single product:   "test amit 12×12 (40 Kg) - Bags: 45"
// Several products: "Tuleshwar Developer 6×11 (68 Kg) - 78 Bags | 7×7 (32 Kg) - 45 Bags"
const buildDispatchEntries = (plans) => {
  const totals = new Map(); // unit label → qty
  const addTotal = (unit, qty) => totals.set(unit, (totals.get(unit) || 0) + qty);

  const byGroup = new Map();
  plans.forEach(plan => {
    const item = plan.sales_order_items;
    const gName = getGroupNameFromItem(item);
    const key = gName && gName !== '—' ? gName : (item?.products?.name || 'Product');
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(plan);
  });

  const entries = [...byGroup.entries()].map(([gName, groupPlans]) => {
    const safeGroup = toWhatsappSafeName(gName);
    let bags = 0;
    let kg = 0;
    let hasKg = false;
    const lines = groupPlans.map((plan, idx) => {
      const item = plan.sales_order_items || {};
      const product = item.products || {};
      const name = toWhatsappSafeName(product.name || 'Product');
      const label = idx > 0 ? stripGroupPrefix(name, safeGroup) : name;
      const pkgSize = getPackagingSize(product);
      const unit = (item.Selected_Unit || product.unit || 'bag').toLowerCase();
      const qty = Number(plan.quantity) || 0;
      const itemBags = Math.round(convertSalesQty(qty, unit, 'bag', pkgSize) * 100) / 100;
      bags = Math.round((bags + itemBags) * 100) / 100;
      const itemKg = Math.round(convertSalesQty(qty, unit, 'kg', pkgSize) * 100) / 100;
      const hasMux = pkgSize > 0 || unit === 'kg';
      if (hasMux && itemKg > 0) {
        kg = Math.round((kg + itemKg) * 100) / 100;
        hasKg = true;
      }
      const rate = Number(item.unit_price) || 0;
      if (unit === 'kg' && pkgSize === 0) {
        addTotal('kg', qty);
      } else {
        addTotal('bags', itemBags);
      }
      return { label, itemBags, rate, itemKg, hasMux };
    });

    if (lines.length === 1) {
      const { label, itemBags, rate, itemKg, hasMux } = lines[0];
      const ratePart = rate > 0 ? ` | ₹${formatWaNumber(rate)}` : '';
      const kgPart = hasMux && itemKg > 0 ? ` | KG: ${formatWaNumber(itemKg)}` : '';
      return `${label} - Bags: ${formatWaNumber(itemBags)}${ratePart}${kgPart}`;
    }

    const parts = lines.map(({ label, itemBags, rate }) => (
      `${label} - ${formatWaNumber(itemBags)} Bags${rate > 0 ? ` - ₹${formatWaNumber(rate)}` : ''}`
    ));
    const kgPart = hasKg && kg > 0 ? ` | KG: ${formatWaNumber(kg)}` : '';
    return `${parts.join(' | ')} | Total Bags: ${formatWaNumber(bags)}${kgPart}`;
  });

  const totalLabel = [...totals.entries()]
    .map(([unit, qty]) => `${formatWaNumber(qty)}${unit ? ` ${unit}` : ''}`)
    .join(' + ');
  return { entries, totalLabel };
};

export const isOrderLocked = async (order_id) => {
  const { data: items, error: itemsErr } = await supabase
    .from('sales_order_items')
    .select('item_id')
    .eq('order_id', order_id);
  if (itemsErr) throw itemsErr;
  if (!items || items.length === 0) return false;

  const itemIds = items.map(i => i.item_id);
  const { data: plans, error: plansErr } = await supabase
    .from('dispatch_plans')
    .select('plan_id')
    .in('order_item_id', itemIds)
    .eq('dispatch_status', 'Dispatch Done')
    .limit(1);
  if (plansErr) throw plansErr;

  return (plans || []).length > 0;
};

// Customer-wise dashboard feed for the LiveStockDashboard "Sales Dashboard"
// view — mirrors purchaseService.getVendorDashboardData's shape/logic
// (one row per order item, flattened) so the two dashboards read the same
// way, with dispatch_plans standing in for purchase_deliveries:
//   - plannedQty   = total qty across all non-cancelled dispatch plans
//                    (the "has this been picked up for dispatch" analog of
//                    liftQty — stock is deducted as soon as a plan is saved)
//   - dispatchedQty = qty across plans whose dispatch_status is the final
//                    'Dispatch Done' state (the "actually left the godown,
//                    for good" analog of deliveryQty's Arrived/Received)
//   - netQty       = ordered quantity minus whatever's been formally
//                    cancelled off that item (sales_order_items.cancelled_quantity
//                    has no purchase-side equivalent, so there's no netQty
//                    fallback needed there)
//   - pendingQty   = max(0, netQty - dispatchedQty)
export const getCustomerDashboardData = async (signal) => {
  const data = await fetchAllRows(() => supabase
    .from('sales_orders')
    .select(`
      order_id,
      order_number,
      order_date,
      customer_id,
      created_by,
      is_void,
      users:created_by(full_name),
      customers:customer_id(customer_id, name, rank_id, ranks:rank_id(rank_id, rank_name)),
      sales_order_items(
        item_id,
        quantity,
        cancelled_quantity,
        unit_price,
        products:product_id(
          product_id,
          name,
          unit,
          group_id,
          product_groups:group_id(group_id, group_name, rank_rates)
        ),
        dispatch_plans(
          plan_id,
          quantity,
          dispatch_status,
          dispatch_date,
          cancelled_reason
        )
      )
    `)
    .eq('is_void', false)
    .order('created_at', { ascending: false })
    .abortSignal(signal));

  const rows = [];
  for (const order of data || []) {
    const orderNo = order.order_number || '—';
    const orderDate = order.order_date ? String(order.order_date).split('T')[0] : '—';
    const customerId = order.customer_id || order.customers?.customer_id || null;
    const customerName = order.customers?.name || 'Unassigned Customer';
    const customerRank = order.customers?.ranks?.rank_name || null;
    const createdBy = order.users?.full_name || 'Admin';

    for (const item of order.sales_order_items || []) {
      const prod = item.products;
      const productId = prod?.product_id || item.product_id;
      const productName = prod?.name || 'Unassigned Product';
      const unit = prod?.unit || 'Kg';
      const groupId = prod?.group_id || prod?.product_groups?.group_id || null;
      const groupName = prod?.product_groups?.group_name || null;
      const rankRates = prod?.product_groups?.rank_rates || null;
      const totalQty = Number(item.quantity || 0);
      const cancelledQty = Number(item.cancelled_quantity || 0);
      const netQty = Math.max(0, totalQty - cancelledQty);

      const activePlans = (item.dispatch_plans || []).filter(p => p.dispatch_status !== 'Cancelled');
      const plannedQty = activePlans.reduce((sum, p) => sum + Number(p.quantity || 0), 0);
      const dispatchedQty = activePlans
        .filter(p => p.dispatch_status === 'Dispatch Done')
        .reduce((sum, p) => sum + Number(p.quantity || 0), 0);
      const pendingQty = Math.max(0, netQty - dispatchedQty);

      const donePlans = activePlans.filter(p => p.dispatch_status === 'Dispatch Done');
      const lastDeliveredDate = donePlans.map(p => p.dispatch_date).filter(Boolean).sort().reverse()[0] || '—';
      const unitPrice = item.unit_price || 0;

      const pendingPlans = activePlans.filter(p => p.dispatch_status !== 'Dispatch Done');
      const expectedDate =
        pendingPlans.map(p => p.dispatch_date).filter(Boolean).sort()[0] ||
        activePlans.map(p => p.dispatch_date).filter(Boolean).sort()[0] ||
        '—';

      const remark = (item.dispatch_plans || [])
        .map(p => p.cancelled_reason)
        .filter(Boolean)
        .join(', ') || '—';

      rows.push({
        id: item.item_id,
        productId,
        orderId: order.order_id,
        orderNo,
        orderDate,
        customerId,
        customerName,
        customerRank,
        productName,
        unit,
        groupId,
        groupName,
        rankRates,
        product: prod || null,
        totalQty,
        netQty,
        createdBy,
        pendingQty,
        plannedQty,
        dispatchedQty,
        expectedDate,
        lastDeliveredDate,
        unitPrice,
        remark,
      });
    }
  }

  return rows;
};

export const cancelOrderItems = async (order_id, items, reason, user_id) => {
  if (!items || items.length === 0) throw new Error('No items selected for cancellation.');
  if (!reason || !reason.trim()) throw new Error('A reason is required for cancellation.');

  const results = [];
  for (const { item_id, cancel_qty } of items) {
    if (!cancel_qty || Number(cancel_qty) <= 0) continue;
    let remainingToCancel = Number(cancel_qty);

    const { data: itemRow } = await supabase
      .from('sales_order_items')
      .select('quantity, cancelled_quantity')
      .eq('item_id', item_id)
      .single();
    if (!itemRow) throw new Error(`Item ${item_id} not found.`);

    const { data: itemPlans } = await supabase
      .from('dispatch_plans')
      .select('*')
      .eq('order_item_id', item_id)
      .neq('dispatch_status', 'Cancelled');
    const itemPlansArr = itemPlans || [];

    const undispatchedPlans = itemPlansArr.filter(p => p.dispatch_status === 'Pending' || p.dispatch_status === 'Planned');
    const dispatchedPlans = itemPlansArr.filter(p => p.dispatch_status === 'Dispatch Done' || p.dispatch_status === 'Partially Dispatched');

    for (const plan of undispatchedPlans) {
      if (remainingToCancel <= 0) break;
      const planQty = Number(plan.quantity);
      const toCancel = Math.min(remainingToCancel, planQty);
      remainingToCancel -= toCancel;

      // Void the planned transaction to restore stock
      const { data: txns } = await supabase
        .from('transactions')
        .select('*')
        .eq('dispatch_plan_id', plan.plan_id)
        .eq('is_void', false);

      for (const txn of txns || []) {
        try {
          await stockVoidTransaction(txn.txn_id, reason.trim(), user_id);
        } catch (err) {
          throw new Error(`Cannot cancel planned dispatch ${plan.dispatch_number || plan.plan_id}: ${err.message}`);
        }
      }

      await supabase
        .from('dispatch_plans')
        .update({
          dispatch_status: 'Cancelled',
          cancelled_at: new Date().toISOString(),
          cancelled_reason: reason.trim(),
          cancelled_by: user_id,
          updated_at: new Date().toISOString(),
        })
        .eq('plan_id', plan.plan_id);
    }

    for (const plan of dispatchedPlans) {
      if (remainingToCancel <= 0) break;
      const planQty = Number(plan.quantity);
      const toCancel = Math.min(remainingToCancel, planQty);
      remainingToCancel -= toCancel;

      const { data: txns } = await supabase
        .from('transactions')
        .select('*')
        .eq('dispatch_plan_id', plan.plan_id)
        .eq('is_void', false);

      for (const txn of txns || []) {
        try {
          await stockVoidTransaction(txn.txn_id, reason.trim(), user_id);
        } catch (err) {
          throw new Error(`Cannot cancel dispatched plan ${plan.dispatch_number || plan.plan_id}: ${err.message}`);
        }
      }

      await supabase
        .from('dispatch_plans')
        .update({
          dispatch_status: 'Cancelled',
          cancelled_at: new Date().toISOString(),
          cancelled_reason: reason.trim(),
          cancelled_by: user_id,
          updated_at: new Date().toISOString(),
        })
        .eq('plan_id', plan.plan_id);
    }

    const newCancelled = Number(itemRow.cancelled_quantity || 0) + Number(cancel_qty);
    await supabase
      .from('sales_order_items')
      .update({ cancelled_quantity: newCancelled })
      .eq('item_id', item_id);

    results.push({ item_id, cancelled: Number(cancel_qty) });
  }

  if (results.length > 0) {
    const { data: itemIds } = await supabase
      .from('sales_order_items')
      .select('item_id, quantity, cancelled_quantity')
      .eq('order_id', order_id);

    const allFullyCancelled = (itemIds || []).every(
      i => Number(i.cancelled_quantity || 0) >= Number(i.quantity)
    );

    if (allFullyCancelled) {
      await supabase
        .from('sales_orders')
        .update({ is_void: true })
        .eq('order_id', order_id);
    }
  }

  return results;
};

/**
 * Total ordered qty per product that has not yet been dispatched (i.e. stock
 * has not yet been deducted via an active OUT_GODOWN transaction).
 * Used while placing a new order so users can see how much of current stock
 * is already committed to pending / undispatched orders.
 */
export const getUndispatchedOrderQtyByProduct = async (excludeOrderId = null) => {
  const items = await fetchAllRows(() =>
    supabase
      .from('sales_order_items')
      .select(`
        order_id,
        product_id,
        quantity,
        cancelled_quantity,
        sales_orders!inner(is_void, process_type),
        dispatch_plans(
          dispatch_status,
          transactions(qty, is_void)
        )
      `)
  );

  const byProduct = {};
  for (const item of items || []) {
    if (excludeOrderId && String(item.order_id) === String(excludeOrderId)) continue;
    if (item.sales_orders?.is_void) continue;
    if (item.sales_orders?.process_type === 'skip_delivered') continue;

    const effectiveQty = Math.max(0, Number(item.quantity || 0) - Number(item.cancelled_quantity || 0));
    if (effectiveQty <= 0) continue;

    const dispatchedQty = (item.dispatch_plans || [])
      .filter((p) => p.dispatch_status !== 'Cancelled')
      .reduce(
        (sum, p) =>
          sum +
          (p.transactions || [])
            .filter((t) => !t.is_void)
            .reduce((tSum, t) => tSum + Number(t.qty || 0), 0),
        0
      );

    const undispatchedQty = roundQty(Math.max(0, effectiveQty - dispatchedQty));
    if (undispatchedQty > 0) {
      byProduct[item.product_id] = roundQty((byProduct[item.product_id] || 0) + undispatchedQty);
    }
  }
  return byProduct;
};
