import { supabase, fetchAllRows, fetchAllRowsInChunks } from '../supabase';
import { sendPurchaseDeliveredWhatsapp } from './whatsappService';
import { roundQty } from '../lib/qty';

const getTodayLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// While a lift is sitting "In Transport Godown," its stock should be tracked
// against the transporter's own linked godown (godown_id === transporter_id, set
// up when the transporter was created) — not the planned final destination godown.
// That destination only takes effect once the lift is marked Arrived.
const resolveGodownAllocations = (godown_allocations, status, transporter_id) => {
  if (status === 'In Transport Godown' && transporter_id) {
    const totalQty = godown_allocations.reduce((s, a) => s + Number(a.qty), 0);
    return [{ godown_id: transporter_id, qty: totalQty }];
  }
  return godown_allocations;
};

// Finds the non-void ledger transaction already recorded for this specific
// lift + godown + type (correlated by lifting_number, the one stable ID a
// lift carries across status changes), so re-saves update it instead of
// inserting a duplicate stock-in.
const findLiftTransaction = async (lifting_number, godown_id, txn_type) => {
  if (!lifting_number || !godown_id) return null;
  const { data, error } = await supabase
    .from('transactions')
    .select('txn_id, qty, txn_date')
    .eq('lifting_number', lifting_number)
    .eq('godown_id', godown_id)
    .eq('txn_type', txn_type)
    .eq('is_void', false)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
};

// Records (or, if already recorded, updates the quantity of) a real PURCHASE_IN
// stock-in for a lift at the given godown. Used both for a real destination
// godown (Arrived) and for a transporter's own godown (AT TPT GDN).
// `syncDate` also moves an already-recorded entry to `txn_date` (Aawak passes
// it so a changed Receiving Date carries through to the stock entry).
const ensureLiftPurchaseIn = async ({ product_id, godown_id, qty, txn_date, lifting_number, lr_number, vehicle_number, created_by, back_dated, syncDate = false }) => {
  // transactions.qty has a chk_qty_integer constraint — round right at this
  // boundary so purchase_deliveries.received_quantity / purchase_delivery_godowns.qty
  // upstream can stay at full decimal precision.
  const roundedQty = Number(qty) || 0;
  const existing = await findLiftTransaction(lifting_number, godown_id, 'PURCHASE_IN');
  if (existing) {
    const patch = {};
    if (Number(existing.qty) !== roundedQty) patch.qty = roundedQty;
    if (syncDate && txn_date && String(existing.txn_date || '').slice(0, 10) !== String(txn_date).slice(0, 10)) {
      patch.txn_date = txn_date;
      patch.back_dated = back_dated;
    }
    if (Object.keys(patch).length > 0) {
      const { error } = await supabase.from('transactions').update(patch).eq('txn_id', existing.txn_id);
      if (error) throw error;
    }
    return;
  }
  const { error } = await supabase.from('transactions').insert([{
    product_id, godown_id, txn_date, txn_type: 'PURCHASE_IN', qty: roundedQty,
    is_void: false, created_by, back_dated,
    lr_number: lr_number || null, vehicle_number: vehicle_number || null, lifting_number,
  }]);
  if (error) throw error;
};

// Voids a previously-recorded PURCHASE_IN for a lift at a given godown — used
// when a lift moves off that godown (reverted status, or moved on to Arrived).
const voidLiftTransaction = async (lifting_number, godown_id, txn_type, reason) => {
  const existing = await findLiftTransaction(lifting_number, godown_id, txn_type);
  if (!existing) return;
  const { error } = await supabase
    .from('transactions')
    .update({ is_void: true, void_reason: reason })
    .eq('txn_id', existing.txn_id);
  if (error) throw error;
};

export const generateNextIndentNumber = async () => {
  const { data, error } = await supabase
    .from('purchase_indents')
    .select('indent_number')
    .in('is_deleted', [true, false])
    .order('created_at', { ascending: false })
    .limit(100);

  if (error) throw error;

  let maxNum = 0;
  if (data && data.length > 0) {
    for (const r of data) {
      const match = r.indent_number?.match(/VPR\/IN-(\d+)/);
      if (match) {
        const n = parseInt(match[1], 10);
        if (n > maxNum) maxNum = n;
      }
    }
  }

  let next = maxNum + 1;
  while (true) {
    const candidate = `VPR/IN-${String(next).padStart(3, '0')}`;
    const { data: exists } = await supabase
      .from('purchase_indents')
      .select('indent_number')
      .in('is_deleted', [true, false])
      .eq('indent_number', candidate)
      .limit(1);

    if (!exists || exists.length === 0) {
      return candidate;
    }
    next++;
  }
};

// True only for the specific "indent_number already taken" conflict — other
// unique/constraint violations (e.g. a real data problem) should still
// surface as errors rather than being silently retried.
const isIndentNumberConflict = (error) =>
  error?.code === '23505' && String(error?.message || '').includes('purchase_indents_indent_number_key');

// purchase_indents can easily exceed the 1000-row cap once a few hundred
// indents pile up — page past it rather than fetch a single unbounded request.
export const getAllIndents = async () => {
  const indents = await fetchAllRows(() => supabase
    .from('purchase_indents')
    .select(`
      *,
      product_groups:group_id(group_name),
      purchase_indent_items(
        *,
        product_groups:group_id(group_name),
        products:product_id(name, unit, group_id, brand_name, category, product_groups:group_id(group_name))
      )
    `)
    .order('created_at', { ascending: false }));

  const allItems = (indents || []).flatMap(o => o.purchase_indent_items || []);
  const itemIds = allItems.map(i => i.item_id).filter(Boolean);

  let deliverySums = [];
  if (itemIds.length > 0) {
    deliverySums = await fetchAllRowsInChunks(itemIds, (chunk) => supabase
      .from('purchase_deliveries')
      .select('item_id, received_quantity')
      .eq('status', 'Arrived')
      .in('item_id', chunk));
  }

  const sumMap = {};
  deliverySums.forEach(d => {
    sumMap[d.item_id] = (sumMap[d.item_id] || 0) + Number(d.received_quantity);
  });

  return (indents || []).map(indent => ({
    ...indent,
    purchase_indent_items: (indent.purchase_indent_items || []).map(item => {
      const received_qty = sumMap[item.item_id] || 0;
      return {
        ...item,
        received_qty,
        remaining_qty: Math.max(0, Number(item.quantity) - received_qty),
      };
    }),
  }));
};

export const createIndent = async ({ indent_date, indent_number, godown_id, vendor_id, remarks, items, created_by, process_type, group_id }) => {
  // Direct indents already carry their vendor, rate and godown, so they're
  // Planned right away (skipping the Indent page's own planning step) — but
  // like every indent they still wait in Vendor Approval for sign-off before
  // reaching Delivery / Aawak.
  const isDirect = (process_type || 'process') === 'direct';

  // total_amount only ever counts items that are actually Planned — Direct
  // items are Planned immediately (see below), so their rate*qty counts right
  // away; Process items start Pending and contribute 0 until each is planned
  // individually (updateVendorSelection recomputes this the same way from
  // there on).
  const total = isDirect
    ? items.reduce((sum, item) => sum + (Number(item.rate) || 0) * (Number(item.quantity) || 0), 0)
    : 0;

  // Auto-resolve missing group_id for items from the products table
  const missingGroupProductIds = (items || [])
    .filter(i => !i.group_id && i.product_id)
    .map(i => i.product_id);

  let productGroupMap = {};
  if (missingGroupProductIds.length > 0) {
    const { data: prods } = await supabase
      .from('products')
      .select('product_id, group_id')
      .in('product_id', missingGroupProductIds)
      .in('is_deleted', [true, false]);
    (prods || []).forEach(p => {
      if (p.product_id && p.group_id) {
        productGroupMap[p.product_id] = p.group_id;
      }
    });
  }

  const resolvedItems = (items || []).map(item => ({
    ...item,
    group_id: item.group_id || productGroupMap[item.product_id] || null,
  }));

  const headerGroupId = group_id !== undefined ? (group_id || null) : (resolvedItems.find(i => i.group_id)?.group_id || null);

  // vendor_id and godown_id are both optional at the header level — a
  // Process-type indent (e.g. the "Reorder" quick action on Ultimate IMS) can
  // be raised with just product + qty + date; which vendor and which
  // destination godown get decided per item, later, on Vendor Approval.
  //
  // indent_number is usually just an auto-suggested "next" number (see
  // generateNextIndentNumber) that the form pre-fills — nothing re-checks
  // it's still free by the time the user actually submits, so a concurrent
  // create (another tab, another user, a Bulk Upload batch) can land on the
  // exact same number first. On that specific conflict, re-fetch the true
  // next number and retry instead of failing the whole indent outright.
  let attemptNumber = indent_number;
  let indent;
  for (let attempt = 0; ; attempt++) {
    const { data, error: indentErr } = await supabase
      .from('purchase_indents')
      .insert([{
        indent_date,
        indent_number: attemptNumber,
        total_amount: total,
        created_by,
        process_type: process_type || 'process',
        group_id: headerGroupId,
      }])
      .select()
      .single();
    if (!indentErr) { indent = data; break; }
    if (!isIndentNumberConflict(indentErr) || attempt >= 4) throw indentErr;
    attemptNumber = await generateNextIndentNumber();
  }

  if (resolvedItems.length > 0) {
    const targetGodownId = isDirect ? (godown_id || null) : null;
    const targetVendorId = vendor_id || null;
    const targetRemarks = remarks || null;

    const itemRows = resolvedItems.map(item => ({
      indent_id: indent.indent_id,
      product_id: item.product_id,
      group_id: item.group_id || headerGroupId || null,
      quantity: Number(item.quantity),
      // indent_qty is the originally-requested amount, kept as-is even after
      // quantity itself gets overwritten with the Approved Qty later.
      indent_qty: Number(item.quantity),
      rate: Number(item.rate),
      approved_godown_id: targetGodownId,
      vendor_id: targetVendorId,
      vendor_remarks: targetRemarks,
      // Expected Delivery Date (Create Indent) — read by Vendor Approval.
      planning_date: item.planning_date || null,
      expected_dispatch_date: item.expected_dispatch_date || item.planning_date || null,
      // reorder_unit/reorder_unit_qty are just a record of what was actually
      // picked/typed on Ultimate IMS's Reorder — quantity above is always the
      // converted, product-master-unit figure that drives the pipeline/stock.
      // Only Reorder passes these; other indent flows leave them null.
      reorder_unit: item.reorder_unit || null,
      reorder_unit_qty: item.reorder_unit_qty != null ? Number(item.reorder_unit_qty) : null,
      // direct_indent_unit/direct_indent_qty are the same kind of record, for
      // Create Indent's own Unit + Qty inputs — quantity/indent_qty above
      // already hold the converted master-unit figure.
      direct_indent_unit: item.direct_indent_unit || null,
      direct_indent_qty: item.direct_indent_qty != null ? Number(item.direct_indent_qty) : null,
      ...(isDirect ? { planning_status: 'Planned' } : {}),
    }));
    const { error: itemErr } = await supabase
      .from('purchase_indent_items')
      .insert(itemRows);
    if (itemErr) throw itemErr;
  }

  return indent;
};



export const updateIndent = async (indent_id, { indent_date, indent_number, godown_id, vendor_id, remarks, items, process_type, user_id, group_id }) => {
  // Direct indents skip the Dispatch Day / Vendor Approval workflow entirely —
  // resolve the indent's effective process_type (it may not have been passed
  // in this call) so items land in the right place either way.
  let effectiveProcessType = process_type;
  if (effectiveProcessType === undefined) {
    const { data: existingIndent } = await supabase
      .from('purchase_indents')
      .select('process_type')
      .eq('indent_id', indent_id)
      .single();
    effectiveProcessType = existingIndent?.process_type || 'process';
  }
  const isDirect = effectiveProcessType === 'direct';

  // Auto-resolve missing group_id for items from the products table
  const missingUpdGroupProductIds = (items || [])
    .filter(i => !i.group_id && i.product_id)
    .map(i => i.product_id);

  let updProductGroupMap = {};
  if (missingUpdGroupProductIds.length > 0) {
    const { data: prods } = await supabase
      .from('products')
      .select('product_id, group_id')
      .in('product_id', missingUpdGroupProductIds)
      .in('is_deleted', [true, false]);
    (prods || []).forEach(p => {
      if (p.product_id && p.group_id) {
        updProductGroupMap[p.product_id] = p.group_id;
      }
    });
  }

  const resolvedItems = (items || []).map(item => ({
    ...item,
    group_id: item.group_id || updProductGroupMap[item.product_id] || null,
  }));

  const headerGroupId = group_id !== undefined ? (group_id || null) : (resolvedItems.find(i => i.group_id)?.group_id || null);

  // Godown and vendor are optional — '' (cleared in the UI) has to become
  // null rather than being sent as-is, since '' isn't a valid uuid.
  const updateFields = { indent_date, indent_number };
  if (process_type !== undefined) updateFields.process_type = process_type;
  if (headerGroupId !== undefined) updateFields.group_id = headerGroupId;
  // total_amount only ever counts Planned items. Direct items are Planned
  // immediately, so recompute it here for them; Process items still get it
  // exclusively from updateVendorSelection's planned-only recompute as each
  // is planned — overwriting it here from every item's (often still
  // untouched) rate would wipe out that correct, incrementally-built total.
  if (isDirect) {
    updateFields.total_amount = resolvedItems.reduce((sum, item) => sum + (Number(item.rate) || 0) * (Number(item.quantity) || 0), 0);
  }

  const { error: indentErr } = await supabase
    .from('purchase_indents')
    .update(updateFields)
    .eq('indent_id', indent_id);
  if (indentErr) throw indentErr;

  const { data: existingIds, error: fetchErr } = await supabase
    .from('purchase_indent_items')
    .select('item_id')
    .eq('indent_id', indent_id);
  if (fetchErr) throw fetchErr;

  const incomingIds = new Set(resolvedItems.filter(i => i.item_id).map(i => i.item_id));

  for (const item of resolvedItems) {
    const itemGroupId = item.group_id || headerGroupId || null;
    const baseItemPayload = {
      product_id: item.product_id,
      group_id: itemGroupId,
      quantity: Number(item.quantity),
      indent_qty: Number(item.quantity),
      rate: Number(item.rate),
      direct_indent_unit: item.direct_indent_unit || null,
      direct_indent_qty: item.direct_indent_qty != null ? Number(item.direct_indent_qty) : null,
    };
    if (item.planning_date !== undefined) {
      baseItemPayload.planning_date = item.planning_date || null;
      baseItemPayload.expected_dispatch_date = item.expected_dispatch_date || item.planning_date || null;
    }

    if (isDirect) {
      baseItemPayload.approved_godown_id = godown_id || null;
      baseItemPayload.vendor_id = vendor_id || null;
      baseItemPayload.approved_vendor_id = vendor_id || null;
      baseItemPayload.vendor_remarks = remarks || null;
      baseItemPayload.planning_status = 'Planned';
    }

    if (item.item_id && incomingIds.has(item.item_id)) {
      const { error: updErr } = await supabase
        .from('purchase_indent_items')
        .update(baseItemPayload)
        .eq('item_id', item.item_id);
      if (updErr) throw updErr;
    } else {
      const { error: insErr } = await supabase
        .from('purchase_indent_items')
        .insert({
          indent_id,
          ...baseItemPayload,
        });
      if (insErr) throw insErr;
    }
  }

  for (const existing of existingIds || []) {
    if (incomingIds.has(existing.item_id)) continue;
    const { error: delErr } = await supabase
      .from('purchase_indent_items')
      .delete()
      .eq('item_id', existing.item_id);
    if (delErr) throw delErr;
  }

  // Make sure every remaining item under this indent — including ones
  // untouched by this edit — carries Direct's vendor/godown and is Planned,
  // so it waits in Vendor Approval. Approval itself is never set here — an
  // item already approved there stays approved.
  if (isDirect) {
    const directFields = {
      approved_godown_id: godown_id || null,
      vendor_id: vendor_id || null,
      vendor_remarks: remarks || null,
      planning_status: 'Planned',
    };
    const { error: directErr } = await supabase
      .from('purchase_indent_items')
      .update(directFields)
      .eq('indent_id', indent_id);
    if (directErr) throw directErr;
  }
};

