import { useState, useEffect, useMemo } from 'react';
import { useOwnStockTotals, StockCell } from '@/components/ProductStockPanel';
import ProductImsModal, { ImsButton } from '@/components/ProductImsModal';
import { PackageOpen, Clock, Search, Zap, ArrowRightLeft, Loader2, ChevronLeft, ChevronRight, Trash2, LayoutGrid, LayoutList, Calendar, Check, CheckCircle2, Truck, User, MapPin, FileText, Package, RotateCw, ChevronDown, ChevronUp, Save, Phone, MessageSquare, Pencil, X } from 'lucide-react';
import { format } from 'date-fns';
import { Dropdown } from '@/components/ui/dropdown';
import { useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { getAawakDeliveries, updateAawakLift, deleteDelivery, updateDeliveriesExpectedDeliveryDate, updateAawakLiftInfo, revertLiftToPending } from '../../../services/purchaseService';
import { getGroupNameFromItem } from '../../../services/productGroupingService';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { DatePicker } from '@/components/ui/date-picker';
import EditAawakLiftModal from './EditAawakLiftModal';
import { canEditOrDelete } from '../../../lib/permissions';
import TableScrollSync from '@/components/TableScrollSync';
import { roundQty, formatQty } from '../../../lib/qty';
import { useConfirm } from '@/hooks/useConfirm';
import { getPageSizeOptions, resolvePageSize } from '@/lib/pagination';

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100];

// Identity fields (Lifting No, Product, Transporter) are locked once stock has landed,
// but receiving details (Qty, Godown, Receiving Date, etc.) remain editable.
const isRowLocked = (del) => del?.status === 'Arrived' || del?.status === 'Received';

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

