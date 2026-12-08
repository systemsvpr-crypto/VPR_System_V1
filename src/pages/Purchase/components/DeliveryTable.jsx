import { useState, useEffect, useMemo } from 'react';
import { useOwnStockTotals, StockCell } from '@/components/ProductStockPanel';
import ProductImsModal, { ImsButton } from '@/components/ProductImsModal';
import { ShoppingCart, Check, History, Clock, Search, Zap, ArrowRightLeft, ChevronLeft, ChevronRight, Trash2, LayoutGrid, LayoutList, Calendar, CheckCircle2, Truck, User, MapPin, FileText, Package, RotateCw, ChevronDown, ChevronUp, Phone, MessageSquare, MessageCircle, Pencil, X, Eye, AlertTriangle } from 'lucide-react';
import { format } from 'date-fns';
import toast from 'react-hot-toast';
import {
  getApprovedItemsForDelivery,
  getAawakDeliveries,
  createDelivery,
  cancelIndentItem,
  getPackagingSize,
  deletePendingDeliveryRemainder,
  deleteDelivery,
  getDeliveryDeletions,
  updateItemsExpectedDispatchDate,
  updatePendingDeliveryRowInfo,
} from '../../../services/purchaseService';
import { getGroupNameFromItem } from '../../../services/productGroupingService';
import { sendPurchaseDeliveredWhatsapp } from '../../../services/whatsappService';
import { buildDeliveryMessages } from '../../../lib/whatsappFormat';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { DatePicker } from '@/components/ui/date-picker';
import { Dropdown } from '@/components/ui/dropdown';
import { roundQty, formatQty } from '@/lib/qty';
import EditDeliveryIndentModal from './EditDeliveryIndentModal';
import DeletedIndentDetailsModal from './DeletedIndentDetailsModal';
import { canEditOrDelete } from '../../../lib/permissions';
import TableScrollSync from '@/components/TableScrollSync';
import { useConfirm } from '@/hooks/useConfirm';
import { getPageSizeOptions, resolvePageSize } from '@/lib/pagination';

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100];

// Bag <-> Kg conversion. Dispatch Qty is entered in whichever unit the row's
// Dispatch Unit dropdown is set to (`fromUnit`, defaulting to the product's
// master unit) — whichever of Bag/Kg matches that entry unit just mirrors
// Dispatch Qty as-is, the other is derived from it using THIS row's own
// Pkg/Bag figure as the kg-per-bag factor. Both values get stored.
const convertDispatchQty = (qty, fromUnit, targetUnit, pkgSize) => {
  const amount = Number(qty) || 0;
  const mux = Number(pkgSize) || 0;
  const from = (fromUnit || '').toLowerCase();
  const target = (targetUnit || from).toLowerCase();
  if (!from || target === from) return amount;
  if (from === 'bag' && target === 'kg') return mux > 0 ? amount * mux : amount;
  if (from === 'kg' && target === 'bag') return mux > 0 ? amount / mux : amount;
  return amount;
};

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

const toYmd = (val) => {
  if (!val) return '';
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? '' : format(d, 'yyyy-MM-dd');
};

const diffCalendarDays = (targetYmd, baseYmd) => {
  const [ty, tm, td] = targetYmd.split('-').map(Number);
  const [by, bm, bd] = baseYmd.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(by, bm - 1, bd)) / 86400000);
};

// Compares actual dispatch date (or today for unpicked pending items) against
// expected dispatch date using calendar-day difference so timezones never shift it.
const getDeliveryTimingStatus = (expectedVal, actualVal, { isPending = false } = {}) => {
  const expYmd = toYmd(expectedVal);
  const actYmd = toYmd(actualVal);

  if (!expYmd) {
    return { state: 'no_date', label: 'No Exp. Date', detail: 'Expected dispatch date not set', tone: 'neutral' };
  }

  if (actYmd) {
    const diff = diffCalendarDays(actYmd, expYmd);
    if (diff === 0) {
      return { state: 'on_time', label: 'On Time', detail: 'Dispatched on expected date', diffDays: 0, tone: 'emerald' };
    }
    if (diff < 0) {
      const days = Math.abs(diff);
      return { state: 'early', label: `Early (${days}d)`, detail: `${days} day${days === 1 ? '' : 's'} early`, diffDays: diff, tone: 'teal' };
    }
    return { state: 'delayed', label: `Delayed (${diff}d)`, detail: `${diff} day${diff === 1 ? '' : 's'} late`, diffDays: diff, tone: 'red' };
  }

  if (isPending) {
    const todayYmd = format(new Date(), 'yyyy-MM-dd');
    const diff = diffCalendarDays(todayYmd, expYmd);
    if (diff > 0) {
      return { state: 'delayed', label: `Delayed (${diff}d)`, detail: `${diff} day${diff === 1 ? '' : 's'} overdue`, diffDays: diff, tone: 'red' };
    }
    if (diff === 0) {
      return { state: 'due_today', label: 'Due Today', detail: 'Expected dispatch is today', diffDays: 0, tone: 'amber' };
    }
    const days = Math.abs(diff);
    return { state: 'on_track', label: `On Track (${days}d left)`, detail: `${days} day${days === 1 ? '' : 's'} left`, diffDays: diff, tone: 'sky' };
  }

  return { state: 'no_date', label: '—', detail: 'Actual dispatch date missing', tone: 'neutral' };
};

const TIMING_TONE_CLASSES = {
  emerald: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  teal: 'bg-teal-50 text-teal-700 border-teal-200',
  sky: 'bg-sky-50 text-sky-700 border-sky-200',
  amber: 'bg-amber-50 text-amber-700 border-amber-200',
  red: 'bg-red-50 text-red-700 border-red-200',
  neutral: 'bg-slate-50 text-slate-500 border-slate-200',
};