export const voidIndent = async (indent_id) => {
  const { error } = await supabase
    .from('purchase_indents')
    .update({ is_void: true })
    .eq('indent_id', indent_id);
  if (error) throw error;
};

export const deleteIndent = async (indent_id) => {
  // 1. Get all item_ids for this indent
  const { data: items, error: fetchErr } = await supabase
    .from('purchase_indent_items')
    .select('item_id')
    .eq('indent_id', indent_id);
  if (fetchErr) throw fetchErr;

  const itemIds = (items || []).map(i => i.item_id);

  if (itemIds.length > 0) {
    // 2. Get all delivery_ids for these items
    const { data: deliveries, error: delFetchErr } = await supabase
      .from('purchase_deliveries')
      .select('delivery_id, lifting_number')
      .in('item_id', itemIds);
    if (delFetchErr) throw delFetchErr;

    const deliveryIds = (deliveries || []).map(d => d.delivery_id);
    const liftingNumbers = (deliveries || []).map(d => d.lifting_number).filter(Boolean);

    if (liftingNumbers.length > 0) {
      await supabase
        .from('transactions')
        .update({ is_void: true, void_reason: 'Indent deleted' })
        .in('lifting_number', liftingNumbers);
    }

    if (deliveryIds.length > 0) {
      // 3. Delete godown allocations for those deliveries
      const { error: gdErr } = await supabase
        .from('purchase_delivery_godowns')
        .delete()
        .in('delivery_id', deliveryIds);
      if (gdErr) throw gdErr;

      // 4. Delete the deliveries themselves
      const { error: delErr } = await supabase
        .from('purchase_deliveries')
        .delete()
        .in('delivery_id', deliveryIds);
      if (delErr) throw delErr;
    }
  }

  // 5. Delete indent items
  const { error: itemErr } = await supabase
    .from('purchase_indent_items')
    .delete()
    .eq('indent_id', indent_id);
  if (itemErr) throw itemErr;

  // 6. Delete the indent itself
  const { error } = await supabase
    .from('purchase_indents')
    .delete()
    .eq('indent_id', indent_id);
  if (error) throw error;
};

// Deletes a single product line off an indent — for a multi-product indent,
// removing one row shouldn't take the other products' rows down with it the
// way deleteIndent does. Same permanent-delete cascade as deleteIndent, just
// scoped to this one item's own deliveries/allocations instead of every item
// under the indent. If this was the indent's last remaining item, the indent
// header is now an empty shell with nothing left under it — remove that too
// so it doesn't linger in the list.
// Delivery tab → Pending delete. An item with no lifts yet is deleted
// outright (deleteIndentItem). A partly dispatched item only loses its
// undispatched remainder: its working qty is cut down to what's already on
// lifts, so it drops out of Pending while every existing lift (and its stock)
// stays as it is. indent_qty keeps the originally requested figure.
// Every such delete is first saved to purchase_delivery_deletions — a full
// copy of the item, its indent, product and vendor — and the delete only goes
// ahead once that save succeeds, so deleted data is never lost. Delivery
// History lists these rows as Deleted.
export const deletePendingDeliveryRemainder = async (item_id, user = null) => {
  const { data: lifts, error: liftErr } = await supabase
    .from('purchase_deliveries')
    .select('received_quantity')
    .eq('item_id', item_id);
  if (liftErr) throw liftErr;

  const snapshot = await buildDeliveryDeletionSnapshot(item_id, user);

  if (!lifts || lifts.length === 0) {
    const logId = await logDeliveryDeletion(snapshot, { deleted_qty: snapshot.item_qty, delete_type: 'item' });
    try {
      await deleteIndentItem(item_id);
    } catch (err) {
      await removeDeliveryDeletionLog(logId);
      throw err;
    }
    return { deleted: 'item' };
  }

  const liftedQty = roundQty(lifts.reduce((s, d) => s + (Number(d.received_quantity) || 0), 0));
  const deletedQty = roundQty(Math.max(0, snapshot.item_qty - liftedQty));
  const logId = await logDeliveryDeletion(snapshot, {
    deleted_qty: deletedQty,
    delete_type: 'remainder',
  });
  const { error } = await supabase
    .from('purchase_indent_items')
    .update({ quantity: liftedQty })
    .eq('item_id', item_id)
    .setHeader('x-audit-skip', 'true');
  if (error) {
    await removeDeliveryDeletionLog(logId);
    throw error;
  }

  // Explicitly record the Delivery Remainder Deletion in system_audit_logs as DELETE action in Purchase Delivery stage
  try {
    const indentNo = snapshot.indent_number || 'Indent';
    const prodName = snapshot.product_name || 'Item';
    const unitStr = snapshot.product_unit ? ` ${snapshot.product_unit}` : '';
    await supabase.from('system_audit_logs').insert({
      user_id: user?.user_id || null,
      user_name: user?.name || user?.username || 'System',
      module: 'Purchase',
      stage: 'Purchase Delivery',
      table_name: 'purchase_deliveries',
      record_id: item_id,
      record_ref: `${indentNo} (Item: ${prodName})`,
      action: 'DELETE',
      summary: `Deleted pending delivery remainder (${deletedQty}${unitStr}) for ${indentNo}`,
      diff: null,
      full_data: {
        indent_number: indentNo,
        product_name: prodName,
        deleted_qty: deletedQty,
        lifted_qty: liftedQty,
        original_qty: snapshot.item_qty,
      },
    });
  } catch (auditErr) {
    console.warn('Failed to log delivery remainder deletion audit:', auditErr);
  }

  return { deleted: 'remainder', lifted_qty: liftedQty, lift_count: lifts.length };
};

const buildDeliveryDeletionSnapshot = async (item_id, user) => {
  const { data: item, error } = await supabase
    .from('purchase_indent_items')
    .select('*, products:product_id(*), purchase_indents(*)')
    .eq('item_id', item_id)
    .single();
  if (error) throw error;

  let vendor = null;
  const vendorId = item.approved_vendor_id || item.vendor_id;
  if (vendorId) {
    const { data, error: vendorErr } = await supabase.from('vendors').select('*').eq('vendor_id', vendorId).maybeSingle();
    if (vendorErr) throw vendorErr;
    vendor = data || null;
  }
  const { products: productData, purchase_indents: indentData, ...itemData } = item;

  return {
    item_qty: Number(item.quantity) || 0,
    row: {
      item_id: item.item_id,
      indent_id: item.indent_id,
      indent_number: indentData?.indent_number || null,
      indent_date: indentData?.indent_date || null,
      process_type: indentData?.process_type || null,
      product_id: item.product_id,
      product_name: productData?.name || null,
      product_unit: productData?.unit || null,
      group_id: productData?.group_id || null,
      vendor_name: vendor?.name || null,
      rate: Number(item.approved_rate ?? item.rate) || 0,
      deleted_by: user?.user_id || null,
      deleted_by_name: user?.full_name || user?.Name || null,
      item_data: itemData,
      indent_data: indentData || null,
      product_data: productData || null,
      vendor_data: vendor,
    },
  };
};

const logDeliveryDeletion = async (snapshot, { deleted_qty, delete_type }) => {
  const { data, error } = await supabase
    .from('purchase_delivery_deletions')
    .insert({ ...snapshot.row, deleted_qty: Number(deleted_qty) || 0, delete_type })
    .select('deletion_id')
    .single();
  if (error) throw new Error(`Could not save a copy of the deleted item, so nothing was deleted: ${error.message}`);
  return data.deletion_id;
};

// Undoes the saved copy when the delete itself then fails, so History never
// shows a Deleted row for an item that's still there.
const removeDeliveryDeletionLog = async (deletion_id) => {
  const { error } = await supabase.from('purchase_delivery_deletions').delete().eq('deletion_id', deletion_id);
  if (error) console.error('Failed to remove deletion log after a failed delete:', error);
};

export const getDeliveryDeletions = async () => {
  const { data, error } = await supabase
    .from('purchase_delivery_deletions')
    .select('*')
    .order('deleted_at', { ascending: false });
  if (error) {
    console.error('Failed to load delivery deletions:', error);
    return [];
  }
  return data || [];
};

export const deleteIndentItem = async (item_id) => {
  const { data: itemRow, error: itemFetchErr } = await supabase
    .from('purchase_indent_items')
    .select('indent_id')
    .eq('item_id', item_id)
    .single();
  if (itemFetchErr) throw itemFetchErr;
  const indent_id = itemRow?.indent_id;

  // 1. Get all delivery_ids for this item
  const { data: deliveries, error: delFetchErr } = await supabase
    .from('purchase_deliveries')
    .select('delivery_id, lifting_number')
    .eq('item_id', item_id);
  if (delFetchErr) throw delFetchErr;

  const deliveryIds = (deliveries || []).map(d => d.delivery_id);
  const liftingNumbers = (deliveries || []).map(d => d.lifting_number).filter(Boolean);

  if (liftingNumbers.length > 0) {
    await supabase
      .from('transactions')
      .update({ is_void: true, void_reason: 'Indent item deleted' })
      .in('lifting_number', liftingNumbers);
  }

  if (deliveryIds.length > 0) {
    // 2. Delete godown allocations for those deliveries
    const { error: gdErr } = await supabase
      .from('purchase_delivery_godowns')
      .delete()
      .in('delivery_id', deliveryIds);
    if (gdErr) throw gdErr;

    // 3. Delete the deliveries themselves
    const { error: delErr } = await supabase
      .from('purchase_deliveries')
      .delete()
      .in('delivery_id', deliveryIds);
    if (delErr) throw delErr;
  }

  // 4. Delete the item itself
  const { error: itemErr } = await supabase
    .from('purchase_indent_items')
    .delete()
    .eq('item_id', item_id);
  if (itemErr) throw itemErr;

  // 5. Clean up the indent header if that was its last item.
  if (indent_id) {
    const { count, error: countErr } = await supabase
      .from('purchase_indent_items')
      .select('item_id', { count: 'exact', head: true })
      .eq('indent_id', indent_id);
    if (countErr) throw countErr;
    if ((count || 0) === 0) {
      const { error: indentErr } = await supabase
        .from('purchase_indents')
        .delete()
        .eq('indent_id', indent_id)
        .setHeader('x-audit-skip', 'true');
      if (indentErr) throw indentErr;
    }
  }
};

// Permanently deletes a single delivery lift record along with its godown allocations
// and voids any stock ledger transactions associated with its lifting_number.
export const deleteDelivery = async (delivery_id) => {
  const { data: del, error: fetchErr } = await supabase
    .from('purchase_deliveries')
    .select('delivery_id, lifting_number')
    .eq('delivery_id', delivery_id)
    .single();
  if (fetchErr) throw fetchErr;

  if (del?.lifting_number) {
    await supabase
      .from('transactions')
      .update({ is_void: true, void_reason: 'Delivery deleted' })
      .eq('lifting_number', del.lifting_number);
  }

  const { error: gdErr } = await supabase
    .from('purchase_delivery_godowns')
    .delete()
    .eq('delivery_id', delivery_id);
  if (gdErr) throw gdErr;

  const { error: delErr } = await supabase
    .from('purchase_deliveries')
    .delete()
    .eq('delivery_id', delivery_id);
  if (delErr) throw delErr;
};