const AawakDetailsTable = ({ transporters = [], user, godowns = [], products = [], vendors = [], groups = [] }) => {
  const confirm = useConfirm();
  const [imsProduct, setImsProduct] = useState(null); // { productId, productName } — IMS popup
  const stockTotals = useOwnStockTotals(); // Current Stock column
  const canModify = canEditOrDelete(user);
  // Product Name pins right after the pinned checkbox (3rem) + Action (5rem)
  // columns — or just the checkbox when Action is hidden for read-only users.
  const productLeft = canModify ? 'left-32' : 'left-12';
  // `sub` / `q` URL params open a given sub-tab with that text searched —
  // used by Transporter Transactions' links to a lift or product.
  const [searchParams] = useSearchParams();
  const [activeSubTab, setActiveSubTab] = useState(() => {
    const sub = searchParams.get('sub');
    return ['pending', 'transporter-godown', 'history'].includes(sub) ? sub : 'pending';
  }); // 'pending' | 'transporter-godown' | 'history'
  const [deliveries, setDeliveries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState(() => searchParams.get('q') || '');
  const [dateFilter, setDateFilter] = useState('');
  const [productFilter, setProductFilter] = useState('');
  const [transporterFilter, setTransporterFilter] = useState('');
  const [expDateFilter, setExpDateFilter] = useState('');
  const [godownFilter, setGodownFilter] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(100);
  const [selectedLifts, setSelectedLifts] = useState(new Set());
  const [editingRows, setEditingRows] = useState({});
  const [editingLift, setEditingLift] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [savingLiftId, setSavingLiftId] = useState(null);
  const [deletingSelected, setDeletingSelected] = useState(false);
  const [viewMode, setViewMode] = useState(() => localStorage.getItem('purchase_view_mode') || 'card');

  const handleViewModeChange = (mode) => {
    setViewMode(mode);
    localStorage.setItem('purchase_view_mode', mode);
  };

  const isHistory = activeSubTab === 'history';
  const isTransporterGodown = activeSubTab === 'transporter-godown';
  const isPending = activeSubTab === 'pending';

  useEffect(() => { loadData(); }, []);
  useEffect(() => { setCurrentPage(1); }, [searchTerm, dateFilter, productFilter, transporterFilter, expDateFilter, godownFilter, activeSubTab, pageSize]);

  const loadData = async () => {
    setLoading(true);
    try {
      // Fetch all deliveries for Aawak Details
      const data = await getAawakDeliveries();
      setDeliveries(data);
    } catch (err) {
      console.error(err);
      toast.error('Failed to load aawak deliveries');
      setDeliveries([]);
    }
    setLoading(false);
  };

  // Pipeline division:
  // 1. Pending: 'In Transit' only (stock not yet recorded)
  const pendingDeliveries = useMemo(() => {
    return deliveries.filter(d => !d.status || d.status === 'In Transit');
  }, [deliveries]);

  // 2. Transporter Godown: 'In Transport Godown' / 'AT TPT GDN' (stock sitting at transporter's godown)
  const transporterGodownDeliveries = useMemo(() => {
    return deliveries.filter(d => d.status === 'In Transport Godown' || d.status === 'AT TPT GDN');
  }, [deliveries]);

  // 3. History: 'Arrived' & 'Received' (stock finalized at destination godown)
  const historyDeliveries = useMemo(() => {
    return deliveries.filter(d => d.status === 'Arrived' || d.status === 'Received');
  }, [deliveries]);

  const activeDeliveriesList = useMemo(() => {
    if (activeSubTab === 'transporter-godown') return transporterGodownDeliveries;
    if (activeSubTab === 'history') return historyDeliveries;
    return pendingDeliveries;
  }, [activeSubTab, pendingDeliveries, transporterGodownDeliveries, historyDeliveries]);

  const productOptions = useMemo(() => {
    const map = new Map();
    activeDeliveriesList.forEach(d => {
      const p = d.purchase_indent_items?.products;
      if (p?.name) map.set(p.name, p.name);
    });
    return Array.from(map.values());
  }, [activeDeliveriesList]);

  const transporterOptions = useMemo(() => {
    const map = new Map();
    activeDeliveriesList.forEach(d => {
      const name = d.transporters?.name || transporters.find(t => String(t.transporter_id) === String(d.transporter_id))?.name;
      if (name) map.set(name, name);
    });
    return Array.from(map.values());
  }, [activeDeliveriesList, transporters]);

  // Only real (Own) godowns are valid final destinations — Transporter-type
  // godowns are just stock-tracking placeholders used while "AT TPT GDN."
  const ownGodowns = useMemo(() =>
    godowns.filter(g => g.is_active && (g.godown_type || 'Own') === 'Own'),
    [godowns],
  );

  // 'Godown' is the default destination for every lift not yet arrived —
  // same convention as FactoryInModal / DispatchModal.
  const defaultGodownId = useMemo(() =>
    ownGodowns.find(g => g.name?.trim().toLowerCase() === 'godown')?.godown_id || '',
    [ownGodowns],
  );

  const ownGodownIds = useMemo(() => new Set(ownGodowns.map(g => String(g.godown_id))), [ownGodowns]);

  // Only an id the dropdown actually offers counts as chosen — anything else
  // (a transporter's godown while "AT TPT GDN", an inactive godown, nothing
  // at all) falls through to the next candidate and finally to 'Godown'.
  const resolveGodownId = (del) => {
    const isOption = (id) => id && ownGodownIds.has(String(id));
    const editGodown = editingRows[del.delivery_id]?.godown_id;
    if (isOption(editGodown)) return editGodown;
    const currentAlloc = del.purchase_delivery_godowns?.[0]?.godown_id;
    if (currentAlloc !== del.transporter_id && isOption(currentAlloc)) return currentAlloc;
    const approved = del.purchase_indent_items?.approved_godown_id;
    if (isOption(approved)) return approved;
    return defaultGodownId || '';
  };

  const filteredDeliveries = useMemo(() => {
    const term = searchTerm.toLowerCase();
    return activeDeliveriesList.filter(d => {
      // History filters on Receiving Date (falling back to when the lift was
      // marked Arrived, same as that column shows); other tabs use the lift Date.
      const dYmd = isHistory
        ? (d.receiving_date ? d.receiving_date.slice(0, 10) : (d.status_updated_at ? format(new Date(d.status_updated_at), 'yyyy-MM-dd') : ''))
        : (d.delivery_date ? d.delivery_date.slice(0, 10) : '');
      const expYmd = d.expected_delivery_date ? d.expected_delivery_date.slice(0, 10) : '';

      const matchDate = !dateFilter || dYmd === dateFilter;
      const matchExpDate = !expDateFilter || expYmd === expDateFilter;

      const pName = d.purchase_indent_items?.products?.name || '';
      const matchProduct = !productFilter || pName === productFilter;
      const tName = d.transporters?.name || transporters.find(t => String(t.transporter_id) === String(d.transporter_id))?.name || '';
      const matchTransporter = !transporterFilter || tName === transporterFilter;

      const vName = d.purchase_indent_items?.approved_vendor?.name || d.purchase_indent_items?.item_vendor?.name || '';

      const matchGodown = !godownFilter || String(resolveGodownId(d)) === String(godownFilter);

      const iNum = d.purchase_indent_items?.purchase_indents?.indent_number || '';
      const liftNum = d.lifting_number || '';
      const lrNum = d.lr_number || '';
      const driverNum = d.driver_phone_number || d.transporters?.driver_phone_number || '';
      const vehicleNum = d.vehicle_number || d.transporters?.vehicle_number || '';
      const gName = getGroupNameFromItem(d, groups) || getGroupNameFromItem(d.purchase_indent_items, groups);
      const matchSearch = !term ||
        pName.toLowerCase().includes(term) ||
        (gName && gName !== '—' && gName.toLowerCase().includes(term)) ||
        tName.toLowerCase().includes(term) ||
        vName.toLowerCase().includes(term) ||
        iNum.toLowerCase().includes(term) ||
        liftNum.toLowerCase().includes(term) ||
        lrNum.toLowerCase().includes(term) ||
        driverNum.toLowerCase().includes(term) ||
        vehicleNum.toLowerCase().includes(term);

      return matchDate && matchProduct && matchTransporter && matchExpDate && matchGodown && matchSearch;
    });
  }, [activeDeliveriesList, dateFilter, productFilter, transporterFilter, expDateFilter, godownFilter, searchTerm, groups, editingRows, defaultGodownId, ownGodownIds]);

  const pageSizeOptions = getPageSizeOptions(filteredDeliveries.length, PAGE_SIZE_OPTIONS);
  const effectivePageSize = resolvePageSize(pageSize, filteredDeliveries.length, PAGE_SIZE_OPTIONS);
  const totalPages = Math.max(1, Math.ceil(filteredDeliveries.length / effectivePageSize));
  const currentDeliveries = useMemo(() => {
    const start = (currentPage - 1) * effectivePageSize;
    return filteredDeliveries.slice(start, start + effectivePageSize);
  }, [filteredDeliveries, currentPage, effectivePageSize]);

  const getRowVal = (del, field) => {
    // Godown always resolves through resolveGodownId (which honours a valid
    // pick) so a blank edit can never hide the 'Godown' default.
    if (field === 'godown_id') return resolveGodownId(del);
    const edit = editingRows[del.delivery_id];
    if (edit && edit[field] !== undefined) return edit[field];
    if (field === 'status') return del.status === 'In Transport Godown' ? 'AT TPT GDN' : del.status || '';
    if (field === 'driver_phone_number') return del.driver_phone_number || del.transporters?.driver_phone_number || '';
    if (field === 'vehicle_number') return del.vehicle_number || del.transporters?.vehicle_number || '';
    if (field === 'expected_delivery_date') return del.expected_delivery_date ? del.expected_delivery_date.slice(0, 10) : '';
    // received_quantity defaults to what was actually dispatched
    // (dispatch_qty_bag/kg, matching the product's master unit) rather
    // than starting blank/zero — it's still 0 at this point for a lift
    // that's just "In Transit" and hasn't been confirmed as received yet.
    if (field === 'received_quantity') {
      if (del.received_quantity) return String(del.received_quantity);
      const masterUnit = (del.purchase_indent_items?.products?.unit || '').toLowerCase();
      const dispatchQty = masterUnit === 'kg' ? del.dispatch_qty_kg : del.dispatch_qty_bag;
      return dispatchQty != null ? String(dispatchQty) : '';
    }
    return del[field] || '';
  };

  // Pending Qty: what is still due on an In Transit lift (its stored qty).
  // A Recv Qty below it on Submit splits off the rest as a remainder lift.
  const getPendingQty = (del) => Number(del.received_quantity) || 0;
  const getPartialRemainder = (del) => {
    const status = getRowVal(del, 'status');
    const isPendingLift = activeSubTab === 'pending' && status !== 'In Transit';
    const isTptLift = activeSubTab === 'transporter-godown' && (status === 'Arrived' || status === 'Received');
    if (!isPendingLift && !isTptLift) return 0;
    const recv = Number(getRowVal(del, 'received_quantity'));
    if (!recv || recv <= 0) return 0;
    return Math.max(0, roundQty(getPendingQty(del) - recv));
  };

  const liftSavedMessage = (del, result) => {
    if (!result?.remainder_lifting_number) return null;
    const isTpt = result.remainder_status === 'In Transport Godown';
    const actionWord = isTpt ? 'arrived' : 'received';
    const whereWord = isTpt ? 'kept in Transporter Godown' : 'kept pending';
    return `${del.lifting_number || 'Lift'}: ${formatQty(Number(result.received_quantity))} ${actionWord}, ${formatQty(result.remainder_qty)} ${whereWord} as ${result.remainder_lifting_number}`;
  };

  const setRowVal = (deliveryId, field, val) => {
    setEditingRows(prev => ({
      ...prev,
      [deliveryId]: { ...prev[deliveryId], [field]: val },
    }));
  };

  // Lift columns edited directly on a checked (Edit) row, held under info_*
  // keys and saved via updateAawakLiftInfo ahead of the normal lift update.
  const INFO_FIELDS = {
    info_lifting_number: 'lifting_number',
    info_delivery_date: 'delivery_date',
    info_dispatch_qty_kg: 'dispatch_qty_kg',
    info_dispatch_qty_bag: 'dispatch_qty_bag',
    info_transporter_id: 'transporter_id',
    info_product_id: 'product_id',
    info_process_type: 'process_type',
  };

  // Lifting No. / transporter / product key this lift's stock transactions,
  // so they can only change while it's still "In Transit" (no stock posted).
  const canEditLiftIdentity = (del) => del.status === 'In Transit';

  const getInfoVal = (del, key, fallback) => {
    const edit = editingRows[del.delivery_id];
    return edit && edit[key] !== undefined ? edit[key] : fallback;
  };

  const saveLiftInfo = async (del) => {
    const edit = editingRows[del.delivery_id] || {};
    const info = {};
    Object.entries(INFO_FIELDS).forEach(([key, field]) => {
      if (edit[key] !== undefined) info[field] = edit[key];
    });
    if (!canEditLiftIdentity(del)) {
      delete info.lifting_number;
      delete info.transporter_id;
      delete info.product_id;
    }
    if (Object.keys(info).length === 0) return;
    await updateAawakLiftInfo({
      delivery_id: del.delivery_id,
      item_id: del.purchase_indent_items?.item_id,
      indent_id: del.purchase_indent_items?.purchase_indents?.indent_id,
      ...info,
    });
  };

  // The transporter this lift will be saved with (an unsaved pick included).
  const effectiveTransporterId = (del) => {
    const edited = editingRows[del.delivery_id]?.info_transporter_id;
    return edited !== undefined && canEditLiftIdentity(del) ? (edited || null) : (del.transporter_id || null);
  };

  // The *first* time a field is changed on a row while multiple rows are
  // checked, it fills in every other checked row too — a convenience for
  // updating a batch of lifts the same way in one go. But once any row in
  // that selection already has its own override for this field (i.e. the
  // batch has already been filled, or someone changed one row individually),
  // further changes only apply to the one row being edited — so a row can be
  // corrected on its own afterwards without dragging the rest of the
  // selection along with it. Same convention as Vendor Approval/Indent's
  // setFieldForSelected.
  const setRowValForSelection = (delId, field, val) => {
    if (!selectedLifts.has(delId)) {
      setRowVal(delId, field, val);
      return;
    }
    setEditingRows(prev => {
      const alreadyDiverged = Array.from(selectedLifts).some(id => prev[id]?.[field] !== undefined);
      const next = { ...prev };
      if (alreadyDiverged) {
        next[delId] = { ...(next[delId] || {}), [field]: val };
      } else {
        selectedLifts.forEach(id => {
          next[id] = { ...(next[id] || {}), [field]: val };
        });
      }
      return next;
    });
  };

  // Exp. Recv. Date auto-saves on pick — no Submit needed. Applies to every
  // checked row; updated locally first, rolled back on failure.
  const handleExpDateChange = async (delId, value) => {
    const targets = new Set([...selectedLifts]);
    targets.add(delId);
    const ids = [...targets];
    const previous = new Map(deliveries.filter(d => targets.has(d.delivery_id)).map(d => [d.delivery_id, d.expected_delivery_date]));
    setDeliveries(prev => prev.map(d => (targets.has(d.delivery_id) ? { ...d, expected_delivery_date: value || null } : d)));
    try {
      await updateDeliveriesExpectedDeliveryDate(ids, value);
      toast.success(`Exp. recv. date ${value ? 'saved' : 'cleared'}${ids.length > 1 ? ` for ${ids.length} lifts` : ''}`);
    } catch (err) {
      setDeliveries(prev => prev.map(d => (previous.has(d.delivery_id) ? { ...d, expected_delivery_date: previous.get(d.delivery_id) } : d)));
      toast.error(err.message || 'Failed to save exp. recv. date');
    }
  };

  // Receiving Date is held with the row's other edits and saved on Submit.
  const handleReceivingDateChange = (delId, val) => setRowValForSelection(delId, 'receiving_date', val);

  // Godown: every pick on a checked row is applied to ALL checked rows (not
  // just the first time, unlike setRowValForSelection) — one set for all.
  const handleGodownChange = (delId, val) => {
    if (!selectedLifts.has(delId)) {
      setRowVal(delId, 'godown_id', val);
      return;
    }
    setEditingRows(prev => {
      const next = { ...prev };
      selectedLifts.forEach(id => {
        next[id] = { ...(next[id] || {}), godown_id: val };
      });
      return next;
    });
  };

  // Free-text fields (Review/Remarks): typing on a checked row writes the same
  // text into every checked row, on every keystroke (setRowValForSelection only
  // fills the batch on the first change, which suits dropdowns, not typing).
  const setTextForSelection = (delId, field, val) => {
    if (!selectedLifts.has(delId)) {
      setRowVal(delId, field, val);
      return;
    }
    setEditingRows(prev => {
      const next = { ...prev };
      selectedLifts.forEach(id => { next[id] = { ...(next[id] || {}), [field]: val }; });
      return next;
    });
  };

  const handleStatusChange = (delId, val) => setRowValForSelection(delId, 'status', val);

  const handleSubmit = async () => {
    if (selectedLifts.size === 0) return;

    setSubmitting(true);
    const selectedIds = Array.from(selectedLifts);
    let successCount = 0;
    // Only a lift that actually submits drops out of selection/edits — one
    // that fails (e.g. a save error) stays checked with its edits untouched,
    // so the user just fixes the problem and retries instead of redoing it.
    const savedIds = new Set();

    for (const deliveryId of selectedIds) {
      const del = deliveries.find(d => String(d.delivery_id) === String(deliveryId));
      if (!del) continue;
      const edit = editingRows[deliveryId] || {};

      let dbStatus = edit.status;
      if (dbStatus === 'AT TPT GDN') dbStatus = 'In Transport Godown';

      const editedQty = edit.received_quantity !== undefined ? Number(edit.received_quantity) : Number(getRowVal(del, 'received_quantity') || 0);
      if (!editedQty || editedQty <= 0) {
        toast.error(`${del.lifting_number || 'Lift'}: enter a valid Qty.`);
        continue;
      }

      try {
        await saveLiftInfo(del);
        const result = await updateAawakLift({
          delivery_id: del.delivery_id,
          user_id: user?.user_id,
          status: dbStatus !== undefined ? dbStatus : (del.status === 'AT TPT GDN' ? 'In Transport Godown' : del.status),
          lr_number: edit.lr_number !== undefined ? edit.lr_number : (del.lr_number || ''),
          driver_phone_number: edit.driver_phone_number !== undefined ? edit.driver_phone_number : (del.driver_phone_number || del.transporters?.driver_phone_number || ''),
          vehicle_number: edit.vehicle_number !== undefined ? edit.vehicle_number : (del.vehicle_number || del.transporters?.vehicle_number || ''),
          remarks: edit.remarks !== undefined ? edit.remarks : (del.remarks || ''),
          godown_id: getRowVal(del, 'godown_id') || null,
          received_quantity: editedQty,
          transporter_id: effectiveTransporterId(del),
          receiving_date: edit.receiving_date,
        });
        const partialMsg = liftSavedMessage(del, result);
        if (partialMsg) toast.success(partialMsg);
        successCount++;
        savedIds.add(deliveryId);
      } catch (err) {
        console.error(err);
        toast.error(`${del.lifting_number || 'Lift'}: ${err.message || 'Failed to submit changes'}`);
      }
    }

    if (successCount > 0) {
      toast.success(`${successCount} lift${successCount !== 1 ? 's' : ''} updated successfully`);
      setEditingRows(prev => { const next = { ...prev }; savedIds.forEach(id => { delete next[id]; }); return next; });
      setSelectedLifts(prev => { const next = new Set(prev); savedIds.forEach(id => next.delete(id)); return next; });
      await loadData();
    }
    setSubmitting(false);
  };

  const toggleSelect = (deliveryId) => {
    setSelectedLifts(prev => {
      const next = new Set(prev);
      if (next.has(deliveryId)) next.delete(deliveryId);
      else next.add(deliveryId);
      return next;
    });
  };

  const allSelected = currentDeliveries.length > 0 && currentDeliveries.every(d => selectedLifts.has(d.delivery_id));

  const toggleSelectAll = () => {
    if (allSelected) {
      setSelectedLifts(prev => {
        const next = new Set(prev);
        currentDeliveries.forEach(d => next.delete(d.delivery_id));
        return next;
      });
    } else {
      setSelectedLifts(prev => {
        const next = new Set(prev);
        currentDeliveries.forEach(d => next.add(d.delivery_id));
        return next;
      });
    }
  };

  const handleDeleteDelivery = async (del) => {
    if (!canModify) {
      toast.error('You do not have permission to delete/revert deliveries');
      return;
    }
    const liftNum = del.lifting_number || del.delivery_id;
    if (isHistory || isTransporterGodown) {
      if (!(await confirm(`Move delivery lift "${liftNum}" back to Aawak Pending? Its stock entry will be reversed.`))) return;
      try {
        await revertLiftToPending({ delivery_id: del.delivery_id, user_id: user?.user_id });
        toast.success(`Delivery lift "${liftNum}" moved back to Pending`);
        setSelectedLifts(prev => {
          const next = new Set(prev);
          next.delete(del.delivery_id);
          return next;
        });
        setEditingRows(prev => {
          const next = { ...prev };
          delete next[del.delivery_id];
          return next;
        });
        loadData();
      } catch (err) {
        toast.error(err.message || 'Failed to revert delivery');
      }
    } else {
      if (!(await confirm(`Permanently delete delivery lift "${liftNum}"? This cannot be undone.`))) return;
      try {
        await deleteDelivery(del.delivery_id);
        toast.success('Delivery lift deleted');
        setDeliveries(prev => prev.filter(d => d.delivery_id !== del.delivery_id));
        setSelectedLifts(prev => {
          const next = new Set(prev);
          next.delete(del.delivery_id);
          return next;
        });
        setEditingRows(prev => {
          const next = { ...prev };
          delete next[del.delivery_id];
          return next;
        });
        loadData();
      } catch (err) {
        toast.error(err.message || 'Failed to delete delivery');
      }
    }
  };

  const handleDeleteSelected = async () => {
    if (!canModify) {
      toast.error('You do not have permission to delete/revert deliveries');
      return;
    }
    const toDeleteIds = Array.from(selectedLifts);
    if (toDeleteIds.length === 0) return;

    if (isHistory || isTransporterGodown) {
      if (!(await confirm(`Move ${toDeleteIds.length} selected delivery lift(s) back to Aawak Pending? This will reverse their stock entries.`))) {
        return;
      }
      setDeletingSelected(true);
      let success = 0;
      for (const id of toDeleteIds) {
        try {
          await revertLiftToPending({ delivery_id: id, user_id: user?.user_id });
          success++;
        } catch (err) {
          console.error('Failed to revert delivery', id, err);
          toast.error(err.message || `Failed to revert lift ${id}`);
        }
      }
      setDeletingSelected(false);
      if (success > 0) {
        toast.success(`Successfully moved ${success} delivery lift(s) back to Pending`);
        setSelectedLifts(new Set());
        setEditingRows({});
        loadData();
      }
    } else {
      if (!(await confirm(`Permanently delete ${toDeleteIds.length} selected delivery lift(s)? This will revert inventory transactions and cannot be undone.`))) {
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
          toast.error(err.message || `Failed to delete lift ${id}`);
        }
      }
      setDeletingSelected(false);
      if (success > 0) {
        toast.success(`Successfully deleted ${success} delivery lift(s)`);
        setSelectedLifts(new Set());
        setEditingRows({});
        loadData();
      }
    }
  };

  const handleQuickSaveLift = async (del) => {
    const deliveryId = del.delivery_id;
    const edit = editingRows[deliveryId] || {};
    let dbStatus = edit.status;
    if (dbStatus === 'AT TPT GDN') dbStatus = 'In Transport Godown';

    const editedQty = edit.received_quantity !== undefined ? Number(edit.received_quantity) : Number(getRowVal(del, 'received_quantity') || 0);
    if (!editedQty || editedQty <= 0) {
      toast.error(`${del.lifting_number || 'Lift'}: enter a valid Qty.`);
      return;
    }

    setSavingLiftId(deliveryId);
    try {
      await saveLiftInfo(del);
      const result = await updateAawakLift({
        delivery_id: del.delivery_id,
        user_id: user?.user_id,
        status: dbStatus !== undefined ? dbStatus : (del.status === 'AT TPT GDN' ? 'In Transport Godown' : del.status),
        lr_number: edit.lr_number !== undefined ? edit.lr_number : (del.lr_number || ''),
        driver_phone_number: edit.driver_phone_number !== undefined ? edit.driver_phone_number : (del.driver_phone_number || del.transporters?.driver_phone_number || ''),
        vehicle_number: edit.vehicle_number !== undefined ? edit.vehicle_number : (del.vehicle_number || del.transporters?.vehicle_number || ''),
        remarks: edit.remarks !== undefined ? edit.remarks : (del.remarks || ''),
        godown_id: getRowVal(del, 'godown_id') || null,
        received_quantity: editedQty,
        transporter_id: effectiveTransporterId(del),
        receiving_date: edit.receiving_date,
      });
      toast.success(liftSavedMessage(del, result) || `${del.lifting_number || 'Lift'} updated successfully`);
      setEditingRows(prev => {
        const next = { ...prev };
        delete next[deliveryId];
        return next;
      });
      setSelectedLifts(prev => {
        const next = new Set(prev);
        next.delete(deliveryId);
        return next;
      });
      await loadData();
    } catch (err) {
      console.error(err);
      toast.error(`${del.lifting_number || 'Lift'}: ${err.message || 'Failed to save changes'}`);
    } finally {
      setSavingLiftId(null);
    }
  };

  const clearFilters = () => {
    setSearchTerm('');
    setDateFilter('');
    setProductFilter('');
    setTransporterFilter('');
    setExpDateFilter('');
    setGodownFilter('');
  };

  const renderCards = () => (
    <div className="p-3 bg-slate-50/50">
      {filteredDeliveries.length === 0 ? (
        <div className="p-12 text-center text-slate-400">
          <PackageOpen size={36} className="mx-auto mb-2 text-slate-300" />
          <p className="text-sm font-medium">
            {activeSubTab === 'pending'
              ? 'No pending lifts found.'
              : activeSubTab === 'transporter-godown'
              ? 'No lifts found in transporter godown.'
              : 'No arrived lifts found.'}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {currentDeliveries.map(del => {
            const isSelected = selectedLifts.has(del.delivery_id);
            const prod = del.purchase_indent_items?.products || {};
            const locked = isRowLocked(del);
            const uiStatus = getRowVal(del, 'status');
            const indent = del.purchase_indent_items?.purchase_indents || {};
            const vendorName = del.purchase_indent_items?.approved_vendor?.name || del.purchase_indent_items?.item_vendor?.name || '';
            const transporterName = del.transporters?.name || transporters.find(t => String(t.transporter_id) === String(del.transporter_id))?.name || '';

            // Godown display value resolved from dropdown selection
            const godownId = getRowVal(del, 'godown_id');
            const selectedGodown = ownGodowns.find(g => String(g.godown_id) === String(godownId)) || godowns.find(g => String(g.godown_id) === String(godownId));
            const godownDisplayName = selectedGodown?.name || del.purchase_indent_items?.approved_godown?.name || del.purchase_delivery_godowns?.[0]?.godowns?.name || '—';

            // Vehicle, LR, Driver & Remarks (only show if non-empty and not '—')
            const vehicleNum = getRowVal(del, 'vehicle_number');
            const hasVehicle = Boolean(vehicleNum && String(vehicleNum).trim() !== '' && String(vehicleNum).trim() !== '—');
            const lrNum = getRowVal(del, 'lr_number');
            const hasLr = Boolean(lrNum && String(lrNum).trim() !== '' && String(lrNum).trim() !== '—');
            const driverNum = getRowVal(del, 'driver_phone_number');
            const hasDriver = Boolean(driverNum && String(driverNum).trim() !== '' && String(driverNum).trim() !== '—');
            const remarksVal = getRowVal(del, 'remarks');
            const hasRemarks = Boolean(remarksVal && String(remarksVal).trim() !== '' && String(remarksVal).trim() !== '—');

            // Quantities calculation
            const masterUnit = (prod.unit || '').toLowerCase();
            const isBagUnit = masterUnit.includes('bag') || (del.dispatch_qty_bag != null && Number(del.dispatch_qty_bag) > 0);
            const unitLabel = isBagUnit ? 'Bags' : (prod.unit || 'Kg');
            // Check if this lift belongs to a family that was split or has pending remainder
            const hasPartialFamily = Boolean(
              del.parent_delivery_id ||
              del.family_has_pending ||
              (Number(del.family_total_qty || 0) > Number(del.received_quantity || 0))
            );

            // Shows the whole lift's original dispatch (all partial parts summed) when part of a family
            const dispBag = (isPending || isTransporterGodown || hasPartialFamily)
              ? del.family_dispatch_qty_bag ?? del.dispatch_qty_bag
              : del.dispatch_qty_bag;
            const dispKg = (isPending || isTransporterGodown || hasPartialFamily)
              ? del.family_dispatch_qty_kg ?? del.dispatch_qty_kg
              : del.dispatch_qty_kg;
            const dispatchQty = isBagUnit
              ? (dispBag != null ? Number(Number(dispBag).toFixed(2)) : (dispKg != null ? Number(Number(dispKg).toFixed(2)) : 0))
              : (dispKg != null ? Number(Number(dispKg).toFixed(2)) : (dispBag != null ? Number(Number(dispBag).toFixed(2)) : 0));

            // A lift is still pending arrival at destination godown if it's In Transit or in Transporter Godown
            const isAwaitingArrival = isPending || isTransporterGodown;
            // In history, check if this lift was part of a split where other parts are still in transit/tpt godown
            const isPartialHistoryWithPending = isHistory && Boolean(del.family_has_pending || (del.family_pending_qty > 0));

            let recvQty;
            let expectedQty;

            if (isAwaitingArrival) {
              // For lifts still in transit or at transporter godown, recvQty is only what has actually arrived at destination godown across the family
              recvQty = Number(del.family_received_qty || 0);
              expectedQty = Number(del.family_total_qty || dispatchQty);
            } else if (isPartialHistoryWithPending) {
              // In history, but other remainder parts are still pending
              recvQty = Number(del.family_received_qty || del.received_quantity || 0);
              expectedQty = Number(del.family_total_qty || dispatchQty);
            } else {
              // Fully arrived / completed lift
              recvQty = Number(getRowVal(del, 'received_quantity') || dispatchQty);
              expectedQty = dispatchQty;
            }

            const percentReceived = expectedQty > 0
              ? Math.min(100, Math.round((recvQty / expectedQty) * 100))
              : (recvQty > 0 ? 100 : 0);

            // Packaging spec display
            const pkgSize = prod.packaging_size || del.purchase_indent_items?.packaging_size;
            const pkgSizeDisplay = pkgSize ? `${pkgSize} Kg` : (prod.unit || '');

            const isReceived = uiStatus === 'Received' || uiStatus === 'Arrived';
            const isInTransit = uiStatus === 'In Transit';

            const accentBorder = (isReceived && !isPartialHistoryWithPending)
              ? 'border-l-[3.5px] border-l-emerald-500'
              : isInTransit
                ? 'border-l-[3.5px] border-l-blue-500'
                : 'border-l-[3.5px] border-l-amber-500';

            return (
              <div
                key={del.delivery_id}
                className={`bg-white rounded-xl border border-slate-200/90 shadow-2xs hover:shadow-xs transition-all overflow-hidden flex flex-col ${accentBorder} ${isSelected ? 'ring-2 ring-primary/20 border-primary' : ''
                  }`}
              >
                {/* Main Compact 1-Card Row */}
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
                      <div>
                        {isReceived ? (
                          isPartialHistoryWithPending ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200 leading-none">
                              <Check size={11} className="stroke-[3]" /> Partial Received
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 leading-none">
                              <Check size={11} className="stroke-[3]" /> Received
                            </span>
                          )
                        ) : isInTransit ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-blue-50 text-blue-700 border border-blue-200 leading-none">
                            <RotateCw size={10} className="stroke-[2.5]" /> In Transit
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200 leading-none">
                            {uiStatus === 'AT TPT GDN' ? <Truck size={10} className="stroke-[2.5]" /> : <Clock size={10} className="stroke-[2.5]" />} {uiStatus === 'AT TPT GDN' ? 'AT TPT GDN' : (uiStatus || 'Expected')}
                          </span>
                        )}
                      </div>
                      <div className="text-sm sm:text-base font-bold text-slate-900 tracking-tight leading-tight">
                        {del.lifting_number || '—'}
                      </div>
                      {del.parent_lifting_number && (
                        <div className="text-[10px] font-medium text-amber-700 leading-none">Partial of {del.parent_lifting_number}</div>
                      )}
                      <div className="flex items-center gap-1 text-[11px] text-slate-500 font-medium whitespace-nowrap leading-none">
                        <Calendar size={11} className="text-slate-400 shrink-0" />
                        <span>Exp Delivery: {del.expected_delivery_date ? format(new Date(del.expected_delivery_date), 'dd MMM yyyy') : '—'}</span>
                      </div>
                    </div>
                  </div>

                  {/* Vertical Divider */}
                  <div className="hidden xl:block w-px self-stretch bg-slate-200/70 my-0.5" />

                  {/* Middle Column: Product Avatar, Name, Packaging, Metadata */}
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
                          {del.purchase_indent_items?.product_id && <ImsButton compact onClick={() => setImsProduct({ productId: del.purchase_indent_items?.product_id, productName: prod.name })} />}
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
                        <span className="font-semibold text-slate-800 truncate max-w-[130px]" title={godownDisplayName}>{godownDisplayName}</span>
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
                  <div className={`py-1.5 px-3 rounded-lg border flex flex-col justify-between gap-1.5 min-w-[200px] shrink-0 ${(isReceived && !isPartialHistoryWithPending)
                    ? 'bg-emerald-50/50 border-emerald-200/70'
                    : isInTransit
                      ? 'bg-blue-50/50 border-blue-200/70'
                      : 'bg-amber-50/50 border-amber-200/70'
                    }`}>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <div className="w-5 h-5 rounded-md bg-white/90 border border-slate-200/60 flex items-center justify-center shrink-0 shadow-2xs">
                          <Package size={11} className={(isReceived && !isPartialHistoryWithPending) ? 'text-emerald-600' : isInTransit ? 'text-blue-600' : 'text-amber-600'} />
                        </div>
                        <span className="font-bold text-slate-900 text-xs">
                          {recvQty} / {dispatchQty} {unitLabel}
                        </span>
                      </div>
                      <span className={`text-[10px] font-semibold ${(isReceived && !isPartialHistoryWithPending) ? 'text-emerald-700' : (recvQty === 0 ? 'text-amber-700' : 'text-blue-700')
                        }`}>
                        {recvQty === 0
                          ? 'Not received yet'
                          : ((percentReceived >= 100 && !isPartialHistoryWithPending)
                            ? '100% received'
                            : (isPartialHistoryWithPending ? `${percentReceived}% received (Partial)` : `${percentReceived}% received`))}
                      </span>
                    </div>

                    {/* Progress Bar */}
                    <div className="w-full h-1.5 rounded-full bg-slate-200/80 overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${(isReceived && !isPartialHistoryWithPending) ? 'bg-emerald-500' : isInTransit ? 'bg-blue-500' : 'bg-amber-500'
                          }`}
                        style={{ width: `${Math.min(100, Math.max(0, percentReceived))}%` }}
                      />
                    </div>

                    {/* Dispatch Qty / Recv Qty sub row */}
                    <div className="flex items-center justify-between text-[10px] text-slate-500">
                      <div>
                        <span>Disp:</span>
                        <span className="ml-1 font-semibold text-slate-800">{dispatchQty}</span>
                      </div>
                      <div>
                        <span>Recv:</span>
                        <span className="ml-1 font-bold text-emerald-700">{recvQty}</span>
                      </div>
                    </div>
                    {(isPending || isTransporterGodown || isPartialHistoryWithPending) && (
                      <div className="flex items-center justify-between text-[10px] text-slate-500">
                        <div>
                          <span>{isTransporterGodown ? 'At Tpt Gdn:' : 'Pending:'}</span>
                          <span className="ml-1 font-semibold text-amber-600">
                            {formatQty(isPartialHistoryWithPending ? del.family_pending_qty : getPendingQty(del))}
                          </span>
                        </div>
                        <div>
                          <span>Total Recv:</span>
                          <span className="ml-1 font-semibold text-slate-800">{formatQty(del.family_received_qty)}</span>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Right Column: Edit / Delete Actions */}
                  {canModify && (
                    <div className="flex items-center justify-end xl:justify-center gap-1.5 shrink-0">
                      {!isSelected && (
                        <Button
                          variant="ghost"
                          size="icon"
                          type="button"
                          title="Edit Lift"
                          onClick={() => setEditingLift(del)}
                          className="p-1 h-7 w-7 text-slate-400 hover:text-primary hover:bg-primary/10 rounded-lg shrink-0"
                        >
                          <Pencil size={13} />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        type="button"
                        title={(isHistory || isTransporterGodown) ? 'Move back to Pending' : 'Delete Lift'}
                        onClick={() => handleDeleteDelivery(del)}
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
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Status</label>
                      <select
                        value={uiStatus}
                        onChange={e => handleStatusChange(del.delivery_id, e.target.value)}
                        className="w-full h-8 text-xs font-semibold px-2.5 rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-primary/20"
                      >
                        <option value="In Transit">In Transit</option>
                        <option value="AT TPT GDN">AT TPT GDN</option>
                        <option value="Arrived">Arrived</option>
                      </select>
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">
                        Recv. Qty ({unitLabel})
                      </label>
                      <Input
                        type="number"
                        step="any"
                        value={getRowVal(del, 'received_quantity')}
                        onChange={e => setRowValForSelection(del.delivery_id, 'received_quantity', e.target.value)}
                        placeholder="Recv Qty"
                        className="h-8 text-xs font-bold text-emerald-700 bg-white"
                      />
                      {getPartialRemainder(del) > 0 && (
                        <div className="mt-1 text-[10px] font-medium text-amber-700">
                          {isTransporterGodown
                            ? `Partial — ${formatQty(getPartialRemainder(del))} ${unitLabel} stays in Transporter Godown`
                            : `Partial — ${formatQty(getPartialRemainder(del))} ${unitLabel} stays pending`}
                        </div>
                      )}
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Godown (Destination)</label>
                      <select
                        value={getRowVal(del, 'godown_id')}
                        onChange={e => handleGodownChange(del.delivery_id, e.target.value)}
                        className="w-full h-8 text-xs px-2.5 rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-primary/20"
                      >
                        <option value="" disabled>Select godown...</option>
                        {ownGodowns.map(g => (
                          <option key={g.godown_id} value={g.godown_id}>{g.name}</option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Receiving Date</label>
                      <DatePicker
                        showActions
                        value={getRowVal(del, 'receiving_date')}
                        onChange={e => handleReceivingDateChange(del.delivery_id, e.target.value)}
                        placeholder="Select date"
                        className="h-8 text-xs bg-white"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Exp. Delivery Date</label>
                      <DatePicker
                        showActions
                        value={getRowVal(del, 'expected_delivery_date')}
                        onChange={e => handleExpDateChange(del.delivery_id, e.target.value)}
                        placeholder="Select date"
                        className="h-8 text-xs bg-white"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Vehicle No.</label>
                      <Input
                        type="text"
                        placeholder="Vehicle Number"
                        value={getRowVal(del, 'vehicle_number')}
                        onChange={e => setRowValForSelection(del.delivery_id, 'vehicle_number', e.target.value)}
                        className="h-8 text-xs bg-white"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">LR Number</label>
                      <Input
                        type="text"
                        placeholder="LR Number"
                        value={getRowVal(del, 'lr_number')}
                        onChange={e => setRowValForSelection(del.delivery_id, 'lr_number', e.target.value)}
                        className="h-8 text-xs bg-white"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Driver Contact</label>
                      <Input
                        type="text"
                        placeholder="Driver Phone"
                        value={getRowVal(del, 'driver_phone_number')}
                        onChange={e => setRowValForSelection(del.delivery_id, 'driver_phone_number', e.target.value)}
                        className="h-8 text-xs bg-white"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider block mb-1">Remarks</label>
                      <Input
                        type="text"
                        placeholder="Remarks..."
                        value={getRowVal(del, 'remarks')}
                        onChange={e => setTextForSelection(del.delivery_id, 'remarks', e.target.value)}
                        className="h-8 text-xs bg-white"
                      />
                    </div>
                  </div>

                  {/* Selection Status & Quick Save Footer */}
                  <div className="flex items-center justify-between mt-2.5 pt-2 border-t border-slate-200/60">
                    <div className="flex items-center gap-1.5">
                      {isSelected ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-primary">
                          <Check size={12} className="stroke-[3]" /> Editing enabled (batch saves on Submit)
                        </span>
                      ) : (
                        <span className="text-[11px] text-slate-400 italic">
                        </span>
                      )}
                    </div>

                    {isSelected && (
                      <Button
                        size="sm"
                        type="button"
                        disabled={savingLiftId === del.delivery_id}
                        onClick={() => handleQuickSaveLift(del)}
                        className="h-7 px-2.5 text-xs bg-primary hover:bg-primary/90 text-white font-medium gap-1 shadow-2xs"
                      >
                        {savingLiftId === del.delivery_id ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : (
                          <Save size={12} />
                        )}
                        Quick Save
                      </Button>
                    )}
                  </div>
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
        <p className="text-sm text-slate-400">Loading aawak dashboard...</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 font-sans flex-1">
      {/* Header Bar Tier 1: Subtabs + View Switcher & Submit */}
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => { setActiveSubTab('pending'); setCurrentPage(1); setSelectedLifts(new Set()); setEditingRows({}); }}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-all flex items-center gap-1.5 ${activeSubTab === 'pending'
              ? 'bg-primary/10 text-primary'
              : 'text-slate-500 hover:bg-slate-50 hover:text-slate-700'
              }`}
          >
            <Clock size={14} />
            Pending
            <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${activeSubTab === 'pending' ? 'bg-primary/15 text-primary' : 'bg-slate-100 text-slate-500'
              }`}>
              {pendingDeliveries.length}
            </span>
          </button>
          <button
            type="button"
            onClick={() => { setActiveSubTab('transporter-godown'); setCurrentPage(1); setSelectedLifts(new Set()); setEditingRows({}); }}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-all flex items-center gap-1.5 ${activeSubTab === 'transporter-godown'
              ? 'bg-primary/10 text-primary'
              : 'text-slate-500 hover:bg-slate-50 hover:text-slate-700'
              }`}
          >
            <Truck size={14} />
            Transporter Godown
            <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${activeSubTab === 'transporter-godown' ? 'bg-primary/15 text-primary' : 'bg-slate-100 text-slate-500'
              }`}>
              {transporterGodownDeliveries.length}
            </span>
          </button>
          <button
            type="button"
            onClick={() => { setActiveSubTab('history'); setCurrentPage(1); setSelectedLifts(new Set()); setEditingRows({}); }}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-all flex items-center gap-1.5 ${activeSubTab === 'history'
              ? 'bg-primary/10 text-primary'
              : 'text-slate-500 hover:bg-slate-50 hover:text-slate-700'
              }`}
          >
            <PackageOpen size={14} />
            History
            <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${activeSubTab === 'history' ? 'bg-primary/15 text-primary' : 'bg-slate-100 text-slate-500'
              }`}>
              {historyDeliveries.length}
            </span>
          </button>
        </div>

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

          <span className="text-xs text-slate-400 font-medium whitespace-nowrap">
            {filteredDeliveries.length} item{filteredDeliveries.length !== 1 ? 's' : ''}
          </span>

          {canModify && selectedLifts.size > 0 && (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={handleDeleteSelected}
              disabled={deletingSelected}
              className="h-9 px-3 text-xs bg-red-600 hover:bg-red-700 text-white font-medium gap-1.5 shadow-sm shrink-0 animate-in fade-in"
            >
              {deletingSelected ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <Trash2 size={14} />
              )}
              Delete Selected ({selectedLifts.size})
            </Button>
          )}

          <Button
            type="button"
            onClick={handleSubmit}
            disabled={submitting || selectedLifts.size === 0}
            className="h-9 px-4 text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white rounded-lg shadow-sm disabled:opacity-50 transition-all flex items-center gap-1.5 shrink-0"
          >
            {submitting && <Loader2 size={14} className="animate-spin" />}
            {submitting ? 'Submitting...' : 'Submit'}
          </Button>
        </div>
      </div>

      {/* Header Bar Tier 2: Search and Inline Regular Filters */}
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        {/* Search Bar */}
        <div className="relative w-full sm:w-64 min-w-[200px]">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 z-10" size={16} />
          <Input
            type="text"
            placeholder="Search product, lift, vendor, LR no..."
            className="pl-9 h-9 text-xs w-full bg-white shadow-sm border-slate-200"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
          />
        </div>

        {/* Delivery Date Filter */}
        <div className="flex items-center gap-1.5 bg-white px-2.5 h-9 rounded-md border border-slate-200 text-xs text-slate-600 shadow-sm focus-within:ring-2 focus-within:ring-primary/30 shrink-0">
          <span className="whitespace-nowrap font-medium text-slate-500">{isHistory ? 'Receiving Date:' : 'Date:'}</span>
          <input
            type="date"
            value={dateFilter}
            onChange={e => setDateFilter(e.target.value)}
            className="h-7 text-xs bg-transparent min-w-0 focus:outline-none text-slate-700 cursor-pointer"
          />
        </div>

        {/* Product Filter Dropdown */}
        <select
          value={productFilter}
          onChange={e => setProductFilter(e.target.value)}
          className="h-9 px-2.5 rounded-md border border-slate-200 bg-white text-xs text-slate-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30 shrink-0 min-w-[130px] max-w-[170px]"
        >
          <option value="">Product (-- All --)</option>
          {productOptions.map(p => (
            <option key={p} value={p}>{p}</option>
          ))}
        </select>

        {/* Transporter Filter Dropdown */}
        <Dropdown
          value={transporterFilter}
          onValueChange={setTransporterFilter}
          options={[{ value: '', label: 'Transporter (-- All --)' }, ...transporterOptions.map(t => ({ value: t, label: t }))]}
          placeholder="Transporter (-- All --)"
          searchPlaceholder="Search transporters..."
          align="start"
          className="h-9 text-xs shrink-0 w-44 bg-white"
        />

        {/* Godown Destination Dropdown */}
        <select
          value={godownFilter}
          onChange={e => setGodownFilter(e.target.value)}
          className="h-9 px-2.5 rounded-md border border-slate-200 bg-white text-xs text-slate-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30 shrink-0 min-w-[120px] max-w-[160px]"
        >
          <option value="">Godown (-- All --)</option>
          {ownGodowns.map(g => (
            <option key={g.godown_id} value={String(g.godown_id)}>{g.name}</option>
          ))}
        </select>

        {/* Expected Receiving Date Filter */}
        <div className="flex items-center gap-1.5 bg-white px-2.5 h-9 rounded-md border border-slate-200 text-xs text-slate-600 shadow-sm focus-within:ring-2 focus-within:ring-primary/30 shrink-0">
          <span className="whitespace-nowrap font-medium text-slate-500">Exp. Recv Date:</span>
          <input
            type="date"
            value={expDateFilter}
            onChange={e => setExpDateFilter(e.target.value)}
            className="h-7 text-xs bg-transparent min-w-0 focus:outline-none text-slate-700 cursor-pointer"
          />
        </div>

        {/* Clear Filters Button */}
        {(searchTerm || dateFilter || productFilter || transporterFilter || godownFilter || expDateFilter) && (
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
      </div>

      {/* Main Table - Modern Rounded-XL Container */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm flex flex-col">
        {/* ── Sub-header bar with Select All Checkbox & Count (same as Sales Dispatch Planning) ── */}
        <div className="flex items-center justify-between px-4 py-2.5 bg-slate-50 border-b border-slate-100 text-[11px] text-slate-500 flex-wrap shrink-0">
          <div className="flex items-center gap-2">
            <span className="font-medium text-slate-600">
              {filteredDeliveries.length} item{filteredDeliveries.length !== 1 ? 's' : ''}
            </span>
            {selectedLifts.size > 0 && (
              <span className="text-primary font-semibold">({selectedLifts.size} selected)</span>
            )}
          </div>
          <label className="flex items-center gap-1.5 text-xs font-medium text-slate-600 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={allSelected}
              onChange={toggleSelectAll}
              disabled={currentDeliveries.length === 0}
              className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            />
            <span>Select All</span>
          </label>
        </div>

        {viewMode === 'card' ? renderCards() : (
          <TableScrollSync>
            <table className="w-full text-xs">
              <thead className="bg-blue-50 border-b border-slate-200">
                <tr>
                  <th className="sticky left-0 z-20 bg-blue-50 w-12 min-w-12 px-2 py-3 text-center">
                    <div className="flex items-center justify-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        onChange={toggleSelectAll}
                        disabled={currentDeliveries.length === 0}
                        className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                      />
                    </div>
                  </th>
                  {canModify && (
                    <th className="sticky left-12 z-20 bg-blue-50 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)] text-center px-2 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap min-w-[70px] w-20">Action</th>
                  )}
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Lifting No.</th>
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Date</th>
                  <th className={`sticky ${productLeft} z-20 bg-blue-50 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)] text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap`}>Product Name</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">IMS</th>
                    <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Current Stock</th>
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Qty (KG)</th>
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Qty (Bags)</th>
                  {(isPending || isTransporterGodown) && (
                    <>
                      <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Pending Qty</th>
                      <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Total Recv. Qty</th>
                    </>
                  )}
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Transporter</th>
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[110px]">LR No.</th>
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Exp. Recv. Date</th>
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[140px] whitespace-nowrap">Receiving Date</th>
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Recv. Qty</th>
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[140px]">Godown Name</th>
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[130px]">Review</th>
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[130px]">Status</th>
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Indent Type</th>
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[140px]">Driver No.</th>
                  <th className="text-center px-3 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider min-w-[110px]">Vehicle No.</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredDeliveries.length === 0 && (
                  <tr>
                    <td colSpan={((isPending || isTransporterGodown) ? 22 : 20) - (canModify ? 0 : 1)} className="p-12 text-center text-slate-400">
                      <PackageOpen size={36} className="mx-auto mb-2 text-slate-300" />
                      <p className="text-sm font-medium">
                        {activeSubTab === 'pending' ? 'No pending lifts found.' : 'No arrived lifts found.'}
                      </p>
                    </td>
                  </tr>
                )}
                {currentDeliveries.map(del => {
                  const isSelected = selectedLifts.has(del.delivery_id);
                  const locked = isRowLocked(del);
                  const prod = del.purchase_indent_items?.products || {};
                  const receivingDateVal = getRowVal(del, 'receiving_date')
                    || (locked && del.status_updated_at ? format(new Date(del.status_updated_at), 'yyyy-MM-dd') : '');
                  const hasPartialFamily = Boolean(
                    del.parent_delivery_id ||
                    del.family_has_pending ||
                    (Number(del.family_total_qty || 0) > Number(del.received_quantity || 0))
                  );
                  // Shows the whole lift's original dispatch (all partial parts summed).
                  const dispKg = (isPending || isTransporterGodown || hasPartialFamily) ? del.family_dispatch_qty_kg ?? del.dispatch_qty_kg : del.dispatch_qty_kg;
                  const dispBag = (isPending || isTransporterGodown || hasPartialFamily) ? del.family_dispatch_qty_bag ?? del.dispatch_qty_bag : del.dispatch_qty_bag;
                  const qtyKgVal = dispKg != null ? String(Number(Number(dispKg).toFixed(2))) : '';
                  const qtyBagVal = dispBag != null ? String(Number(Number(dispBag).toFixed(2))) : '';
                  const transporterName = del.transporters?.name || transporters.find(t => String(t.transporter_id) === String(del.transporter_id))?.name || '—';
                  const processTypeVal = del.purchase_indent_items?.purchase_indents?.process_type || del.process_type || '';
                  const uiStatus = getRowVal(del, 'status');

                  return (
                    <tr key={del.delivery_id} className={`group hover:bg-slate-50/60 transition-colors ${isSelected ? 'bg-primary/5' : ''}`}>
                      <td className={`sticky left-0 z-[5] w-12 min-w-12 px-2 py-3 text-center whitespace-nowrap ${isSelected ? 'bg-sky-50' : 'bg-white group-hover:bg-slate-50'}`}>
                        <div className="flex items-center justify-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => toggleSelect(del.delivery_id)}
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
                                title="Edit Lift"
                                onClick={() => setEditingLift(del)}
                                className="p-1 h-6 w-6 text-slate-400 hover:text-primary hover:bg-primary/10 rounded transition-all"
                              >
                                <Pencil size={13} />
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="icon"
                              type="button"
                              title={(isHistory || isTransporterGodown) ? 'Move back to Pending' : 'Delete Lift'}
                              onClick={() => handleDeleteDelivery(del)}
                              className="p-1 h-6 w-6 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition-all"
                            >
                              <Trash2 size={13} />
                            </Button>
                          </div>
                        </td>
                      )}
                      <td className="px-3 py-3 text-center text-slate-800 font-semibold whitespace-nowrap">
                        {del.lifting_number || '—'}
                        {del.parent_lifting_number && (
                          <div className="mt-0.5 text-[10px] font-medium text-amber-700">Partial of {del.parent_lifting_number}</div>
                        )}
                      </td>
                      <td className="px-3 py-3 text-center whitespace-nowrap text-slate-500 text-xs">
                        {del.delivery_date ? format(new Date(del.delivery_date), 'dd/MM/yyyy') : '—'}
                      </td>
                      <td className={`sticky ${productLeft} z-[4] shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)] px-3 py-3 text-center font-medium text-slate-800 whitespace-nowrap ${isSelected ? 'bg-sky-50' : 'bg-white group-hover:bg-slate-50'}`}>
                        {prod.name || '—'}
                        <span className="text-slate-500 ml-1">({prod.unit || '—'})</span>
                      </td>
                      <td className="px-3 py-3 text-center whitespace-nowrap">
                        {del.purchase_indent_items?.product_id ? <ImsButton onClick={() => setImsProduct({ productId: del.purchase_indent_items?.product_id, productName: prod.name })} /> : '—'}
                      </td>
                      <StockCell totals={stockTotals} productId={del.purchase_indent_items?.product_id} />
                      <td className="px-3 py-3 text-center text-slate-700 whitespace-nowrap">
                        {qtyKgVal || '—'}
                      </td>
                      <td className="px-3 py-3 text-center text-slate-700 whitespace-nowrap">
                        {qtyBagVal || '—'}
                      </td>
                      {(isPending || isTransporterGodown) && (
                        <>
                          <td className="px-3 py-3 text-center font-semibold text-amber-600 whitespace-nowrap">
                            {formatQty(getPendingQty(del))}
                          </td>
                          <td className="px-3 py-3 text-center font-semibold text-slate-700 whitespace-nowrap">
                            {formatQty(del.family_received_qty)}
                          </td>
                        </>
                      )}
                      <td className="px-3 py-3 text-center text-slate-700 font-medium whitespace-nowrap">
                        {transporterName}
                      </td>
                      <td className="px-3 py-3 text-center">
                        {isHistory ? (
                          <span className="text-slate-600 whitespace-nowrap">{getRowVal(del, 'lr_number') || '—'}</span>
                        ) : (
                          <Input
                            type="text"
                            placeholder="LR No."
                            value={getRowVal(del, 'lr_number')}
                            onChange={e => setRowVal(del.delivery_id, 'lr_number', e.target.value)}
                            className="h-8 text-xs bg-slate-50/50 border-slate-200 focus:bg-white min-w-[110px]"
                          />
                        )}
                      </td>
                      <td className="px-3 py-3 text-center">
                        {isHistory ? (
                          <span className="text-slate-500 whitespace-nowrap">{del.expected_delivery_date ? format(new Date(del.expected_delivery_date), 'dd/MM/yyyy') : '—'}</span>
                        ) : (
                          <DatePicker
                            showActions
                            value={getRowVal(del, 'expected_delivery_date')}
                            onChange={e => handleExpDateChange(del.delivery_id, e.target.value)}
                            placeholder="Select date"
                            className="h-8 text-xs min-w-[130px] bg-slate-50/50 border-slate-200"
                          />
                        )}
                      </td>
                      <td className="px-3 py-3 text-center">
                        {isHistory ? (
                          <span className="text-slate-600 whitespace-nowrap">{receivingDateVal ? format(new Date(receivingDateVal), 'dd/MM/yyyy') : '—'}</span>
                        ) : (
                          <DatePicker
                            showActions
                            value={getRowVal(del, 'receiving_date')}
                            onChange={e => handleReceivingDateChange(del.delivery_id, e.target.value)}
                            placeholder="Select date"
                            className="h-8 text-xs min-w-[130px] bg-slate-50/50 border-slate-200"
                          />
                        )}
                      </td>
                      <td className="px-3 py-3 text-center font-bold text-emerald-700 whitespace-nowrap">
                        {isHistory ? (
                          getRowVal(del, 'received_quantity') || '—'
                        ) : (
                          <>
                            <Input
                              type="number"
                              step="any"
                              placeholder="Recv Qty"
                              value={getRowVal(del, 'received_quantity')}
                              onChange={e => setRowVal(del.delivery_id, 'received_quantity', e.target.value)}
                              className="h-8 text-xs font-bold text-emerald-700 bg-slate-50/50 border-slate-200 focus:bg-white min-w-[90px]"
                            />
                            {getPartialRemainder(del) > 0 && (
                              <div className="mt-1 text-[10px] font-medium text-amber-700 whitespace-nowrap">
                                {isTransporterGodown
                                  ? `Partial — ${formatQty(getPartialRemainder(del))} stays in Transporter Godown`
                                  : `Partial — ${formatQty(getPartialRemainder(del))} stays pending`}
                              </div>
                            )}
                          </>
                        )}
                      </td>
                      <td className="px-3 py-3 text-center">
                        {isHistory ? (
                          <span className="text-slate-600 whitespace-nowrap">
                            {godowns.find(g => String(g.godown_id) === String(getRowVal(del, 'godown_id')))?.name || '—'}
                          </span>
                        ) : (
                          <select
                            value={getRowVal(del, 'godown_id')}
                            onChange={e => handleGodownChange(del.delivery_id, e.target.value)}
                            className="w-full h-8 text-xs px-2.5 rounded-md border border-slate-200 bg-slate-50/50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-primary/30 min-w-[140px]"
                          >
                            <option value="" disabled>Select godown...</option>
                            {ownGodowns.map(g => (
                              <option key={g.godown_id} value={g.godown_id}>{g.name}</option>
                            ))}
                          </select>
                        )}
                      </td>
                      <td className="px-3 py-3 text-center">
                        {isHistory ? (
                          <span className="text-slate-600">{getRowVal(del, 'remarks') || '—'}</span>
                        ) : (
                          <Input
                            type="text"
                            placeholder="Review..."
                            value={getRowVal(del, 'remarks')}
                            onChange={e => setTextForSelection(del.delivery_id, 'remarks', e.target.value)}
                            className="h-8 text-xs bg-slate-50/50 border-slate-200 focus:bg-white min-w-[130px]"
                          />
                        )}
                      </td>
                      <td className="px-3 py-3 text-center">
                        {isHistory ? (
                          <span className="text-slate-600 font-semibold whitespace-nowrap">{uiStatus || '—'}</span>
                        ) : (
                          <select
                            value={uiStatus}
                            onChange={e => handleStatusChange(del.delivery_id, e.target.value)}
                            className="w-full h-8 text-xs font-semibold px-2.5 rounded-md border border-slate-200 bg-slate-50/50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-primary/30 min-w-[130px]"
                          >
                            <option value="In Transit">In Transit</option>
                            <option value="AT TPT GDN">AT TPT GDN</option>
                            <option value="Arrived">Arrived</option>
                          </select>
                        )}
                      </td>
                      <td className="px-3 py-3 text-center">
                        <IndentTypeBadge processType={processTypeVal} />
                      </td>
                      <td className="px-3 py-3 text-center min-w-[140px]">
                        {isHistory ? (
                          <span className="text-slate-600 whitespace-nowrap">{getRowVal(del, 'driver_phone_number') || '—'}</span>
                        ) : (
                          <Input
                            type="text"
                            placeholder="Driver No."
                            value={getRowVal(del, 'driver_phone_number')}
                            onChange={e => setRowVal(del.delivery_id, 'driver_phone_number', e.target.value)}
                            className="h-8 text-xs bg-slate-50/50 border-slate-200 focus:bg-white"
                          />
                        )}
                      </td>
                      <td className="px-3 py-3 text-center min-w-[110px]">
                        {isHistory ? (
                          <span className="text-slate-600 whitespace-nowrap">{getRowVal(del, 'vehicle_number') || '—'}</span>
                        ) : (
                          <Input
                            type="text"
                            placeholder="Vehicle No."
                            value={getRowVal(del, 'vehicle_number')}
                            onChange={e => setRowVal(del.delivery_id, 'vehicle_number', e.target.value)}
                            className="h-8 text-xs bg-slate-50/50 border-slate-200 focus:bg-white"
                          />
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableScrollSync>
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
              {filteredDeliveries.length > 0 ? (currentPage - 1) * effectivePageSize + 1 : 0}-{Math.min(currentPage * effectivePageSize, filteredDeliveries.length)} of {filteredDeliveries.length} items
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

      <EditAawakLiftModal
        isOpen={!!editingLift}
        onClose={() => setEditingLift(null)}
        delivery={editingLift}
        activeSubTab={activeSubTab}
        products={products}
        transporters={transporters}
        godowns={ownGodowns}
        user={user}
        onSuccess={loadData}
      />
      <ProductImsModal product={imsProduct} onClose={() => setImsProduct(null)} />
    </div>
  );
};

export default AawakDetailsTable;