const DeliveryTimingBadge = ({ timing }) => {
  if (!timing) return null;
  const cls = TIMING_TONE_CLASSES[timing.tone] || TIMING_TONE_CLASSES.neutral;
  const Icon = timing.tone === 'red'
    ? AlertTriangle
    : (timing.tone === 'emerald' || timing.tone === 'teal')
      ? CheckCircle2
      : Clock;
  return (
    <span
      title={timing.detail}
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold border leading-none whitespace-nowrap ${cls}`}
    >
      <Icon size={10} className="stroke-[2.5] shrink-0" />
      {timing.label}
    </span>
  );
};

// A purchase_delivery_deletions log row, shaped like a lift row so the
// History filters/search read it the same way. `_deleted` rows render as
// read-only "Deleted" entries (no checkbox, no delete action).
const toDeletedHistoryRow = (d) => ({
  _deleted: true,
  _record: d,
  delivery_id: `deleted-${d.deletion_id}`,
  status: 'Deleted',
  created_at: d.deleted_at,
  delivery_date: d.deleted_at,
  deleted_qty: Number(d.deleted_qty) || 0,
  delete_type: d.delete_type,
  deleted_by_name: d.deleted_by_name,
  group_id: d.group_id,
  purchase_indent_items: {
    item_id: d.item_id,
    product_id: d.product_id,
    rate: d.rate,
    group_id: d.group_id,
    products: { name: d.product_name, unit: d.product_unit, group_id: d.group_id },
    item_vendor: { name: d.vendor_name },
    purchase_indents: { indent_id: d.indent_id, indent_number: d.indent_number, indent_date: d.indent_date, process_type: d.process_type },
  },
});

const DeliveryTable = ({ transporters = [], user, godowns = [], groups = [], products = [], vendors = [] }) => {
  const confirm = useConfirm();
  const [imsProduct, setImsProduct] = useState(null); // { productId, productName } — IMS popup
  const stockTotals = useOwnStockTotals(); // Current Stock column
  const canModify = canEditOrDelete(user);
  // Product Name pins right after the pinned checkbox (3rem) + Action (5rem)
  // columns — or just the checkbox when Action is hidden for read-only users.
  const productLeft = canModify ? 'left-32' : 'left-12';
  const [activeSubTab, setActiveSubTab] = useState('pending'); // 'pending' | 'history'
  const [items, setItems] = useState([]);
  const [historyItems, setHistoryItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [indentFilter, setIndentFilter] = useState('');
  const [productFilter, setProductFilter] = useState('');
  const [vendorFilter, setVendorFilter] = useState('');
  const [timingFilter, setTimingFilter] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(100);
  const [selectedItems, setSelectedItems] = useState(new Set());
  const [rowEdits, setRowEdits] = useState({});
  const [submitting, setSubmitting] = useState(false);
  const [deletingSelected, setDeletingSelected] = useState(false);
  const [editingItem, setEditingItem] = useState(null);
  const [viewingDeleted, setViewingDeleted] = useState(null);
  const [viewMode, setViewMode] = useState(() => localStorage.getItem('purchase_view_mode') || 'card');
  // Whether submitting a delivery sends the "purchase delivered" WhatsApp —
  // remembered per browser, on by default.
  const [whatsappEnabled, setWhatsappEnabled] = useState(() => localStorage.getItem('purchase_delivered_whatsapp') !== 'off');

  const handleViewModeChange = (mode) => {
    setViewMode(mode);
    localStorage.setItem('purchase_view_mode', mode);
  };

  // Transporter-type godowns are stock-tracking placeholders, never a valid
  // fallback final destination — only an Own godown may be defaulted to.
  const ownGodowns = useMemo(() =>
    godowns.filter(g => (g.godown_type || 'Own') === 'Own'),
    [godowns],
  );

  useEffect(() => { loadData(); }, []);
  useEffect(() => { setCurrentPage(1); }, [searchTerm, indentFilter, productFilter, vendorFilter, timingFilter, activeSubTab, pageSize]);

  const loadData = async () => {
    setLoading(true);
    try {
      const [approvedData, historyData, deletionData] = await Promise.all([
        getApprovedItemsForDelivery(),
        getAawakDeliveries(),
        getDeliveryDeletions(),
      ]);
      setItems(approvedData.filter(i =>
        i.planning_status !== 'Cancelled' && Number(i.remaining_alloc_qty ?? i.remaining_qty ?? 0) > 0
      ));
      // Deleted pending items are listed alongside the lifts, newest first.
      const merged = [...(historyData || []), ...deletionData.map(toDeletedHistoryRow)];
      merged.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
      setHistoryItems(merged);
    } catch (err) {
      console.error(err);
      toast.error('Failed to load delivery data');
      setItems([]);
      setHistoryItems([]);
    }
    setLoading(false);
  };

  const indentOptions = useMemo(() => {
    const map = new Map();
    const targetList = activeSubTab === 'pending' ? items : historyItems;
    targetList.forEach(i => {
      const num = activeSubTab === 'pending'
        ? i.purchase_indents?.indent_number
        : i.purchase_indent_items?.purchase_indents?.indent_number;
      if (num) map.set(num, num);
    });
    return Array.from(map.values());
  }, [items, historyItems, activeSubTab]);

  const productOptions = useMemo(() => {
    const map = new Map();
    if (activeSubTab === 'pending') {
      items.forEach(i => {
        if (i.product_id && i.products?.name) {
          map.set(String(i.product_id), i.products.name);
        }
      });
    } else {
      historyItems.forEach(h => {
        const p = h.purchase_indent_items?.products;
        if (p?.name) map.set(p.name, p.name);
      });
    }
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [items, historyItems, activeSubTab]);

  const vendorOptions = useMemo(() => {
    const map = new Map();
    items.forEach(i => {
      const vId = i.approved_vendor_id || i.item_vendor?.vendor_id || i.vendor_id;
      const vName = i.approved_vendor?.name || i.item_vendor?.name;
      if (vId && vName) map.set(String(vId), vName);
    });
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [items]);

  const getPendingExpDate = (item) =>
    item.expected_dispatch_date || (item.planning_date ? String(item.planning_date).slice(0, 10) : '');

  const getPendingTiming = (item) => {
    const edit = rowEdits[item.item_id];
    const actualDate = edit && edit.actual_date !== undefined ? edit.actual_date : (item.last_actual_date || '');
    return getDeliveryTimingStatus(getPendingExpDate(item), actualDate, { isPending: true });
  };

  const getHistoryExpDate = (del) =>
    del.expected_dispatch_date
    || del.purchase_indent_items?.expected_dispatch_date
    || (del.purchase_indent_items?.planning_date ? String(del.purchase_indent_items.planning_date).slice(0, 10) : '')
    || (del.expected_delivery_date ? String(del.expected_delivery_date).slice(0, 10) : '');

  const getHistoryTiming = (del) => {
    if (del._deleted) return null;
    return getDeliveryTimingStatus(getHistoryExpDate(del), del.delivery_date, { isPending: false });
  };

  const filteredItems = useMemo(() => {
    const term = searchTerm.toLowerCase();
    return items.filter(item => {
      const indent = item.purchase_indents || {};
      const matchIndent = !indentFilter || indent.indent_number === indentFilter;
      const matchProduct = !productFilter || String(item.product_id) === productFilter;
      const itemVendorId = item.approved_vendor_id || item.item_vendor?.vendor_id || item.vendor_id;
      const matchVendor = !vendorFilter || String(itemVendorId) === vendorFilter;
      const matchTiming = !timingFilter || getPendingTiming(item).state === timingFilter;
      const pName = item.products?.name?.toLowerCase() || '';
      const vName = (item.approved_vendor?.name || item.item_vendor?.name || '').toLowerCase();
      const iNum = (indent.indent_number || '').toLowerCase();
      const gName = getGroupNameFromItem(item, groups);
      const matchSearch = !term || iNum.includes(term) || pName.includes(term) || (gName && gName !== '—' && gName.toLowerCase().includes(term)) || vName.includes(term);
      return matchIndent && matchProduct && matchVendor && matchTiming && matchSearch;
    });
  }, [items, indentFilter, productFilter, vendorFilter, timingFilter, searchTerm, groups, rowEdits]);

  const filteredHistoryItems = useMemo(() => {
    const term = searchTerm.toLowerCase();
    return historyItems.filter(h => {
      const indent = h.purchase_indent_items?.purchase_indents || {};
      const matchIndent = !indentFilter || indent.indent_number === indentFilter;
      const pName = h.purchase_indent_items?.products?.name || '';
      const matchProduct = !productFilter || pName === productFilter || String(h.purchase_indent_items?.product_id) === productFilter;
      const tName = h.transporters?.name || '';
      const matchVendor = !vendorFilter || tName === vendorFilter;
      const matchTiming = !timingFilter || (!h._deleted && getHistoryTiming(h)?.state === timingFilter);
      const vName = (h.purchase_indent_items?.approved_vendor?.name || h.purchase_indent_items?.item_vendor?.name || '').toLowerCase();
      const iNum = indent.indent_number || h.lifting_number || '';
      const gName = getGroupNameFromItem(h, groups) || getGroupNameFromItem(h.purchase_indent_items, groups);
      const matchSearch = !term || iNum.toLowerCase().includes(term) || pName.toLowerCase().includes(term) || (gName && gName !== '—' && gName.toLowerCase().includes(term)) || vName.toLowerCase().includes(term) || tName.toLowerCase().includes(term);
      return matchIndent && matchProduct && matchVendor && matchTiming && matchSearch;
    });
  }, [historyItems, indentFilter, productFilter, vendorFilter, timingFilter, searchTerm, groups]);

  const currentList = activeSubTab === 'pending' ? filteredItems : filteredHistoryItems;
  const pageSizeOptions = getPageSizeOptions(currentList.length, PAGE_SIZE_OPTIONS);
  const effectivePageSize = resolvePageSize(pageSize, currentList.length, PAGE_SIZE_OPTIONS);
  const totalPages = Math.max(1, Math.ceil(currentList.length / effectivePageSize));
  const currentPageItems = useMemo(() => {
    const start = (currentPage - 1) * effectivePageSize;
    return currentList.slice(start, start + effectivePageSize);
  }, [currentList, currentPage, effectivePageSize]);

  const getRowVal = (itemId, field, defaultVal = '') => {
    const edit = rowEdits[itemId];
    if (edit && edit[field] !== undefined) return edit[field];
    return defaultVal;
  };

  const setRowVal = (itemId, field, value) => {
    setRowEdits(prev => ({
      ...prev,
      [itemId]: { ...prev[itemId], [field]: value },
    }));
  };

  // Indent / item columns edited directly on a checked (Edit) pending row,
  // held in rowEdits under info_* keys and saved via updatePendingDeliveryRowInfo.
  const INFO_FIELDS = {
    info_indent_date: 'indent_date',
    info_indent_number: 'indent_number',
    info_process_type: 'process_type',
    info_vendor_id: 'vendor_id',
    info_product_id: 'product_id',
    info_quantity: 'quantity',
    info_rate: 'rate',
  };

  const getInfoEdits = (itemId) => {
    const edit = rowEdits[itemId] || {};
    const info = {};
    Object.entries(INFO_FIELDS).forEach(([key, field]) => {
      if (edit[key] !== undefined) info[field] = edit[key];
    });
    return info;
  };

  // The row's product, following an unsaved Product pick so unit / Pkg/Bag
  // conversions match what's on screen.
  // Searchable transporter picker options (Pending table + card view).
  const transporterSelectOptions = useMemo(() => [
    { value: '', label: 'Select transporter...' },
    ...transporters.map(t => ({ value: String(t.transporter_id), label: t.name })),
  ], [transporters]);

  const effectiveProduct = (item) => {
    const pid = rowEdits[item.item_id]?.info_product_id;
    return (pid && products.find(p => String(p.product_id) === String(pid))) || item.products;
  };

  // Pending Qty is derived (Total Qty − already dispatched), so it follows an
  // edited Total Qty live.
  const effectivePendingQty = (item) => {
    const editedQty = rowEdits[item.item_id]?.info_quantity;
    if (editedQty === undefined || editedQty === '') return Number(item.remaining_alloc_qty ?? item.remaining_qty ?? 0);
    return Math.max(0, Number(editedQty) - Number(item.allocated_qty || 0));
  };

  const clearInfoEdits = (itemId) => {
    setRowEdits(prev => {
      const current = { ...(prev[itemId] || {}) };
      Object.keys(INFO_FIELDS).forEach(key => { delete current[key]; });
      return { ...prev, [itemId]: current };
    });
  };

  const saveRowInfo = async (item) => {
    const info = getInfoEdits(item.item_id);
    if (Object.keys(info).length === 0) return false;
    await updatePendingDeliveryRowInfo({ item_id: item.item_id, indent_id: item.purchase_indents?.indent_id, ...info });
    return true;
  };

  // Saves just the edited indent / item columns, without dispatching the row.
  const handleSaveRowInfo = async (item) => {
    try {
      await saveRowInfo(item);
      toast.success('Row updated');
      clearInfoEdits(item.item_id);
      loadData();
    } catch (err) {
      toast.error(err.message || 'Failed to update row');
    }
  };

  // Picking a Transporter for one row applies it to every other row that's
  // currently checkbox-selected too — same convention as Dispatch Date on
  // the Dispatch Planning page.
  const handleTransporterChange = (itemId, transporterId) => {
    const selectedTransporter = transporters.find(t => String(t.transporter_id) === String(transporterId));
    setRowEdits(prev => {
      const next = { ...prev };
      const targets = new Set(selectedItems);
      targets.add(itemId);
      targets.forEach(id => {
        const current = next[id] || {};
        next[id] = {
          ...current,
          transporter_id: transporterId,
          vehicle_number: transporterId ? (selectedTransporter?.vehicle_number || current.vehicle_number || '') : '',
          driver_phone_number: transporterId ? (selectedTransporter?.driver_phone_number || current.driver_phone_number || '') : '',
          lr_number: transporterId ? (current.lr_number || '') : '',
        };
      });
      return next;
    });
  };

  // Same "applies to every selected row" convention for Actual Date, LR No.,
  // Vehicle No. and Driver No.
  const setFieldForSelected = (itemId, field, value) => {
    setRowEdits(prev => {
      const next = { ...prev };
      const targets = new Set(selectedItems);
      targets.add(itemId);
      targets.forEach(id => { next[id] = { ...next[id], [field]: value }; });
      return next;
    });
  };

  const handleReceivedQtyChange = (item, val) => {
    setRowEdits(prev => ({
      ...prev,
      [item.item_id]: {
        ...prev[item.item_id],
        del_qty_kg: val,
      },
    }));
  };

  // Switching Dispatch Unit re-bases whatever Dispatch Qty is currently
  // showing into the newly picked unit (e.g. 20 bags becomes 640 when
  // switching to Kg) so a stale number typed in the old unit doesn't linger
  // under a new one.
  const handleDispatchUnitChange = (item, newUnit) => {
    const product = effectiveProduct(item);
    const masterUnit = (product?.unit || '').toLowerCase();
    const pkgSize = getRowVal(item.item_id, 'packaging_size', getPackagingSize(product));
    const currentUnit = getRowVal(item.item_id, 'dispatch_unit', masterUnit);
    const currentQty = getRowVal(item.item_id, 'del_qty_kg', String(effectivePendingQty(item)));
    const requantified = convertDispatchQty(currentQty, currentUnit, newUnit, pkgSize);
    setRowEdits(prev => ({
      ...prev,
      [item.item_id]: {
        ...prev[item.item_id],
        dispatch_unit: newUnit,
        del_qty_kg: requantified ? String(Math.round(requantified * 100) / 100) : '',
      },
    }));
  };

  const currentIdField = activeSubTab === 'pending' ? 'item_id' : 'delivery_id';
  // Deleted-log rows in History are read-only — never selectable.
  const selectableItems = currentPageItems.filter(i => !i._deleted);

  const toggleSelect = (id) => {
    setSelectedItems(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    const ids = selectableItems.map(i => i[currentIdField]);
    if (ids.length > 0 && ids.every(id => selectedItems.has(id))) {
      setSelectedItems(prev => {
        const next = new Set(prev);
        ids.forEach(id => next.delete(id));
        return next;
      });
    } else {
      setSelectedItems(prev => {
        const next = new Set(prev);
        ids.forEach(id => next.add(id));
        return next;
      });
    }
  };

  const allSelected = selectableItems.length > 0 && selectableItems.every(i => selectedItems.has(i[currentIdField]));

  const handleSubmitDeliveries = async () => {
    const toSubmitIds = [...selectedItems];
    if (toSubmitIds.length === 0) {
      toast.error('Please select at least one item using the checkbox to submit delivery.');
      return;
    }

    setSubmitting(true);
    let successCount = 0;
    const successfulDeliveries = [];
    // Only a row that actually submits drops out of selection/edits — one
    // that fails validation or the API call stays checked with whatever was
    // typed still in place, so the user just fixes that field and retries
    // instead of redoing every field on the row.
    const savedIds = new Set();

    // Auto-fallback: if the user only fills out Transporter/LR No/Exp Date on the first row,
    // apply it to the other selected rows automatically.
    let fallbackTransporterId = null;
    let fallbackTransporterName = '-';
    let fallbackLrNumber = null;

    for (const itemId of toSubmitIds) {
      const edit = rowEdits[itemId];
      if (!fallbackTransporterId && edit?.transporter_id) {
        fallbackTransporterId = edit.transporter_id;
        const t = transporters.find(x => String(x.transporter_id) === String(edit.transporter_id));
        if (t) fallbackTransporterName = t.name;
      }
      if (!fallbackLrNumber && edit?.lr_number) {
        fallbackLrNumber = edit.lr_number;
      }
      if (fallbackTransporterId && fallbackLrNumber) break;
    }

    // Rows that will silently borrow another row's LR / transporter. A row
    // ticked by mistake would otherwise be dispatched under someone else's LR
    // (with its full pending qty), so list them and ask first.
    const borrowing = toSubmitIds
      .map(id => items.find(i => i.item_id === id))
      .filter(item => {
        if (!item) return false;
        const edit = rowEdits[item.item_id] || {};
        return (!edit.lr_number && fallbackLrNumber) || (!edit.transporter_id && fallbackTransporterId);
      });
    if (borrowing.length > 0) {
      const names = borrowing
        .map(item => `• ${item.purchase_indents?.indent_number || '-'} — ${effectiveProduct(item)?.name || 'Product'}`)
        .join('\n');
      const ok = await confirm(
        `${borrowing.length} selected row(s) have no LR No. / Transporter of their own:\n\n${names}\n\n` +
        `They will be dispatched with LR ${fallbackLrNumber || '-'} (${fallbackTransporterName}).\n\n` +
        'Press OK to continue, or Cancel to untick / fill those rows.',
      );
      if (!ok) {
        setSubmitting(false);
        return;
      }
    }

    for (const itemId of toSubmitIds) {
      const item = items.find(i => i.item_id === itemId);
      if (!item) continue;
      const edit = rowEdits[itemId] || {};
      const product = effectiveProduct(item);
      const pendingQty = effectivePendingQty(item);
      // Dispatch Qty is prefilled with the Pending Qty on screen even before the
      // user touches the field — fall back to that same default here so an
      // untouched row still submits with the value actually shown.
      const delQty = edit.del_qty_kg !== undefined && edit.del_qty_kg !== '' ? Number(edit.del_qty_kg) : pendingQty;

      if (delQty <= 0) {
        toast.error(`Please enter valid Dispatch Qty for indent ${item.purchase_indents?.indent_number}`);
        continue;
      }

      // Removed validation blocking delQty > pendingQty as requested


      const packagingSize = edit.packaging_size !== undefined && edit.packaging_size !== '' ? Number(edit.packaging_size) : getPackagingSize(product);

      // Dispatch Qty is entered in whichever unit the row's Dispatch Unit
      // dropdown is set to (defaults to the product's master unit) — the
      // matching Bag/Kg column just mirrors it, the other is derived via
      // this row's own Pkg/Bag figure. Both get stored.
      const masterUnit = (product?.unit || '').toLowerCase();
      const dispatchUnit = edit.dispatch_unit || masterUnit;
      const dispatchQtyBag = convertDispatchQty(delQty, dispatchUnit, 'bag', packagingSize);
      const dispatchQtyKg = convertDispatchQty(delQty, dispatchUnit, 'kg', packagingSize);
      // Stock deduction (received_quantity) always has to be in the
      // product's real master unit, regardless of which unit this dispatch
      // was actually typed in. Kept at up to 2 decimal places (not forced
      // to a whole number) — received_quantity and purchase_delivery_godowns.qty
      // are allowed to be fractional; whole-number rounding only has to
      // happen right at the point a qty is actually posted to transactions
      // (which has the chk_qty_integer constraint) — see ensureLiftPurchaseIn
      // and the Arrived-status branches in purchaseService.js.
      const masterQty = roundQty(masterUnit === 'kg' ? dispatchQtyKg : dispatchQtyBag);

      const defaultGodownId = item.approved_godown_id || item.purchase_indents?.godown_id
        || ownGodowns.find(g => g.name?.trim().toLowerCase() === 'godown')?.godown_id
        || ownGodowns[0]?.godown_id;

      const selectedTransporter = transporters.find(t => String(t.transporter_id) === String(edit.transporter_id));

      const tId = edit.transporter_id || fallbackTransporterId || null;
      const tName = edit.transporter_id ? (selectedTransporter?.name || '-') : fallbackTransporterName;
      const lrNum = edit.lr_number || fallbackLrNumber || null;

      if (!lrNum) {
        toast.error(`Please enter LR Number for indent ${item.purchase_indents?.indent_number}`);
        continue;
      }

      // Actual Date starts empty (or, for a partly dispatched indent, the
      // previous lift's date) — it must be picked, never silently "today".
      const actualDate = edit.actual_date !== undefined ? edit.actual_date : (item.last_actual_date || '');
      if (!actualDate) {
        toast.error(`Please select Actual Date for indent ${item.purchase_indents?.indent_number}`);
        continue;
      }

      try {
        // Any indent / item columns edited on this row are saved first, so
        // the lift is created against the corrected data.
        await saveRowInfo(item);
        await createDelivery({
          item_id: item.item_id,
          indent_id: item.purchase_indents?.indent_id,
          delivery_date: actualDate,
          group_id: item.group_id || product?.group_id || item.purchase_indents?.group_id || null,
          expected_delivery_date: item.planning_date || null,
          expected_dispatch_date: item.expected_dispatch_date || (item.planning_date ? String(item.planning_date).slice(0, 10) : null),
          godown_allocations: defaultGodownId ? [{ godown_id: defaultGodownId, qty: masterQty }] : [],
          transporter_id: tId,
          lr_number: lrNum,
          vehicle_number: edit.vehicle_number || (edit.transporter_id ? selectedTransporter?.vehicle_number : null) || null,
          driver_phone_number: edit.driver_phone_number || (edit.transporter_id ? selectedTransporter?.driver_phone_number : null) || null,
          remarks: edit.remarks || null,
          packaging_size: packagingSize,
          dispatch_unit: dispatchUnit,
          dispatch_qty_bag: dispatchQtyBag,
          dispatch_qty_kg: dispatchQtyKg,
          created_by: user?.user_id,
          status: 'In Transit',
        });
        successCount++;
        savedIds.add(itemId);
        // Group of the product actually dispatched (the row's product may have
        // been changed, leaving the indent item's own group_id stale).
        const productGroup = product?.group_id
          ? groups.find(g => String(g.group_id) === String(product.group_id))?.group_name
          : null;
        const groupName = productGroup || getGroupNameFromItem(item, groups);
        const itemRate = edit.info_rate !== undefined && edit.info_rate !== ''
          ? Number(edit.info_rate)
          : Number((Number(item.approved_rate) > 0 ? item.approved_rate : item.rate) || 0);

        successfulDeliveries.push({
          lrNumber: lrNum,
          transporterId: tId,
          transporterName: tName,
          date: format(new Date(), 'dd-MM-yyyy'),
          productName: product?.name || 'Product',
          groupName: groupName && groupName !== '—' ? groupName : (product?.name || 'Product'),
          rate: itemRate,
          unit: dispatchUnit,
          delQty,
          dispatchQtyBag,
          dispatchQtyKg,
        });
      } catch (err) {
        toast.error(`Failed for ${item.purchase_indents?.indent_number}: ${err.message}`);
      }
    }

    if (successfulDeliveries.length > 0 && whatsappEnabled) {
      const groupedByLR = successfulDeliveries.reduce((acc, curr) => {
        const key = curr.lrNumber || 'NO_LR';
        if (!acc[key]) acc[key] = [];
        acc[key].push(curr);
        return acc;
      }, {});

      // A send failure (bad credentials, template rejected, etc.) used to be
      // silently swallowed to console only, leaving "Submit" looking like it
      // did nothing — surfaced here so a real failure is actually visible.
      let waFailures = 0;
      let lastWaError = '';
      for (const [lrKey, group] of Object.entries(groupedByLR)) {
        const lrNumber = lrKey === 'NO_LR' ? '-' : lrKey;
        const transporterName = group[0].transporterName;
        const date = group[0].date;

        // One message when everything fits; a long LR is split over several
        // messages (each with its own totals) to stay within Meta's length limit.
        const messages = buildDeliveryMessages(group);
        for (let m = 0; m < messages.length; m++) {
          try {
            await sendPurchaseDeliveredWhatsapp({
              transporterName,
              lrNumber: messages.length > 1 ? `${lrNumber} (Part ${m + 1}/${messages.length})` : lrNumber,
              date,
              productDetails: messages[m].productDetails,
              totalValuesStr: messages[m].totalValuesStr,
            });
          } catch (err) {
            console.error('WhatsApp Error:', err);
            waFailures++;
            lastWaError = err?.message || String(err);
          }
        }
      }
      if (waFailures > 0) {
        toast.error(`Delivery saved, but ${waFailures} "Purchase Delivered" WhatsApp message(s) failed to send: ${lastWaError}`);
      }
    }

    setSubmitting(false);
    if (successCount > 0) {
      toast.success(`${successCount} delivery lift${successCount !== 1 ? 's' : ''} submitted successfully!`);
      setSelectedItems(prev => { const next = new Set(prev); savedIds.forEach(id => next.delete(id)); return next; });
      setRowEdits(prev => { const next = { ...prev }; savedIds.forEach(id => { delete next[id]; }); return next; });
      loadData();
    }
  };

  const handleDeletePendingItem = async (item) => {
    if (!canModify) {
      toast.error('You do not have permission to delete indent items');
      return;
    }
    const pName = item.products?.name || 'this product';
    const iNum = item.purchase_indents?.indent_number || '';
    const partlyDispatched = Number(item.allocated_qty || 0) > 0;
    const confirmMsg = partlyDispatched
      ? `Delete the pending ${formatQty(item.remaining_alloc_qty)} of "${pName}"${iNum ? ` (indent "${iNum}")` : ''}? Lifts already dispatched (${formatQty(item.allocated_qty)}) are kept.`
      : `Permanently delete "${pName}"${iNum ? ` from indent "${iNum}"` : ''}? This cannot be undone.`;
    if (!(await confirm(confirmMsg))) return;
    try {
      const res = await deletePendingDeliveryRemainder(item.item_id, user);
      toast.success(res.deleted === 'remainder' ? 'Pending qty deleted — dispatched lifts kept' : 'Item deleted');
      setItems(prev => prev.filter(i => i.item_id !== item.item_id));
      setSelectedItems(prev => {
        const next = new Set(prev);
        next.delete(item.item_id);
        return next;
      });
      loadData();
    } catch (err) {
      toast.error(err.message || 'Failed to delete item');
    }
  };

  // Expected Dispatch Date auto-saves on pick — no Submit needed. Applies to
  // every checked row too (same convention as Actual Date); updated locally
  // first so the picker reflects it immediately, rolled back on failure.
  const handleExpectedDispatchDateChange = async (itemId, value) => {
    const targets = new Set(selectedItems);
    targets.add(itemId);
    const ids = [...targets];
    const previous = new Map(items.filter(i => targets.has(i.item_id)).map(i => [i.item_id, i.expected_dispatch_date]));
    setItems(prev => prev.map(i => (targets.has(i.item_id) ? { ...i, expected_dispatch_date: value || null } : i)));
    try {
      await updateItemsExpectedDispatchDate(ids, value);
      toast.success(`Expected dispatch date ${value ? 'saved' : 'cleared'}${ids.length > 1 ? ` for ${ids.length} items` : ''}`);
    } catch (err) {
      setItems(prev => prev.map(i => (previous.has(i.item_id) ? { ...i, expected_dispatch_date: previous.get(i.item_id) } : i)));
      toast.error(err.message || 'Failed to save expected dispatch date');
    }
  };

  const handleDeleteDelivery = async (del) => {
    if (!canModify) {
      toast.error('You do not have permission to delete deliveries');
      return;
    }
    const liftNum = del.lifting_number || del.delivery_id;
    if (!(await confirm(`Permanently delete delivery lift "${liftNum}"? This cannot be undone.`))) return;
    try {
      await deleteDelivery(del.delivery_id);
      toast.success('Delivery lift deleted');
      setHistoryItems(prev => prev.filter(d => d.delivery_id !== del.delivery_id));
      loadData();
    } catch (err) {
      toast.error(err.message || 'Failed to delete delivery');
    }
  };

  const handleDeleteSelected = async () => {
    if (!canModify) {
      toast.error('You do not have permission to delete selected items');
      return;
    }
    const toDeleteIds = Array.from(selectedItems);
    if (toDeleteIds.length === 0) return;

    if (activeSubTab === 'pending') {
      if (!(await confirm(`Delete ${toDeleteIds.length} selected pending item(s)? For partly dispatched indents only the pending qty is deleted — lifts already dispatched are kept. This cannot be undone.`))) {
        return;
      }
      setDeletingSelected(true);
      let success = 0;
      for (const id of toDeleteIds) {
        try {
          await deletePendingDeliveryRemainder(id, user);
          success++;
        } catch (err) {
          console.error('Failed to delete pending item', id, err);
        }
      }
      setDeletingSelected(false);
      if (success > 0) {
        toast.success(`Successfully deleted ${success} item(s)`);
        setSelectedItems(new Set());
        loadData();
      } else {
        toast.error('Failed to delete selected items');
      }
    } else {
      if (!(await confirm(`Are you sure you want to permanently delete ${toDeleteIds.length} selected delivery lift(s)? This will revert inventory transactions and cannot be undone.`))) {
        return;
      }
      setDeletingSelected(true);
      let success = 0;
      for (const id of toDeleteIds) {
        try {
          await deleteDelivery(id);
          success++;
        } catch (err) {
          console.error('Failed to delete delivery', id, err);
        }
      }
      setDeletingSelected(false);
      if (success > 0) {
        toast.success(`Successfully deleted ${success} delivery lift(s)`);
        setSelectedItems(new Set());
        loadData();
      } else {
        toast.error('Failed to delete selected deliveries');
      }
    }
  };

  const clearFilters = () => {
    setSearchTerm('');
    setIndentFilter('');
    setProductFilter('');
    setVendorFilter('');
    setTimingFilter('');
  };

  const renderStatusBadge = (status) => {
    if (status === 'Deleted') {
      return (
        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-red-50 text-red-700 border border-red-100">
          Deleted
        </span>
      );
    }
    if (status === 'In Transit') {
      return (
        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-50 text-amber-700 border border-amber-100">
          In Transit
        </span>
      );
    }
    if (status === 'In Transport Godown' || status === 'AT TPT GDN') {
      return (
        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-blue-50 text-blue-700 border border-blue-100">
          AT TPT GDN
        </span>
      );
    }
    return (
      <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-100">
        Arrived
      </span>
    );
  };

  const renderPendingCards = () => (
    <div className="p-3 bg-slate-50/50 flex flex-col gap-2">
      {currentList.length === 0 ? (
        <div className="p-12 text-center text-slate-400">
          <ShoppingCart size={36} className="mx-auto mb-2 text-slate-300" />
          <p className="text-sm font-medium">No approved deliveries available.</p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {currentPageItems.map(item => {
            const indent = item.purchase_indents || {};
            const isSelected = selectedItems.has(item.item_id);
            const pkgSize = getPackagingSize(item.products);
            const transpId = getRowVal(item.item_id, 'transporter_id');
            const selectedTransporter = transporters.find(t => String(t.transporter_id) === String(transpId));

            // Vehicle, LR, Driver & Remarks
            const lrVal = getRowVal(item.item_id, 'lr_number');
            const hasLr = Boolean(lrVal && String(lrVal).trim() !== '' && String(lrVal).trim() !== '—');

            const vehicleVal = getRowVal(item.item_id, 'vehicle_number', selectedTransporter?.vehicle_number || '');
            const hasVehicle = Boolean(vehicleVal && String(vehicleVal).trim() !== '' && String(vehicleVal).trim() !== '—');

            const driverVal = getRowVal(item.item_id, 'driver_phone_number', selectedTransporter?.driver_phone_number || '');
            const hasDriver = Boolean(driverVal && String(driverVal).trim() !== '' && String(driverVal).trim() !== '—');

            const remarksVal = getRowVal(item.item_id, 'remarks');
            const hasRemarks = Boolean(remarksVal && String(remarksVal).trim() !== '' && String(remarksVal).trim() !== '—');

            const masterUnit = (item.products?.unit || '').toLowerCase();
            const currentPkgSize = getRowVal(item.item_id, 'packaging_size', pkgSize);
            const dispatchUnit = getRowVal(item.item_id, 'dispatch_unit', masterUnit);
            const dispatchQtyVal = getRowVal(item.item_id, 'del_qty_kg', String(item.remaining_alloc_qty ?? item.remaining_qty ?? ''));
            const dispatchQtyBag = convertDispatchQty(dispatchQtyVal, dispatchUnit, 'bag', currentPkgSize);
            const dispatchQtyKg = convertDispatchQty(dispatchQtyVal, dispatchUnit, 'kg', currentPkgSize);

            const totalQty = Number(item.quantity || 0);
            const pendingQty = Number(item.remaining_alloc_qty ?? item.remaining_qty ?? 0);
            const allocatedQty = Math.max(0, totalQty - pendingQty);
            const percentAllocated = totalQty > 0 ? Math.min(100, Math.round((allocatedQty / totalQty) * 100)) : 0;

            const vendorName = item.approved_vendor?.name || item.item_vendor?.name || '—';
            const rateVal = (item.rate != null && item.rate !== '') || (item.approved_rate != null && item.approved_rate !== '') ? Number(item.rate ?? item.approved_rate) : null;
            const destGodown = godowns.find(g => String(g.godown_id) === String(item.approved_godown_id));
            const destGodownName = destGodown?.name || '';

            const expDeliveryDate = getRowVal(item.item_id, 'exp_date', item.planning_date || '');
            const timing = getPendingTiming(item);

            return (
              <div
                key={item.item_id}
                className={`bg-white rounded-xl border border-slate-200/90 shadow-2xs hover:shadow-xs transition-all overflow-hidden flex flex-col border-l-[3.5px] border-l-amber-500 ${isSelected ? 'ring-2 ring-primary/20 border-primary' : ''
                  }`}
              >
                {/* Main Compact 1-Card Row */}
                <div className="py-2.5 px-3.5 flex flex-col xl:flex-row items-stretch xl:items-center justify-between gap-3">
                  {/* Left Column: Checkbox, Indent No, Indent Type Badge, Exp Delivery Date */}
                  <div className="flex items-center gap-2.5 shrink-0 min-w-[155px]">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleSelect(item.item_id)}
                      className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer shrink-0 mt-0.5"
                    />
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200 leading-none">
                          <Clock size={10} className="stroke-[2.5]" /> Pending Dispatch
                        </span>
                        <DeliveryTimingBadge timing={timing} />
                      </div>
                      <div className="text-sm sm:text-base font-bold text-slate-900 tracking-tight leading-tight">
                        {indent.indent_number || '—'}
                      </div>
                      <div className="flex items-center gap-1 text-[11px] text-slate-500 font-medium whitespace-nowrap leading-none">
                        <Calendar size={11} className="text-slate-400 shrink-0" />
                        <span>Purchase Date: {expDeliveryDate ? format(new Date(expDeliveryDate), 'dd MMM yyyy') : (item.planning_date ? format(new Date(item.planning_date), 'dd MMM yyyy') : (indent.indent_date ? format(new Date(indent.indent_date), 'dd MMM yyyy') : '—'))}</span>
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
                        </div>
                        <div className="text-[11px] text-slate-400 font-medium leading-tight">
                          {currentPkgSize ? `${currentPkgSize} Kg` : (item.products?.unit || '')}
                        </div>
                      </div>
                    </div>

                    {/* Metadata Row: Vendor, Rate, Exp Date, Transporter, Vehicle, LR, Driver, Remarks */}
                    <div className="flex items-center gap-x-4 gap-y-1 flex-wrap text-[11px]">
                      <div className="flex items-center gap-1 text-slate-600">
                        <User size={12} className="text-slate-400 shrink-0" />
                        <span className="text-slate-400">Vendor:</span>
                        <span className="font-medium text-slate-700 truncate max-w-[140px]" title={vendorName}>{vendorName}</span>
                      </div>
                      {destGodownName && (
                        <div className="flex items-center gap-1 text-slate-600">
                          <MapPin size={12} className="text-slate-400 shrink-0" />
                          <span className="text-slate-400">Destination:</span>
                          <span className="font-semibold text-slate-700 truncate max-w-[140px]" title={destGodownName}>{destGodownName}</span>
                        </div>
                      )}
                      {rateVal !== null && (
                        <div className="flex items-center gap-1 text-slate-600">
                          <span className="text-slate-400">Rate:</span>
                          <span className="font-semibold text-slate-800">₹{rateVal.toFixed(2)}</span>
                        </div>
                      )}
                      {selectedTransporter?.name && (
                        <div className="flex items-center gap-1 text-slate-600">
                          <Truck size={12} className="text-slate-400 shrink-0" />
                          <span className="text-slate-400">Transporter:</span>
                          <span className="font-medium text-slate-700 truncate max-w-[130px]" title={selectedTransporter.name}>{selectedTransporter.name}</span>
                        </div>
                      )}
                      {hasVehicle && (
                        <div className="flex items-center gap-1 text-slate-600">
                          <Truck size={12} className="text-slate-400 shrink-0" />
                          <span className="text-slate-400">Vehicle:</span>
                          <span className="font-medium text-slate-700">{vehicleVal}</span>
                        </div>
                      )}
                      {hasLr && (
                        <div className="flex items-center gap-1 text-slate-600">
                          <FileText size={12} className="text-slate-400 shrink-0" />
                          <span className="text-slate-400">LR No:</span>
                          <span className="font-medium text-slate-700">{lrVal}</span>
                        </div>
                      )}
                      {hasDriver && (
                        <div className="flex items-center gap-1 text-slate-600">
                          <Phone size={12} className="text-slate-400 shrink-0" />
                          <span className="text-slate-400">Driver:</span>
                          <span className="font-medium text-slate-700">{driverVal}</span>
                        </div>
                      )}
                      {hasRemarks && (
                        <div className="flex items-center gap-1 text-slate-600">
                          <MessageSquare size={12} className="text-slate-400 shrink-0" />
                          <span className="text-slate-400">Remarks:</span>
                          <span className="font-medium text-slate-700 truncate max-w-[130px]" title={remarksVal}>{remarksVal}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Middle-Right: Quantities Box with Progress Bar */}
                  <div className="py-1.5 px-3 rounded-lg border flex flex-col justify-between gap-1.5 min-w-[190px] sm:min-w-[210px] shrink-0 bg-amber-50/50 border-amber-200/70">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <div className="w-5 h-5 rounded bg-white/90 border border-slate-200/60 flex items-center justify-center shrink-0">
                          <Package size={11} className="text-amber-600" />
                        </div>
                        <span className="font-bold text-slate-900 text-xs">
                          {pendingQty} / {totalQty} {item.products?.unit || 'Kg'}
                        </span>
                      </div>
                      <span className="text-[10px] font-semibold text-amber-700 leading-none">
                        {pendingQty === 0 ? 'Fully Dispatched' : `${pendingQty} pending`}
                      </span>
                    </div>

                    <div className="w-full h-1.5 rounded-full bg-slate-200/80 overflow-hidden">
                      <div
                        className="h-full rounded-full bg-amber-500 transition-all duration-300"
                        style={{ width: `${percentAllocated}%` }}
                      />
                    </div>

                    <div className="flex items-center justify-between text-[10px] text-slate-500 leading-none">
                      <span>Total: <strong className="text-slate-800">{totalQty}</strong></span>
                      <span>Pending: <strong className="text-amber-700">{pendingQty}</strong></span>
                    </div>
                  </div>

                  {/* Right Column: Actions (Edit / Delete) */}
                  {canModify && (
                    <div className="flex items-center justify-end xl:justify-center gap-1.5 shrink-0">
                      {!isSelected && (
                        <Button
                          variant="ghost"
                          size="icon"
                          type="button"
                          title="Edit Indent"
                          onClick={() => setEditingItem(item)}
                          className="p-1 h-7 w-7 rounded-lg shrink-0 text-slate-400 hover:text-primary hover:bg-primary/10 transition-all"
                        >
                          <Pencil size={13} />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        type="button"
                        title="Delete Row"
                        onClick={() => handleDeletePendingItem(item)}
                        className="p-1 h-7 w-7 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg shrink-0"
                      >
                        <Trash2 size={13} />
                      </Button>
                    </div>
                  )}
                </div>

                {/* Form Controls / Inputs Section - Always visible and editable */}
                <div className={`p-3 border-t transition-colors ${isSelected ? 'bg-primary/[0.02] border-primary/20' : 'bg-slate-50/60 border-slate-100'
                  }`}>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Expected Dispatch Date</label>
                      <DatePicker
                        showActions
                        value={item.expected_dispatch_date || (item.planning_date ? String(item.planning_date).slice(0, 10) : '')}
                        onChange={e => handleExpectedDispatchDateChange(item.item_id, e.target.value)}
                        placeholder="Select date"
                        className="h-8 text-xs bg-white"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Actual Date</label>
                      <DatePicker
                        showActions
                        value={getRowVal(item.item_id, 'actual_date', item.last_actual_date || '')}
                        onChange={e => setFieldForSelected(item.item_id, 'actual_date', e.target.value)}
                        placeholder="Select date"
                        className="h-8 text-xs bg-white"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Dispatch Unit</label>
                      <select
                        value={dispatchUnit}
                        onChange={e => handleDispatchUnitChange(item, e.target.value)}
                        className="w-full h-8 px-2.5 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700 focus:outline-none focus:ring-2 focus:ring-primary/20"
                      >
                        <option value="bag">Bag</option>
                        <option value="kg">Kg</option>
                      </select>
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">
                        Dispatch Qty ({dispatchUnit === 'bag' ? 'Bags' : 'Kg'})
                      </label>
                      <Input
                        type="number"
                        step="any"
                        placeholder={String(item.remaining_alloc_qty ?? item.remaining_qty ?? '')}
                        value={dispatchQtyVal}
                        onChange={e => handleReceivedQtyChange(item, e.target.value)}
                        className="h-8 text-xs bg-white font-bold text-blue-700 border-blue-200"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Converted</label>
                      <div className="h-8 w-full flex items-center px-2.5 text-xs font-bold text-slate-700 bg-slate-100 rounded-lg border border-slate-200">
                        {dispatchUnit === 'bag' ? `${dispatchQtyKg ? Math.round(dispatchQtyKg * 100) / 100 : 0} kg` : `${dispatchQtyBag ? Math.round(dispatchQtyBag * 100) / 100 : 0} bag`}
                      </div>
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Transporter</label>
                      <Dropdown
                        value={transpId ? String(transpId) : ''}
                        onValueChange={v => handleTransporterChange(item.item_id, v)}
                        options={transporterSelectOptions}
                        placeholder="Select transporter..."
                        searchPlaceholder="Search transporters..."
                        align="start"
                        className="h-8 text-xs w-full bg-white"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Vehicle No.</label>
                      <Input
                        type="text"
                        placeholder="Vehicle No."
                        value={vehicleVal}
                        onChange={e => setFieldForSelected(item.item_id, 'vehicle_number', e.target.value)}
                        className="h-8 text-xs bg-white"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">LR Number</label>
                      <Input
                        type="text"
                        placeholder="LR No."
                        value={lrVal}
                        onChange={e => setFieldForSelected(item.item_id, 'lr_number', e.target.value)}
                        className="h-8 text-xs bg-white"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Driver Contact</label>
                      <Input
                        type="text"
                        placeholder="Driver Phone"
                        value={driverVal}
                        onChange={e => setFieldForSelected(item.item_id, 'driver_phone_number', e.target.value)}
                        className="h-8 text-xs bg-white"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Remarks</label>
                      <Input
                        type="text"
                        placeholder="Remarks..."
                        value={remarksVal}
                        onChange={e => setFieldForSelected(item.item_id, 'remarks', e.target.value)}
                        className="h-8 text-xs bg-white"
                      />
                    </div>
                  </div>

                  {/* Selection Status Footer */}
                  <div className="flex items-center justify-between mt-2.5 pt-2 border-t border-slate-200/60">
                    <div className="flex items-center gap-1.5">
                      {isSelected ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-primary">
                          <Check size={12} className="stroke-[3]" /> Selected for submission
                        </span>
                      ) : (
                        <span className="text-[11px] text-slate-400 italic">
                          Select checkbox to include in Submit Delivery
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  const renderHistoryCards = () => (
    <div className="p-3 bg-slate-50/50 flex flex-col gap-2">
      {currentList.length === 0 ? (
        <div className="p-12 text-center text-slate-400">
          <ShoppingCart size={36} className="mx-auto mb-2 text-slate-300" />
          <p className="text-sm font-medium">No delivery history found.</p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {currentPageItems.map(del => {
            const isSelected = selectedItems.has(del.delivery_id);
            const prod = del.purchase_indent_items?.products || {};
            const indent = del.purchase_indent_items?.purchase_indents || {};
            const vendorName = del.purchase_indent_items?.approved_vendor?.name || del.purchase_indent_items?.item_vendor?.name || '';

            if (del._deleted) {
              return (
                <div key={del.delivery_id} className="bg-red-50/30 rounded-xl border border-red-100 border-l-4 border-l-red-500 shadow-2xs overflow-hidden">
                  <div className="py-2.5 px-3.5 flex flex-col xl:flex-row items-stretch xl:items-center justify-between gap-3">
                    <div className="flex flex-col gap-1 shrink-0 min-w-[155px] pl-6">
                      <div>{renderStatusBadge('Deleted')}</div>
                      <div className="text-sm sm:text-base font-bold text-slate-900 tracking-tight leading-tight">{indent.indent_number || '—'}</div>
                      <div className="flex items-center gap-1 text-[11px] text-slate-500 font-medium whitespace-nowrap leading-none">
                        <Calendar size={11} className="text-slate-400 shrink-0" />
                        <span>Deleted: {del.created_at ? format(new Date(del.created_at), 'dd MMM yyyy, hh:mm a') : '—'}</span>
                      </div>
                    </div>
                    <div className="hidden xl:block w-px self-stretch bg-slate-200/70 my-0.5" />
                    <div className="flex-1 min-w-0 flex flex-col justify-center gap-1.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-bold text-slate-900 text-xs sm:text-sm truncate" title={prod.name}>{prod.name || '—'}</span>
                        {indent.process_type && <IndentTypeBadge processType={indent.process_type} />}
                      </div>
                      <div className="flex items-center gap-x-4 gap-y-1 flex-wrap text-[11px]">
                        <div className="flex items-center gap-1 text-slate-600">
                          <User size={12} className="text-slate-400 shrink-0" />
                          <span className="text-slate-400">Vendor:</span>
                          <span className="font-medium text-slate-700 truncate max-w-[130px]" title={vendorName}>{vendorName || '—'}</span>
                        </div>
                        {del.deleted_by_name && (
                          <div className="flex items-center gap-1 text-slate-600">
                            <User size={12} className="text-slate-400 shrink-0" />
                            <span className="text-slate-400">Deleted by:</span>
                            <span className="font-medium text-slate-700">{del.deleted_by_name}</span>
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="py-1.5 px-3 rounded-lg border bg-red-50/60 border-red-200/70 flex flex-col gap-1 min-w-[190px] sm:min-w-[210px] shrink-0">
                      <span className="font-bold text-red-700 text-xs">
                        {formatQty(del.deleted_qty)} {prod.unit || ''} deleted
                      </span>
                      <span className="text-[10px] text-slate-500">
                        {del.delete_type === 'remainder' ? 'Pending remainder deleted — dispatched lifts kept' : 'Whole item deleted'}
                      </span>
                    </div>
                    <div className="flex items-center justify-end xl:justify-center shrink-0">
                      <Button
                        variant="ghost"
                        size="icon"
                        type="button"
                        title="View deleted indent"
                        onClick={() => setViewingDeleted(del._record)}
                        className="p-1 h-7 w-7 text-slate-500 hover:text-primary hover:bg-primary/10 rounded-lg shrink-0"
                      >
                        <Eye size={14} />
                      </Button>
                    </div>
                  </div>
                </div>
              );
            }
            const transporterName = del.transporters?.name || '';
            const godownName = del.purchase_delivery_godowns?.[0]?.godowns?.name || del.purchase_indent_items?.approved_godown?.name || '—';

            const vehicleNum = del.vehicle_number || del.transporters?.vehicle_number || '';
            const hasVehicle = Boolean(vehicleNum && String(vehicleNum).trim() !== '' && String(vehicleNum).trim() !== '—');
            const lrNum = del.lr_number || '';
            const hasLr = Boolean(lrNum && String(lrNum).trim() !== '' && String(lrNum).trim() !== '—');
            const driverNum = del.driver_phone_number || del.transporters?.driver_phone_number || '';
            const hasDriver = Boolean(driverNum && String(driverNum).trim() !== '' && String(driverNum).trim() !== '—');
            const remarksVal = del.remarks || '';
            const hasRemarks = Boolean(remarksVal && String(remarksVal).trim() !== '' && String(remarksVal).trim() !== '—');

            const masterUnit = (prod.unit || '').toLowerCase();
            const isBagUnit = masterUnit.includes('bag') || (del.dispatch_qty_bag != null && Number(del.dispatch_qty_bag) > 0);
            const unitLabel = isBagUnit ? 'Bags' : (prod.unit || 'Kg');
            const dispatchQty = isBagUnit
              ? (del.dispatch_qty_bag != null ? Number(Number(del.dispatch_qty_bag).toFixed(2)) : (del.dispatch_qty_kg != null ? Number(Number(del.dispatch_qty_kg).toFixed(2)) : 0))
              : (del.dispatch_qty_kg != null ? Number(Number(del.dispatch_qty_kg).toFixed(2)) : (del.dispatch_qty_bag != null ? Number(Number(del.dispatch_qty_bag).toFixed(2)) : 0));
            const recvQty = Number(del.received_quantity || 0);
            const percentReceived = dispatchQty > 0 ? Math.min(100, Math.round((recvQty / dispatchQty) * 100)) : (recvQty > 0 ? 100 : 0);

            const pkgSize = prod.packaging_size || del.purchase_indent_items?.packaging_size;
            const pkgSizeDisplay = pkgSize ? `${pkgSize} Kg` : (prod.unit || '');

            const isReceived = del.status === 'Received' || del.status === 'Arrived';
            const isInTransit = del.status === 'In Transit';

            const accentBorder = isReceived
              ? 'border-l-4 border-l-emerald-500'
              : isInTransit
                ? 'border-l-4 border-l-blue-500'
                : 'border-l-4 border-l-amber-500';
            const expDispatchDate = getHistoryExpDate(del);
            const timing = getHistoryTiming(del);

            return (
              <div
                key={del.delivery_id}
                className={`bg-white rounded-xl border border-slate-200/90 shadow-2xs hover:shadow-xs transition-all overflow-hidden flex flex-col ${accentBorder} border-l-[3.5px] ${isSelected ? 'ring-2 ring-primary/20 border-primary' : ''
                  }`}
              >
                <div className="py-2.5 px-3.5 flex flex-col xl:flex-row items-stretch xl:items-center justify-between gap-3">
                  {/* Left Column: Status Badge, LIFT Number, Date */}
                  <div className="flex items-center gap-2.5 shrink-0 min-w-[155px]">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleSelect(del.delivery_id)}
                      className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer shrink-0 mt-0.5"
                    />
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {renderStatusBadge(del.status)}
                        <DeliveryTimingBadge timing={timing} />
                      </div>
                      <div className="text-sm sm:text-base font-bold text-slate-900 tracking-tight leading-tight">
                        {del.lifting_number || '—'}
                      </div>
                      <div className="flex items-center gap-1 text-[11px] text-slate-500 font-medium whitespace-nowrap leading-none">
                        <Calendar size={11} className="text-slate-400 shrink-0" />
                        <span>Dispatch: {del.delivery_date ? format(new Date(del.delivery_date), 'dd MMM yyyy') : '—'}</span>
                      </div>
                      {expDispatchDate && (
                        <div className="flex items-center gap-1 text-[11px] text-slate-400 font-medium whitespace-nowrap leading-none">
                          <Clock size={11} className="text-slate-400 shrink-0" />
                          <span>Exp Dispatch: {format(new Date(expDispatchDate), 'dd MMM yyyy')}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Vertical Divider */}
                  <div className="hidden xl:block w-px self-stretch bg-slate-200/70 my-0.5" />

                  {/* Middle Column: Product & Logistics */}
                  <div className="flex-1 min-w-0 flex flex-col justify-center gap-1.5">
                    <div className="flex items-center gap-2.5">
                      <div className="w-9 h-9 rounded-lg bg-slate-100 border border-slate-200/80 flex items-center justify-center shrink-0 shadow-2xs overflow-hidden">
                        {prod.image_url ? (
                          <img src={prod.image_url} alt={prod.name} className="w-full h-full object-cover" />
                        ) : (
                          <div className="w-full h-full bg-gradient-to-br from-slate-50 to-slate-200 flex items-center justify-center text-slate-500 font-bold text-xs">
                            <Package size={18} className="text-slate-400" />
                          </div>
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-bold text-slate-900 text-xs sm:text-sm truncate" title={prod.name}>
                            {prod.name || '—'}
                          </span>
                          {indent.process_type && (
                            <IndentTypeBadge processType={indent.process_type} />
                          )}
                        </div>
                        <div className="text-[11px] text-slate-400 font-medium leading-tight">
                          {pkgSizeDisplay}
                        </div>
                      </div>
                    </div>

                    {/* Metadata Row: Vendor, Transporter, Godown, [Vehicle], [LR No] */}
                    <div className="flex items-center gap-x-4 gap-y-1 flex-wrap text-[11px]">
                      <div className="flex items-center gap-1 text-slate-600">
                        <User size={12} className="text-slate-400 shrink-0" />
                        <span className="text-slate-400">Vendor:</span>
                        <span className="font-medium text-slate-700 truncate max-w-[130px]" title={vendorName}>{vendorName || '—'}</span>
                      </div>
                      <div className="flex items-center gap-1 text-slate-600">
                        <Truck size={12} className="text-slate-400 shrink-0" />
                        <span className="text-slate-400">Transporter:</span>
                        <span className="font-medium text-slate-700 truncate max-w-[130px]" title={transporterName}>{transporterName || '—'}</span>
                      </div>
                      <div className="flex items-center gap-1 text-slate-600">
                        <MapPin size={12} className="text-slate-400 shrink-0" />
                        <span className="text-slate-400">Godown:</span>
                        <span className="font-semibold text-slate-800 truncate max-w-[130px]" title={godownName}>{godownName}</span>
                      </div>
                      {hasVehicle && (
                        <div className="flex items-center gap-1 text-slate-600">
                          <Truck size={12} className="text-slate-400 shrink-0" />
                          <span className="text-slate-400">Vehicle:</span>
                          <span className="font-medium text-slate-700">{vehicleNum}</span>
                        </div>
                      )}
                      {hasLr && (
                        <div className="flex items-center gap-1 text-slate-600">
                          <FileText size={12} className="text-slate-400 shrink-0" />
                          <span className="text-slate-400">LR No:</span>
                          <span className="font-medium text-slate-700">{lrNum}</span>
                        </div>
                      )}
                      {hasDriver && (
                        <div className="flex items-center gap-1 text-slate-600">
                          <Phone size={12} className="text-slate-400 shrink-0" />
                          <span className="text-slate-400">Driver:</span>
                          <span className="font-medium text-slate-700">{driverNum}</span>
                        </div>
                      )}
                      {hasRemarks && (
                        <div className="flex items-center gap-1 text-slate-600">
                          <MessageSquare size={12} className="text-slate-400 shrink-0" />
                          <span className="text-slate-400">Remarks:</span>
                          <span className="font-medium text-slate-700 truncate max-w-[130px]" title={remarksVal}>{remarksVal}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Middle-Right: Quantities Box with Progress Bar */}
                  <div className={`py-1.5 px-3 rounded-lg border flex flex-col justify-between gap-1.5 min-w-[190px] sm:min-w-[210px] shrink-0 ${isReceived
                    ? 'bg-emerald-50/50 border-emerald-200/70'
                    : isInTransit
                      ? 'bg-blue-50/50 border-blue-200/70'
                      : 'bg-amber-50/50 border-amber-200/70'
                    }`}>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <div className="w-5 h-5 rounded bg-white/90 border border-slate-200/60 flex items-center justify-center shrink-0">
                          <Package size={11} className={isReceived ? 'text-emerald-600' : isInTransit ? 'text-blue-600' : 'text-amber-600'} />
                        </div>
                        <span className="font-bold text-slate-900 text-xs">
                          {recvQty} / {dispatchQty} {unitLabel}
                        </span>
                      </div>
                      <span className={`text-[10px] font-semibold leading-none ${isReceived ? 'text-emerald-700' : (recvQty === 0 ? 'text-amber-700' : 'text-blue-700')
                        }`}>
                        {recvQty === 0 ? 'Not received' : (percentReceived >= 100 ? '100% received' : `${percentReceived}% received`)}
                      </span>
                    </div>

                    <div className="w-full h-1.5 rounded-full bg-slate-200/80 overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${isReceived ? 'bg-emerald-500' : isInTransit ? 'bg-blue-500' : 'bg-amber-500'
                          }`}
                        style={{ width: `${Math.min(100, Math.max(0, percentReceived))}%` }}
                      />
                    </div>

                    <div className="flex items-center justify-between text-[10px] text-slate-500 leading-none">
                      <span>Dispatch: <strong className="text-slate-800">{dispatchQty}</strong></span>
                      <span>Recv: <strong className="text-emerald-700">{recvQty}</strong></span>
                    </div>
                  </div>

                  {/* Actions Column */}
                  {canModify && (
                    <div className="flex items-center justify-end xl:justify-center gap-1.5 shrink-0">
                      <Button
                        variant="ghost"
                        size="icon"
                        type="button"
                        title="Delete Delivery"
                        onClick={() => handleDeleteDelivery(del)}
                        className="p-1 h-7 w-7 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg shrink-0"
                      >
                        <Trash2 size={13} />
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  if (loading) {
    return (
      <div className="bg-white rounded-xl border border-slate-200 p-12 text-center">
        <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-primary mx-auto mb-3" />
        <p className="text-sm text-slate-400">Loading delivery data...</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 font-sans flex-1">
      {/* Sub-tabs + Search & Filter Toolbar, all in one wrapping row */}
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => { setActiveSubTab('pending'); setCurrentPage(1); setSelectedItems(new Set()); }}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-all flex items-center gap-1.5 ${activeSubTab === 'pending'
              ? 'bg-primary/10 text-primary'
              : 'text-slate-500 hover:bg-slate-50 hover:text-slate-700'
              }`}
          >
            <Clock size={14} />
            Pending
            <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${activeSubTab === 'pending' ? 'bg-primary/15 text-primary' : 'bg-slate-100 text-slate-500'
              }`}>
              {items.length}
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveSubTab('history');
              setCurrentPage(1);
              setSelectedItems(new Set());
              if (timingFilter === 'due_today' || timingFilter === 'on_track') setTimingFilter('');
            }}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-all flex items-center gap-1.5 ${activeSubTab === 'history'
              ? 'bg-primary/10 text-primary'
              : 'text-slate-500 hover:bg-slate-50 hover:text-slate-700'
              }`}
          >
            <History size={14} />
            History
            <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${activeSubTab === 'history' ? 'bg-primary/15 text-primary' : 'bg-slate-100 text-slate-500'
              }`}>
              {historyItems.length}
            </span>
          </button>
        </div>

        <div className="relative w-full sm:w-60 lg:w-64 min-w-[180px]">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 z-10" size={16} />
          <Input
            type="text"
            placeholder="Search indent no., product, vendor..."
            className="pl-9 h-9 text-xs w-full bg-white shadow-sm border-slate-200"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
          />
        </div>

        <select
          value={indentFilter}
          onChange={e => setIndentFilter(e.target.value)}
          className="h-9 px-2.5 rounded-md border border-slate-200 bg-white text-xs text-slate-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30 shrink-0 min-w-[120px] max-w-[160px]"
        >
          <option value="">-- All Indents --</option>
          {indentOptions.map(num => (
            <option key={num} value={num}>{num}</option>
          ))}
        </select>

        <select
          value={productFilter}
          onChange={e => setProductFilter(e.target.value)}
          className="h-9 px-2.5 rounded-md border border-slate-200 bg-white text-xs text-slate-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30 shrink-0 min-w-[130px] max-w-[170px]"
        >
          <option value="">-- All Products --</option>
          {productOptions.map(p => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>

        {activeSubTab === 'pending' ? (
          <select
            value={vendorFilter}
            onChange={e => setVendorFilter(e.target.value)}
            className="h-9 px-2.5 rounded-md border border-slate-200 bg-white text-xs text-slate-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30 shrink-0 min-w-[130px] max-w-[170px]"
          >
            <option value="">-- All Vendors --</option>
            {vendorOptions.map(v => (
              <option key={v.id} value={v.id}>{v.name}</option>
            ))}
          </select>
        ) : (
          <Dropdown
            value={vendorFilter}
            onValueChange={setVendorFilter}
            options={[{ value: '', label: '-- All Transporters --' }, ...transporters.map(t => ({ value: t.name, label: t.name }))]}
            placeholder="-- All Transporters --"
            searchPlaceholder="Search transporters..."
            align="start"
            className="h-9 text-xs shrink-0 w-44 bg-white"
          />
        )}

        <select
          value={timingFilter}
          onChange={e => setTimingFilter(e.target.value)}
          className="h-9 px-2.5 rounded-md border border-slate-200 bg-white text-xs text-slate-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30 shrink-0 min-w-[135px] max-w-[175px]"
        >
          <option value="">-- All Timing --</option>
          <option value="on_time">On Time</option>
          <option value="early">Early</option>
          {activeSubTab === 'pending' && <option value="due_today">Due Today</option>}
          {activeSubTab === 'pending' && <option value="on_track">On Track</option>}
          <option value="delayed">Delayed</option>
          <option value="no_date">No Exp. Date</option>
        </select>

        {(searchTerm || indentFilter || productFilter || vendorFilter || timingFilter) && (
          <Button
            variant="outline"
            size="sm"
            onClick={clearFilters}
            className="h-9 px-2.5 text-xs border-slate-200 hover:bg-slate-50 text-slate-600 shadow-sm shrink-0 gap-1"
            title="Clear all filters"
          >
            <X size={13} />
            Clear
          </Button>
        )}

        <div className="flex items-center gap-2 shrink-0 sm:ml-auto">
          {/* View Mode Switcher */}
          <div className="flex items-center border border-slate-200 rounded-lg p-0.5 bg-slate-50 shrink-0">
            <button
              type="button"
              onClick={() => handleViewModeChange('card')}
              className={`p-1.5 rounded-md text-xs font-medium flex items-center gap-1 transition-all ${viewMode === 'card'
                ? 'bg-white text-primary shadow-sm'
                : 'text-slate-500 hover:text-slate-800'
                }`}
              title="Card View"
            >
              <LayoutGrid size={14} />
              <span className="hidden sm:inline">Cards</span>
            </button>
            <button
              type="button"
              onClick={() => handleViewModeChange('table')}
              className={`p-1.5 rounded-md text-xs font-medium flex items-center gap-1 transition-all ${viewMode === 'table'
                ? 'bg-white text-primary shadow-sm'
                : 'text-slate-500 hover:text-slate-800'
                }`}
              title="Table View"
            >
              <LayoutList size={14} />
              <span className="hidden sm:inline">Table</span>
            </button>
          </div>

          <span className="text-xs text-slate-400 font-medium whitespace-nowrap">{currentList.length} item{currentList.length !== 1 ? 's' : ''}</span>

          <button
            type="button"
            onClick={() => {
              const next = !whatsappEnabled;
              setWhatsappEnabled(next);
              localStorage.setItem('purchase_delivered_whatsapp', next ? 'on' : 'off');
            }}
            className={`h-9 px-2.5 rounded-md border text-xs font-medium flex items-center gap-1.5 shadow-sm transition-all shrink-0 ${whatsappEnabled
              ? 'bg-green-50 border-green-200 text-green-700 hover:bg-green-100'
              : 'bg-slate-50 border-slate-200 text-slate-500 hover:bg-slate-100'
              }`}
            title={whatsappEnabled ? 'Purchase delivered WhatsApp: ON (click to disable)' : 'Purchase delivered WhatsApp: OFF (click to enable)'}
          >
            <MessageCircle size={14} />
            WhatsApp {whatsappEnabled ? 'On' : 'Off'}
          </button>

          {canModify && selectedItems.size > 0 && (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={handleDeleteSelected}
              disabled={deletingSelected}
              className="h-9 px-3 text-xs bg-red-600 hover:bg-red-700 text-white font-medium gap-1.5 shadow-sm shrink-0 animate-in fade-in"
            >
              {deletingSelected ? (
                <div className="animate-spin rounded-full h-3.5 w-3.5 border-t-2 border-b-2 border-white" />
              ) : (
                <Trash2 size={14} />
              )}
              Delete Selected ({selectedItems.size})
            </Button>
          )}

          {activeSubTab === 'pending' && (
            <Button
              type="button"
              onClick={handleSubmitDeliveries}
              disabled={submitting || selectedItems.size === 0}
              size="sm"
              className="h-9 px-4 text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white rounded-lg shadow-sm disabled:opacity-50 transition-all flex items-center gap-1.5 shrink-0"
            >
              {submitting ? (
                <div className="animate-spin rounded-full h-3.5 w-3.5 border-t-2 border-b-2 border-white" />
              ) : (
                <Check size={14} />
              )}
              {submitting ? 'Submitting...' : 'Submit'}
            </Button>
          )}
        </div>
      </div>

      {/* Main Table - Modern Dispatch Day Container */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm flex flex-col">
        {/* ── Sub-header bar with Select All Checkbox & Count (same as Sales Dispatch Planning) ── */}
        <div className="flex items-center justify-between px-4 py-2.5 bg-slate-50 border-b border-slate-100 text-[11px] text-slate-500 flex-wrap shrink-0">
          <div className="flex items-center gap-2">
            <span className="font-medium text-slate-600">
              {currentList.length} item{currentList.length !== 1 ? 's' : ''}
            </span>
            {selectedItems.size > 0 && (
              <span className="text-primary font-semibold">({selectedItems.size} selected)</span>
            )}
          </div>
          <label className="flex items-center gap-1.5 text-xs font-medium text-slate-600 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={allSelected}
              onChange={toggleSelectAll}
              className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer"
            />
            <span>Select All</span>
          </label>
        </div>

        {activeSubTab === 'pending' ? (
          viewMode === 'card' ? renderPendingCards() : (
            /* PENDING TABLE */
            <TableScrollSync>
              <table className="w-full text-xs">
                <thead className="bg-blue-50 border-b border-slate-200">
                  <tr>
                    <th className="sticky left-0 z-20 bg-blue-50 w-12 min-w-12 px-2 py-3 text-center">
                      <div className="flex items-center justify-center gap-1.5">
                        <input type="checkbox" checked={allSelected} onChange={toggleSelectAll} className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer" />
                      </div>
                    </th>
                    {canModify && (
                      <th className="sticky left-12 z-20 bg-blue-50 w-20 min-w-20 px-2 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)]">
                        Action
                      </th>
                    )}
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Date</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Indent No.</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Vendor Name</th>
                    <th className={`sticky ${productLeft} z-20 bg-blue-50 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)] text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap`}>Product Name</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">IMS</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Current Stock</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Total Qty</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Pending Qty</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Rate</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Pkg/Bag</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[130px] whitespace-nowrap">Expected Dispatch Date</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[130px] whitespace-nowrap">Actual Date</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[120px] whitespace-nowrap">Delivery Timing</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[100px] whitespace-nowrap">Dispatch Unit</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[100px] whitespace-nowrap">Dispatch Qty</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[100px] whitespace-nowrap">Dispatch in BAG</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[100px] whitespace-nowrap">Dispatch in KG</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[140px] whitespace-nowrap">Transporter</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[120px] whitespace-nowrap">LR No.</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[130px] whitespace-nowrap">Vehicle No.</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[130px] whitespace-nowrap">Driver No.</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Indent Type</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[130px] whitespace-nowrap">Remarks</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {currentList.length === 0 && (
                    <tr>
                      <td colSpan={canModify ? 25 : 24} className="p-12 text-center text-slate-400">
                        <ShoppingCart size={36} className="mx-auto mb-2 text-slate-300" />
                        <p className="text-sm font-medium">No approved deliveries available.</p>
                      </td>
                    </tr>
                  )}
                  {currentPageItems.map(item => {
                    const indent = item.purchase_indents || {};
                    const isSelected = selectedItems.has(item.item_id);
                    const product = effectiveProduct(item);
                    const pendingQty = effectivePendingQty(item);
                    const pkgSize = getPackagingSize(product);
                    const transpId = getRowVal(item.item_id, 'transporter_id');
                    const selectedTransporter = transporters.find(t => String(t.transporter_id) === String(transpId));

                    const masterUnit = (product?.unit || '').toLowerCase();
                    const currentPkgSize = getRowVal(item.item_id, 'packaging_size', pkgSize);
                    const dispatchUnit = getRowVal(item.item_id, 'dispatch_unit', masterUnit);
                    const dispatchQtyVal = getRowVal(item.item_id, 'del_qty_kg', String(pendingQty));
                    const dispatchQtyBag = convertDispatchQty(dispatchQtyVal, dispatchUnit, 'bag', currentPkgSize);
                    const dispatchQtyKg = convertDispatchQty(dispatchQtyVal, dispatchUnit, 'kg', currentPkgSize);

                    const savedRate = (item.rate != null && item.rate !== '') || (item.approved_rate != null && item.approved_rate !== '') ? item.rate ?? item.approved_rate : '';
                    const vendorName = item.approved_vendor?.name || item.item_vendor?.name || '—';

                    return (
                      <tr key={item.item_id} className={`group hover:bg-slate-50/60 transition-colors ${isSelected ? 'bg-primary/5' : ''}`}>
                        <td className={`sticky left-0 z-[5] w-12 min-w-12 px-2 py-3 text-center whitespace-nowrap ${isSelected ? 'bg-sky-50' : 'bg-white group-hover:bg-slate-50'}`}>
                          <div className="flex items-center justify-center gap-1.5">
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => toggleSelect(item.item_id)}
                              className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer"
                            />
                          </div>
                        </td>
                        {canModify && (
                          <td className={`sticky left-12 z-[5] w-20 min-w-20 px-2 py-3 text-center whitespace-nowrap shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)] ${isSelected ? 'bg-sky-50' : 'bg-white group-hover:bg-slate-50'}`}>
                            <div className="flex items-center justify-center gap-1">
                              {!isSelected && (
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  type="button"
                                  title="Edit Indent"
                                  onClick={() => setEditingItem(item)}
                                  className="p-1 h-6 w-6 text-slate-400 hover:text-primary hover:bg-primary/10 rounded transition-all"
                                >
                                  <Pencil size={13} />
                                </Button>
                              )}
                              <Button
                                variant="ghost"
                                size="icon"
                                type="button"
                                title="Delete Row"
                                onClick={() => handleDeletePendingItem(item)}
                                className="p-1 h-6 w-6 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition-all"
                              >
                                <Trash2 size={13} />
                              </Button>
                            </div>
                          </td>
                        )}
                        <td className="px-3 py-3 text-center whitespace-nowrap text-slate-500 text-xs">
                          {indent.indent_date ? format(new Date(indent.indent_date), 'dd/MM/yyyy') : '—'}
                        </td>
                        <td className="px-3 py-3 text-center font-semibold text-slate-800 whitespace-nowrap">
                          {indent.indent_number || '—'}
                        </td>
                        <td className="px-3 py-3 text-center font-medium text-slate-700 whitespace-nowrap">
                          {vendorName}
                        </td>
                        <td className={`sticky ${productLeft} z-[4] shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)] px-3 py-3 text-center whitespace-nowrap ${isSelected ? 'bg-sky-50' : 'bg-white group-hover:bg-slate-50'}`}>
                          <span className="text-slate-800 font-medium">{product?.name || '—'}</span>
                          <span className="text-slate-500 ml-1">({product?.unit || '—'})</span>
                        </td>
                        <td className="px-3 py-3 text-center whitespace-nowrap">
                          {item.product_id ? <ImsButton onClick={() => setImsProduct({ productId: product?.product_id || item.product_id, productName: product?.name })} /> : '—'}
                        </td>
                        <StockCell totals={stockTotals} productId={item.product_id} />
                        <td className="px-3 py-3 text-center font-semibold text-slate-700">
                          {item.quantity ?? '—'}
                        </td>
                        <td className="px-3 py-3 text-center font-semibold text-amber-600">
                          {pendingQty}
                        </td>
                        <td className="px-3 py-3 text-center text-slate-600">
                          {savedRate !== '' && savedRate != null ? `₹${Number(savedRate).toFixed(2)}` : '—'}
                        </td>
                        <td className="px-3 py-3 text-center">
                          <Input
                            type="number"
                            step="0.01"
                            min="0"
                            placeholder="Pkg/Bag"
                            value={getRowVal(item.item_id, 'packaging_size', pkgSize)}
                            onChange={e => setRowVal(item.item_id, 'packaging_size', e.target.value)}
                            className="h-8 text-xs text-center bg-slate-50/50 border-slate-200 focus:bg-white w-20"
                          />
                        </td>
                        <td className="px-3 py-3 text-center">
                          <DatePicker
                            showActions
                            value={item.expected_dispatch_date || (item.planning_date ? String(item.planning_date).slice(0, 10) : '')}
                            onChange={e => handleExpectedDispatchDateChange(item.item_id, e.target.value)}
                            placeholder="Select date"
                            className="h-8 text-xs min-w-[130px] bg-slate-50/50 border-slate-200"
                          />
                        </td>
                        <td className="px-3 py-3 text-center">
                          <DatePicker
                            showActions
                            value={getRowVal(item.item_id, 'actual_date', item.last_actual_date || '')}
                            onChange={e => setFieldForSelected(item.item_id, 'actual_date', e.target.value)}
                            placeholder="Select date"
                            className="h-8 text-xs min-w-[130px] bg-slate-50/50 border-slate-200"
                          />
                        </td>
                        <td className="px-3 py-3 text-center whitespace-nowrap">
                          <DeliveryTimingBadge timing={getPendingTiming(item)} />
                        </td>
                        <td className="px-3 py-3 text-center">
                          <select
                            value={dispatchUnit}
                            onChange={e => handleDispatchUnitChange(item, e.target.value)}
                            className="w-full h-8 text-xs px-2 rounded-md border border-slate-200 bg-slate-50/50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-primary/30"
                          >
                            <option value="bag">BAG</option>
                            <option value="kg">KG</option>
                          </select>
                        </td>
                        <td className="px-3 py-3 text-center">
                          <Input
                            type="number"
                            step="0.01"
                            min="0"
                            max={convertDispatchQty(pendingQty, masterUnit, dispatchUnit, currentPkgSize)}
                            placeholder="Dispatch Qty"
                            value={dispatchQtyVal}
                            onChange={e => handleReceivedQtyChange(item, e.target.value)}
                            className="h-8 text-xs font-semibold text-center bg-slate-50/50 border-slate-200 focus:bg-white"
                          />
                        </td>
                        <td className={`px-3 py-3 text-center font-medium whitespace-nowrap ${masterUnit === 'bag' ? 'text-slate-800' : 'text-slate-500'}`}>
                          {dispatchQtyBag ? Number(dispatchQtyBag.toFixed(2)) : '—'}
                        </td>
                        <td className={`px-3 py-3 text-center font-medium whitespace-nowrap ${masterUnit === 'kg' ? 'text-slate-800' : 'text-slate-500'}`}>
                          {dispatchQtyKg ? Number(dispatchQtyKg.toFixed(2)) : '—'}
                        </td>
                        <td className="px-3 py-3 text-center">
                          <Dropdown
                            value={transpId ? String(transpId) : ''}
                            onValueChange={v => handleTransporterChange(item.item_id, v)}
                            options={transporterSelectOptions}
                            placeholder="Select transporter..."
                            searchPlaceholder="Search transporters..."
                            align="start"
                            className="h-8 text-xs min-w-[160px]"
                          />
                        </td>
                        <td className="px-3 py-3 text-center">
                          <Input
                            type="text"
                            placeholder="LR No."
                            value={getRowVal(item.item_id, 'lr_number')}
                            onChange={e => setFieldForSelected(item.item_id, 'lr_number', e.target.value)}
                            className="h-8 text-xs bg-slate-50/50 border-slate-200 focus:bg-white min-w-[110px]"
                          />
                        </td>
                        <td className="px-3 py-3 text-center">
                          <Input
                            type="text"
                            placeholder="Vehicle No."
                            value={getRowVal(item.item_id, 'vehicle_number', selectedTransporter?.vehicle_number || '')}
                            onChange={e => setFieldForSelected(item.item_id, 'vehicle_number', e.target.value)}
                            className="h-8 text-xs bg-slate-50/50 border-slate-200 focus:bg-white min-w-[120px]"
                          />
                        </td>
                        <td className="px-3 py-3 text-center">
                          <Input
                            type="text"
                            placeholder="Driver No."
                            value={getRowVal(item.item_id, 'driver_phone_number', selectedTransporter?.driver_phone_number || '')}
                            onChange={e => setFieldForSelected(item.item_id, 'driver_phone_number', e.target.value)}
                            className="h-8 text-xs bg-slate-50/50 border-slate-200 focus:bg-white min-w-[120px]"
                          />
                        </td>
                        <td className="px-3 py-3 text-center">
                          <IndentTypeBadge processType={indent.process_type || item.process_type} />
                        </td>
                        <td className="px-3 py-3 text-center">
                          <Input
                            type="text"
                            placeholder="Remarks..."
                            value={getRowVal(item.item_id, 'remarks')}
                            onChange={e => setFieldForSelected(item.item_id, 'remarks', e.target.value)}
                            className="h-8 text-xs bg-slate-50/50 border-slate-200 focus:bg-white min-w-[130px]"
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </TableScrollSync>
          )
        ) : (
          viewMode === 'card' ? renderHistoryCards() : (
            /* HISTORY TABLE */
            <TableScrollSync>
              <table className="w-full text-xs">
                <thead className="bg-blue-50 border-b border-slate-200">
                  <tr>
                    <th className="sticky left-0 z-20 bg-blue-50 w-12 min-w-12 px-2 py-3 text-center">
                      <div className="flex items-center justify-center gap-1.5">
                        <input type="checkbox" checked={allSelected} onChange={toggleSelectAll} className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer" />
                      </div>
                    </th>
                    {canModify && (
                      <th className="sticky left-12 z-20 bg-blue-50 w-20 min-w-20 px-2 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)]">
                        Action
                      </th>
                    )}
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Date</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Lifting No.</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Indent No.</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Vendor Name</th>
                    <th className={`sticky ${productLeft} z-20 bg-blue-50 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)] text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap`}>Product Name</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">IMS</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Current Stock</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Rate</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Received Qty</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Dispatch in BAG</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Dispatch in KG</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Transporter</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">LR No.</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Driver No.</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Vehicle No.</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Expected Dispatch Date</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Delivery Timing</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Status</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Indent Type</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Remarks</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {currentList.length === 0 && (
                    <tr>
                      <td colSpan={canModify ? 22 : 21} className="p-12 text-center text-slate-400">
                        <ShoppingCart size={36} className="mx-auto mb-2 text-slate-300" />
                        <p className="text-sm font-medium">No delivery history found.</p>
                      </td>
                    </tr>
                  )}
                  {currentPageItems.map(del => {
                    const prod = del.purchase_indent_items?.products || {};
                    const qtyKg = Number(del.received_quantity || 0);
                    const indentNum = del.purchase_indent_items?.purchase_indents?.indent_number || '—';
                    const vendorName = del.purchase_indent_items?.approved_vendor?.name || del.purchase_indent_items?.item_vendor?.name || '—';

                    if (del._deleted) {
                      const deletedNote = `${formatQty(del.deleted_qty)} ${prod.unit || ''} deleted${del.delete_type === 'remainder' ? ' (pending remainder)' : ''}${del.deleted_by_name ? ` by ${del.deleted_by_name}` : ''}`;
                      return (
                        <tr key={del.delivery_id} className="group bg-red-50/40 hover:bg-red-50/70 transition-colors">
                          <td className="sticky left-0 z-[5] w-12 min-w-12 px-2 py-3 bg-red-50 group-hover:bg-red-50" />
                          {canModify && (
                            <td className="sticky left-12 z-[5] w-20 min-w-20 px-2 py-3 text-center bg-red-50 group-hover:bg-red-50 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)]">
                              <Button
                                variant="ghost"
                                size="icon"
                                type="button"
                                title="View deleted indent"
                                onClick={() => setViewingDeleted(del._record)}
                                className="p-1 h-6 w-6 text-slate-500 hover:text-primary hover:bg-primary/10 rounded"
                              >
                                <Eye size={14} />
                              </Button>
                            </td>
                          )}
                          <td className="px-3 py-3 text-center whitespace-nowrap text-slate-500 text-xs">
                            {del.created_at ? format(new Date(del.created_at), 'dd/MM/yyyy') : '—'}
                          </td>
                          <td className="px-3 py-3 text-center text-slate-400 whitespace-nowrap">—</td>
                          <td className="px-3 py-3 text-center font-semibold text-slate-700 whitespace-nowrap">{indentNum}</td>
                          <td className="px-3 py-3 text-center text-slate-700 font-medium whitespace-nowrap">{vendorName}</td>
                          <td className={`sticky ${productLeft} z-[4] bg-red-50 group-hover:bg-red-50 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)] px-3 py-3 text-center font-medium text-slate-800 whitespace-nowrap`}>
                            {prod.name || '—'}
                            <span className="text-slate-500 ml-1">({prod.unit || '—'})</span>
                          </td>
                          <td className="px-3 py-3 text-center whitespace-nowrap">
                            {del.purchase_indent_items?.product_id ? <ImsButton onClick={() => setImsProduct({ productId: del.purchase_indent_items?.product_id, productName: prod.name })} /> : '—'}
                          </td>
                          <StockCell totals={stockTotals} productId={del.purchase_indent_items?.product_id} />
                          <td className="px-3 py-3 text-center text-slate-700 whitespace-nowrap">
                            {del.purchase_indent_items?.rate != null ? `₹${Number(del.purchase_indent_items.rate).toFixed(2)}` : '—'}
                          </td>
                          <td className="px-3 py-3 text-center text-slate-400">—</td>
                          <td className="px-3 py-3 text-center text-slate-400">—</td>
                          <td className="px-3 py-3 text-center text-slate-400">—</td>
                          <td className="px-3 py-3 text-center text-slate-400">—</td>
                          <td className="px-3 py-3 text-center text-slate-400">—</td>
                          <td className="px-3 py-3 text-center text-slate-400">—</td>
                          <td className="px-3 py-3 text-center text-slate-400">—</td>
                          <td className="px-3 py-3 text-center text-slate-400">—</td>
                          <td className="px-3 py-3 text-center text-slate-400">—</td>
                          <td className="px-3 py-3 text-center whitespace-nowrap">{renderStatusBadge('Deleted')}</td>
                          <td className="px-3 py-3 text-center">
                            <IndentTypeBadge processType={del.purchase_indent_items?.purchase_indents?.process_type} />
                          </td>
                          <td className="px-3 py-3 text-center text-red-700 font-medium max-w-[240px] truncate" title={deletedNote}>
                            {deletedNote}
                          </td>
                        </tr>
                      );
                    }

                    return (
                      <tr key={del.delivery_id} className="group hover:bg-slate-50/60 transition-colors">
                        <td className="sticky left-0 z-[5] w-12 min-w-12 px-2 py-3 text-center whitespace-nowrap bg-white group-hover:bg-slate-50">
                          <div className="flex items-center justify-center gap-1.5">
                            <input
                              type="checkbox"
                              checked={selectedItems.has(del.delivery_id)}
                              onChange={() => toggleSelect(del.delivery_id)}
                              className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer"
                            />
                          </div>
                        </td>
                        {canModify && (
                          <td className="sticky left-12 z-[5] w-20 min-w-20 px-2 py-3 text-center whitespace-nowrap bg-white group-hover:bg-slate-50 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)]">
                            <div className="flex items-center justify-center gap-1">
                              <Button
                                variant="ghost"
                                size="icon"
                                type="button"
                                title="Delete Delivery"
                                onClick={() => handleDeleteDelivery(del)}
                                className="p-1 h-6 w-6 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded"
                              >
                                <Trash2 size={13} />
                              </Button>
                            </div>
                          </td>
                        )}
                        <td className="px-3 py-3 text-center whitespace-nowrap text-slate-500 text-xs">
                          {del.delivery_date ? format(new Date(del.delivery_date), 'dd/MM/yyyy') : '—'}
                        </td>
                        <td className="px-3 py-3 text-center font-semibold text-slate-800 whitespace-nowrap">
                          {del.lifting_number || '—'}
                        </td>
                        <td className="px-3 py-3 text-center font-semibold text-slate-700 whitespace-nowrap">
                          {indentNum}
                        </td>
                        <td className="px-3 py-3 text-center text-slate-700 font-medium whitespace-nowrap">
                          {vendorName}
                        </td>
                        <td className={`sticky ${productLeft} z-[4] bg-white group-hover:bg-slate-50 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)] px-3 py-3 text-center font-medium text-slate-800 whitespace-nowrap`}>
                          {prod.name || '—'}
                          <span className="text-slate-500 ml-1">({prod.unit || '—'})</span>
                        </td>
                        <td className="px-3 py-3 text-center whitespace-nowrap">
                          {del.purchase_indent_items?.product_id ? <ImsButton onClick={() => setImsProduct({ productId: del.purchase_indent_items?.product_id, productName: prod.name })} /> : '—'}
                        </td>
                        <StockCell totals={stockTotals} productId={del.purchase_indent_items?.product_id} />
                        <td className="px-3 py-3 text-center text-slate-700 whitespace-nowrap">
                          {del.purchase_indent_items?.rate != null ? `₹${Number(del.purchase_indent_items.rate).toFixed(2)}` : '—'}
                        </td>
                        <td className="px-3 py-3 text-center font-bold text-emerald-700">
                          {qtyKg}
                        </td>
                        <td className="px-3 py-3 text-center text-slate-700 whitespace-nowrap">
                          {del.dispatch_qty_bag != null ? Number(Number(del.dispatch_qty_bag).toFixed(2)) : '—'}
                        </td>
                        <td className="px-3 py-3 text-center text-slate-700 whitespace-nowrap">
                          {del.dispatch_qty_kg != null ? Number(Number(del.dispatch_qty_kg).toFixed(2)) : '—'}
                        </td>
                        <td className="px-3 py-3 text-center text-slate-700 whitespace-nowrap">
                          {del.transporters?.name || '—'}
                        </td>
                        <td className="px-3 py-3 text-center text-slate-600 whitespace-nowrap">
                          {del.lr_number || '—'}
                        </td>
                        <td className="px-3 py-3 text-center text-slate-600 whitespace-nowrap">
                          {del.driver_phone_number || '—'}
                        </td>
                        <td className="px-3 py-3 text-center text-slate-600 whitespace-nowrap">
                          {del.vehicle_number || '—'}
                        </td>
                        <td className="px-3 py-3 text-center text-slate-600 whitespace-nowrap">
                          {(() => {
                            const expDate = getHistoryExpDate(del);
                            return expDate ? format(new Date(expDate), 'dd/MM/yyyy') : '—';
                          })()}
                        </td>
                        <td className="px-3 py-3 text-center whitespace-nowrap">
                          <DeliveryTimingBadge timing={getHistoryTiming(del)} />
                        </td>
                        <td className="px-3 py-3 text-center whitespace-nowrap">
                          {renderStatusBadge(del.status)}
                        </td>
                        <td className="px-3 py-3 text-center">
                          <IndentTypeBadge processType={del.purchase_indent_items?.purchase_indents?.process_type} />
                        </td>
                        <td className="px-3 py-3 text-center text-slate-600 max-w-[200px] truncate" title={del.remarks || ''}>
                          {del.remarks || '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </TableScrollSync>
          )
        )}

        <div className="shrink-0 px-4 py-3 border-t border-slate-100 bg-blue-50 flex flex-col sm:flex-row items-center justify-between gap-3">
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
              {currentList.length > 0 ? (currentPage - 1) * effectivePageSize + 1 : 0}-{Math.min(currentPage * effectivePageSize, currentList.length)} of {currentList.length} items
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

      <DeletedIndentDetailsModal
        record={viewingDeleted}
        onClose={() => setViewingDeleted(null)}
        godowns={godowns}
        vendors={vendors}
      />

      <EditDeliveryIndentModal
        isOpen={!!editingItem}
        onClose={() => setEditingItem(null)}
        item={editingItem}
        products={products}
        vendors={vendors}
        user={user}
        onSuccess={loadData}
      />
      <ProductImsModal product={imsProduct} onClose={() => setImsProduct(null)} />
    </div>
  );
};

export default DeliveryTable;