// purchase_indent_items can easily exceed the 1000-row cap — page past it
// rather than fetch a single unbounded request.
export const getAllIndentItemsForVendorSelection = async () => {
  return fetchAllRows(() => supabase
    .from('purchase_indent_items')
    .select(`
      *,
      product_groups:group_id(group_name),
      products:product_id(name, unit, group_id, brand_name, category, product_groups:group_id(group_name)),
      purchase_indents!inner(
        indent_id, indent_date, indent_number, process_type, group_id, product_groups:group_id(group_name)
      )
    `)
    .in('purchase_indents.process_type', ['process', 'direct'])
    .order('created_at', { ascending: false }));
};

// Same shape as getAllIndentItemsForVendorSelection but WITHOUT the
// process_type filter — the Indent page's own Pending/History view needs to
// show Direct-type items too (they're auto-approved/Planned right at
// creation, so they just land straight in History; Process-type items still
// flow Pending -> History the same way they already do via Vendor Approval).
export const getAllIndentItems = async () => {
  return fetchAllRows(() => supabase
    .from('purchase_indent_items')
    .select(`
      *,
      product_groups:group_id(group_name),
      products:product_id(name, unit, group_id, brand_name, category, product_groups:group_id(group_name)),
      purchase_indents!inner(
        indent_id, indent_date, indent_number, process_type, group_id, product_groups:group_id(group_name)
      )
    `)
    .order('created_at', { ascending: false }));
};

export const updateVendorSelection = async (item_id, { vendor_id, approved_godown_id, rate, quantity, planning_date, vendor_remarks, planning_status, approval_status, approved_by, approved_remarks, approve_unit, approve_unit_qty, approve_qty, expected_dispatch_date }) => {
  const updateFields = {};
  if (vendor_id !== undefined) updateFields.vendor_id = vendor_id;
  if (approved_godown_id !== undefined) updateFields.approved_godown_id = approved_godown_id;
  if (rate !== undefined) updateFields.rate = Number(rate);
  if (quantity !== undefined) updateFields.quantity = Number(quantity);
  if (planning_date !== undefined) updateFields.planning_date = planning_date;
  if (expected_dispatch_date !== undefined) {
    updateFields.expected_dispatch_date = expected_dispatch_date;
  } else if (planning_date !== undefined && approval_status === 'Approved') {
    updateFields.expected_dispatch_date = planning_date;
  }
  if (vendor_remarks !== undefined) updateFields.vendor_remarks = vendor_remarks;
  if (planning_status !== undefined) updateFields.planning_status = planning_status;
  if (approval_status !== undefined) updateFields.approval_status = approval_status;
  if (approved_by !== undefined) updateFields.approved_by = approved_by;
  if (approved_remarks !== undefined) updateFields.approved_remarks = approved_remarks;
  // approve_unit/approve_unit_qty are just a record of what was actually
  // picked/typed on Indent Pending's Approve Unit + Qty — approve_qty (and
  // quantity, kept in sync with it) is always the converted, product-
  // master-unit figure that drives the rest of the pipeline.
  if (approve_unit !== undefined) updateFields.approve_unit = approve_unit;
  if (approve_unit_qty !== undefined) updateFields.approve_unit_qty = approve_unit_qty;
  if (approve_qty !== undefined) updateFields.approve_qty = approve_qty;

  // Approving or rejecting is a sign-off either way — mirror the vendor/rate
  // in effect at decision time into the approved_* columns, same pattern
  // approved_godown_id already follows above.
  if (approval_status === 'Approved' || approval_status === 'Rejected') {
    if (vendor_id !== undefined) updateFields.approved_vendor_id = vendor_id;
    if (rate !== undefined) updateFields.approved_rate = Number(rate);
  }

  const { data: updatedItem, error } = await supabase
    .from('purchase_indent_items')
    .update(updateFields)
    .eq('item_id', item_id)
    .select('indent_id')
    .single();
  if (error) throw error;

  // Keep the parent indent's total_amount in sync: only items that have
  // actually been planned (rate/qty confirmed, planning_status = 'Planned')
  // count toward it — so on a 5-item indent, once 3 items are planned the
  // total is just those 3; when a 4th is planned later, it becomes those
  // 3 + the 4th, and so on. Still-pending items (rate untouched) don't
  // contribute yet.
  const indentId = updatedItem?.indent_id;
  if (indentId) {
    const { data: siblingItems, error: siblingErr } = await supabase
      .from('purchase_indent_items')
      .select('rate, quantity')
      .eq('indent_id', indentId)
      .eq('planning_status', 'Planned');
    if (siblingErr) throw siblingErr;
    const total_amount = (siblingItems || []).reduce(
      (sum, it) => sum + (Number(it.rate) || 0) * (Number(it.quantity) || 0), 0,
    );

    const { error: headerErr } = await supabase
      .from('purchase_indents')
      .update({ total_amount })
      .eq('indent_id', indentId);
    if (headerErr) throw headerErr;
  }
};

export const getIndentsForApproval = async () => {
  const indents = await fetchAllRows(() => supabase
    .from('purchase_indents')
    .select(`
      *,
      product_groups:group_id(group_name),
      purchase_indent_items(
        *,
        product_groups:group_id(group_name),
        products:product_id(name, unit, group_id, brand_name, category, product_groups:group_id(group_name)),
        item_vendor:vendor_id(name)
      )
    `)
    .eq('purchase_indent_items.planning_status', 'Planned')
    .eq('process_type', 'process')
    .order('created_at', { ascending: false }));

  const filtered = (indents || [])
    .map(indent => ({
      ...indent,
      purchase_indent_items: (indent.purchase_indent_items || [])
        .filter(item => item.planning_status === 'Planned'),
    }))
    .filter(indent => indent.purchase_indent_items.length > 0);

  return filtered;
};

export const approveIndentItem = async (item_id, { vendor_id, rate, quantity, godown_id, vendor_remarks, approved_by }) => {
  const updateFields = { approval_status: 'Approved' };
  // vendor_id/rate/vendor_remarks here are the approver's final call, which
  // may differ from what Vendor Approval planned — keep that original intact
  // and record the sign-off separately, same as approved_godown_id already does.
  if (vendor_id !== undefined) updateFields.approved_vendor_id = vendor_id;
  if (rate !== undefined) updateFields.approved_rate = Number(rate);
  if (quantity !== undefined) updateFields.quantity = Number(quantity);
  if (godown_id !== undefined) updateFields.approved_godown_id = godown_id;
  if (vendor_remarks !== undefined) updateFields.approved_remarks = vendor_remarks;
  if (approved_by !== undefined) updateFields.approved_by = approved_by;

  const { error } = await supabase
    .from('purchase_indent_items')
    .update(updateFields)
    .eq('item_id', item_id);
  if (error) throw error;
};

export const getApprovedItemsForDelivery = async () => {
  const items = await fetchAllRows(() => supabase
    .from('purchase_indent_items')
    .select(`
      *,
      product_groups:group_id(group_name),
      products:product_id(name, unit, group_id, brand_name, category, product_groups:group_id(group_name)),
      item_vendor:vendor_id(name),
      purchase_indents!inner(
        indent_id, indent_date, indent_number, is_void, process_type, group_id, product_groups:group_id(group_name)
      )
    `)
    .eq('approval_status', 'Approved')
    .in('purchase_indents.process_type', ['process', 'direct'])
    .order('created_at', { ascending: false }));

  const itemIds = (items || []).map(i => i.item_id);
  const vendorIds = [...new Set((items || []).map(i => i.approved_vendor_id).filter(Boolean))];

  let deliverySums = [];
  let allocatedSums = [];
  let vendorsData = [];

  // One chunked fetch of every delivery for these items; the Arrived-only
  // sums are derived from it rather than re-querying.
  const [allDeliveries, vendorsRes] = await Promise.all([
    itemIds.length > 0
      ? fetchAllRowsInChunks(itemIds, (chunk) =>
          supabase.from('purchase_deliveries').select('item_id, received_quantity, status, delivery_date, created_at').in('item_id', chunk))
      : [],
    vendorIds.length > 0
      ? supabase.from('vendors').select('vendor_id, name').in('vendor_id', vendorIds)
      : { data: [] },
  ]);
  if (vendorsRes.error) throw vendorsRes.error;
  allocatedSums = allDeliveries;
  deliverySums = allDeliveries.filter(d => d.status === 'Arrived');
  vendorsData = vendorsRes.data || [];

  const vendorMap = {};
  vendorsData.forEach(v => { vendorMap[v.vendor_id] = v.name; });

  const sumMap = {};
  deliverySums.forEach(d => {
    sumMap[d.item_id] = (sumMap[d.item_id] || 0) + Number(d.received_quantity);
  });

  const allocatedMap = {};
  const statusMap = {};
  // Actual Date of the most recently created lift — a partly dispatched
  // item's remaining qty is prefilled with it in the Delivery tab.
  const lastLiftMap = {};
  allocatedSums.forEach(d => {
    allocatedMap[d.item_id] = (allocatedMap[d.item_id] || 0) + Number(d.received_quantity);
    if (!statusMap[d.item_id]) statusMap[d.item_id] = [];
    statusMap[d.item_id].push(d.status);
    const last = lastLiftMap[d.item_id];
    if (d.delivery_date && (!last || String(d.created_at) > String(last.created_at))) lastLiftMap[d.item_id] = d;
  });

  return (items || [])
    .filter(item => !item.purchase_indents?.is_void)
    .map(item => {
      const received_qty = sumMap[item.item_id] || 0;
      const allocated_qty = allocatedMap[item.item_id] || 0;
      const remaining_qty = Number(item.quantity) - received_qty;
      const remaining_alloc_qty = Math.max(0, Number(item.quantity) - allocated_qty);
      const liftStatuses = statusMap[item.item_id] || [];

      const hasInTransitLifts = liftStatuses.includes('In Transit');
      const hasInTransportGodownLifts = liftStatuses.includes('In Transport Godown');
      const hasArrivedLifts = liftStatuses.includes('Arrived') || liftStatuses.includes('Received');

      let delivery_status = 'Pending';
      if (received_qty >= Number(item.quantity)) delivery_status = 'Completed';
      else if (received_qty > 0) delivery_status = 'Partial';

      const vendor_name = item.approved_vendor_id
        ? vendorMap[item.approved_vendor_id] || item.item_vendor?.name
        : item.item_vendor?.name;

      const effectiveExpectedDispatchDate = item.expected_dispatch_date
        || (item.planning_date ? String(item.planning_date).slice(0, 10) : null);

      return {
        ...item,
        expected_dispatch_date: effectiveExpectedDispatchDate,
        approved_vendor: vendor_name ? { name: vendor_name } : null,
        received_qty,
        allocated_qty,
        remaining_qty: Math.max(0, remaining_qty),
        remaining_alloc_qty,
        last_actual_date: lastLiftMap[item.item_id]?.delivery_date ? String(lastLiftMap[item.item_id].delivery_date).slice(0, 10) : '',
        hasInTransitLifts,
        hasInTransportGodownLifts,
        hasArrivedLifts,
        delivery_status,
      };
    });
};

export const getPendingDeliveryItemsForPlanning = async () => {
  const items = await getApprovedItemsForDelivery();
  return (items || []).filter(
    i => i.planning_status !== 'Cancelled' &&
         Number(i.remaining_alloc_qty ?? i.remaining_qty ?? 0) > 0 &&
         i.purchase_indents?.is_void !== true
  );
};

export const getDirectItemsForAawak = async () => {
  const items = await fetchAllRows(() => supabase
    .from('purchase_indent_items')
    .select(`
      *,
      product_groups:group_id(group_name),
      products:product_id(name, unit, group_id, brand_name, category, product_groups:group_id(group_name)),
      item_vendor:vendor_id(name),
      purchase_indents!inner(
        indent_id, indent_date, indent_number, is_void, process_type, group_id, product_groups:group_id(group_name)
      )
    `)
    .eq('purchase_indents.is_void', false)
    .order('created_at', { ascending: false }));

  const itemIds = (items || []).map(i => i.item_id);
  let deliverySums = [];
  let allocatedSums = [];
  if (itemIds.length > 0) {
    const allDeliveries = await fetchAllRowsInChunks(itemIds, (chunk) => supabase
      .from('purchase_deliveries')
      .select('item_id, received_quantity, status')
      .in('item_id', chunk));
    deliverySums = allDeliveries.filter(d => d.status === 'Arrived');
    allocatedSums = allDeliveries.filter(d => d.status !== 'In Transit');
  }

  const sumMap = {};
  deliverySums.forEach(d => {
    sumMap[d.item_id] = (sumMap[d.item_id] || 0) + Number(d.received_quantity);
  });

  const allocatedMap = {};
  allocatedSums.forEach(d => {
    allocatedMap[d.item_id] = (allocatedMap[d.item_id] || 0) + Number(d.received_quantity);
  });

  return (items || [])
    .map(item => {
      const received_qty = sumMap[item.item_id] || 0;
      const allocated_qty = allocatedMap[item.item_id] || 0;
      const remaining_qty = Number(item.quantity) - received_qty;
      const remaining_alloc_qty = Math.max(0, Number(item.quantity) - allocated_qty);
      let delivery_status = 'Pending';
      if (received_qty >= Number(item.quantity)) delivery_status = 'Completed';
      else if (received_qty > 0) delivery_status = 'Partial';

      return {
        ...item,
        received_qty,
        allocated_qty,
        remaining_qty: Math.max(0, remaining_qty),
        remaining_alloc_qty,
        delivery_status,
      };
    })
    .filter(item => {
      // Direct items reach Aawak only once signed off in Vendor Approval.
      const isDirect = item.purchase_indents?.process_type === 'direct' && item.approval_status === 'Approved';
      const isSubmittedFromTransit = item.purchase_indents?.process_type === 'process' && item.allocated_qty > 0;
      return (isDirect || isSubmittedFromTransit) && item.remaining_qty > 0;
    });
};

