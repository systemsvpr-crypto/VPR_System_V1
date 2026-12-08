import { useState, useEffect, useMemo, useCallback } from 'react';
import { useOwnStockTotals, StockCell } from '@/components/ProductStockPanel';
import ProductImsModal, { ImsButton } from '@/components/ProductImsModal';
import { Search, Save, ShoppingCart, Clock, History as HistoryIcon, Zap, ArrowRightLeft, ChevronLeft, ChevronRight, ChevronDown, Calendar, Package, User, Check, Trash2, LayoutGrid, LayoutList } from 'lucide-react';
import { format } from 'date-fns';
import toast from 'react-hot-toast';
import { getAllIndentItems, updateVendorSelection, getPackagingSize, deleteIndentItem } from '../../../services/purchaseService';
import { getGroupNameFromItem } from '../../../services/productGroupingService';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { Dropdown } from '@/components/ui/dropdown';
import { sanitizeQtyInput, roundQty } from '@/lib/qty';
import { canEditOrDelete } from '../../../lib/permissions';
import TableScrollSync from '@/components/TableScrollSync';
import { useConfirm } from '@/hooks/useConfirm';
import { getPageSizeOptions, resolvePageSize } from '@/lib/pagination';

const PAGE_SIZE_OPTIONS = [50, 100, 200];

// Bag <-> Kg conversion. Qty is entered in whichever unit the row's Approve
// Unit dropdown is set to (`fromUnit`, defaulting to the product's master
// unit) — whichever of Bag/Kg matches that entry unit just mirrors Qty
// as-is, the other is derived via this row's own Pkg/Bag (Mux) figure.
const convertApproveQty = (qty, fromUnit, targetUnit, pkgSize) => {
  const amount = Number(qty) || 0;
  const mux = Number(pkgSize) || 0;
  const from = (fromUnit || '').toLowerCase();
  const target = (targetUnit || from).toLowerCase();
  if (!from || target === from) return amount;
  if (from === 'bag' && target === 'kg') return mux > 0 ? amount * mux : amount;
  if (from === 'kg' && target === 'bag') return mux > 0 ? amount / mux : amount;
  return amount;
};

/* ─── indent type badge — same convention as the old Indent table ── */
const IndentTypeBadge = ({ processType }) => (
  processType === 'direct' ? (
    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] uppercase font-medium bg-amber-50 text-amber-700 border border-amber-100">
      <Zap size={10} /> Direct
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] uppercase font-medium bg-blue-50 text-blue-700 border border-blue-100">
      <ArrowRightLeft size={10} /> Process
    </span>
  )
);

// One product line's position within its own indent ("1, 2, 3...n" when an
// indent has multiple products) — built from the full raw item list so the
// number stays the same for a given item regardless of sort/filter/page.
const buildItemNoMap = (allItems) => {
  const byIndent = new Map();
  allItems.forEach(it => {
    const indentNo = it.purchase_indents?.indent_number || '—';
    if (!byIndent.has(indentNo)) byIndent.set(indentNo, []);
    byIndent.get(indentNo).push(it);
  });
  const map = new Map();
  byIndent.forEach(list => {
    [...list]
      .sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0))
      .forEach((it, idx) => map.set(it.item_id, idx + 1));
  });
  return map;
};

/**
 * Indent page — Pending / History.
 *
 * Reuses the exact same data + save pipeline as Vendor Approval
 * (purchase_indent_items.planning_status / updateVendorSelection) so nothing
 * about that workflow changes — this is just a second, item-level view of it
 * scoped to the Indent page, that also includes Direct-type items (which are
 * auto-approved/Planned right at creation, so they land straight in History).
 */