export const generateNextLiftingNumber = async () => {
  const { data, error } = await supabase
    .from('purchase_deliveries')
    .select('lifting_number')
    .like('lifting_number', 'LIFT-%')
    // Count soft-deleted lifts too, so a deleted LIFT number is never handed out again.
    .in('is_deleted', [true, false])
    .order('lifting_number', { ascending: false })
    .limit(1);

  if (error) throw error;

  if (!data || data.length === 0 || !data[0].lifting_number) {
    return 'LIFT-0001';
  }

  const last = data[0].lifting_number;
  const match = last.match(/LIFT-(\d+)/);
  if (!match) return 'LIFT-0001';

  const next = parseInt(match[1], 10) + 1;
  return `LIFT-${String(next).padStart(4, '0')}`;
};

/**
 * Updates last_purchase and second_last_purchase in product_groups
 * based on group_id and delivery_date.
 * 
 * Rules:
 * 1. If any item is purchasing first time (!group.last_purchase):
 *    stores delivery_date on both product_groups.last_purchase and product_groups.second_last_purchase
 * 2. If it's not first purchase:
 *    second_last_purchase = previous last_purchase
 *    last_purchase = delivery_date
 */
export const updateProductGroupPurchaseDates = async (groupId, deliveryDate) => {
  if (!groupId || !deliveryDate) return;

  const formattedDate = typeof deliveryDate === 'string'
    ? deliveryDate.split('T')[0]
    : new Date(deliveryDate).toISOString().split('T')[0];

  try {
    const { data: group, error: fetchErr } = await supabase
      .from('product_groups')
      .select('group_id, last_purchase, second_last_purchase, rank_rates')
      .eq('group_id', groupId)
      .maybeSingle();

    if (fetchErr || !group) return;

    let updates = null;

    if (!group.last_purchase) {
      // First time purchase: store delivery_date on both last_purchase and second_last_purchase
      updates = {
        last_purchase: formattedDate,
        second_last_purchase: formattedDate,
      };
    } else if (group.last_purchase !== formattedDate) {
      // Not first purchase: update last_purchase with delivery_date and second_last_purchase with previous last_purchase
      updates = {
        second_last_purchase: group.last_purchase,
        last_purchase: formattedDate,
      };
    } else if (!group.second_last_purchase) {
      // If last_purchase was already this date but second_last_purchase was null
      updates = {
        second_last_purchase: formattedDate,
      };
    }

    if (updates) {
      const { error: updErr } = await supabase
        .from('product_groups')
        .update(updates)
        .eq('group_id', groupId);

      if (updErr) {
        console.error('Failed to update product_groups purchase dates:', updErr);
      }

      // Also record into product_group_history if available
      try {
        await supabase
          .from('product_group_history')
          .insert([{
            group_id: groupId,
            last_purchase: updates.last_purchase || group.last_purchase,
            second_last_purchase: updates.second_last_purchase || group.second_last_purchase,
            rank_rates: group.rank_rates || null,
            updated_at: new Date().toISOString(),
          }]);
      } catch {
        // Ignored if RLS or triggers handle product_group_history
      }
    }
  } catch (err) {
    console.error('Error in updateProductGroupPurchaseDates:', err);
  }
};

export const createDelivery = async ({ item_id, indent_id, delivery_date, expected_delivery_date, expected_dispatch_date, godown_allocations, transporter_id, lr_number, vehicle_number, driver_phone_number, remarks, created_by, status, packaging_size, dispatch_unit, dispatch_qty_bag, dispatch_qty_kg, group_id }) => {
  const { data: item, error: itemErr } = await supabase
    .from('purchase_indent_items')
    .select(`product_id, group_id, products(name, group_id, brand_name, category)`)
    .eq('item_id', item_id)
    .single();
  if (itemErr) throw new Error('Item not found.');

  const product_id = item.product_id;
  const lifting_number = await generateNextLiftingNumber();
  const totalQty = godown_allocations.reduce((s, a) => s + Number(a.qty), 0);
  const deliveryStatus = status || 'In Transit';
  let resolvedGroupId = group_id || item.group_id || item.products?.group_id || null;

  if (!resolvedGroupId && (item.products?.brand_name || item.products?.category)) {
    const combined = `${(item.products.brand_name || '').trim()}${(item.products.category || '').trim()}`.toLowerCase();
    const { data: grp } = await supabase
      .from('product_groups')
      .select('group_id')
      .ilike('group_name', combined)
      .maybeSingle();
    if (grp?.group_id) resolvedGroupId = grp.group_id;
  }

  if (deliveryStatus === 'Arrived') {
    const today = getTodayLocal();
    if (delivery_date.slice(0, 10) > today) {
      throw new Error('Lifting date cannot be a future date when marking as Arrived.');
    }
  }

  const { data: delivery, error: delErr } = await supabase
    .from('purchase_deliveries')
    .insert([{
      item_id, indent_id, delivery_date,
      group_id: resolvedGroupId,
      expected_delivery_date: expected_delivery_date || null,
      expected_dispatch_date: expected_dispatch_date || null,
      received_quantity: totalQty,
      transporter_id: transporter_id || null,
      lr_number: lr_number || null,
      vehicle_number: vehicle_number || null,
      driver_phone_number: driver_phone_number || null,
      lifting_number,
      status: deliveryStatus,
      remarks: remarks || null,
      packaging_size: packaging_size !== undefined && packaging_size !== '' ? Number(packaging_size) : null,
      // Dispatch Qty is entered in dispatch_unit (bag or kg, picked per
      // row) — whichever of these two matches it mirrors that value, the
      // other is derived from it via packaging_size. Both stored so either
      // can be reported on regardless of which unit was used for entry.
      // received_quantity above is always in the product's master unit
      // (converted from dispatch_unit by the caller) since that's what
      // drives stock deduction.
      dispatch_unit: dispatch_unit || null,
      dispatch_qty_bag: dispatch_qty_bag !== undefined && dispatch_qty_bag !== '' ? Number(dispatch_qty_bag) : null,
      dispatch_qty_kg: dispatch_qty_kg !== undefined && dispatch_qty_kg !== '' ? Number(dispatch_qty_kg) : null,
      created_by,
    }])
    .select()
    .single();
  if (delErr) throw delErr;

  const godownRows = resolveGodownAllocations(godown_allocations, deliveryStatus, transporter_id).map(a => ({
    delivery_id: delivery.delivery_id,
    godown_id: a.godown_id,
    qty: Number(a.qty),
    group_id: resolvedGroupId,
  }));
  const { error: gdErr } = await supabase
    .from('purchase_delivery_godowns')
    .insert(godownRows);
  if (gdErr) throw gdErr;

  const back_dated = delivery_date < getTodayLocal();

  if (deliveryStatus === 'Arrived') {
    // transactions.qty has a chk_qty_integer constraint — round right at
    // this boundary; received_quantity/purchase_delivery_godowns.qty above
    // already stayed at full decimal precision.
    const txnRows = godown_allocations.map(a => ({
      product_id, godown_id: a.godown_id, txn_date: delivery_date,
      txn_type: 'PURCHASE_IN', qty: Number(a.qty) || 0,
      is_void: false, created_by, back_dated,
      lr_number: lr_number || null,
      vehicle_number: vehicle_number || null,
      lifting_number,
    }));
    const { error: txnErr } = await supabase
      .from('transactions')
      .insert(txnRows);
    if (txnErr) throw txnErr;
  } else if (deliveryStatus === 'In Transport Godown' && transporter_id) {
    // Goods have physically reached the transporter's own godown — that's a
    // real stock-in, same as Arrived is for the final destination.
    await ensureLiftPurchaseIn({
      product_id, godown_id: transporter_id, qty: totalQty, txn_date: delivery_date,
      lifting_number, lr_number, vehicle_number, created_by, back_dated,
    });
  }

  if (resolvedGroupId && delivery_date) {
    try {
      await updateProductGroupPurchaseDates(resolvedGroupId, delivery_date);
    } catch (err) {
      console.error('Failed to update product group purchase dates:', err);
    }
  }

  return { ...delivery, lifting_number };
};


// Delivery tab → Pending: Expected Dispatch Date is saved the moment it's
// picked (no Submit), onto the indent item(s) themselves.
export const updateItemsExpectedDispatchDate = async (item_ids, expected_dispatch_date) => {
  if (!item_ids || item_ids.length === 0) return;
  const { error } = await supabase
    .from('purchase_indent_items')
    .update({ expected_dispatch_date: expected_dispatch_date || null })
    .in('item_id', item_ids);
  if (error) throw error;
};

// Aawak Details: Exp. Recv. Date is saved the moment it's picked (no Submit).
export const updateDeliveriesExpectedDeliveryDate = async (delivery_ids, expected_delivery_date) => {
  if (!delivery_ids || delivery_ids.length === 0) return;
  const { error } = await supabase
    .from('purchase_deliveries')
    .update({ expected_delivery_date: expected_delivery_date || null })
    .in('delivery_id', delivery_ids);
  if (error) throw error;
};

export const updateDelivery = async ({ delivery_id, delivery_date, expected_delivery_date, godown_allocations, transporter_id, lr_number, vehicle_number, remarks, status, user_id, group_id }) => {
  const { data: delivery, error: fetchErr } = await supabase
    .from('purchase_deliveries')
    .select(`status, item_id, indent_id, lifting_number, group_id`)
    .eq('delivery_id', delivery_id)
    .single();
  if (fetchErr) throw new Error('Delivery not found.');

  const oldStatus = delivery.status;
  if (oldStatus === 'Arrived' || oldStatus === 'Received') {
    throw new Error('Cannot edit a delivery that has already arrived.');
  }

  const today = getTodayLocal();
  if (status === 'Arrived' && delivery_date.slice(0, 10) > today) {
    throw new Error('Lifting date cannot be a future date when marking as Arrived.');
  }

  const { data: item, error: itemErr } = await supabase
    .from('purchase_indent_items')
    .select(`product_id, group_id, products(group_id, brand_name, category)`)
    .eq('item_id', delivery.item_id)
    .single();
  if (itemErr) throw new Error('Item not found.');

  let resolvedGroupId = group_id || delivery.group_id || item?.group_id || item?.products?.group_id || null;
  if (!resolvedGroupId && (item?.products?.brand_name || item?.products?.category)) {
    const combined = `${(item.products.brand_name || '').trim()}${(item.products.category || '').trim()}`.toLowerCase();
    const { data: grp } = await supabase
      .from('product_groups')
      .select('group_id')
      .ilike('group_name', combined)
      .maybeSingle();
    if (grp?.group_id) resolvedGroupId = grp.group_id;
  }
  const totalQty = godown_allocations.reduce((s, a) => s + Number(a.qty), 0);

  const updateFields = {
    delivery_date,
    expected_delivery_date: expected_delivery_date || null,
    received_quantity: totalQty,
    transporter_id: transporter_id || null,
    lr_number: lr_number || null,
    vehicle_number: vehicle_number || null,
    remarks: remarks || null,
    status,
    status_updated_at: status !== oldStatus ? new Date().toISOString() : undefined,
  };
  if (resolvedGroupId) updateFields.group_id = resolvedGroupId;

  const { error: updErr } = await supabase
    .from('purchase_deliveries')
    .update(updateFields)
    .eq('delivery_id', delivery_id);
  if (updErr) throw updErr;

  if (resolvedGroupId && delivery_date) {
    try {
      await updateProductGroupPurchaseDates(resolvedGroupId, delivery_date);
    } catch (err) {
      console.error('Failed to update product group purchase dates on updateDelivery:', err);
    }
  }

  const { error: delAllocErr } = await supabase
    .from('purchase_delivery_godowns')
    .delete()
    .eq('delivery_id', delivery_id);
  if (delAllocErr) throw delAllocErr;

  const godownRows = resolveGodownAllocations(godown_allocations, status, transporter_id).map(a => ({
    delivery_id,
    godown_id: a.godown_id,
    qty: Number(a.qty),
    group_id: resolvedGroupId,
  }));
  const { error: gdErr } = await supabase
    .from('purchase_delivery_godowns')
    .insert(godownRows);
  if (gdErr) throw gdErr;

  const back_dated = delivery_date < today;

  if (status === 'Arrived') {
    // The lift was sitting "AT TPT GDN" — that stock-in at the transporter's
    // own godown is now moving to the real destination, so undo it here
    // instead of double-counting it alongside the PURCHASE_IN created below.
    if (oldStatus === 'In Transport Godown' && transporter_id) {
      await voidLiftTransaction(delivery.lifting_number, transporter_id, 'PURCHASE_IN', 'Moved to destination godown on Arrived');
    }

    // transactions.qty has a chk_qty_integer constraint — round right at
    // this boundary; purchase_delivery_godowns.qty above already stayed at
    // full decimal precision.
    const txnRows = godown_allocations.map(a => ({
      product_id: item.product_id,
      godown_id: a.godown_id,
      txn_date: delivery_date,
      txn_type: 'PURCHASE_IN',
      qty: Number(a.qty) || 0,
      is_void: false,
      created_by: user_id,
      back_dated,
      lr_number: lr_number || null,
      vehicle_number: vehicle_number || null,
      lifting_number: delivery.lifting_number,
    }));
    const { error: txnErr } = await supabase
      .from('transactions')
      .insert(txnRows);
    if (txnErr) throw txnErr;
  } else if (status === 'In Transport Godown' && transporter_id) {
    // Goods have physically reached the transporter's own godown — that's a
    // real stock-in, same as Arrived is for the final destination.
    await ensureLiftPurchaseIn({
      product_id: item.product_id, godown_id: transporter_id, qty: totalQty, txn_date: delivery_date,
      lifting_number: delivery.lifting_number, lr_number, vehicle_number, created_by: user_id, back_dated,
    });
  } else if (oldStatus === 'In Transport Godown' && transporter_id) {
    // Moved back off "AT TPT GDN" (e.g. reverted to In Transit) — undo that stock-in.
    await voidLiftTransaction(delivery.lifting_number, transporter_id, 'PURCHASE_IN', 'Status reverted from AT TPT GDN');
  }

};

// `stock_date` (optional) is the date the PURCHASE_IN stock entry is posted
// on — Aawak passes the Receiving Date; other callers keep the lift's date.
export const updateDeliveryStatus = async ({ delivery_id, status, user_id, received_quantity, delivery_date, godown_id, recv_unit, recv_unit_qty, expected_delivery_date, stock_date }) => {
  const { data: delivery, error: fetchErr } = await supabase
    .from('purchase_deliveries')
    .select(`status, item_id, indent_id, delivery_date, received_quantity, lr_number, vehicle_number, lifting_number, transporter_id`)
    .eq('delivery_id', delivery_id)
    .single();
  if (fetchErr) throw new Error('Delivery not found.');

  const oldStatus = delivery.status;
  const targetQty = received_quantity !== undefined ? Number(received_quantity) : Number(delivery.received_quantity);
  const targetDate = delivery_date !== undefined ? delivery_date : delivery.delivery_date;

  if (status === 'Arrived') {
    const today = getTodayLocal();
    if (targetDate.slice(0, 10) > today) {
      throw new Error('Lifting date cannot be a future date when marking as Arrived.');
    }
  }

  const updateFields = { status, status_updated_at: new Date().toISOString() };
  if (received_quantity !== undefined) {
    updateFields.received_quantity = targetQty;
  }
  if (delivery_date !== undefined) {
    updateFields.delivery_date = targetDate;
  }
  // recv_unit/recv_unit_qty are just a record of what was actually typed
  // (unit + raw qty) — received_quantity above is always the converted,
  // product-master-unit figure that drives stock.
  if (recv_unit !== undefined) updateFields.recv_unit = recv_unit;
  if (recv_unit_qty !== undefined) updateFields.recv_unit_qty = recv_unit_qty;
  if (expected_delivery_date !== undefined && expected_delivery_date !== '') updateFields.expected_delivery_date = expected_delivery_date;

  const { error: updErr } = await supabase
    .from('purchase_deliveries')
    .update(updateFields)
    .eq('delivery_id', delivery_id);
  if (updErr) throw updErr;

  if (status === 'Arrived' && godown_id) {
    // Marking Arrived with an explicit destination godown replaces whatever
    // allocation existed before (e.g. the transporter's own godown while in transit).
    const { error: delAllocErr } = await supabase
      .from('purchase_delivery_godowns')
      .delete()
      .eq('delivery_id', delivery_id);
    if (delAllocErr) throw delAllocErr;

    let resolvedGroupId = delivery.group_id;
    if (!resolvedGroupId) {
      const { data: itm } = await supabase
        .from('purchase_indent_items')
        .select('group_id, products(group_id)')
        .eq('item_id', delivery.item_id)
        .maybeSingle();
      resolvedGroupId = itm?.group_id || itm?.products?.group_id || null;
    }

    const { error: gdInsErr } = await supabase
      .from('purchase_delivery_godowns')
      .insert([{ delivery_id, godown_id, qty: targetQty, group_id: resolvedGroupId }]);
    if (gdInsErr) throw gdInsErr;
  } else if (received_quantity !== undefined) {
    const { data: godownAllocs, error: gdFetchErr } = await supabase
      .from('purchase_delivery_godowns')
      .select('*')
      .eq('delivery_id', delivery_id);
    if (gdFetchErr) throw gdFetchErr;
    if (godownAllocs && godownAllocs.length > 0) {
      const { error: gdUpdErr } = await supabase
        .from('purchase_delivery_godowns')
        .update({ qty: targetQty })
        .eq('delivery_id', delivery_id)
        .eq('godown_id', godownAllocs[0].godown_id);
      if (gdUpdErr) throw gdUpdErr;
    }
  }

  if (status === 'Arrived' && oldStatus !== 'Arrived') {
    // The lift was sitting "AT TPT GDN" — that stock-in at the transporter's
    // own godown is now moving to the real destination, so undo it here
    // instead of double-counting it alongside the PURCHASE_IN created below.
    if (oldStatus === 'In Transport Godown' && delivery.transporter_id) {
      await voidLiftTransaction(delivery.lifting_number, delivery.transporter_id, 'PURCHASE_IN', 'Moved to destination godown on Arrived');
    }

    const { data: item, error: itemErr } = await supabase
      .from('purchase_indent_items')
      .select(`product_id`)
      .eq('item_id', delivery.item_id)
      .single();
    if (itemErr) throw new Error('Item not found.');

    const { data: godownAllocs, error: gdErr } = await supabase
      .from('purchase_delivery_godowns')
      .select('godown_id, qty')
      .eq('delivery_id', delivery_id);
    if (gdErr) throw gdErr;

    const txnDate = stock_date || targetDate;
    const back_dated = txnDate < getTodayLocal();
    // transactions.qty has a chk_qty_integer constraint — round right at
    // this boundary; purchase_delivery_godowns.qty stays at full decimal
    // precision.
    const txnRows = (godownAllocs || []).map(a => ({
      product_id: item.product_id,
      godown_id: a.godown_id,
      txn_date: txnDate,
      txn_type: 'PURCHASE_IN',
      qty: Number(a.qty) || 0,
      is_void: false,
      created_by: user_id,
      back_dated,
      lr_number: delivery.lr_number || null,
      vehicle_number: delivery.vehicle_number || null,
      lifting_number: delivery.lifting_number,
    }));
    const { error: txnErr } = await supabase
      .from('transactions')
      .insert(txnRows);
    if (txnErr) throw txnErr;
  }

};

export const getDeliveriesForItem = async (itemId) => {
  const { data, error } = await supabase
    .from('purchase_deliveries')
    .select(`
      *,
      product_groups:group_id(group_name),
      transporters:transporter_id(name),
      purchase_delivery_godowns(
        godown_id,
        qty,
        group_id,
        product_groups:group_id(group_name),
        godowns:godown_id(name)
      )
    `)
    .eq('item_id', itemId)
    .order('created_at', { ascending: false });

  if (error) throw error;
  return data || [];
};

export const getPurchaseCompleteItems = async () => {
  const items = await fetchAllRows(() => supabase
    .from('purchase_indent_items')
    .select(`
      *,
      products:product_id(name, unit),
      item_vendor:vendor_id(name),
      purchase_indents!inner(
        indent_id, indent_date, indent_number, is_void, process_type
      )
    `)
    .eq('purchase_indents.is_void', false)
    .order('created_at', { ascending: false }));

  const itemIds = (items || []).map(i => i.item_id);
  let deliverySums = [];
  let allocatedSums = [];
  if (itemIds.length > 0) {
    allocatedSums = await fetchAllRowsInChunks(itemIds, (chunk) => supabase
      .from('purchase_deliveries')
      .select('item_id, received_quantity, status')
      .in('item_id', chunk));
    deliverySums = allocatedSums.filter(d => d.status === 'Arrived');
  }

  const sumMap = {};
  deliverySums.forEach(d => {
    sumMap[d.item_id] = (sumMap[d.item_id] || 0) + Number(d.received_quantity);
  });

  const allocatedMap = {};
  allocatedSums.forEach(d => {
    allocatedMap[d.item_id] = (allocatedMap[d.item_id] || 0) + Number(d.received_quantity);
  });

  return (items || [])
    .map(item => {
      const received_qty = sumMap[item.item_id] || 0;
      const allocated_qty = allocatedMap[item.item_id] || 0;
      const remaining_qty = Number(item.quantity) - received_qty;
      const remaining_alloc_qty = Math.max(0, Number(item.quantity) - allocated_qty);
      let delivery_status = 'Pending';
      if (received_qty >= Number(item.quantity)) delivery_status = 'Completed';
      else if (received_qty > 0) delivery_status = 'Partial';

      return {
        ...item,
        received_qty,
        allocated_qty,
        remaining_qty: Math.max(0, remaining_qty),
        remaining_alloc_qty,
        delivery_status,
      };
    })
    .filter(item => item.received_qty > 0 || item.delivery_status === 'Completed');
};

export const getPackagingSize = (product) => {
  if (!product) return 0;
  if (product.packaging_size && !isNaN(Number(product.packaging_size)) && Number(product.packaging_size) > 0) {
    return Number(product.packaging_size);
  }
  if (product.mux) {
    const match = String(product.mux).match(/(\d+(\.\d+)?)/);
    if (match && parseFloat(match[1]) > 0) return parseFloat(match[1]);
  }
  if (product.name) {
    const match = String(product.name).match(/\((\d+(\.\d+)?)\s*Kg\)/i);
    if (match && parseFloat(match[1]) > 0) return parseFloat(match[1]);
  }
  return 0;
};

export const getAawakDeliveries = async (statusFilter = null) => {
  const buildQuery = () => {
    let query = supabase
      .from('purchase_deliveries')
      .select(`
        *,
        product_groups:group_id(group_name),
        transporters:transporter_id(transporter_id, name, vehicle_number, driver_phone_number),
        purchase_indent_items(
          item_id,
          product_id,
          quantity,
          rate,
          group_id,
          approved_godown_id,
          approved_vendor_id,
          planning_date,
          expected_dispatch_date,
          product_groups:group_id(group_name),
          products:product_id(name, unit, mux, group_id, brand_name, category, product_groups:group_id(group_name)),
          item_vendor:vendor_id(name, location),
          purchase_indents(
            indent_id, indent_number, indent_date, process_type, group_id, product_groups:group_id(group_name)
          )
        ),
        purchase_delivery_godowns(
          godown_id,
          qty,
          group_id,
          product_groups:group_id(group_name),
          godowns:godown_id(name)
        )
      `)
      .order('created_at', { ascending: false });

    if (statusFilter) {
      if (Array.isArray(statusFilter)) {
        query = query.in('status', statusFilter);
      } else {
        query = query.eq('status', statusFilter);
      }
    }
    return query;
  };

  const rows = await fetchAllRows(buildQuery);

  // A partially received lift and its remainder lifts form one family
  // (parent_delivery_id → the original lift). Every lift carries the family's
  // total received so far, and remainders carry the original's lift number.
  // Splitting shares the original dispatch out between the parts, so summing
  // the family gives back the lift's original Qty (KG) / Qty (Bags) / total.
  const familyReceived = {};
  const familyPending = {};
  const familyAtTpt = {};
  const familyTotal = {};
  const liftNumberById = {};
  const addTo = (map, key, val) => {
    if (val == null) return;
    map[key] = roundQty((map[key] || 0) + (Number(val) || 0));
  };
  rows.forEach(d => {
    liftNumberById[d.delivery_id] = d.lifting_number;
    const rootId = d.parent_delivery_id || d.delivery_id;
    if (!familyTotal[rootId]) familyTotal[rootId] = {};
    addTo(familyTotal[rootId], 'qty', d.received_quantity);
    addTo(familyTotal[rootId], 'kg', d.dispatch_qty_kg);
    addTo(familyTotal[rootId], 'bag', d.dispatch_qty_bag);

    // Only 'Arrived' or 'Received' represent goods actually arrived into destination godown.
    // 'In Transport Godown' is still pending delivery to destination godown.
    if (d.status === 'Arrived' || d.status === 'Received') {
      addTo(familyReceived, rootId, d.received_quantity);
    } else {
      addTo(familyPending, rootId, d.received_quantity);
      if (d.status === 'In Transport Godown' || d.status === 'AT TPT GDN') {
        addTo(familyAtTpt, rootId, d.received_quantity);
      }
    }
  });
  return rows.map(d => {
    const rootId = d.parent_delivery_id || d.delivery_id;
    const total = familyTotal[rootId] || {};
    const pendingQty = familyPending[rootId] || 0;
    return {
      ...d,
      family_received_qty: familyReceived[rootId] || 0,
      family_pending_qty: pendingQty,
      family_at_tpt_qty: familyAtTpt[rootId] || 0,
      family_has_pending: pendingQty > 0,
      family_total_qty: total.qty ?? null,
      family_dispatch_qty_kg: total.kg ?? null,
      family_dispatch_qty_bag: total.bag ?? null,
      parent_lifting_number: d.parent_delivery_id ? (liftNumberById[d.parent_delivery_id] || null) : null,
    };
  });
};

export const getInTransitAawakDeliveries = async () => {
  const deliveries = await getAawakDeliveries();
  return (deliveries || []).filter(
    d => (!d.status || d.status === 'In Transit') && d.purchase_indent_items?.purchase_indents?.is_void !== true
  );
};