const IndentPendingHistoryTable = ({ vendors = [], user, refreshToken, toolbarExtra, searchTerm = '', onSearchChange, onDelete, groups = [] }) => {
  const confirm = useConfirm();
  const [imsProduct, setImsProduct] = useState(null); // { productId, productName } — IMS popup
  const stockTotals = useOwnStockTotals(); // Current Stock column
  const canDelete = canEditOrDelete(user);

  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [subTab, setSubTab] = useState('pending'); // 'pending' | 'history'
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(100);

  const [selectedItems, setSelectedItems] = useState(new Set());
  const [edits, setEdits] = useState({});
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [viewMode, setViewMode] = useState(() => localStorage.getItem('purchase_view_mode') || 'card');
  const [expandedIds, setExpandedIds] = useState(new Set());

  const toggleExpand = (itemId) => {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  // Reloads on mount, and again whenever the Indent page creates/edits/bulk-
  // uploads an indent (Purchase.jsx bumps refreshToken after its own
  // loadData() succeeds) — so a newly created indent's items show up here
  // without needing a manual page refresh.
  useEffect(() => { loadItems(); }, [refreshToken]);
  useEffect(() => { setCurrentPage(1); }, [searchTerm, subTab, pageSize]);

  const loadItems = async () => {
    setLoading(true);
    try {
      const data = await getAllIndentItems();
      setItems(data || []);
    } catch {
      toast.error('Failed to load indent items');
      setItems([]);
    }
    setLoading(false);
  };

  const vendorOptions = useMemo(() =>
    vendors.map(v => ({ value: v.vendor_id, label: v.name })),
    [vendors],
  );

  const itemNoMap = useMemo(() => buildItemNoMap(items), [items]);

  const pendingItems = useMemo(() =>
    items.filter(i => i.planning_status !== 'Planned'),
    [items],
  );
  const historyItems = useMemo(() =>
    items.filter(i => i.planning_status === 'Planned'),
    [items],
  );

  const baseList = subTab === 'pending' ? pendingItems : historyItems;

  const filteredItems = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    if (!term) return baseList;
    return baseList.filter(item => {
      const indent = item.purchase_indents || {};
      const groupName = getGroupNameFromItem(item, groups);
      return (
        indent.indent_number?.toLowerCase().includes(term) ||
        item.products?.name?.toLowerCase().includes(term) ||
        (groupName && groupName !== '—' && groupName.toLowerCase().includes(term)) ||
        indent.vendors?.name?.toLowerCase().includes(term)
      );
    });
  }, [baseList, searchTerm, groups]);

  const pageSizeOptions = getPageSizeOptions(filteredItems.length, PAGE_SIZE_OPTIONS);
  const effectivePageSize = resolvePageSize(pageSize, filteredItems.length, PAGE_SIZE_OPTIONS);
  const totalPages = Math.max(1, Math.ceil(filteredItems.length / effectivePageSize));
  const currentItems = useMemo(() => {
    const start = (currentPage - 1) * effectivePageSize;
    return filteredItems.slice(start, start + effectivePageSize);
  }, [filteredItems, currentPage, effectivePageSize]);

  const getValue = useCallback((item, field) => {
    const edit = edits[item.item_id];
    if (edit && edit[field] !== undefined) return edit[field];
    if (field === 'vendor_id') return item.vendor_id || item.purchase_indents?.vendor_id || '';
    if (field === 'rate') return item.rate ? String(item.rate) : '';
    if (field === 'quantity') return String(item.quantity ?? '');
    if (field === 'planning_date') return item.planning_date || '';
    if (field === 'vendor_remarks') return item.vendor_remarks || '';
    // Approve Unit defaults to the product's master unit; Qty (raw, as
    // typed in that unit) defaults to whatever was saved before, falling
    // back to the item's current quantity for rows that predate this
    // feature (or haven't been approved yet).
    if (field === 'approve_unit') return item.approve_unit || (item.products?.unit || '').toLowerCase();
    if (field === 'approve_unit_qty') return item.approve_unit_qty != null ? String(item.approve_unit_qty) : String(item.quantity ?? '');
    return '';
  }, [edits]);

  // Approved Qty is auto-calculated from the Approve Unit + Qty inputs,
  // converted into the product's master unit via that product's Pkg/Bag
  // (Mux) figure — this is what actually gets saved as quantity (the value
  // that drives the rest of the purchase pipeline).
  const getApprovedQtyPreview = useCallback((item) => {
    const masterUnit = (item.products?.unit || '').toLowerCase();
    const pkgSize = getPackagingSize(item.products);
    const approveUnit = getValue(item, 'approve_unit');
    const qty = getValue(item, 'approve_unit_qty');
    return roundQty(convertApproveQty(qty, approveUnit, masterUnit, pkgSize));
  }, [getValue]);

  // The *first* time Vendor or Expected Delivery Date is set while multiple
  // rows are checked, it fills in every other checked row too — a
  // convenience for planning a batch of rows the same way in one go (one
  // indent is usually one vendor, one delivery date). But once any row in
  // that selection already has its own value for the field (i.e. the batch
  // has already been filled, or someone typed different values into
  // different rows), further edits only apply to the one row being edited —
  // so a row can be corrected individually afterwards without dragging the
  // rest of the selection along with it.
  //
  // Rate, Approved Qty, and Remarks never broadcast this way (see
  // setItemField below) — those are per-product and almost always differ
  // row to row, even on the first edit.
  const setFieldForSelected = (item, field, value) => {
    setEdits(prev => {
      const targets = new Set(selectedItems);
      targets.add(item.item_id);
      const alreadyDiverged = Array.from(targets).some(id => prev[id]?.[field] !== undefined);
      const next = { ...prev };
      if (alreadyDiverged) {
        next[item.item_id] = { ...next[item.item_id], [field]: value };
      } else {
        targets.forEach(id => { next[id] = { ...next[id], [field]: value }; });
      }
      return next;
    });
  };

  // Rate and Approved Qty are per-product, never shared across rows — even
  // on the very first edit — since two different products on the same
  // indent almost always have different rates/quantities. Always scoped to
  // just the row being edited, unlike Vendor/Date above.
  const setItemField = (item, field, value) => {
    setEdits(prev => ({ ...prev, [item.item_id]: { ...prev[item.item_id], [field]: value } }));
  };

  // Free-text fields (Remarks): typing on a checked row writes the same text
  // into every checked row, on every keystroke. An unchecked row edits only itself.
  const setTextForSelected = (item, field, value) => {
    if (!selectedItems.has(item.item_id)) {
      setItemField(item, field, value);
      return;
    }
    setEdits(prev => {
      const next = { ...prev };
      selectedItems.forEach(id => { next[id] = { ...next[id], [field]: value }; });
      return next;
    });
  };

  // Switching Approve Unit re-bases whatever Qty is currently showing into
  // the newly picked unit (e.g. 20 bags becomes 640 when switching to Kg)
  // so a stale number typed in the old unit doesn't linger under a new one.
  const handleApproveUnitChange = (item, newUnit) => {
    const currentUnit = getValue(item, 'approve_unit');
    const currentQty = getValue(item, 'approve_unit_qty');
    const pkgSize = getPackagingSize(item.products);
    const requantified = convertApproveQty(currentQty, currentUnit, newUnit, pkgSize);
    setEdits(prev => ({
      ...prev,
      [item.item_id]: {
        ...prev[item.item_id],
        approve_unit: newUnit,
        approve_unit_qty: requantified ? String(roundQty(requantified)) : '',
      },
    }));
  };

  const toggleSelect = (itemId) => {
    setSelectedItems(prev => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  const toggleSelectAll = () => {
    const ids = currentItems.map(i => i.item_id);
    const allSelected = ids.length > 0 && ids.every(id => selectedItems.has(id));
    if (allSelected) {
      setSelectedItems(prev => { const n = new Set(prev); ids.forEach(id => n.delete(id)); return n; });
    } else {
      setSelectedItems(prev => { const n = new Set(prev); ids.forEach(id => n.add(id)); return n; });
    }
  };

  const selectedCount = selectedItems.size;

  const saveSelected = async () => {
    if (selectedCount === 0) { toast.error('No rows selected.'); return; }
    setSaving(true);
    // Only rows that actually save drop out of selection/edits — a row that
    // fails validation (or the API call itself) stays checked with whatever
    // was typed still in place, so the user just fixes that one field and
    // retries instead of redoing the whole row.
    const savedIds = new Set();
    for (const itemId of selectedItems) {
      const item = items.find(i => i.item_id === itemId);
      if (!item) continue;
      const edit = edits[itemId] || {};
      const label = item.purchase_indents?.indent_number || itemId;

      // Approved Qty is always the product's real master-unit figure,
      // regardless of which unit Qty was actually typed in — see
      // getApprovedQtyPreview (same conversion, computed live on screen).
      const approveUnit = getValue(item, 'approve_unit');
      const approveUnitQty = getValue(item, 'approve_unit_qty');
      const approveQty = getApprovedQtyPreview(item);

      // approval_status / approved_by are deliberately not set here — this
      // screen is planning (choosing vendor/rate/qty/date), not the final
      // approval sign-off. That's a separate, later step on the Approval tab.
      const payload = {
        vendor_id: edit.vendor_id !== undefined ? edit.vendor_id : (item.vendor_id || item.purchase_indents?.vendor_id || null),
        approved_godown_id: item.approved_godown_id || item.purchase_indents?.godown_id || null,
        rate: edit.rate !== undefined ? Number(edit.rate) : Number(item.rate || 0),
        quantity: approveQty,
        approve_unit: approveUnit,
        approve_unit_qty: Number(approveUnitQty) || 0,
        approve_qty: approveQty,
        planning_date: edit.planning_date !== undefined ? edit.planning_date : item.planning_date,
        vendor_remarks: edit.vendor_remarks !== undefined ? edit.vendor_remarks : item.vendor_remarks,
        planning_status: 'Planned',
      };

      if (!payload.vendor_id) { toast.error(`${label}: select a vendor.`); continue; }
      if (!payload.rate) { toast.error(`${label}: enter a rate.`); continue; }
      if (!payload.quantity || payload.quantity <= 0) { toast.error(`${label}: enter a valid approved qty.`); continue; }
      if (!payload.planning_date) { toast.error(`${label}: select an expected delivery date.`); continue; }

      try {
        await updateVendorSelection(itemId, payload);
        savedIds.add(itemId);
      } catch (err) {
        toast.error(`Failed for ${label}: ${err.message}`);
      }
    }
    setSaving(false);
    setSelectedItems(prev => { const next = new Set(prev); savedIds.forEach(id => next.delete(id)); return next; });
    setEdits(prev => { const next = { ...prev }; savedIds.forEach(id => { delete next[id]; }); return next; });
    if (savedIds.size > 0) {
      toast.success(`${savedIds.size} item${savedIds.size !== 1 ? 's' : ''} saved.`);
      await loadItems();
    }
  };

  const handleDeleteRow = async (item) => {
    if (!canDelete) {
      toast.error('You do not have permission to delete indent items');
      return;
    }
    const pName = item.products?.name || 'this product';
    const iNum = item.purchase_indents?.indent_number || '';
    if (!(await confirm(`Permanently delete "${pName}"${iNum ? ` from indent "${iNum}"` : ''}? This cannot be undone.`))) return;
    try {
      if (onDelete) {
        await onDelete([item]);
      } else {
        await deleteIndentItem(item.item_id);
        toast.success('Indent item deleted');
        await loadItems();
      }
    } catch (err) {
      toast.error(err.message || 'Failed to delete item');
    }
  };

  // Bulk delete for the checkbox selection — each selected row's own item
  // gets removed individually (not the whole indent), same as the old
  // per-row delete button did. Confirms once for the whole batch rather than
  // once per row.
  const deleteSelected = async () => {
    if (!canDelete) {
      toast.error('You do not have permission to delete indent items');
      return;
    }
    if (selectedCount === 0) { toast.error('No rows selected.'); return; }
    if (!(await confirm(`Permanently delete ${selectedCount} selected item${selectedCount !== 1 ? 's' : ''}? This cannot be undone.`))) return;
    setDeleting(true);
    const toDelete = items.filter(i => selectedItems.has(i.item_id));
    try {
      if (onDelete) {
        await onDelete(toDelete);
      } else {
        for (const item of toDelete) {
          await deleteIndentItem(item.item_id);
        }
        toast.success(`${toDelete.length} item${toDelete.length !== 1 ? 's' : ''} deleted`);
        await loadItems();
      }
      setSelectedItems(new Set());
    } catch (err) {
      toast.error(err.message || 'Failed to delete items');
    } finally {
      setDeleting(false);
    }
  };

  const isEmpty = filteredItems.length === 0;

  return (
    <div className="flex flex-col gap-4 flex-1">
      {/* Everything in one wrapping row: indent-level filters/actions (passed
          in from Purchase.jsx) + Pending/History toggle + search + Save. */}
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <div className="flex items-center gap-1 shrink-0">
          {[
            { id: 'pending', label: 'Pending', icon: Clock, count: pendingItems.length },
            { id: 'history', label: 'History', icon: HistoryIcon, count: historyItems.length },
          ].map(f => (
            <button key={f.id} type="button"
              onClick={() => { setSubTab(f.id); setSelectedItems(new Set()); setEdits({}); }}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-all flex items-center gap-1.5 ${
                subTab === f.id
                  ? 'bg-primary/10 text-primary'
                  : 'text-slate-500 hover:bg-slate-50 hover:text-slate-700'
              }`}>
              <f.icon size={14} />
              {f.label}
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${
                subTab === f.id ? 'bg-primary/15 text-primary' : 'bg-slate-100 text-slate-500'
              }`}>
                {f.count}
              </span>
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-60 lg:w-64 min-w-[180px]">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 z-10" size={16} />
          <Input type="text" placeholder="Search indent no., product, vendor..." className="pl-9 h-9 text-xs w-full"
            value={searchTerm} onChange={(e) => onSearchChange?.(e.target.value)} />
        </div>

        {toolbarExtra}

        {/* View Mode Switcher */}
        <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200 shrink-0">
          <button
            type="button"
            onClick={() => { setViewMode('card'); localStorage.setItem('purchase_view_mode', 'card'); }}
            className={`px-2.5 py-1.5 rounded-md transition-all flex items-center gap-1 text-xs font-medium ${
              viewMode === 'card' ? 'bg-white text-primary shadow-xs' : 'text-slate-500 hover:text-slate-800'
            }`}
            title="Card View"
          >
            <LayoutGrid size={14} />
            <span className="hidden sm:inline">Cards</span>
          </button>
          <button
            type="button"
            onClick={() => { setViewMode('table'); localStorage.setItem('purchase_view_mode', 'table'); }}
            className={`px-2.5 py-1.5 rounded-md transition-all flex items-center gap-1 text-xs font-medium ${
              viewMode === 'table' ? 'bg-white text-primary shadow-xs' : 'text-slate-500 hover:text-slate-800'
            }`}
            title="Table View"
          >
            <LayoutList size={14} />
            <span className="hidden sm:inline">Table</span>
          </button>
        </div>

        {canDelete && selectedCount > 0 && (
          <Button size="sm" variant="outline" onClick={deleteSelected} disabled={deleting || saving}
            className="gap-1.5 text-xs h-9 w-full sm:w-auto shrink-0 text-red-600 border-red-200 hover:bg-red-50 hover:text-red-700">
            {deleting ? (
              <div className="animate-spin rounded-full h-3.5 w-3.5 border-t-2 border-b-2 border-red-600" />
            ) : (
              <Trash2 size={14} />
            )}
            Delete Selected ({selectedCount})
          </Button>
        )}

        {subTab === 'pending' && (
          <Button size="sm" onClick={saveSelected} disabled={saving || selectedCount === 0}
            className="gap-1.5 text-xs h-9 w-full sm:w-auto shrink-0">
            {saving ? (
              <div className="animate-spin rounded-full h-3.5 w-3.5 border-t-2 border-b-2 border-white" />
            ) : (
              <Save size={14} />
            )}
            Save
          </Button>
        )}
      </div>

      {loading ? (
        <div className="bg-white rounded-xl border border-slate-200 p-12 text-center">
          <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-primary mx-auto mb-3" />
          <p className="text-sm text-slate-400">Loading indent items...</p>
        </div>
      ) : (
        <div className="bg-white rounded-xl border border-slate-200 flex flex-col">
          {/* ── Sub-header bar with Select All Checkbox & Count (same as Sales Dispatch Planning) ── */}
          <div className="flex items-center justify-between px-4 py-2.5 bg-slate-50 border-b border-slate-100 text-[11px] text-slate-500 flex-wrap shrink-0">
            <div className="flex items-center gap-2">
              <span className="font-medium text-slate-600">
                {filteredItems.length} item{filteredItems.length !== 1 ? 's' : ''}
              </span>
              {selectedCount > 0 && (
                <span className="text-primary font-semibold">({selectedCount} selected)</span>
              )}
            </div>
            <label className="flex items-center gap-1.5 text-xs font-medium text-slate-600 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={currentItems.length > 0 && currentItems.every(i => selectedItems.has(i.item_id))}
                onChange={toggleSelectAll}
                className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer"
              />
              <span>Select All</span>
            </label>
          </div>

          {viewMode === 'card' ? (
            <div className="p-3 bg-slate-50/50 flex flex-col gap-2">
              {isEmpty ? (
                <div className="p-12 text-center">
                  <div className="w-16 h-16 rounded-2xl bg-slate-50 flex items-center justify-center mx-auto mb-4 border border-slate-100">
                    <ShoppingCart size={32} className="text-slate-300" />
                  </div>
                  <h3 className="text-base font-semibold text-slate-600 mb-1">
                    {subTab === 'pending' ? 'No Pending Items' : 'No History Found'}
                  </h3>
                  <p className="text-sm text-slate-400">
                    {searchTerm
                      ? 'No items match your search.'
                      : subTab === 'pending'
                      ? 'All indent items have been approved.'
                      : 'Approved indent items will appear here.'}
                  </p>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {currentItems.map(item => {
                    const indent = item.purchase_indents || {};
                    const selected = selectedItems.has(item.item_id);
                    const isExpanded = expandedIds.has(item.item_id);
                    const vendorName = vendors.find(v => v.vendor_id === item.vendor_id)?.name
                      || indent.vendors?.name || '—';
                    const approvedQtyPreview = getApprovedQtyPreview(item);
                    const indentQty = Number(item.indent_qty ?? item.quantity ?? 0);
                    const apprQty = Number(subTab === 'history' ? (item.quantity ?? indentQty) : (approvedQtyPreview || indentQty));
                    const rateVal = Number(item.rate || getValue(item, 'rate') || 0);

                    return (
                      <div
                        key={item.item_id}
                        className={`bg-white rounded-xl border border-slate-200/90 shadow-2xs hover:shadow-xs transition-all overflow-hidden flex flex-col border-l-[3.5px] ${
                          subTab === 'history' ? 'border-l-emerald-500' : 'border-l-amber-500'
                        } ${selected ? 'ring-2 ring-primary/20 border-primary' : ''}`}
                      >
                        {/* Main Compact 1-Card Row */}
                        <div className="py-2.5 px-3.5 flex flex-col xl:flex-row items-stretch xl:items-center justify-between gap-3">
                          {/* Left Column: Checkbox, Status Badge, Indent No, Date */}
                          <div className="flex items-center gap-2.5 shrink-0 min-w-[155px]">
                            <input
                              type="checkbox"
                              checked={selected}
                              onChange={() => toggleSelect(item.item_id)}
                              className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer shrink-0 mt-0.5"
                            />
                            <div className="flex flex-col gap-1">
                              <div>
                                {subTab === 'history' ? (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 leading-none">
                                    <Check size={10} className="stroke-[3]" /> Approved
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200 leading-none">
                                    <Clock size={10} className="stroke-[2.5]" /> Pending
                                  </span>
                                )}
                              </div>
                              <div className="text-sm sm:text-base font-bold text-slate-900 tracking-tight leading-tight">
                                {indent.indent_number || '—'}
                              </div>
                              <div className="flex items-center gap-1 text-[11px] text-slate-500 font-medium whitespace-nowrap leading-none">
                                <Calendar size={11} className="text-slate-400 shrink-0" />
                                <span>Date: {indent.indent_date ? format(new Date(indent.indent_date), 'dd MMM yyyy') : '—'}</span>
                              </div>
                            </div>
                          </div>

                          {/* Vertical Divider */}
                          <div className="hidden xl:block w-px self-stretch bg-slate-200/70 my-0.5" />

                          {/* Middle Column: Product Avatar, Name, Packaging, Metadata */}
                          <div className="flex-1 min-w-0 flex flex-col justify-center gap-1.5">
                            <div className="flex items-center gap-2.5">
                              <div className="w-9 h-9 rounded-lg bg-slate-100 border border-slate-200/80 flex items-center justify-center shrink-0 shadow-2xs overflow-hidden">
                                {item.products?.image_url ? (
                                  <img src={item.products.image_url} alt={item.products?.name} className="w-full h-full object-cover" />
                                ) : (
                                  <div className="w-full h-full bg-gradient-to-br from-slate-50 to-slate-200 flex items-center justify-center text-slate-500 font-bold text-xs">
                                    <Package size={18} className="text-slate-400" />
                                  </div>
                                )}
                              </div>
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="font-bold text-slate-900 text-xs sm:text-sm truncate" title={item.products?.name}>
                                    {item.products?.name || '—'}
                                  </span>
                                  {item.product_id && <ImsButton compact onClick={() => setImsProduct({ productId: item.product_id, productName: item.products?.name })} />}
                                  {indent.process_type && (
                                    <IndentTypeBadge processType={indent.process_type} />
                                  )}
                                  {indent.departments?.name && (
                                    <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-600 border border-slate-200 leading-none">
                                      {indent.departments.name}
                                    </span>
                                  )}
                                </div>
                                <div className="text-[11px] text-slate-400 font-medium leading-tight">
                                  {item.products?.packaging_size ? `${item.products.packaging_size} Kg` : (item.products?.unit || '')}
                                </div>
                              </div>
                            </div>

                            {/* Metadata Row: Vendor, Rate, Exp Date */}
                            <div className="flex items-center gap-x-4 gap-y-1 flex-wrap text-[11px]">
                              <div className="flex items-center gap-1 text-slate-600">
                                <User size={12} className="text-slate-400 shrink-0" />
                                <span className="text-slate-400">Vendor:</span>
                                <span className="font-medium text-slate-700 truncate max-w-[140px]" title={vendorName}>{vendorName || 'Not selected'}</span>
                              </div>
                              {rateVal > 0 && (
                                <div className="flex items-center gap-1 text-slate-600">
                                  <span className="text-slate-400">Rate:</span>
                                  <span className="font-semibold text-slate-800">₹{rateVal.toFixed(2)}</span>
                                </div>
                              )}
                              {item.planning_date && (
                                <div className="flex items-center gap-1 text-slate-600">
                                  <Calendar size={12} className="text-slate-400 shrink-0" />
                                  <span className="text-slate-400">Del. Date:</span>
                                  <span className="font-medium text-slate-700">{format(new Date(item.planning_date), 'dd/MM/yyyy')}</span>
                                </div>
                              )}
                            </div>
                          </div>

                          {/* Right Column: Qty Box with Progress Bar + Expand / Actions */}
                          <div className="flex items-center justify-between xl:justify-end gap-3 shrink-0">
                            {/* Quantities Box */}
                            <div className="py-1.5 px-3 rounded-lg border flex flex-col justify-between gap-1.5 min-w-[170px] sm:min-w-[190px] shrink-0 bg-amber-50/50 border-amber-200/70">
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5">
                                  <div className="w-5 h-5 rounded bg-white/90 border border-slate-200/60 flex items-center justify-center shrink-0">
                                    <Package size={11} className="text-amber-600" />
                                  </div>
                                  <span className="font-bold text-slate-900 text-xs">
                                    {apprQty} / {indentQty} {item.products?.unit || 'Kg'}
                                  </span>
                                </div>
                                <span className="text-[10px] font-semibold text-amber-700 leading-none">
                                  {subTab === 'history' ? 'Approved' : 'Indent Qty'}
                                </span>
                              </div>

                              <div className="w-full h-1.5 rounded-full bg-slate-200/80 overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-amber-500 transition-all duration-300"
                                  style={{
                                    width: `${indentQty > 0 ? Math.min(100, Math.round((apprQty / indentQty) * 100)) : 0}%`,
                                  }}
                                />
                              </div>
                            </div>

                            {/* Actions / Drawer Toggle */}
                            <div className="flex items-center gap-1.5">
                              {subTab === 'pending' && (
                                <Button
                                  variant={isExpanded ? 'secondary' : 'outline'}
                                  size="sm"
                                  type="button"
                                  onClick={() => toggleExpand(item.item_id)}
                                  className={`h-7 px-2.5 text-xs font-semibold gap-1 rounded-md transition-all ${
                                    isExpanded ? 'bg-slate-200 text-slate-800' : 'bg-white hover:bg-slate-50 text-slate-700 border-slate-200'
                                  }`}
                                >
                                  <span>{isExpanded ? 'Hide' : 'Configure'}</span>
                                  <ChevronDown size={13} className={`transition-transform duration-200 ${isExpanded ? 'rotate-180' : ''}`} />
                                </Button>
                              )}
                              {canDelete && (
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  type="button"
                                  title="Delete Row"
                                  onClick={() => handleDeleteRow(item)}
                                  className="p-1 h-7 w-7 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg shrink-0"
                                >
                                  <Trash2 size={13} />
                                </Button>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* Collapsible Pending Controls Drawer */}
                        {subTab === 'pending' && isExpanded && (
                          <div className="p-3 bg-slate-50/80 border-t border-slate-200/80 flex flex-col gap-2.5">
                            <div>
                              <label className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1">Vendor</label>
                              <Dropdown
                                value={getValue(item, 'vendor_id')}
                                onValueChange={(v) => setFieldForSelected(item, 'vendor_id', v)}
                                options={vendorOptions}
                                placeholder="Select vendor..."
                                searchPlaceholder="Search vendors..."
                                align="start"
                                className="h-8 text-xs w-full bg-white"
                              />
                            </div>
                            <div className="grid grid-cols-12 gap-2">
                              <div className="col-span-6 sm:col-span-3">
                                <label className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1">Rate (₹)</label>
                                <Input
                                  type="text"
                                  inputMode="decimal"
                                  placeholder="0.00"
                                  value={getValue(item, 'rate')}
                                  onChange={(e) => {
                                    let val = e.target.value.replace(/[^0-9.]/g, '');
                                    const parts = val.split('.');
                                    if (parts.length > 2) val = parts[0] + '.' + parts.slice(1).join('');
                                    setItemField(item, 'rate', val);
                                  }}
                                  className="h-8 text-xs font-medium text-center bg-white"
                                />
                              </div>
                              <div className="col-span-6 sm:col-span-3">
                                <label className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1">Approve Unit</label>
                                <select
                                  value={getValue(item, 'approve_unit')}
                                  onChange={(e) => handleApproveUnitChange(item, e.target.value)}
                                  className="w-full h-8 text-xs px-2 rounded-md border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-primary/30"
                                >
                                  <option value="bag">BAG</option>
                                  <option value="kg">KG</option>
                                </select>
                              </div>
                              <div className="col-span-6 sm:col-span-3">
                                <label className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1">Qty ({getValue(item, 'approve_unit') || 'unit'})</label>
                                <Input
                                  type="text"
                                  inputMode="decimal"
                                  placeholder="Qty"
                                  value={getValue(item, 'approve_unit_qty')}
                                  onChange={(e) => setItemField(item, 'approve_unit_qty', sanitizeQtyInput(e.target.value))}
                                  className="h-8 text-xs font-medium text-center bg-white"
                                />
                              </div>
                              <div className="col-span-6 sm:col-span-3">
                                <label className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1 truncate">Appr. Qty ({item.products?.unit || 'master'})</label>
                                <div className="h-8 px-2.5 rounded-md bg-emerald-50 border border-emerald-100 flex items-center justify-center font-bold text-xs text-emerald-700">
                                  {approvedQtyPreview || '—'}
                                </div>
                              </div>
                            </div>
                            <div className="grid grid-cols-12 gap-2">
                              <div className="col-span-12 sm:col-span-6">
                                <label className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1">Delivery Date</label>
                                <DatePicker
                                  value={getValue(item, 'planning_date')}
                                  onChange={(e) => setFieldForSelected(item, 'planning_date', e.target.value)}
                                  placeholder="Select date..."
                                  className="h-8 text-xs w-full bg-white"
                                />
                              </div>
                              <div className="col-span-12 sm:col-span-6">
                                <label className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1">Remarks</label>
                                <Input
                                  type="text"
                                  placeholder="Remarks..."
                                  value={getValue(item, 'vendor_remarks')}
                                  onChange={(e) => setTextForSelected(item, 'vendor_remarks', e.target.value)}
                                  className="h-8 text-xs w-full bg-white"
                                />
                              </div>
                            </div>
                          </div>
                        )}

                        {subTab === 'history' && item.vendor_remarks && (
                          <div className="px-3.5 py-1.5 bg-slate-50 border-t border-slate-100 text-[11px] text-slate-500 italic">
                            "{item.vendor_remarks}"
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <TableScrollSync>
              <table className="w-full text-sm relative [&_td]:align-middle">
                <thead>
                  <tr className="bg-blue-50 border-b border-slate-200">
                    <th className="w-16 px-2 py-3 text-center">
                      <div className="flex items-center justify-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={currentItems.length > 0 && currentItems.every(i => selectedItems.has(i.item_id))}
                          onChange={toggleSelectAll}
                          className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer"
                          title="Select all"
                        />
                        {canDelete && <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Action</span>}
                      </div>
                    </th>
                    <th className="text-center px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Indent Date</th>
                    <th className="text-center px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Indent Number</th>
                    <th className="sticky left-0 z-20 bg-blue-50 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)] text-center px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap min-w-[220px]">Product Name</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">IMS</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Current Stock</th>
                    <th className="text-center px-4 py-3 text-xs font-semibold text-slate-900 uppercase tracking-wider whitespace-nowrap">Indent Qty</th>
                    <th className="text-center px-4 py-3 text-xs font-semibold text-primary uppercase tracking-wider whitespace-nowrap min-w-[160px]">Vendor Name</th>
                    <th className="text-center px-4 py-3 text-xs font-semibold text-primary uppercase tracking-wider whitespace-nowrap min-w-[100px]">Rate</th>
                    <th className="text-center px-4 py-3 text-xs font-semibold text-primary uppercase tracking-wider whitespace-nowrap min-w-[100px]">Approve Unit</th>
                    <th className="text-center px-4 py-3 text-xs font-semibold text-primary uppercase tracking-wider whitespace-nowrap min-w-[100px]">Qty</th>
                    <th className="text-center px-4 py-3 text-xs font-semibold text-emerald-600 uppercase tracking-wider whitespace-nowrap min-w-[100px]">Approved Qty</th>
                    <th className="text-center px-4 py-3 text-xs font-semibold text-primary uppercase tracking-wider whitespace-nowrap min-w-[150px]">Expected Delivery Date</th>
                    <th className="text-center px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap min-w-[130px]">Remarks</th>
                    <th className="text-center px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Indent Type</th>
                    <th className="text-center px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Items</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {isEmpty && (
                    <tr>
                      <td colSpan="16" className="p-12 text-center">
                        <div className="w-16 h-16 rounded-2xl bg-slate-50 flex items-center justify-center mx-auto mb-4 border border-slate-100">
                          <ShoppingCart size={32} className="text-slate-300" />
                        </div>
                        <h3 className="text-base font-semibold text-slate-600 mb-1">
                          {subTab === 'pending' ? 'No Pending Items' : 'No History Found'}
                        </h3>
                        <p className="text-sm text-slate-400">
                          {searchTerm
                            ? 'No items match your search.'
                            : subTab === 'pending'
                            ? 'All indent items have been approved.'
                            : 'Approved indent items will appear here.'}
                        </p>
                      </td>
                    </tr>
                  )}
                  {currentItems.map(item => {
                    const indent = item.purchase_indents || {};
                    const selected = selectedItems.has(item.item_id);
                    const vendorName = vendors.find(v => v.vendor_id === item.vendor_id)?.name
                      || indent.vendors?.name || '—';
                    const approvedQtyPreview = getApprovedQtyPreview(item);
                    return (
                      <tr key={item.item_id} className={`group hover:bg-slate-50 transition-colors ${selected ? 'bg-primary/5' : ''}`}>
                        <td className="px-2 py-3 text-center whitespace-nowrap">
                          <div className="flex items-center justify-center gap-1.5">
                            <input
                              type="checkbox"
                              checked={selected}
                              onChange={() => toggleSelect(item.item_id)}
                              className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer"
                            />
                            {canDelete && (
                              <Button
                                variant="ghost"
                                size="icon"
                                type="button"
                                title="Delete Row"
                                onClick={() => handleDeleteRow(item)}
                                className="p-1 h-7 w-7 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-all"
                              >
                                <Trash2 size={14} />
                              </Button>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-center text-slate-600">
                          {indent.indent_date ? format(new Date(indent.indent_date), 'dd/MM/yyyy') : '—'}
                        </td>
                        <td className="px-4 py-3 text-center font-medium text-slate-800">{indent.indent_number || '—'}</td>
                        <td className={`sticky left-0 z-[4] shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)] px-4 py-3 text-center whitespace-nowrap ${selected ? 'bg-sky-50' : 'bg-white group-hover:bg-slate-50'}`}>
                          <span className="font-medium text-slate-800">{item.products?.name || '—'}</span>{' '}
                          <span className="text-[10px] text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded uppercase font-medium">{item.products?.unit || '—'}</span>
                        </td>
                        <td className="px-3 py-3 text-center whitespace-nowrap">
                          {item.product_id ? <ImsButton onClick={() => setImsProduct({ productId: item.product_id, productName: item.products?.name })} /> : '—'}
                        </td>
                        <StockCell totals={stockTotals} productId={item.product_id} />
                        <td className="px-4 py-3 text-center font-medium text-slate-800">
                          {item.indent_qty ?? item.quantity ?? '—'}
                        </td>

                        {subTab === 'pending' ? (
                          <>
                            <td className="px-4 py-3 min-w-[160px] text-center">
                              <Dropdown value={getValue(item, 'vendor_id')}
                                onValueChange={(v) => setFieldForSelected(item, 'vendor_id', v)}
                                options={vendorOptions} placeholder="Select vendor..."
                                searchPlaceholder="Search vendors..." align="start"
                                className="h-8 text-xs" />
                            </td>
                            <td className="px-4 py-3">
                              <Input type="text" inputMode="decimal" placeholder="Rate"
                                value={getValue(item, 'rate')}
                                onChange={(e) => {
                                  let val = e.target.value.replace(/[^0-9.]/g, '');
                                  const parts = val.split('.');
                                  if (parts.length > 2) val = parts[0] + '.' + parts.slice(1).join('');
                                  setItemField(item, 'rate', val);
                                }}
                                className="h-8 text-xs text-center" />
                            </td>
                            <td className="px-4 py-3">
                              <select
                                value={getValue(item, 'approve_unit')}
                                onChange={(e) => handleApproveUnitChange(item, e.target.value)}
                                className="w-full h-8 text-xs px-2 rounded-md border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-primary/30"
                              >
                                <option value="bag">BAG</option>
                                <option value="kg">KG</option>
                              </select>
                            </td>
                            <td className="px-4 py-3">
                              <div className="w-20 mx-auto">
                                <Input type="text" inputMode="decimal" placeholder="Qty"
                                  value={getValue(item, 'approve_unit_qty')}
                                  onChange={(e) => setItemField(item, 'approve_unit_qty', sanitizeQtyInput(e.target.value))}
                                  className="h-8 text-xs text-center" />
                              </div>
                            </td>
                            <td className="px-4 py-3 text-center font-semibold text-emerald-600 tabular-nums">
                              {approvedQtyPreview || <span className="text-slate-300">—</span>}
                            </td>
                            <td className="px-4 py-3 min-w-[150px] text-center">
                              <DatePicker value={getValue(item, 'planning_date')}
                                onChange={(e) => setFieldForSelected(item, 'planning_date', e.target.value)}
                                placeholder="Select date..." className="h-8 text-xs" />
                            </td>
                            <td className="px-4 py-3 min-w-[130px] text-center">
                              <Input type="text" placeholder="Remarks"
                                value={getValue(item, 'vendor_remarks')}
                                onChange={(e) => setTextForSelected(item, 'vendor_remarks', e.target.value)}
                                className="h-8 text-xs text-center" />
                            </td>
                          </>
                        ) : (
                          <>
                            <td className="px-4 py-3 text-center text-slate-700 font-medium">{vendorName}</td>
                            <td className="px-4 py-3 text-center text-slate-600 tabular-nums">
                              {item.rate ? `₹${Number(item.rate).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '—'}
                            </td>
                            <td className="px-4 py-3 text-center text-slate-500 uppercase text-xs">{item.approve_unit || '—'}</td>
                            <td className="px-4 py-3 text-center text-slate-600 tabular-nums">{item.approve_unit_qty ?? '—'}</td>
                            <td className="px-4 py-3 text-center font-semibold text-emerald-600 tabular-nums">{item.quantity ?? '—'}</td>
                            <td className="px-4 py-3 text-center text-slate-600">
                              {item.planning_date ? format(new Date(item.planning_date), 'dd/MM/yyyy') : '—'}
                            </td>
                            <td className="px-4 py-3 text-center text-slate-600">{item.vendor_remarks || '—'}</td>
                          </>
                        )}
                        <td className="px-4 py-3 text-center"><IndentTypeBadge processType={indent.process_type} /></td>
                        <td className="px-4 py-3 text-center">
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-blue-50 text-blue-700 border border-blue-100">
                            {itemNoMap.get(item.item_id) || '—'}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </TableScrollSync>
          )}

          <div className="shrink-0 px-4 py-3 border-t border-slate-100 bg-blue-50 flex flex-col sm:flex-row items-center justify-between gap-3 rounded-b-xl">
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-500">Rows per page:</span>
              <select
                value={effectivePageSize}
                onChange={(e) => setPageSize(Number(e.target.value))}
                className="border border-slate-300 rounded-md px-2 py-1 focus:outline-none focus:border-primary bg-white font-medium text-xs shadow-sm"
              >
                {pageSizeOptions.map((val) => (
                  <option key={val} value={val}>{val}</option>
                ))}
              </select>
              <span className="text-xs text-slate-500 whitespace-nowrap">
                {filteredItems.length > 0 ? (currentPage - 1) * effectivePageSize + 1 : 0}-{Math.min(currentPage * effectivePageSize, filteredItems.length)} of {filteredItems.length} items
              </span>
            </div>

            <div className="flex items-center gap-3">
              <button
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                disabled={currentPage === 1}
                className="p-1.5 border border-slate-300 rounded-md bg-white disabled:opacity-50 disabled:cursor-not-allowed hover:bg-slate-50 transition-colors flex items-center justify-center text-primary"
              >
                <ChevronLeft size={16} strokeWidth={2.5} />
              </button>
              <span className="text-xs font-semibold text-slate-600">
                Page {currentPage} of {totalPages}
              </span>
              <button
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                disabled={currentPage === totalPages}
                className="p-1.5 border border-slate-300 rounded-md bg-white disabled:opacity-50 disabled:cursor-not-allowed hover:bg-slate-50 transition-colors flex items-center justify-center text-primary"
              >
                <ChevronRight size={16} strokeWidth={2.5} />
              </button>
            </div>
          </div>
        </div>
      )}
      <ProductImsModal product={imsProduct} onClose={() => setImsProduct(null)} />
    </div>
  );
};

export default IndentPendingHistoryTable;