// Item-centric view for the Purchase Dashboard: every non-void indent line item,
// with its approval info and its lifts rolled up into "still moving" (In Transit /
// AT TPT GDN) vs "received" (Arrived / Received) quantities and godowns.
export const getPurchaseDashboardItems = async () => {
  const items = await fetchAllRows(() => supabase
    .from('purchase_indent_items')
    .select(`
      *,
      product_groups:group_id(group_name),
      products:product_id(name, unit, group_id, brand_name, category, product_groups:group_id(group_name)),
      item_vendor:vendor_id(name),
      purchase_indents!inner(
        indent_id, indent_date, indent_number, process_type, is_void, group_id, product_groups:group_id(group_name)
      ),
      purchase_deliveries(
        delivery_id, lifting_number, delivery_date, expected_delivery_date, status, received_quantity, group_id, product_groups:group_id(group_name),
        transporter_id, lr_number, vehicle_number, driver_phone_number,
        transporters:transporter_id(name, vehicle_number, driver_phone_number),
        purchase_delivery_godowns(godown_id, qty, group_id, product_groups:group_id(group_name), godowns:godown_id(name))
      )
    `)
    .eq('purchase_indents.is_void', false)
    .order('created_at', { ascending: false }));

  // Resolved separately (rather than embedded via `approved_by(full_name)`) so
  // this keeps working even before the approved_by foreign key is registered
  // in PostgREST's schema cache — it only needs the plain column to exist.
  const approverIds = Array.from(new Set((items || []).map(i => i.approved_by).filter(Boolean)));
  let approverMap = {};
  if (approverIds.length > 0) {
    const { data: approvers } = await supabase
      .from('users')
      .select('user_id, full_name')
      .in('user_id', approverIds);
    (approvers || []).forEach(u => {
      approverMap[u.user_id] = u.full_name;
    });
  }

  // Same reasoning as approved_by above — approved_vendor_id has no FK to
  // vendors, so it can't be embedded via `approved_vendor:approved_vendor_id(name)`.
  // Resolved against the Vendor Master with one lookup query instead.
  const approvedVendorIds = Array.from(
    new Set((items || []).map(i => i.approved_vendor_id).filter(Boolean)),
  );
  let approvedVendorMap = {};
  if (approvedVendorIds.length > 0) {
    const { data: vendors } = await supabase
      .from('vendors')
      .select('vendor_id, name')
      .in('vendor_id', approvedVendorIds);
    (vendors || []).forEach(v => {
      approvedVendorMap[v.vendor_id] = v.name;
    });
  }

  return (items || []).map(item => {
    const indent = item.purchase_indents || {};
    const deliveries = item.purchase_deliveries || [];

    let intransitQty = 0;
    let transporterQty = 0;
    let receivedQty = 0;
    const receivedGodowns = new Set();

    const lifts = deliveries.map(del => {
      const recQty = Number(del.received_quantity || 0);
      const isArrived = del.status === 'Arrived' || del.status === 'Received';
      const isTransporter = del.status === 'In Transport Godown';
      const isInTransit = del.status === 'In Transit';

      if (isArrived) {
        receivedQty += recQty;
        (del.purchase_delivery_godowns || []).forEach(g => {
          if (g.godowns?.name) receivedGodowns.add(g.godowns.name);
        });
      } else if (isTransporter) {
        transporterQty += recQty;
      } else if (isInTransit) {
        intransitQty += recQty;
      }

      const godownName = del.purchase_delivery_godowns?.[0]?.godowns?.name || '—';

      return {
        delivery_id: del.delivery_id,
        lifting_number: del.lifting_number,
        delivery_date: del.delivery_date,
        expected_delivery_date: del.expected_delivery_date,
        status: del.status,
        received_quantity: recQty,
        group_id: del.group_id,
        group_name: del.product_groups?.group_name || '—',
        transporter_name: del.transporters?.name || '—',
        lr_number: del.lr_number || '—',
        vehicle_number: del.vehicle_number || del.transporters?.vehicle_number || '—',
        driver_phone_number: del.driver_phone_number || del.transporters?.driver_phone_number || '—',
        godown_name: godownName,
      };
    });

    const quantity = Number(item.quantity || 0);
    const rate = Number(item.rate || 0);
    const groupName = item.product_groups?.group_name || item.products?.product_groups?.group_name || (item.products?.brand_name && item.products?.category ? `${item.products.brand_name} ${item.products.category}`.trim() : null) || '—';

    return {
      item_id: item.item_id,
      indent_date: indent.indent_date,
      indent_number: indent.indent_number,
      indent_type: indent.process_type === 'direct' ? 'Direct' : 'Process',
      product_id: item.product_id,
      product_name: item.products?.name || '—',
      unit: item.products?.unit || '—',
      group_id: item.group_id || item.products?.group_id || null,
      group_name: groupName,
      vendor_name: approvedVendorMap[item.approved_vendor_id] || item.item_vendor?.name || indent.vendors?.name || '—',
      total_qty: quantity,
      rate,
      total_amount: quantity * rate,
      approval_status: item.approval_status || 'Pending',
      approve_qty: item.approval_status === 'Approved' ? quantity : null,
      approved_by_name: approverMap[item.approved_by] || null,
      intransit_qty: intransitQty,
      transporter_qty: transporterQty,
      received_qty: receivedQty,
      received_godown_str: Array.from(receivedGodowns).join(', ') || '—',
      delivery_date: (deliveries || []).map(d => d.delivery_date).filter(Boolean).sort().reverse()[0] || (deliveries || []).map(d => d.expected_delivery_date).filter(Boolean).sort().reverse()[0] || null,
      expected_delivery_date: (deliveries || []).map(d => d.expected_delivery_date).filter(Boolean).sort().reverse()[0] || (deliveries || []).map(d => d.delivery_date).filter(Boolean).sort().reverse()[0] || null,
      lifts,
    };
  });
};

export const revertLiftToPending = async ({ delivery_id, user_id }) => {
  const { data: delivery, error: fetchErr } = await supabase
    .from('purchase_deliveries')
    .select(`
      delivery_id, status, item_id, lifting_number, transporter_id,
      dispatch_qty_kg, dispatch_qty_bag, received_quantity, group_id,
      purchase_indent_items(product_id, approved_godown_id, group_id, products(unit, group_id))
    `)
    .eq('delivery_id', delivery_id)
    .single();
  if (fetchErr) throw new Error('Delivery not found.');

  const lifting_number = delivery.lifting_number;
  const item = delivery.purchase_indent_items;
  const product_id = item?.product_id;
  const masterUnit = (item?.products?.unit || '').toLowerCase();

  // 1. Guard against negative stock before voiding transactions
  let query = supabase
    .from('transactions')
    .select('txn_id, godown_id, qty, txn_type')
    .eq('lifting_number', lifting_number)
    .eq('is_void', false);
  if (product_id) {
    query = query.eq('product_id', product_id);
  }
  const { data: txns, error: txnErr } = await query;
  if (txnErr) throw txnErr;

  if (txns && txns.length > 0) {
    for (const t of txns) {
      if (['PURCHASE_IN', 'PURCHASE_IN(TPT)'].includes(t.txn_type)) {
        const { data: stkRow } = await supabase
          .from('godown_stock')
          .select('current_stock')
          .eq('product_id', product_id)
          .eq('godown_id', t.godown_id)
          .maybeSingle();
        const currentStock = Number(stkRow?.current_stock) || 0;
        const removingQty = Number(t.qty) || 0;
        if (currentStock < removingQty) {
          throw new Error(`Cannot revert — ${removingQty} units from this lift were already dispatched/transferred. Current stock at godown is only ${currentStock}.`);
        }
      }
    }

    // Void all active transactions for this lift
    const txnIds = txns.map(t => t.txn_id);
    const { error: voidErr } = await supabase
      .from('transactions')
      .update({ is_void: true, void_reason: 'Moved back to Aawak Pending' })
      .in('txn_id', txnIds);
    if (voidErr) throw voidErr;
  }

  // 2. Restore original pending quantity
  let restoredQty = Number(delivery.received_quantity) || 0;
  if (masterUnit === 'kg' && delivery.dispatch_qty_kg != null && Number(delivery.dispatch_qty_kg) > 0) {
    restoredQty = Number(delivery.dispatch_qty_kg);
  } else if (masterUnit.includes('bag') && delivery.dispatch_qty_bag != null && Number(delivery.dispatch_qty_bag) > 0) {
    restoredQty = Number(delivery.dispatch_qty_bag);
  } else if (delivery.dispatch_qty_bag != null && Number(delivery.dispatch_qty_bag) > 0) {
    restoredQty = Number(delivery.dispatch_qty_bag);
  } else if (delivery.dispatch_qty_kg != null && Number(delivery.dispatch_qty_kg) > 0) {
    restoredQty = Number(delivery.dispatch_qty_kg);
  }

  // 3. Restore allocation to the item's approved_godown_id (never transporter placeholder)
  const targetGodownId = item?.approved_godown_id || null;
  const resolvedGroupId = delivery.group_id || item?.group_id || item?.products?.group_id || null;

  await supabase
    .from('purchase_delivery_godowns')
    .delete()
    .eq('delivery_id', delivery_id);

  if (targetGodownId) {
    await supabase
      .from('purchase_delivery_godowns')
      .insert([{
        delivery_id,
        godown_id: targetGodownId,
        qty: restoredQty,
        group_id: resolvedGroupId,
      }]);
  }

  // 4. Update delivery row
  const { data: updatedDelivery, error: updateErr } = await supabase
    .from('purchase_deliveries')
    .update({
      status: 'In Transit',
      received_quantity: restoredQty,
      receiving_date: null,
      recv_unit: null,
      recv_unit_qty: null,
      status_updated_at: new Date().toISOString(),
    })
    .eq('delivery_id', delivery_id)
    .select()
    .single();

  if (updateErr) throw updateErr;
  return updatedDelivery;
};

const applyAawakLiftUpdate = async ({ delivery_id, godown_id, lr_number, driver_phone_number, vehicle_number, remarks, status, received_quantity, recv_unit, recv_unit_qty, user_id, transporter_id, expected_delivery_date, receiving_date }) => {
  const { data: existing, error: fetchErr } = await supabase
    .from('purchase_deliveries')
    .select(`
      delivery_id, status, item_id, delivery_date, receiving_date, lifting_number, lr_number, vehicle_number, received_quantity, transporter_id, group_id, is_deleted,
      purchase_indent_items(product_id, approved_godown_id, group_id, is_deleted, products(group_id, unit))
    `)
    .eq('delivery_id', delivery_id)
    .single();
  if (fetchErr) throw new Error('Delivery not found.');
  if (existing.is_deleted || existing.purchase_indent_items?.is_deleted) {
    throw new Error('Cannot update or receive a delivery that has been deleted.');
  }
  const oldStatus = existing.status;
  const item = existing.purchase_indent_items;
  const product_id = item?.product_id;

  // Receiving Date becomes the stock entry's txn_date, which can't be in the future.
  if (receiving_date && String(receiving_date).slice(0, 10) > getTodayLocal()) {
    throw new Error('Receiving date cannot be a future date.');
  }

  // If user changed status to 'In Transit' from Arrived or AT TPT GDN, revert it to pending
  if (status === 'In Transit' && oldStatus !== 'In Transit') {
    return revertLiftToPending({ delivery_id, user_id });
  }

  // Whatever real (Own) godown gets picked here is the intended final resting place for this item's stock
  if (godown_id) {
    const { error: itemUpdErr } = await supabase
      .from('purchase_indent_items')
      .update({ approved_godown_id: godown_id })
      .eq('item_id', existing.item_id);
    if (itemUpdErr) throw itemUpdErr;
  }

  const targetStatus = status !== undefined ? (status === 'AT TPT GDN' ? 'In Transport Godown' : status) : oldStatus;

  // If target status is Arrived or Received
  if (targetStatus === 'Arrived' || targetStatus === 'Received') {
    let destinationGodownId = godown_id;
    if (!destinationGodownId) {
      destinationGodownId = item?.approved_godown_id || null;
    }
    if (!destinationGodownId) {
      throw new Error('Select a destination godown before marking this lift Arrived.');
    }

    const stockDate = (receiving_date || existing.receiving_date || getTodayLocal()).slice(0, 10);
    if (stockDate > getTodayLocal()) {
      throw new Error('Receiving date cannot be a future date when marking as Arrived.');
    }

    const editedQty = received_quantity !== undefined && received_quantity !== null && received_quantity !== ''
      ? Number(received_quantity)
      : Number(existing.received_quantity || 0);

    if (editedQty <= 0) {
      throw new Error('Received quantity must be greater than zero.');
    }

    let resolvedGroupId = existing.group_id || item?.group_id || item?.products?.group_id || null;

    // 1. Update purchase_deliveries details
    const detailFields = {
      status: 'Arrived',
      status_updated_at: new Date().toISOString(),
      receiving_date: stockDate,
      received_quantity: editedQty,
    };
    if (lr_number !== undefined) detailFields.lr_number = lr_number;
    if (driver_phone_number !== undefined) detailFields.driver_phone_number = driver_phone_number;
    if (vehicle_number !== undefined) detailFields.vehicle_number = vehicle_number;
    if (remarks !== undefined) detailFields.remarks = remarks;
    if (recv_unit !== undefined) detailFields.recv_unit = recv_unit;
    if (recv_unit_qty !== undefined) detailFields.recv_unit_qty = recv_unit_qty;
    if (expected_delivery_date !== undefined && expected_delivery_date !== '') detailFields.expected_delivery_date = expected_delivery_date;

    const { data: updatedDelivery, error: detailErr } = await supabase
      .from('purchase_deliveries')
      .update(detailFields)
      .eq('delivery_id', delivery_id)
      .select()
      .single();
    if (detailErr) throw detailErr;

    // 2. Replace allocation in purchase_delivery_godowns
    await supabase
      .from('purchase_delivery_godowns')
      .delete()
      .eq('delivery_id', delivery_id);

    const { error: gdInsErr } = await supabase
      .from('purchase_delivery_godowns')
      .insert([{
        delivery_id,
        godown_id: destinationGodownId,
        qty: editedQty,
        group_id: resolvedGroupId,
      }]);
    if (gdInsErr) throw gdInsErr;

    // 3. Stock ledger update
    // If it was sitting AT TPT GDN, void the transport godown stock-in first
    if (oldStatus === 'In Transport Godown' && existing.transporter_id) {
      await voidLiftTransaction(existing.lifting_number, existing.transporter_id, 'PURCHASE_IN', 'Moved to destination godown on Arrived');
    }

    // Find any active PURCHASE_IN transaction for this lifting_number and product_id
    let txnQuery = supabase
      .from('transactions')
      .select('txn_id, godown_id, qty, txn_date')
      .eq('lifting_number', existing.lifting_number)
      .eq('txn_type', 'PURCHASE_IN')
      .eq('is_void', false);
    if (product_id) {
      txnQuery = txnQuery.eq('product_id', product_id);
    }
    const { data: existingTxns, error: txnFetchErr } = await txnQuery;
    if (txnFetchErr) throw txnFetchErr;

    const back_dated = stockDate < getTodayLocal();
    const effectiveLr = lr_number !== undefined ? lr_number : existing.lr_number;
    const effectiveVehicle = vehicle_number !== undefined ? vehicle_number : existing.vehicle_number;

    if (existingTxns && existingTxns.length > 0) {
      const activeTxn = existingTxns[0];
      const oldGodownId = activeTxn.godown_id;
      const oldQty = Number(activeTxn.qty) || 0;

      // Negative stock guard if godown changed or qty reduced
      if (oldGodownId !== destinationGodownId || editedQty < oldQty) {
        const { data: stkRow } = await supabase
          .from('godown_stock')
          .select('current_stock')
          .eq('product_id', product_id)
          .eq('godown_id', oldGodownId)
          .maybeSingle();
        const currentStock = Number(stkRow?.current_stock) || 0;
        const diffToRemove = oldGodownId !== destinationGodownId ? oldQty : (oldQty - editedQty);
        if (currentStock < diffToRemove) {
          throw new Error(`Cannot update — reducing stock by ${diffToRemove} would make stock negative. Current stock at godown is only ${currentStock}.`);
        }
      }

      // Update existing transaction
      const { error: txnUpdErr } = await supabase
        .from('transactions')
        .update({
          godown_id: destinationGodownId,
          qty: editedQty,
          txn_date: stockDate,
          back_dated,
          lr_number: effectiveLr || null,
          vehicle_number: effectiveVehicle || null,
          created_by: user_id,
        })
        .eq('txn_id', activeTxn.txn_id);
      if (txnUpdErr) throw txnUpdErr;
    } else {
      // Insert new transaction if not found
      const { error: txnInsErr } = await supabase
        .from('transactions')
        .insert([{
          product_id,
          godown_id: destinationGodownId,
          txn_date: stockDate,
          txn_type: 'PURCHASE_IN',
          qty: editedQty,
          is_void: false,
          created_by: user_id,
          back_dated,
          lr_number: effectiveLr || null,
          vehicle_number: effectiveVehicle || null,
          lifting_number: existing.lifting_number,
        }]);
      if (txnInsErr) throw txnInsErr;
    }

    return updatedDelivery;
  }

  const updatePayload = {};
  if (lr_number !== undefined) updatePayload.lr_number = lr_number;
  if (expected_delivery_date !== undefined && expected_delivery_date !== '') updatePayload.expected_delivery_date = expected_delivery_date;
  if (receiving_date !== undefined) updatePayload.receiving_date = receiving_date || null;
  if (driver_phone_number !== undefined) updatePayload.driver_phone_number = driver_phone_number;
  if (vehicle_number !== undefined) updatePayload.vehicle_number = vehicle_number;
  if (remarks !== undefined) updatePayload.remarks = remarks;
  if (status !== undefined) updatePayload.status = status;
  if (received_quantity !== undefined && received_quantity !== null && received_quantity !== '') {
    updatePayload.received_quantity = Number(received_quantity);
  }
  if (recv_unit !== undefined) updatePayload.recv_unit = recv_unit;
  if (recv_unit_qty !== undefined) updatePayload.recv_unit_qty = recv_unit_qty;

  const { data, error } = await supabase
    .from('purchase_deliveries')
    .update(updatePayload)
    .eq('delivery_id', delivery_id)
    .select()
    .single();

  if (error) throw error;

  if (updatePayload.received_quantity !== undefined) {
    await supabase
      .from('purchase_delivery_godowns')
      .update({ qty: updatePayload.received_quantity })
      .eq('delivery_id', delivery_id);
  }

  const newStatus = status !== undefined ? status : oldStatus;
  const effectiveGodownId = newStatus === 'In Transport Godown' && transporter_id ? transporter_id : godown_id;

  if (effectiveGodownId) {
    let resolvedGroupId = existing.group_id;
    if (!resolvedGroupId) {
      const { data: itemRow } = await supabase
        .from('purchase_indent_items')
        .select('group_id, products(group_id)')
        .eq('item_id', existing.item_id)
        .maybeSingle();
      resolvedGroupId = itemRow?.group_id || itemRow?.products?.group_id || null;
    }

    await supabase
      .from('purchase_delivery_godowns')
      .delete()
      .eq('delivery_id', delivery_id);

    await supabase
      .from('purchase_delivery_godowns')
      .insert([{ delivery_id, godown_id: effectiveGodownId, qty: data.received_quantity || 0, group_id: resolvedGroupId }]);
  }

  if (newStatus === 'In Transport Godown' && transporter_id) {
    const { data: item, error: itemErr } = await supabase
      .from('purchase_indent_items')
      .select('product_id')
      .eq('item_id', existing.item_id)
      .single();
    if (itemErr) throw new Error('Item not found.');

    const qty = data.received_quantity ?? existing.received_quantity ?? 0;
    const stockDate = String(data.receiving_date || data.delivery_date || existing.delivery_date).slice(0, 10);
    if (stockDate > getTodayLocal()) {
      throw new Error('Receiving date cannot be a future date.');
    }
    const back_dated = stockDate < getTodayLocal();
    await ensureLiftPurchaseIn({
      product_id: item.product_id,
      godown_id: transporter_id,
      qty,
      txn_date: stockDate,
      lifting_number: existing.lifting_number,
      lr_number: data.lr_number ?? existing.lr_number,
      vehicle_number: data.vehicle_number ?? existing.vehicle_number,
      created_by: user_id,
      back_dated,
      syncDate: true,
    });
  } else if (oldStatus === 'In Transport Godown' && newStatus !== 'In Transport Godown' && transporter_id) {
    await voidLiftTransaction(existing.lifting_number, transporter_id, 'PURCHASE_IN', 'Status reverted from AT TPT GDN');
  }

  return data;
};

// Bag + kg dispatch figures for a quantity in the product's master unit,
// converted via packaging size — same pair createDelivery stores.
const dispatchQtyPair = (masterQty, masterUnit, pkgSize) => {
  const qty = roundQty(masterQty);
  if (masterUnit === 'kg') {
    return { dispatch_qty_kg: qty, dispatch_qty_bag: pkgSize > 0 ? roundQty(qty / pkgSize) : null };
  }
  return { dispatch_qty_bag: qty, dispatch_qty_kg: pkgSize > 0 ? roundQty(qty * pkgSize) : null };
};

// Remainder lifts are numbered off the original lift: LIFT-0286 → LIFT-0286-1,
// LIFT-0286-2, ... (a remainder of a remainder is still numbered off the root).
const nextRemainderLiftingNumber = async (rootLiftingNumber) => {
  const { data, error } = await supabase
    .from('purchase_deliveries')
    .select('lifting_number')
    .like('lifting_number', `${rootLiftingNumber}-%`);
  if (error) throw error;
  const suffixRe = new RegExp(`^${rootLiftingNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)$`);
  const maxSuffix = (data || []).reduce((max, d) => {
    const m = String(d.lifting_number || '').match(suffixRe);
    return m ? Math.max(max, parseInt(m[1], 10)) : max;
  }, 0);
  return `${rootLiftingNumber}-${maxSuffix + 1}`;
};

// Partial receipt from Aawak Pending: the lift moves on with what was
// received, and whatever is still due stays In Transit as a new remainder
// lift linked to the original via parent_delivery_id. Both lifts together
// still add up to what was dispatched, so Delivery-tab allocation and
// in-transit stock keep counting correctly.
//
// Partial receipt from Aawak Pending or Transporter Godown:
// - Leaving "In Transit" (Pending): The lift moves on with received qty,
//   and the remainder stays In Transit as a new remainder lift.
// - Leaving "In Transport Godown": The lifted qty moves to Arrived (History)
//   at the destination godown, and the remainder stays In Transport Godown
//   with its stock kept at the transporter godown.
export const updateAawakLift = async (params) => {
  const { delivery_id, status, received_quantity, user_id, godown_id, transporter_id, lr_number, driver_phone_number, vehicle_number, remarks } = params;

  const { data: existing, error: fetchErr } = await supabase
    .from('purchase_deliveries')
    .select(`
      delivery_id, status, item_id, indent_id, delivery_date, receiving_date, lifting_number, received_quantity, parent_delivery_id, is_deleted,
      transporter_id, lr_number, vehicle_number, driver_phone_number, remarks, group_id,
      expected_delivery_date, expected_dispatch_date, packaging_size, dispatch_unit,
      purchase_indent_items(product_id, approved_godown_id, group_id, is_deleted, products(name, unit, mux, group_id))
    `)
    .eq('delivery_id', delivery_id)
    .single();
  if (fetchErr) throw new Error('Delivery not found.');
  if (existing.is_deleted || existing.purchase_indent_items?.is_deleted) {
    throw new Error('Cannot update or receive a delivery that has been deleted.');
  }

  const oldStatus = existing.status;
  const targetStatus = status !== undefined ? (status === 'AT TPT GDN' ? 'In Transport Godown' : status) : oldStatus;
  const pendingQty = Number(existing.received_quantity) || 0;
  const recvQty = received_quantity !== undefined && received_quantity !== null && received_quantity !== ''
    ? Number(received_quantity)
    : pendingQty;

  const isPartialFromTransit = oldStatus === 'In Transit'
    && ['Arrived', 'Received', 'In Transport Godown'].includes(targetStatus);

  const isPartialFromTransporterGodown = (oldStatus === 'In Transport Godown' || oldStatus === 'AT TPT GDN')
    && ['Arrived', 'Received'].includes(targetStatus);

  const remainderQty = roundQty(pendingQty - recvQty);
  if ((!isPartialFromTransit && !isPartialFromTransporterGodown) || recvQty <= 0 || remainderQty <= 0) {
    return applyAawakLiftUpdate(params);
  }

  const item = existing.purchase_indent_items;
  const product = item?.products;
  const masterUnit = (product?.unit || '').toLowerCase() === 'kg' ? 'kg' : 'bag';
  const pkgSize = Number(existing.packaging_size) > 0 ? Number(existing.packaging_size) : getPackagingSize(product);

  const rootId = existing.parent_delivery_id || existing.delivery_id;
  let rootLiftingNumber = existing.lifting_number;
  if (existing.parent_delivery_id) {
    const { data: root } = await supabase
      .from('purchase_deliveries')
      .select('lifting_number')
      .eq('delivery_id', existing.parent_delivery_id)
      .maybeSingle();
    if (root?.lifting_number) rootLiftingNumber = root.lifting_number;
  }
  const remainderLiftingNumber = await nextRemainderLiftingNumber(rootLiftingNumber);
  const resolvedGroupId = existing.group_id || item?.group_id || product?.group_id || null;

  // Remainder stays in same stage:
  // - If leaving In Transit, remainder stays 'In Transit'
  // - If leaving Transporter Godown, remainder stays 'In Transport Godown'
  const remainderStatus = isPartialFromTransporterGodown ? 'In Transport Godown' : 'In Transit';
  const effectiveTransporter = (transporter_id !== undefined ? transporter_id : existing.transporter_id) || null;

  // 1. Insert remainder lift record
  const { data: remainder, error: insErr } = await supabase
    .from('purchase_deliveries')
    .insert([{
      item_id: existing.item_id,
      indent_id: existing.indent_id,
      parent_delivery_id: rootId,
      delivery_date: existing.delivery_date,
      group_id: resolvedGroupId,
      expected_delivery_date: existing.expected_delivery_date || null,
      expected_dispatch_date: existing.expected_dispatch_date || null,
      received_quantity: remainderQty,
      transporter_id: effectiveTransporter,
      lr_number: (lr_number !== undefined ? lr_number : existing.lr_number) || null,
      vehicle_number: (vehicle_number !== undefined ? vehicle_number : existing.vehicle_number) || null,
      driver_phone_number: (driver_phone_number !== undefined ? driver_phone_number : existing.driver_phone_number) || null,
      remarks: (remarks !== undefined ? remarks : existing.remarks) || null,
      lifting_number: remainderLiftingNumber,
      status: remainderStatus,
      packaging_size: existing.packaging_size ?? null,
      dispatch_unit: existing.dispatch_unit || null,
      ...dispatchQtyPair(remainderQty, masterUnit, pkgSize),
      created_by: user_id || null,
    }])
    .select()
    .single();
  if (insErr) throw insErr;

  // 2. Allocate remainder godown
  const remGodownId = remainderStatus === 'In Transport Godown'
    ? effectiveTransporter
    : (godown_id || item?.approved_godown_id || null);

  if (remGodownId) {
    const { error: gdErr } = await supabase
      .from('purchase_delivery_godowns')
      .insert([{ delivery_id: remainder.delivery_id, godown_id: remGodownId, qty: remainderQty, group_id: resolvedGroupId }]);
    if (gdErr) {
      await deleteDelivery(remainder.delivery_id).catch(() => {});
      throw gdErr;
    }
  }

  // 3. For remainder sitting at Transporter Godown, log its stock entry at transporter godown
  if (remainderStatus === 'In Transport Godown' && effectiveTransporter) {
    try {
      const stockDate = String(existing.receiving_date || existing.delivery_date || getTodayLocal()).slice(0, 10);
      const back_dated = stockDate < getTodayLocal();
      await ensureLiftPurchaseIn({
        product_id: item.product_id,
        godown_id: effectiveTransporter,
        qty: remainderQty,
        txn_date: stockDate,
        lifting_number: remainderLiftingNumber,
        lr_number: lr_number !== undefined ? lr_number : existing.lr_number,
        vehicle_number: vehicle_number !== undefined ? vehicle_number : existing.vehicle_number,
        created_by: user_id,
        back_dated,
        syncDate: true,
      });
    } catch (stockErr) {
      await deleteDelivery(remainder.delivery_id).catch(() => {});
      throw stockErr;
    }
  }

  // 4. Move the original lift on with only the received qty. If that fails,
  // roll back the remainder lift and its transaction so data stays consistent.
  let result;
  try {
    result = await applyAawakLiftUpdate({ ...params, received_quantity: recvQty });
  } catch (err) {
    if (remainderStatus === 'In Transport Godown' && effectiveTransporter) {
      await voidLiftTransaction(remainderLiftingNumber, effectiveTransporter, 'PURCHASE_IN', 'Rollback partial split failure').catch(() => {});
    }
    await deleteDelivery(remainder.delivery_id).catch(e => console.error('Failed to roll back remainder lift', e));
    throw err;
  }

  // 5. The original lift's dispatch figures now cover only what it carried on.
  const { error: dispErr } = await supabase
    .from('purchase_deliveries')
    .update(dispatchQtyPair(recvQty, masterUnit, pkgSize))
    .eq('delivery_id', delivery_id);
  if (dispErr) console.error('Failed to update dispatch qty on partially received lift', dispErr);

  return {
    ...result,
    remainder_lifting_number: remainderLiftingNumber,
    remainder_qty: remainderQty,
    remainder_status: remainderStatus,
  };
};

// Saves the indent-level / item-level columns edited directly on a Delivery
// Pending row. indent_date / indent_number / process_type live on the indent
// header, so they change for every line of that indent.
export const updatePendingDeliveryRowInfo = async ({ item_id, indent_id, indent_date, indent_number, process_type, vendor_id, product_id, quantity, rate }) => {
  const headerFields = {};
  if (indent_date !== undefined) headerFields.indent_date = indent_date;
  if (indent_number !== undefined) headerFields.indent_number = indent_number;
  if (process_type !== undefined) headerFields.process_type = process_type;
  if (indent_id && Object.keys(headerFields).length > 0) {
    const { error } = await supabase.from('purchase_indents').update(headerFields).eq('indent_id', indent_id);
    if (error) throw error;
  }

  const itemFields = {};
  if (vendor_id !== undefined) itemFields.approved_vendor_id = vendor_id || null;
  if (product_id !== undefined) {
    itemFields.product_id = product_id;
    // The item's group follows its product — a stale group_id would label
    // the product under the old group (e.g. in the delivery WhatsApp).
    const { data: product, error } = await supabase
      .from('products').select('group_id').eq('product_id', product_id).in('is_deleted', [true, false]).maybeSingle();
    if (error) throw error;
    if (product?.group_id) itemFields.group_id = product.group_id;
  }
  if (quantity !== undefined) itemFields.quantity = Number(quantity);
  // Rate is shown as rate ?? approved_rate and messaged as approved_rate, so
  // keep both in step.
  if (rate !== undefined) { itemFields.rate = Number(rate); itemFields.approved_rate = Number(rate); }
  if (Object.keys(itemFields).length > 0) {
    const { error } = await supabase.from('purchase_indent_items').update(itemFields).eq('item_id', item_id);
    if (error) throw error;
  }
};

// Saves the lift-level columns edited directly on an Aawak row or modal.
// Automatically calculates received_quantity in master units, synchronizes
// godown allocations, and backward-syncs stock ledger & indent records.
export const updateAawakLiftInfo = async ({
  delivery_id,
  item_id,
  indent_id,
  lifting_number,
  delivery_date,
  dispatch_qty_kg,
  dispatch_qty_bag,
  transporter_id,
  product_id,
  process_type,
  lr_number,
  expected_delivery_date,
  driver_phone_number,
  vehicle_number,
  remarks,
}) => {
  // Fetch existing delivery with item and product info to calculate unit conversion & backward sync
  const { data: existing, error: fetchErr } = await supabase
    .from('purchase_deliveries')
    .select(`
      delivery_id, status, item_id, indent_id, delivery_date, lifting_number, lr_number, vehicle_number, received_quantity, transporter_id,
      purchase_indent_items(
        item_id, product_id, quantity,
        purchase_indents(indent_id, process_type),
        products(product_id, name, unit, mux)
      )
    `)
    .eq('delivery_id', delivery_id)
    .single();
  if (fetchErr) throw new Error('Delivery not found.');

  const item = existing.purchase_indent_items;
  const product = item?.products;
  const pkgSize = getPackagingSize(product);
  const prodUnit = (product?.unit || '').toLowerCase();

  const liftFields = {};
  if (lifting_number !== undefined) liftFields.lifting_number = lifting_number;
  if (delivery_date !== undefined) liftFields.delivery_date = delivery_date;
  if (dispatch_qty_kg !== undefined) liftFields.dispatch_qty_kg = dispatch_qty_kg === '' ? null : Number(dispatch_qty_kg);
  if (dispatch_qty_bag !== undefined) liftFields.dispatch_qty_bag = dispatch_qty_bag === '' ? null : Number(dispatch_qty_bag);
  if (transporter_id !== undefined) liftFields.transporter_id = transporter_id || null;
  if (lr_number !== undefined) liftFields.lr_number = lr_number || null;
  if (expected_delivery_date !== undefined) liftFields.expected_delivery_date = expected_delivery_date || null;
  if (driver_phone_number !== undefined) liftFields.driver_phone_number = driver_phone_number || null;
  if (vehicle_number !== undefined) liftFields.vehicle_number = vehicle_number || null;
  if (remarks !== undefined) liftFields.remarks = remarks || null;

  // Calculate master unit received_quantity if dispatch quantities are updated
  let newMasterQty = null;
  if (dispatch_qty_kg !== undefined || dispatch_qty_bag !== undefined) {
    const numKg = dispatch_qty_kg !== undefined && dispatch_qty_kg !== '' && dispatch_qty_kg !== null ? Number(dispatch_qty_kg) : null;
    const numBag = dispatch_qty_bag !== undefined && dispatch_qty_bag !== '' && dispatch_qty_bag !== null ? Number(dispatch_qty_bag) : null;

    if (prodUnit.includes('bag')) {
      if (numBag != null) {
        newMasterQty = numBag;
      } else if (numKg != null && pkgSize > 0) {
        newMasterQty = roundQty(numKg / pkgSize);
      }
    } else {
      // Default to kg
      if (numKg != null) {
        newMasterQty = numKg;
      } else if (numBag != null && pkgSize > 0) {
        newMasterQty = roundQty(numBag * pkgSize);
      }
    }

    // Only one unit edited — keep the other in step so Qty (KG) / Qty (Bags)
    // never drift apart from each other or from the pending qty.
    if (pkgSize > 0) {
      if (numKg != null && dispatch_qty_bag === undefined) liftFields.dispatch_qty_bag = roundQty(numKg / pkgSize);
      if (numBag != null && dispatch_qty_kg === undefined) liftFields.dispatch_qty_kg = roundQty(numBag * pkgSize);
    }
  }

  if (newMasterQty != null) {
    liftFields.received_quantity = roundQty(newMasterQty);
  }

  if (Object.keys(liftFields).length > 0) {
    const { error } = await supabase.from('purchase_deliveries').update(liftFields).eq('delivery_id', delivery_id);
    if (error) throw error;
  }

  // Backward sync: update purchase_delivery_godowns qty
  if (newMasterQty != null) {
    await supabase
      .from('purchase_delivery_godowns')
      .update({ qty: roundQty(newMasterQty) })
      .eq('delivery_id', delivery_id);
  }

  // Backward sync: update stock ledger (transactions table) if active PURCHASE_IN transaction exists
  const effectiveLiftingNum = lifting_number || existing.lifting_number;
  if (effectiveLiftingNum) {
    const { data: existingTxns } = await supabase
      .from('transactions')
      .select('txn_id, qty, godown_id')
      .eq('lifting_number', effectiveLiftingNum)
      .eq('txn_type', 'PURCHASE_IN')
      .eq('is_void', false);

    if (existingTxns && existingTxns.length > 0) {
      const activeTxn = existingTxns[0];
      const txnUpdates = {};
      if (newMasterQty != null) txnUpdates.qty = roundQty(newMasterQty);
      if (delivery_date) txnUpdates.txn_date = String(delivery_date).slice(0, 10);
      if (lr_number !== undefined) txnUpdates.lr_number = lr_number || null;
      if (vehicle_number !== undefined) txnUpdates.vehicle_number = vehicle_number || null;

      if (Object.keys(txnUpdates).length > 0) {
        await supabase
          .from('transactions')
          .update(txnUpdates)
          .eq('txn_id', activeTxn.txn_id);
      }
    }
  }

  // Backward sync: update process_type on purchase_indents
  const effectiveIndentId = indent_id || existing.indent_id || item?.purchase_indents?.indent_id;
  if (process_type && effectiveIndentId) {
    const { error } = await supabase.from('purchase_indents').update({ process_type }).eq('indent_id', effectiveIndentId);
    if (error) throw error;
  }

  if (product_id && (item_id || existing.item_id)) {
    const { error } = await supabase.from('purchase_indent_items').update({ product_id }).eq('item_id', item_id || existing.item_id);
    if (error) throw error;
  }
};

export const cancelIndentItem = async (item_id) => {
  const { error } = await supabase
    .from('purchase_indent_items')
    .update({ planning_status: 'Cancelled' })
    .eq('item_id', item_id);
  if (error) throw error;
};

export const getVendorDashboardData = async (signal) => {
  const data = await fetchAllRows(() => supabase
    .from('purchase_indents')
    .select(`
      indent_id,
      indent_number,
      indent_date,
      created_by,
      is_void,
      users:created_by(full_name),
      purchase_indent_items(
        item_id,
        quantity,
        rate,
        vendor_remarks,
        planning_status,
        approval_status,
        approved_vendor_id,
        products:product_id(name, unit),
        item_vendor:vendor_id(name),
        purchase_deliveries(
          delivery_id,
          received_quantity,
          status,
          expected_delivery_date,
          remarks
        )
      )
    `)
    .eq('is_void', false)
    .order('created_at', { ascending: false })
    .abortSignal(signal));

  // approved_vendor_id has no FK to vendors, so it can't be embedded the way
  // item_vendor:vendor_id(name) above is — resolved with one lookup query
  // against the Vendor Master instead.
  const approvedVendorIds = Array.from(new Set(
    (data || []).flatMap(indent => (indent.purchase_indent_items || []).map(i => i.approved_vendor_id)).filter(Boolean)
  ));
  let approvedVendorMap = {};
  if (approvedVendorIds.length > 0) {
    const { data: approvedVendors } = await supabase
      .from('vendors')
      .select('vendor_id, name')
      .in('vendor_id', approvedVendorIds);
    approvedVendorMap = Object.fromEntries((approvedVendors || []).map(v => [v.vendor_id, v.name]));
  }

  const rows = [];
  for (const indent of data || []) {
    const indentNo = indent.indent_number || '—';
    const indentDate = indent.indent_date ? String(indent.indent_date).split('T')[0] : '—';
    const approvedBy = indent.users?.full_name || 'Admin';

    for (const item of indent.purchase_indent_items || []) {
      const vendorName = approvedVendorMap[item.approved_vendor_id] || item.item_vendor?.name || 'Unassigned Vendor';
      const productName = item.products?.name || 'Unassigned Product';
      const unit = item.products?.unit || 'Kg';
      const totalQty = Number(item.quantity || 0);

      const deliveries = item.purchase_deliveries || [];
      const liftQty = deliveries.reduce((sum, d) => sum + Number(d.received_quantity || 0), 0);
      const deliveryQty = deliveries
        .filter(d => d.status === 'Arrived' || d.status === 'Received')
        .reduce((sum, d) => sum + Number(d.received_quantity || 0), 0);
      const pendingQty = Math.max(0, totalQty - deliveryQty);

      const pendingDeliveries = deliveries.filter(d => d.status !== 'Arrived' && d.status !== 'Received');
      const expectedDate =
        pendingDeliveries.map(d => d.expected_delivery_date).filter(Boolean).sort()[0] ||
        deliveries.map(d => d.expected_delivery_date).filter(Boolean).sort()[0] ||
        '—';

      const remark = item.vendor_remarks || deliveries.map(d => d.remarks).filter(Boolean).join(', ') || '—';

      rows.push({
        id: item.item_id,
        indentId: indent.indent_id,
        indentNo,
        indentDate,
        vendorName,
        productName,
        unit,
        totalQty,
        approvedBy,
        pendingQty,
        liftQty,
        deliveryQty,
        expectedDate,
        remark,
        approvalStatus: item.approval_status || 'Pending',
      });
    }
  }

  return rows;
};

// Raw per-item purchase pipeline data for the "Ultimate IMS" reorder dashboard.
// Deliberately returns un-aggregated rows (one per indent item, each carrying
// its own deliveries) — the page groups these by product + destination godown
// itself, alongside live stock, so the grouping key stays in one place instead
// of being baked into two different service functions.
export const getReorderStatusItems = async () => {
  return fetchAllRows(() => supabase
    .from('purchase_indent_items')
    .select(`
      item_id,
      product_id,
      quantity,
      planning_status,
      approval_status,
      approved_godown_id,
      planning_date,
      expected_dispatch_date,
      purchase_indents!inner(indent_id, indent_number, is_void, process_type),
      purchase_deliveries(delivery_id, lifting_number, lr_number, status, received_quantity, expected_delivery_date, delivery_date, purchase_delivery_godowns(godown_id, qty))
    `)
    .eq('purchase_indents.is_void', false));
};
