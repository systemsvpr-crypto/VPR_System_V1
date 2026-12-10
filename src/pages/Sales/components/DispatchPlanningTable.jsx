import { useState, useEffect, useMemo } from 'react';
import {
  ClipboardList, Package, Truck, Search, Trash2, Ban, Edit2,
  AlertCircle, ChevronDown, ChevronUp, ChevronLeft, ChevronRight,
  Zap,
  LayoutGrid, LayoutList, Calendar, MapPin, User, Check, Clock, RotateCw, Warehouse, X, Boxes, Printer,
} from 'lucide-react';
import { format, differenceInCalendarDays } from 'date-fns';
import toast from 'react-hot-toast';
import {
  getAllOrderItemsForDispatch, getAllDispatchPlans, saveDispatchPlan,
  convertQtyToMasterUnit, convertQtyFromMasterUnit, calcKgLineAmount, deleteOrderItemsBulk, deleteDispatchPlansBulk,
  cancelPendingQty, generateNextDispatchNumbers,
} from '../../../services/salesService';
import { getPackagingSize } from '../../../services/purchaseService';
import { getAllProductStock } from '../../../services/masterService';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Dropdown } from '@/components/ui/dropdown';
import { DatePicker } from '@/components/ui/date-picker';
import DataTable from '@/components/DataTable';
import { sanitizeQtyInput } from '@/lib/qty';
import { canEditOrDelete } from '@/lib/permissions';
import DirectOrderModal from './DirectOrderModal';
import ProductImsModal from '@/components/ProductImsModal';
import EditOrderItemModal from './EditOrderItemModal';
import EditDispatchPlanModal from './EditDispatchPlanModal';
import DispatchSlipModal from './DispatchSlipModal';
import { useConfirm } from '@/hooks/useConfirm';
import { getPageSizeOptions, resolvePageSize } from '@/lib/pagination';

const PAGE_SIZE_OPTIONS = [50, 100, 200];
const HISTORY_PAGE_SIZE_OPTIONS = [50, 100, 200];
const DEFAULT_LOW_QTY_THRESHOLD = 5;
const UNIT_OPTIONS = [{ value: 'bag', label: 'BAG' }, { value: 'kg', label: 'KG' }];
const unitLabel = (u) => (u ? String(u).toUpperCase() : '—');


/* ─── order type badge — same convention as the Orders table ── */
const OrderTypeBadge = ({ processType }) => (
  processType === 'skip_delivered' ? (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] uppercase font-medium bg-amber-50 text-amber-700 border border-amber-100">Skip</span>
  ) : processType === 'direct' ? (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] uppercase font-medium bg-violet-50 text-violet-700 border border-violet-100">Direct</span>
  ) : (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] uppercase font-medium bg-blue-50 text-blue-700 border border-blue-100">Process</span>
  )
);

/* ─── dispatch-readiness (stock) badge / dot ─────────────── */
const STOCK_STATUS_META = {
  ready:   { label: 'Ready to Dispatch', dot: 'bg-emerald-500', pill: 'bg-emerald-50 text-emerald-700 border-emerald-100' },
  partial: { label: 'Partial Stock',     dot: 'bg-amber-500',   pill: 'bg-amber-50 text-amber-700 border-amber-100' },
  waiting: { label: 'Stock Shortage',    dot: 'bg-red-500',     pill: 'bg-red-50 text-red-600 border-red-100' },
};
const StockDot = ({ status }) => {
  if (!status) return null;
  const meta = STOCK_STATUS_META[status] || STOCK_STATUS_META.waiting;
  return <span className={`inline-block w-2 h-2 rounded-full shrink-0 ${meta.dot}`} title={meta.label} />;
};

/* ─── priority ordering used for both list sort & smart plan ─── */
/* Low-quantity orders first, then oldest orders first — no payment/rating data available. */
const comparePriority = (a, b, threshold) => {
  const aLow = a.remaining > 0 && a.remaining <= threshold;
  const bLow = b.remaining > 0 && b.remaining <= threshold;
  if (aLow !== bLow) return aLow ? -1 : 1;
  return b.daysPending - a.daysPending;
};

/* Latest order first: order date, then order number (both newest first),
   then each order's products in their own 1..n order. */
const compareLatestOrder = (a, b) => {
  const dateDiff = new Date(b.sales_orders?.order_date || 0) - new Date(a.sales_orders?.order_date || 0);
  if (dateDiff !== 0) return dateDiff;
  const noDiff = String(b.sales_orders?.order_number || '').localeCompare(String(a.sales_orders?.order_number || ''), undefined, { numeric: true });
  if (noDiff !== 0) return noDiff;
  return (Number(a.productNo) || 0) - (Number(b.productNo) || 0);
};

// One product line's position within its own order ("1, 2, 3...n" when an
// order has multiple products) — built from the full raw item list so the
// number stays the same for a given item regardless of sort/filter/page, and
// so History rows (looked up by item_id) agree with Pending rows.
const buildProductNoMap = (rawItems) => {
  const byOrder = new Map();
  rawItems.forEach(it => {
    const orderNo = it.sales_orders?.order_number || '—';
    if (!byOrder.has(orderNo)) byOrder.set(orderNo, []);
    byOrder.get(orderNo).push(it);
  });
  const map = new Map();
  byOrder.forEach(list => {
    [...list]
      .sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0))
      .forEach((it, idx) => map.set(it.item_id, idx + 1));
  });
  return map;
};

/* ──────────────────────────────────────────────────────────
   Main component
────────────────────────────────────────────────────────── */
const DispatchPlanningTable = ({ godowns, searchTerm, dispatchFilter, onSearchChange, onFilterChange, onSave, user, products, customers, ranks = [], productGroups = [], onImportProducts, onImportCustomers }) => {
  const confirm = useConfirm();
  const canDelete = canEditOrDelete(user);
  const isPendingView = dispatchFilter === 'pending';

  const [items, setItems]                   = useState([]);
  const [historyPlans, setHistoryPlans]     = useState([]);
  const [stockRows, setStockRows]           = useState([]);
  const [loading, setLoading]               = useState(true);
  const [currentPage, setCurrentPage]       = useState(1);
  const [pageSize, setPageSize]             = useState(PAGE_SIZE_OPTIONS[0]);
  const [historyPageSize, setHistoryPageSize] = useState(HISTORY_PAGE_SIZE_OPTIONS[0]);
  const [viewMode, setViewMode] = useState(() => localStorage.getItem('sales_dispatch_planning_view_mode') || 'card');
  const handleViewModeChange = (mode) => {
    setViewMode(mode);
    localStorage.setItem('sales_dispatch_planning_view_mode', mode);
  };

  // inline "check row -> dispatch it" workflow (pending view only)
  const [selectedForDispatch, setSelectedForDispatch] = useState(new Set());
  const [dispatchDraft, setDispatchDraft]   = useState({}); // { [item_id]: { quantity, dispatch_date, godown_id } }
  const [dispatchingAll, setDispatchingAll] = useState(false);
  const [deletingSelected, setDeletingSelected] = useState(false);
  const [directModalOpen, setDirectModalOpen] = useState(false);
  const [imsProduct, setImsProduct] = useState(null); // { productId, productName } — IMS popup

  // Cancel Order (pending view only) shares the same Qty/Unit draft as
  // Dispatch (dispatchDraft) — no separate Cancel Qty input. Checking a row
  // fills its Qty with the full pending amount either way; which flow that
  // number actually follows is decided purely by which button gets clicked
  // (Dispatch vs. Cancel), not by which box it was typed into.
  const [cancellingAll, setCancellingAll] = useState(false);
  const [editingOrderItem, setEditingOrderItem] = useState(null);
  const [editingHistoryPlan, setEditingHistoryPlan] = useState(null);
  const [slipModalOpen, setSlipModalOpen] = useState(false);
  const [selectedSlips, setSelectedSlips] = useState([]);

  const openHistorySlips = (rowsToPrint = null) => {
    let targetRows = rowsToPrint;
    if (!targetRows) {
      if (isPendingView) {
        // Pending view: collect checked items or filtered items
        const pickedIds = Object.keys(dispatchDraft);
        const sourceItems = pickedIds.length > 0
          ? dashboardItems.filter(it => pickedIds.includes(it.item_id))
          : dashboardItems.slice(0, 50);

        if (sourceItems.length === 0) {
          toast.error('No pending dispatch items selected.');
          return;
        }

        const partyMap = new Map();
        sourceItems.forEach(item => {
          const party = item.partyName || '—';
          if (!partyMap.has(party)) {
            partyMap.set(party, {
              partyName: party,
              locationName: 'Godown',
              dispatchDate: new Date().toISOString().slice(0, 10),
              items: [],
              totalQty: 0,
            });
          }
          const slip = partyMap.get(party);
          const qty = Number(dispatchDraft[item.item_id]?.quantity || item.remaining || 0);
          slip.items.push({
            productName: item.productName,
            quantity: qty,
            unit: (getDraft(item, 'unit') || item.unit || 'BAG').toUpperCase(),
            orderNumber: item.sales_orders?.order_number || '—',
            orderDate: item.sales_orders?.order_date || '',
            unitPrice: Number(item.unit_price) || 0,
            packSize: getPackagingSize(item.products) || 0,
          });
          slip.totalQty = Math.round((slip.totalQty + qty) * 100) / 100;
        });

        setSelectedSlips(Array.from(partyMap.values()));
        setSlipModalOpen(true);
        return;
      } else {
        targetRows = historyRows;
      }
    }

    if (!targetRows || targetRows.length === 0) {
      toast.error('No dispatch history records to print.');
      return;
    }

    const slipMap = new Map();
    targetRows.forEach((r) => {
      if (r.status === 'Cancelled') return;
      const key = `${r.customerName || 'Party'}__${r.dispatchDate || 'Date'}`;
      if (!slipMap.has(key)) {
        slipMap.set(key, {
          partyName: r.customerName || '—',
          locationName: r.dispatchGodownName || 'Godown',
          dispatchDate: r.dispatchDate || '',
          items: [],
          totalQty: 0,
        });
      }
      const slip = slipMap.get(key);
      const qty = Number(r.convertedQty || r.dispatchQty || 0);
      slip.items.push({
        productName: r.productName,
        quantity: qty,
        unit: String(r.unit || '').toUpperCase(),
        orderNumber: r.orderNumber,
        orderDate: r.orderDate || '',
        unitPrice: r.unitPrice || 0,
        packSize: getPackagingSize(r.plan?.sales_order_items?.products) || 0,
      });
      slip.totalQty = Math.round((slip.totalQty + qty) * 100) / 100;
    });

    const slipsList = Array.from(slipMap.values());
    if (slipsList.length === 0) {
      toast.error('No active dispatch records available to print.');
      return;
    }
    setSelectedSlips(slipsList);
    setSlipModalOpen(true);
  };

  const handleRowEditPending = (item) => {
    setEditingOrderItem(item);
  };

  const handleRowDeletePending = async (item) => {
    if (!canDelete) {
      toast.error('Permission denied. Only Admins can delete dispatch items.');
      return;
    }
    const orderNo = item.sales_orders?.order_number || item.item_id;
    if (!(await confirm(`Permanently delete item "${item.productName}" from order ${orderNo}? This cannot be undone.`))) {
      return;
    }
    try {
      const { deletedItemCount, deletedOrderCount } = await deleteOrderItemsBulk([item.item_id]);
      let msg = `Deleted ${deletedItemCount} item${deletedItemCount !== 1 ? 's' : ''}`;
      if (deletedOrderCount > 0) msg += ` (${deletedOrderCount} order${deletedOrderCount !== 1 ? 's' : ''} fully removed)`;
      toast.success(msg);
      await loadItems();
      onSave?.();
    } catch (err) {
      toast.error(err.message || 'Failed to delete order item');
    }
  };

  const handleRowEditHistory = (row) => {
    setEditingHistoryPlan(row.plan);
  };

  const handleRowDeleteHistory = async (row) => {
    if (!canDelete) {
      toast.error('Permission denied. Only Admins can delete dispatch plans.');
      return;
    }
    if (!(await confirm(`Permanently delete dispatch plan ${row.dispatchNo}? This returns ${row.dispatchQty} quantity back to Dispatch Planning.`))) {
      return;
    }
    try {
      await deleteDispatchPlansBulk([row.key]);
      toast.success(`Dispatch plan ${row.dispatchNo} deleted`);
      await loadItems();
      onSave?.();
    } catch (err) {
      toast.error(err.message || 'Failed to delete dispatch plan');
    }
  };

  // smart dispatch planning controls (pending view only)
  const [sortBy, setSortBy] = useState('latest');
  const [productFilter, setProductFilter]   = useState('');
  const [stockStatusFilter, setStockStatusFilter] = useState('');
  const [pendingCustomerFilter, setPendingCustomerFilter] = useState('');
  const [lowQtyThreshold] = useState(DEFAULT_LOW_QTY_THRESHOLD);

  const [historyOrderFilter, setHistoryOrderFilter] = useState('');
  const [historyGodownFilter, setHistoryGodownFilter] = useState('');
  const [historyCustomerFilter, setHistoryCustomerFilter] = useState('');
  const [historyProductFilter, setHistoryProductFilter] = useState('');

  const historyFilterOptions = useMemo(() => {
    const orders = new Set();
    const godowns = new Set();
    const customers = new Set();
    const products = new Set();
    
    (historyPlans || []).forEach(p => {
      // A "Cancelled" plan is normally a voided real plan, hidden from
      // history — except our is_planned: false rows, which record a
      // never-planned pending qty being cancelled and belong in history.
      const isPendingCancellation = p.dispatch_status === 'Cancelled' && p.is_planned === false;
      if ((p.dispatch_status === 'Cancelled' && !isPendingCancellation) || p.sales_order_items?.sales_orders?.process_type === 'skip_delivered') return;

      const orderNo = p.sales_order_items?.sales_orders?.order_number;
      const godown = p.godowns?.name;
      const customer = p.sales_order_items?.sales_orders?.customers?.name;
      const product = p.sales_order_items?.products?.name;
      
      if (orderNo) orders.add(orderNo);
      if (godown) godowns.add(godown);
      if (customer) customers.add(customer);
      if (product) products.add(product);
    });
    
    return {
      orders: [...orders].sort(),
      godowns: [...godowns].sort(),
      customers: [...customers].sort(),
      products: [...products].sort((a, b) => a.localeCompare(b)),
    };
  }, [historyPlans]);

  useEffect(() => { loadItems(); }, [isPendingView]);

  const loadItems = async () => {
    setLoading(true);
    try {
      if (isPendingView) {
        const [data, stock] = await Promise.all([
          getAllOrderItemsForDispatch(),
          getAllProductStock().catch(() => []),
        ]);
        setItems(data);
        setStockRows(stock || []);
      } else {
        const plans = await getAllDispatchPlans().catch(() => []);
        setHistoryPlans(plans || []);
      }
    } catch {
      toast.error('Failed to load dispatch items');
    }
    setLoading(false);
  };

  /* ── stock lookup map (total stock per product, across own godowns) ── */
  // Transporter godowns are left out: stock there is a lift still on its
  // way (not Arrived yet), and dispatch only ever leaves from own godowns.
  const stockByProduct = useMemo(() => {
    const transporterIds = new Set((godowns || []).filter(g => (g.godown_type || 'Own') !== 'Own').map(g => g.godown_id));
    const byProduct = {};
    stockRows.forEach(s => {
      if (transporterIds.has(s.godown_id)) return;
      const qty = Number(s.current_stock) || 0;
      byProduct[s.product_id] = (byProduct[s.product_id] || 0) + qty;
    });
    return byProduct;
  }, [stockRows, godowns]);

  /* ── stock per product per godown: { [product_id]: { [godown_id]: qty } } ── */
  const stockByProductAndGodown = useMemo(() => {
    const map = {};
    stockRows.forEach(s => {
      const qty = Number(s.current_stock) || 0;
      if (!map[s.product_id]) map[s.product_id] = {};
      map[s.product_id][s.godown_id] = (map[s.product_id][s.godown_id] || 0) + qty;
    });
    return map;
  }, [stockRows]);

  const productNoMap = useMemo(() => buildProductNoMap(items), [items]);


  /* ── computed per-item quantities ─────────────────────── */
  const withQty = useMemo(() =>
    items
      .filter(item => item.sales_orders?.process_type !== 'skip_delivered')
      .map(item => {
        const activePlans     = (item.dispatch_plans || []).filter(p => p.dispatch_status !== 'Cancelled');
        const cancelledQty    = Number(item.cancelled_quantity || 0);
        const effectiveQty    = Number(item.quantity) - cancelledQty;
        // quantity is always the master-unit amount (unchanged meaning from
        // before unit conversion existed) — converted_value is just a record
        // of the raw as-typed figure and may be in a different unit, so it
        // must never be summed here.
        const totalPlanned    = activePlans.reduce((s, p) => s + Number(p.quantity), 0);
        const totalDispatched = activePlans.reduce((s, p) => s + Number(p.already_dispatched || 0), 0);
        const remaining       = effectiveQty - totalPlanned;

        const orderDate    = item.sales_orders?.order_date ? new Date(item.sales_orders.order_date) : null;
        const rawDaysDiff  = orderDate ? differenceInCalendarDays(new Date(), orderDate) : 0;
        const isOverdue    = rawDaysDiff > 0;
        const daysPending  = Math.max(rawDaysDiff, 0);
        const partyName    = item.sales_orders?.customers?.name || '—';
        const productName  = item.products?.name || '—';
        const productStock = stockByProduct[item.product_id] ?? 0;

        // Every godown currently holding this product (non-zero only),
        // highest first — shown on the card as a guide for which godown it
        // can go from (the godown itself is picked in Dispatch Completed).
        const productGodownStock = stockByProductAndGodown[item.product_id] || {};
        const godownStocks = (godowns || [])
          .filter(g => (g.godown_type || 'Own') === 'Own' && (productGodownStock[g.godown_id] || 0) !== 0)
          .map(g => ({
            godownId: g.godown_id,
            name: g.name,
            isTransporter: (g.godown_type || 'Own') !== 'Own',
            qty: productGodownStock[g.godown_id],
          }))
          .sort((a, b) => b.qty - a.qty);

        let stockStatus = null;
        if (remaining > 0) {
          // Total stock across godowns — no godown is chosen at this stage.
          if (productStock <= 0) stockStatus = 'waiting';
          else if (productStock >= remaining) stockStatus = 'ready';
          else stockStatus = 'partial';
        }

        return {
          ...item, activePlans, cancelledQty, effectiveQty, totalPlanned, totalDispatched, remaining,
          daysPending, isOverdue, partyName, productName, productStock, godownStocks, stockStatus,
          productNo: productNoMap.get(item.item_id) || '—',
        };
      }),
    [items, stockByProduct, stockByProductAndGodown, productNoMap, godowns],
  );

  /* ── filter ───────────────────────────────────────────── */
  const filteredItems = useMemo(() => {
    const term = searchTerm?.toLowerCase() || '';
    return withQty
      .filter(item => {
        if (!term) return true;
        return (
          item.sales_orders?.order_number?.toLowerCase().includes(term) ||
          item.sales_orders?.customers?.name?.toLowerCase().includes(term) ||
          item.products?.name?.toLowerCase().includes(term)
        );
      })
      .filter(item => item.remaining > 0); // Pending stays in this list until fully planned
  }, [withQty, searchTerm]);

  /* ── History rows: flattened dispatch plans, one row per plan ── */
  const historyRows = useMemo(() => {
    const term = searchTerm?.toLowerCase() || '';
    return (historyPlans || [])
      // See historyFilterOptions above — only our is_planned: false
      // "cancelled pending qty" rows are allowed through as Cancelled.
      .filter(p => p.dispatch_status !== 'Cancelled' || p.is_planned === false)
      .filter(p => p.sales_order_items?.sales_orders?.process_type !== 'skip_delivered')
      .filter(p => {
        if (historyOrderFilter && p.sales_order_items?.sales_orders?.order_number !== historyOrderFilter) return false;
        if (historyGodownFilter && p.godowns?.name !== historyGodownFilter) return false;
        if (historyCustomerFilter && p.sales_order_items?.sales_orders?.customers?.name !== historyCustomerFilter) return false;
        if (historyProductFilter && p.sales_order_items?.products?.name !== historyProductFilter) return false;

        if (!term) return true;
        return (
          p.sales_order_items?.sales_orders?.order_number?.toLowerCase().includes(term) ||
          p.sales_order_items?.sales_orders?.customers?.name?.toLowerCase().includes(term) ||
          p.sales_order_items?.products?.name?.toLowerCase().includes(term) ||
          p.dispatch_number?.toLowerCase().includes(term)
        );
      })
      .map(p => {
        // quantity is the master-unit dispatch amount (drives stock/pending math);
        // unit_price is per KG, so totalAmount multiplies by the KG weight
        // (using converted_value directly when convert_unit === 'kg').
        const dispatchQty = Number(p.quantity || 0);
        const convertedQty = Number(p.converted_value ?? dispatchQty);
        return {
          key: p.plan_id,
          plan: p,
          dispatchNo: p.dispatch_number || '—',
          orderDate: p.sales_order_items?.sales_orders?.order_date,
          orderNumber: p.sales_order_items?.sales_orders?.order_number || '—',
          orderedQty: Number(p.sales_order_items?.quantity || 0),
          dispatchQty,
          convertedQty,
          dispatchDate: p.dispatch_date,
          dispatchGodownName: p.godowns?.name || '—',
          customerName: p.sales_order_items?.sales_orders?.customers?.name || '—',
          processType: p.sales_order_items?.sales_orders?.process_type,
          productNo: productNoMap.get(p.order_item_id) || '—',
          productName: p.sales_order_items?.products?.name || '—',
          unit: p.convert_unit || p.sales_order_items?.products?.unit || '—',
          masterUnit: p.sales_order_items?.products?.unit || '—',
          godownName: p.sales_order_items?.godowns?.name || '—',
          unitPrice: Number(p.unit_price || 0),
          totalAmount: calcKgLineAmount(p.unit_price, dispatchQty, p.sales_order_items?.products, p.convert_unit, p.converted_value),
          status: p.dispatch_status,
        };
      })
      .sort((a, b) => new Date(b.dispatchDate || 0) - new Date(a.dispatchDate || 0));
  }, [historyPlans, searchTerm, productNoMap, historyOrderFilter, historyGodownFilter, historyCustomerFilter, historyProductFilter]);

  /* ── product list for the filter dropdown ─────────────── */
  const productOptions = useMemo(() => {
    const map = new Map();
    filteredItems.forEach(item => { if (item.product_id) map.set(item.product_id, item.productName); });
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [filteredItems]);

  const pendingCustomerOptions = useMemo(() => {
    const set = new Set();
    filteredItems.forEach(item => { if (item.partyName) set.add(item.partyName); });
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [filteredItems]);

  /* ── dashboard items: extra filters + sort (pending view only) ── */
  const dashboardItems = useMemo(() => {
    if (!isPendingView) return filteredItems;
      let list = filteredItems
        .filter(item => !productFilter || String(item.product_id) === productFilter)
        .filter(item => !stockStatusFilter || item.stockStatus === stockStatusFilter)
        .filter(item => !pendingCustomerFilter || item.partyName === pendingCustomerFilter);

    list = [...list].sort((a, b) => {
      switch (sortBy) {
        case 'oldest':      return b.daysPending - a.daysPending;
        case 'newest':       return a.daysPending - b.daysPending;
        case 'party':        return a.partyName.localeCompare(b.partyName);
        case 'product':      return a.productName.localeCompare(b.productName);
        case 'pending_qty':  return b.remaining - a.remaining;
        case 'stock':        return b.productStock - a.productStock;
        case 'latest':       return compareLatestOrder(a, b);
        case 'priority':
        default:             return comparePriority(a, b, lowQtyThreshold);
      }
    });
      return list;
    }, [filteredItems, isPendingView, productFilter, stockStatusFilter, pendingCustomerFilter, sortBy, lowQtyThreshold]);

  useEffect(() => { setCurrentPage(1); }, [searchTerm, dispatchFilter, productFilter, stockStatusFilter, pendingCustomerFilter, sortBy, pageSize, historyPageSize, historyOrderFilter, historyGodownFilter, historyCustomerFilter, historyProductFilter]);

  const currentDataset = isPendingView ? dashboardItems : historyRows;
  const activeBaseOptions = isPendingView ? PAGE_SIZE_OPTIONS : HISTORY_PAGE_SIZE_OPTIONS;
  const activePageSizeOptions = getPageSizeOptions(currentDataset.length, activeBaseOptions);
  const activePageSize = resolvePageSize(isPendingView ? pageSize : historyPageSize, currentDataset.length, activeBaseOptions);
  const totalPages   = Math.max(1, Math.ceil(currentDataset.length / activePageSize));
  const currentItems = useMemo(() => {
    const start = (currentPage - 1) * activePageSize;
    return dashboardItems.slice(start, start + activePageSize)
      .map(item => ({
        ...item,
        _selected: selectedForDispatch.has(item.item_id),
        _draftVersion: dispatchDraft[item.item_id] || null,
      }));
  }, [dashboardItems, currentPage, activePageSize, selectedForDispatch, dispatchDraft]);
  const currentHistoryRows = useMemo(() => {
    const start = (currentPage - 1) * activePageSize;
    return historyRows.slice(start, start + activePageSize);
  }, [historyRows, currentPage, activePageSize]);

  /* ── inline dispatch: select / draft / save ───────────── */
  // Display-only rounding for the live Bag<->Kg conversion preview (2
  // decimals, since a conversion ratio needs finer precision on screen than
  // the 1-decimal rule the actually-stored quantity follows).
  const roundQty = (n) => Math.round((Number(n) || 0) * 100) / 100;

  const getDraft = (item, field) => {
    const d = dispatchDraft[item.item_id];
    if (d && d[field] !== undefined) return d[field];
    const masterUnit = (item.products?.unit || '').toLowerCase();
    if (field === 'unit') return masterUnit;
    if (field === 'quantity') {
      const unit = d?.unit || masterUnit;
      if (unit === masterUnit) return String(item.remaining || '');
      const converted = convertQtyFromMasterUnit(item.remaining, unit, item.products);
      return converted ? String(roundQty(converted)) : '';
    }
    if (field === 'dispatch_date') return ''; // no auto-fill — stays blank until the user picks one
    return '';
  };

  const setDraftValue = (itemId, field, value) => {
    setDispatchDraft(prev => ({ ...prev, [itemId]: { ...prev[itemId], [field]: value } }));
  };

  // Switching the Unit dropdown re-bases the Dispatch Qty default into the
  // newly picked unit (e.g. remaining 15 bags -> 480 when switching to Kg)
  // so a stale number typed in the old unit doesn't linger under a new one.
  const setUnitForItem = (item, newUnit) => {
    const masterUnit = (item.products?.unit || '').toLowerCase();
    const convertedDefault = newUnit === masterUnit
      ? item.remaining
      : roundQty(convertQtyFromMasterUnit(item.remaining, newUnit, item.products));
    setDispatchDraft(prev => ({
      ...prev,
      [item.item_id]: { ...prev[item.item_id], unit: newUnit, quantity: String(convertedDefault || '') },
    }));
  };

  // Live "Converted Qty" preview for a row: the entered Dispatch Qty,
  // converted into the product's master unit via its Mux (kg/bag) factor.
  const getConvertedQtyPreview = (item) => {
    const unit = getDraft(item, 'unit');
    const enteredQty = getDraft(item, 'quantity');
    if (enteredQty === '' || enteredQty === undefined) return null;
    const masterUnit = (item.products?.unit || '').toLowerCase();
    return { value: roundQty(convertQtyToMasterUnit(enteredQty, unit, item.products)), unit: masterUnit };
  };

  // Picking a Dispatch Date for one row fills it into every other row that's
  // currently checkbox-selected too — so setting it once on a multi-row
  // selection applies it to all of them, same as the Vendor Approval page.
  const setDispatchDateForSelected = (item, value) => {
    setDispatchDraft(prev => {
      const next = { ...prev };
      const targets = new Set(selectedForDispatch);
      targets.add(item.item_id);
      targets.forEach(id => { next[id] = { ...next[id], dispatch_date: value }; });
      return next;
    });
  };

  const ensureDraft = (item) => {
    setDispatchDraft(prev => {
      if (prev[item.item_id]) return prev;
      const masterUnit = (item.products?.unit || '').toLowerCase();
      return {
        ...prev,
        [item.item_id]: { quantity: String(item.remaining || ''), unit: masterUnit, dispatch_date: '' },
      };
    });
  };

  const toggleDispatchSelect = (item) => {
    setSelectedForDispatch(prev => {
      const next = new Set(prev);
      if (next.has(item.item_id)) next.delete(item.item_id);
      else next.add(item.item_id);
      return next;
    });
    ensureDraft(item);
  };

  const toggleSelectAllPending = () => {
    const ids = currentItems.map(i => i.item_id);
    const allSelected = ids.length > 0 && ids.every(id => selectedForDispatch.has(id));
    if (allSelected) {
      setSelectedForDispatch(prev => { const n = new Set(prev); ids.forEach(id => n.delete(id)); return n; });
    } else {
      setSelectedForDispatch(prev => { const n = new Set(prev); ids.forEach(id => n.add(id)); return n; });
      currentItems.forEach(ensureDraft);
    }
  };

  const buildDispatchPayload = (item) => {
    const draft = dispatchDraft[item.item_id] || {};
    const masterUnit = (item.products?.unit || '').toLowerCase();
    const unit = draft.unit || masterUnit;
    const quantity = Number(draft.quantity ?? item.remaining);
    // convertedQty is the master-unit equivalent — what stock deduction and
    // pending-qty checks below actually compare against, since a dispatch
    // recorded in Kg still has to come out of a bag-tracked godown balance.
    // roundQty (2 decimals), not Math.round (whole numbers) — a dispatch of
    // 3.5 must stay 3.5 into the DB, not get rounded up to 4.
    const convertedQty = roundQty(convertQtyToMasterUnit(quantity, unit, item.products));
    return {
      quantity, unit, convertedQty,
      // No godown at planning — it's picked in Dispatch Completed. An older
      // order that still carries one passes it on as the default there.
      godownId: item.godown_id || null,
      // Mandatory — no fallback to today; validateDispatchPayload rejects a blank.
      dispatchDate: draft.dispatch_date || '',
      unitPrice: Number(item.unit_price) || 0,
    };
  };

  const validateDispatchPayload = (item, payload) => {
    if (!payload.quantity || payload.quantity <= 0) return 'Enter a valid dispatch quantity.';
    // Dispatching more than the order's own pending qty is allowed on
    // purpose (e.g. order is for 2, but 4 is dispatched because stock is
    // available). saveDispatchPlan itself never looked at "remaining" either,
    // so this was purely a UI cap; removing it doesn't touch any other flow.
    // No godown or stock check here — planning only books the dispatch. The
    // godown is picked, and its stock checked and deducted, in Dispatch
    // Completed.

    if (!payload.dispatchDate) return 'Select a dispatch date.';
    if (!payload.unitPrice) return 'This item has no unit price on record.';
    return null;
  };

  const handleBulkDispatch = async () => {
    const toProcess = currentItems.filter(i => selectedForDispatch.has(i.item_id));
    if (toProcess.length === 0) { toast.error('No rows selected.'); return; }

    setDispatchingAll(true);
    let success = 0;
    for (const item of toProcess) {
      const payload = buildDispatchPayload(item);
      const error = validateDispatchPayload(item, payload);
      if (error) { toast.error(`${item.sales_orders?.order_number || item.item_id}: ${error}`); continue; }
      try {
        await saveDispatchPlan({
          order_item_id: item.item_id,
          // quantity must be the master-unit amount — it drives stock/ledger
          // math exactly like every other dispatch_plans row. The raw
          // as-typed figure (in whichever unit was picked) is only ever a
          // record, stored separately as converted_qty (-> converted_value).
          quantity: payload.convertedQty,
          unit: payload.unit,
          converted_qty: payload.quantity,
          godown_id: payload.godownId,
          unit_price: payload.unitPrice,
          dispatch_date: payload.dispatchDate,
          created_by: user?.user_id,
        });
        success++;
      } catch (err) {
        toast.error(`Failed for ${item.sales_orders?.order_number || item.item_id}: ${err.message}`);
      }
    }
    setDispatchingAll(false);
    setSelectedForDispatch(new Set());
    if (success > 0) {
      toast.success(`${success} dispatch plan${success !== 1 ? 's' : ''} created.`);
      await loadItems();
      onSave?.();
    }
  };

  // Permanently removes the checked rows from sales_order_items — and,
  // for any order that ends up with no items left, sales_orders too — along
  // with their dispatch plans/stock transactions. Unlike Dispatch Selected
  // this can't be undone, so it's gated behind canDelete and confirmed first.
  // Looks across the full filtered list (not just the current page, like
  // handleCancelOrder above) — a selection made partly on an earlier page
  // must still count, or an order whose items were checked across two pages
  // only gets some of them deleted, never actually goes empty, and silently
  // never gets cleaned up from sales_orders despite looking fully removed.
  const handleDeleteSelected = async () => {
    if (!canDelete) {
      toast.error('Permission denied. Only Admins can delete dispatch items.');
      return;
    }
    const toDelete = dashboardItems.filter(i => selectedForDispatch.has(i.item_id));
    if (toDelete.length === 0) { toast.error('No rows selected.'); return; }

    const confirmMsg = toDelete.length === 1
      ? `Permanently delete this row (order ${toDelete[0].sales_orders?.order_number || toDelete[0].item_id})? This cannot be undone.`
      : `Permanently delete ${toDelete.length} selected rows? This cannot be undone.`;
    if (!(await confirm(confirmMsg))) return;

    setDeletingSelected(true);
    try {
      const { deletedItemCount, deletedOrderCount } = await deleteOrderItemsBulk(toDelete.map(i => i.item_id));
      setSelectedForDispatch(new Set());
      toast.success(
        `Deleted ${deletedItemCount} item${deletedItemCount !== 1 ? 's' : ''}` +
        (deletedOrderCount > 0 ? ` (${deletedOrderCount} order${deletedOrderCount !== 1 ? 's' : ''} fully removed).` : '.')
      );
      await loadItems();
      onSave?.();
    } catch (err) {
      toast.error(err.message || 'Failed to delete selected rows.');
    }
    setDeletingSelected(false);
  };

  // Cancels the same Qty/Unit that's showing in the row's Dispatch draft
  // (buildDispatchPayload — converted into the product's master unit), for
  // every CHECKED row only — looks across the full filtered list (not just
  // the current page), so a checked row set before paging away still gets
  // picked up. Each row is capped at its own pending qty; nothing is
  // dispatched or deducted from stock. Whether that number ends up
  // dispatched or cancelled is decided purely by which button gets clicked.
  const handleCancelOrder = async () => {
    if (!canDelete) {
      toast.error('Permission denied. Only Admins can cancel orders.');
      return;
    }
    const toCancel = dashboardItems
      .filter(item => selectedForDispatch.has(item.item_id))
      .map(item => ({ item, qty: buildDispatchPayload(item).convertedQty }))
      .filter(({ qty }) => qty > 0);

    if (toCancel.length === 0) { toast.error('Enter a valid quantity for at least one selected row.'); return; }

    for (const { item, qty } of toCancel) {
      if (qty > item.remaining) {
        toast.error(`${item.sales_orders?.order_number || item.item_id}: Cancel qty (${qty}) exceeds pending qty (${item.remaining}).`);
        return;
      }
    }

    // Lists every affected order (not just a count) so a batch cancel is
    // never a one-word confirm away from wiping out rows nobody meant to
    // touch — the whole reason this needed fixing in the first place.
    const confirmMsg = toCancel.length === 1
      ? `Cancel ${toCancel[0].qty} unit(s) of order ${toCancel[0].item.sales_orders?.order_number || ''}? This cannot be undone.`
      : `Cancel the entered quantity for these ${toCancel.length} orders? This cannot be undone.\n\n` +
        toCancel.map(({ item, qty }) => `• ${item.sales_orders?.order_number || item.item_id} — ${qty} ${item.products?.name || ''}`).join('\n');
    if (!(await confirm(confirmMsg))) return;

    setCancellingAll(true);
    // One query reserves every dispatch_number the batch needs, and the
    // rows already loaded in dashboardItems carry each item's current
    // cancelled_quantity — passing both into cancelPendingQty skips its
    // per-row fallback lookups, so all N cancellations can fire together
    // instead of running one after another.
    const dispatchNumbers = await generateNextDispatchNumbers(toCancel.length).catch(() => []);
    const results = await Promise.allSettled(toCancel.map(({ item, qty }, i) =>
      cancelPendingQty({
        order_item_id: item.item_id,
        cancel_qty: qty,
        godown_id: item.godown_id,
        unit_price: item.unit_price,
        created_by: user?.user_id,
        dispatch_number: dispatchNumbers[i],
        current_cancelled_quantity: item.cancelled_quantity,
      }).then(() => ({ item }))
    ));
    let success = 0;
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') success++;
      else toast.error(`Failed for ${toCancel[i].item.sales_orders?.order_number || toCancel[i].item.item_id}: ${r.reason?.message || 'Unknown error'}`);
    });
    setCancellingAll(false);
    setSelectedForDispatch(new Set());
    if (success > 0) {
      toast.success(`Cancelled ${success} item${success !== 1 ? 's' : ''}.`);
      await loadItems();
      onSave?.();
    }
  };

  const isEmpty = isPendingView ? dashboardItems.length === 0 : historyRows.length === 0;
  const selectedCount = selectedForDispatch.size;

  const renderPendingCards = () => {
    if (dashboardItems.length === 0) {
      return (
        <div className="p-12 text-center w-full flex-1 flex flex-col items-center justify-center">
          <div className="w-16 h-16 rounded-2xl bg-slate-50 flex items-center justify-center mx-auto mb-4 border border-slate-100">
            <ClipboardList size={32} className="text-slate-300" />
          </div>
          <h3 className="text-base font-semibold text-slate-600 mb-1">No Dispatch Items</h3>
          <p className="text-sm text-slate-400">
            {searchTerm ? 'No items match your search.' : 'All orders are fully planned.'}
          </p>
        </div>
      );
    }

    return (
      <div className="overflow-y-auto p-3 custom-scrollbar bg-slate-50/50 flex flex-col gap-2 flex-1 min-h-0">
        <div className="flex flex-col gap-2">
          {currentItems.map((item) => {
            const selected = selectedForDispatch.has(item.item_id);
            const converted = getConvertedQtyPreview(item);

            const isReady = item.stockStatus === 'ready';
            const isPartial = item.stockStatus === 'partial';

            const accentBorder = isReady
              ? 'border-l-emerald-500'
              : isPartial
              ? 'border-l-amber-500'
              : 'border-l-red-500';

            const effectiveQty = Number(item.effectiveQty || 0);
            const remaining = Number(item.remaining || 0);
            const plannedOrDispatched = Math.max(0, effectiveQty - remaining);
            const pct = effectiveQty > 0 ? Math.min(100, Math.round((plannedOrDispatched / effectiveQty) * 100)) : 0;

            return (
              <div
                key={item.item_id}
                className={`bg-white rounded-xl border border-slate-200/90 shadow-2xs hover:shadow-xs transition-all overflow-hidden flex flex-col border-l-[3.5px] ${accentBorder} ${
                  selected ? 'ring-2 ring-primary/20 border-primary' : ''
                }`}
              >
                {/* Main Compact Row */}
                <div className="py-2.5 px-3.5 flex flex-col xl:flex-row items-stretch xl:items-center justify-between gap-3">
                  {/* Left Column: Checkbox, Status Badge, Order No, Date */}
                  <div className="flex items-center gap-2.5 shrink-0 min-w-[155px]">
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={() => toggleDispatchSelect(item)}
                      className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer shrink-0 mt-0.5"
                    />
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center gap-1.5">
                        {isReady ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 leading-none">
                            <Check size={11} className="stroke-[3]" /> Ready to Dispatch
                          </span>
                        ) : isPartial ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200 leading-none">
                            <Clock size={10} className="stroke-[2.5]" /> Partial Stock
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-red-50 text-red-600 border border-red-200 leading-none">
                            <AlertCircle size={10} className="stroke-[2.5]" /> Stock Shortage
                          </span>
                        )}
                      </div>
                      <div className="text-sm sm:text-base font-bold text-slate-900 tracking-tight leading-tight">
                        {item.sales_orders?.order_number || '—'}
                      </div>
                      <div className="flex items-center gap-1 text-[11px] text-slate-500 font-medium whitespace-nowrap leading-none">
                        <Calendar size={11} className="text-slate-400 shrink-0" />
                        <span>Date: {item.sales_orders?.order_date ? format(new Date(item.sales_orders.order_date), 'dd MMM yyyy') : '—'}</span>
                      </div>
                    </div>
                  </div>

                  {/* Vertical Divider */}
                  <div className="hidden xl:block w-px self-stretch bg-slate-200/70 my-0.5" />

                  {/* Middle Column: Product Avatar, Name, Badges, Metadata Row */}
                  <div className="flex-1 min-w-0 flex flex-col justify-center gap-1.5">
                    <div className="flex items-center gap-2.5">
                      <div className="w-9 h-9 rounded-lg bg-slate-100 border border-slate-200/80 flex items-center justify-center shrink-0 shadow-2xs overflow-hidden">
                        {item.products?.image_url ? (
                          <img src={item.products.image_url} alt={item.productName} className="w-full h-full object-cover" />
                        ) : (
                          <div className="w-full h-full bg-gradient-to-br from-slate-50 to-slate-200 flex items-center justify-center text-slate-500 font-bold text-xs">
                            <Package size={18} className="text-slate-400" />
                          </div>
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-bold text-slate-900 text-xs sm:text-sm truncate" title={item.productName}>
                            {item.productName || '—'}
                          </span>
                          <OrderTypeBadge processType={item.sales_orders?.process_type} />
                          <button type="button" onClick={(e) => { e.stopPropagation(); setImsProduct({ productId: item.product_id, productName: item.productName }); }}
                            title="View Ultimate IMS details" className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-primary/30 bg-primary/5 text-primary text-[10px] font-semibold hover:bg-primary/10 transition-colors">
                            <Boxes size={11} /> IMS
                          </button>
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-600 border border-slate-200 leading-none">
                            #{item.productNo}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-400 font-medium leading-tight">
                          Unit: {item.products?.unit ? String(item.products.unit).toUpperCase() : '—'}
                        </div>
                      </div>
                    </div>

                    {/* Metadata Row: Customer, Godown, Unit Price, Total */}
                    <div className="flex items-center gap-x-4 gap-y-1 flex-wrap text-[11px]">
                      <div className="flex items-center gap-1 text-slate-600">
                        <User size={12} className="text-slate-400 shrink-0" />
                        <span className="text-slate-400">Customer:</span>
                        <span className="font-medium text-slate-700 truncate max-w-[150px]" title={item.sales_orders?.customers?.name}>
                          {item.sales_orders?.customers?.name || '—'}
                        </span>
                      </div>
                      {item.unit_price ? (
                        <div className="flex items-center gap-1 text-slate-600">
                          <span className="text-slate-400">Price:</span>
                          <span className="font-semibold text-slate-800">
                            ₹{Number(item.unit_price).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                          </span>
                        </div>
                      ) : null}
                      {item.unit_price ? (
                        <div className="flex items-center gap-1 text-slate-600">
                          <span className="text-slate-400">Total:</span>
                          <span className="font-bold text-slate-900">
                            ₹{calcKgLineAmount(item.unit_price, item.effectiveQty, item.products, Number(item.cancelled_quantity || 0) === 0 ? item.Selected_Unit : null, item.sales_qty).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                          </span>
                        </div>
                      ) : null}
                    </div>

                    {/* Godown Stock Row: current stock of this product in each godown */}
                    <div className="flex items-start gap-1.5 text-[11px]">
                      <span className="flex items-center gap-1 text-slate-400 shrink-0 leading-5">
                        <Warehouse size={12} className="shrink-0" />Godown Stock:
                      </span>
                      {item.godownStocks.length === 0 ? (
                        <span className="text-red-500 font-medium leading-5">No stock in any godown</span>
                      ) : (
                        <div className="flex items-center gap-1 flex-wrap min-w-0">
                          {item.godownStocks.map(gs => {
                            return (
                              <span key={gs.godownId}
                                title={gs.isTransporter ? 'Transporter godown' : undefined}
                                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border leading-none ${
                                  gs.isTransporter
                                    ? 'bg-amber-50 border-amber-200 text-amber-700'
                                    : 'bg-slate-50 border-slate-200 text-slate-600'
                                }`}>
                                <span className="truncate max-w-[110px]">{gs.name}</span>
                                <span className="font-bold tabular-nums">{Number(gs.qty).toLocaleString('en-IN', { maximumFractionDigits: 2 })}</span>
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Vertical Divider */}
                  <div className="hidden xl:block w-px self-stretch bg-slate-200/70 my-0.5" />

                  {/* Middle-Right: Quantities / Stock Status Box */}
                  <div className={`py-1.5 px-3 rounded-lg border flex flex-col justify-between gap-1.5 min-w-[190px] sm:min-w-[210px] shrink-0 ${
                    isReady
                      ? 'bg-emerald-50/50 border-emerald-200/70'
                      : isPartial
                      ? 'bg-amber-50/50 border-amber-200/70'
                      : 'bg-red-50/50 border-red-200/70'
                  }`}>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <div className="w-5 h-5 rounded-md bg-white/90 border border-slate-200/60 flex items-center justify-center shrink-0 shadow-2xs">
                          <Package size={11} className={isReady ? 'text-emerald-600' : isPartial ? 'text-amber-600' : 'text-red-600'} />
                        </div>
                        <span className="font-bold text-slate-900 text-xs">
                          {item.remaining} / {item.effectiveQty} {unitLabel(item.products?.unit)}
                        </span>
                      </div>
                      <span className={`text-[10px] font-semibold ${
                        isReady ? 'text-emerald-700' : isPartial ? 'text-amber-700' : 'text-red-600'
                      }`}>
                        {item.stockStatus === 'ready' ? 'Ready' : item.stockStatus === 'partial' ? 'Partial' : 'Shortage'}
                      </span>
                    </div>

                    <div className="w-full h-1.5 rounded-full bg-slate-200/80 overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${
                          isReady ? 'bg-emerald-500' : isPartial ? 'bg-amber-500' : 'bg-red-500'
                        }`}
                        style={{ width: `${Math.min(100, Math.max(0, 100 - pct))}%` }}
                      />
                    </div>

                    <div className="flex items-center justify-between text-[10px] text-slate-500">
                      <div>
                        <span>Total:</span>
                        <span className="ml-1 font-semibold text-slate-800">{item.effectiveQty}</span>
                      </div>
                      <div>
                        <span>Pending:</span>
                        <span className={`ml-1 font-bold ${isReady ? 'text-emerald-700' : isPartial ? 'text-amber-700' : 'text-red-600'}`}>
                          {item.remaining}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Inline Dispatch Planning Row */}
                <div className={`border-t border-slate-100 px-3.5 py-2 flex items-center gap-2.5 flex-wrap transition-colors ${
                  selected ? 'bg-primary/5' : 'bg-slate-50/70'
                }`}>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider">Unit:</span>
                    <Dropdown
                      value={getDraft(item, 'unit')}
                      onValueChange={v => setUnitForItem(item, v)}
                      options={UNIT_OPTIONS}
                      placeholder="Unit..."
                      align="start"
                      disabled={!selected}
                      className="h-8 text-xs w-24 text-center bg-white"
                    />
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider">Qty:</span>
                    <Input
                      type="text"
                      inputMode="decimal"
                      placeholder="Qty"
                      disabled={!selected}
                      value={getDraft(item, 'quantity')}
                      onChange={e => setDraftValue(item.item_id, 'quantity', sanitizeQtyInput(e.target.value))}
                      className="h-8 text-xs w-20 text-center bg-white"
                    />
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider">Dis Qty:</span>
                    <div className="h-8 px-2 flex items-center justify-center text-xs font-medium text-slate-700 bg-white rounded-md border border-slate-200 min-w-[70px]">
                      {converted ? `${converted.value} ${unitLabel(converted.unit)}` : '—'}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider">Date <span className="text-red-500">*</span>:</span>
                    <DatePicker
                      value={getDraft(item, 'dispatch_date')}
                      disabled={!selected}
                      onChange={e => setDispatchDateForSelected(item, e.target.value)}
                      placeholder="Select date..."
                      className="h-8 text-xs w-32 bg-white"
                    />
                  </div>
                </div>

                <div className="border-t border-slate-100 px-3.5 py-2 flex items-center justify-end gap-2 bg-slate-50/70">
                  <Button
                    size="sm"
                    variant="outline"
                    type="button"
                    onClick={() => handleRowEditPending(item)}
                    className="h-7 gap-1 px-2.5 text-xs text-slate-700 hover:text-primary hover:bg-primary/5"
                    title="Plan / Edit this item"
                  >
                    <Edit2 size={13} />
                    <span>Plan / Edit</span>
                  </Button>
                  {canDelete && (
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      onClick={() => handleRowDeletePending(item)}
                      className="h-7 gap-1 px-2 text-xs text-red-600 hover:bg-red-50 hover:border-red-200 border-slate-200"
                      title="Delete order item"
                    >
                      <Trash2 size={13} />
                      <span>Delete</span>
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  const renderHistoryCards = () => {
    if (currentDataset.length === 0) {
      return (
        <div className="p-12 text-center w-full flex-1 flex flex-col items-center justify-center">
          <div className="w-16 h-16 rounded-2xl bg-slate-50 flex items-center justify-center mx-auto mb-4 border border-slate-100">
            <ClipboardList size={32} className="text-slate-300" />
          </div>
          <h3 className="text-base font-semibold text-slate-600 mb-1">No Dispatch Items</h3>
          <p className="text-sm text-slate-400">
            {searchTerm ? 'No items match your search.' : 'No planned dispatches yet.'}
          </p>
        </div>
      );
    }

    return (
      <div className="overflow-y-auto p-3 custom-scrollbar bg-slate-50/50 flex flex-col gap-2 flex-1 min-h-0">
        <div className="flex flex-col gap-2">
          {currentHistoryRows.map((row) => {
            const isDone = row.status === 'Dispatch Done';
            const isCancelled = row.status === 'Cancelled';

            const accentBorder = isDone
              ? 'border-l-emerald-500'
              : isCancelled
              ? 'border-l-red-500'
              : 'border-l-blue-500';

            return (
              <div
                key={row.key}
                className={`bg-white rounded-xl border border-slate-200/90 shadow-2xs hover:shadow-xs transition-all overflow-hidden flex flex-col border-l-[3.5px] ${accentBorder}`}
              >
                <div className="py-2.5 px-3.5 flex flex-col xl:flex-row items-stretch xl:items-center justify-between gap-3">
                  {/* Left Column: Status Badge, Dispatch No, Dispatch Date */}
                  <div className="flex items-center gap-2.5 shrink-0 min-w-[155px]">
                    <div className="flex flex-col gap-1">
                      <div>
                        {isDone ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 leading-none">
                            <Check size={11} className="stroke-[3]" /> Dispatch Done
                          </span>
                        ) : isCancelled ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-red-50 text-red-600 border border-red-200 leading-none">
                            <Ban size={10} className="stroke-[2.5]" /> Cancelled
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-blue-50 text-blue-700 border border-blue-200 leading-none">
                            <RotateCw size={10} className="stroke-[2.5]" /> {row.status || 'Planned'}
                          </span>
                        )}
                      </div>
                      <div className="text-sm sm:text-base font-bold text-slate-900 tracking-tight leading-tight">
                        {row.dispatchNo || '—'}
                      </div>
                      <div className="flex items-center gap-1 text-[11px] text-slate-500 font-medium whitespace-nowrap leading-none">
                        <Calendar size={11} className="text-slate-400 shrink-0" />
                        <span>Date: {row.dispatchDate ? format(new Date(row.dispatchDate), 'dd MMM yyyy') : '—'}</span>
                      </div>
                    </div>
                  </div>

                  {/* Vertical Divider */}
                  <div className="hidden xl:block w-px self-stretch bg-slate-200/70 my-0.5" />

                  {/* Middle Column: Product Name, Order No, Customer, Godowns */}
                  <div className="flex-1 min-w-0 flex flex-col justify-center gap-1.5">
                    <div className="flex items-center gap-2.5">
                      <div className="w-9 h-9 rounded-lg bg-slate-100 border border-slate-200/80 flex items-center justify-center shrink-0 shadow-2xs overflow-hidden">
                        <div className="w-full h-full bg-gradient-to-br from-slate-50 to-slate-200 flex items-center justify-center text-slate-500 font-bold text-xs">
                          <Package size={18} className="text-slate-400" />
                        </div>
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-bold text-slate-900 text-xs sm:text-sm truncate" title={row.productName}>
                            {row.productName || '—'}
                          </span>
                          <OrderTypeBadge processType={row.processType} />
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-600 border border-slate-200 leading-none">
                            #{row.productNo}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-400 font-medium leading-tight">
                          Order: <span className="font-semibold text-primary">{row.orderNumber}</span> (Date: {row.orderDate ? format(new Date(row.orderDate), 'dd MMM yyyy') : '—'})
                        </div>
                      </div>
                    </div>

                    {/* Metadata Row: Customer, Godowns, Unit Price, Total */}
                    <div className="flex items-center gap-x-4 gap-y-1 flex-wrap text-[11px]">
                      <div className="flex items-center gap-1 text-slate-600">
                        <User size={12} className="text-slate-400 shrink-0" />
                        <span className="text-slate-400">Customer:</span>
                        <span className="font-medium text-slate-700 truncate max-w-[150px]" title={row.customerName}>
                          {row.customerName || '—'}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 text-slate-600">
                        <MapPin size={12} className="text-slate-400 shrink-0" />
                        <span className="text-slate-400">Dispatch Godown:</span>
                        <span className="font-semibold text-slate-800 truncate max-w-[150px]" title={row.dispatchGodownName}>
                          {row.dispatchGodownName}
                        </span>
                      </div>
                      {row.unitPrice ? (
                        <div className="flex items-center gap-1 text-slate-600">
                          <span className="text-slate-400">Price:</span>
                          <span className="font-semibold text-slate-800">
                            ₹{Number(row.unitPrice).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                          </span>
                        </div>
                      ) : null}
                      {row.totalAmount ? (
                        <div className="flex items-center gap-1 text-slate-600">
                          <span className="text-slate-400">Total:</span>
                          <span className="font-bold text-slate-900">
                            ₹{Number(row.totalAmount).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                          </span>
                        </div>
                      ) : null}
                    </div>
                  </div>

                  {/* Vertical Divider */}
                  <div className="hidden xl:block w-px self-stretch bg-slate-200/70 my-0.5" />

                  {/* Middle-Right: Quantities Box */}
                  <div className={`py-1.5 px-3 rounded-lg border flex flex-col justify-between gap-1.5 min-w-[190px] sm:min-w-[210px] shrink-0 ${
                    isDone
                      ? 'bg-emerald-50/50 border-emerald-200/70'
                      : isCancelled
                      ? 'bg-red-50/50 border-red-200/70'
                      : 'bg-blue-50/50 border-blue-200/70'
                  }`}>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <div className="w-5 h-5 rounded-md bg-white/90 border border-slate-200/60 flex items-center justify-center shrink-0 shadow-2xs">
                          <Package size={11} className={isDone ? 'text-emerald-600' : isCancelled ? 'text-red-600' : 'text-blue-600'} />
                        </div>
                        <span className="font-bold text-slate-900 text-xs">
                          {row.dispatchQty} / {row.orderedQty} {unitLabel(row.unit)}
                        </span>
                      </div>
                      <span className={`text-[10px] font-semibold ${
                        isDone ? 'text-emerald-700' : isCancelled ? 'text-red-600' : 'text-blue-700'
                      }`}>
                        {isCancelled ? 'Cancelled' : isDone ? 'Done' : 'Planned'}
                      </span>
                    </div>

                    <div className="flex items-center justify-between text-[10px] text-slate-500">
                      <div>
                        <span>Ordered:</span>
                        <span className="ml-1 font-semibold text-slate-800">{row.orderedQty}</span>
                      </div>
                      {isCancelled ? (
                        <div>
                          <span>Cancelled:</span>
                          <span className="ml-1 font-bold text-red-600">{row.dispatchQty}</span>
                        </div>
                      ) : (
                        <div>
                          <span>Dispatched:</span>
                          <span className="ml-1 font-bold text-emerald-700">{row.dispatchQty}</span>
                        </div>
                      )}
                      <div>
                        <span>Converted:</span>
                        <span className="ml-1 font-medium text-slate-700">{row.convertedQty}</span>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="border-t border-slate-100 px-3.5 py-2 flex items-center justify-end gap-2 bg-slate-50/70">
                  <Button
                    size="sm"
                    variant="outline"
                    type="button"
                    onClick={() => openHistorySlips([row])}
                    className="h-7 gap-1 px-2 text-xs text-slate-700 hover:text-primary hover:bg-primary/5"
                    title="Print Mini Dispatch Slip"
                  >
                    <Printer size={13} />
                    <span>Slip</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    type="button"
                    onClick={() => handleRowEditHistory(row)}
                    className="h-7 gap-1 px-2.5 text-xs text-slate-700 hover:text-primary hover:bg-primary/5"
                    title="Edit dispatch plan"
                  >
                    <Edit2 size={13} />
                    <span>Edit</span>
                  </Button>
                  {canDelete && (
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      onClick={() => handleRowDeleteHistory(row)}
                      className="h-7 gap-1 px-2 text-xs text-red-600 hover:bg-red-50 hover:border-red-200 border-slate-200"
                      title="Delete dispatch plan"
                    >
                      <Trash2 size={13} />
                      <span>Delete</span>
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-3 flex-1 min-h-0 overflow-hidden">
      {/* ── Pending/History toggle, search, and (pending view only) filter controls — all in one row ── */}
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <div className="flex items-center gap-1 shrink-0">
          {[
            { id: 'pending', label: 'Pending' },
            { id: 'history', label: 'History' },
          ].map(f => (
            <button key={f.id} type="button" onClick={() => onFilterChange?.(f.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-all ${
                dispatchFilter === f.id
                  ? 'bg-primary/10 text-primary'
                  : 'text-slate-500 hover:bg-slate-50 hover:text-slate-700'
              }`}>
              {f.label}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-52 min-w-[170px] shrink-0">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 z-10" size={16} />
          <Input type="text" placeholder="Search items..." className="pl-9 h-9 text-xs w-full bg-white shadow-sm border-slate-200"
            value={searchTerm} onChange={(e) => onSearchChange?.(e.target.value)} />
        </div>

        {isPendingView && (
          <>
            <Dropdown
              value={productFilter}
              onValueChange={setProductFilter}
              options={[{ value: '', label: 'All Products' }, ...productOptions.map(([id, name]) => ({ value: String(id), label: name }))]}
              placeholder="All Products"
              searchPlaceholder="Search products..."
              className="h-9 min-w-[130px] max-w-[160px] text-xs shrink-0"
            />

            <Dropdown
              value={pendingCustomerFilter}
              onValueChange={setPendingCustomerFilter}
              options={[{ value: '', label: 'All Customers' }, ...pendingCustomerOptions.map(name => ({ value: name, label: name }))]}
              placeholder="All Customers"
              searchPlaceholder="Search customers..."
              className="h-9 min-w-[130px] max-w-[160px] text-xs shrink-0"
            />

            <Dropdown
              value={stockStatusFilter}
              onValueChange={setStockStatusFilter}
              options={[
                { value: '', label: 'All Stock Status' },
                { value: 'ready', label: 'Ready to Dispatch' },
                { value: 'partial', label: 'Partial Stock' },
                { value: 'waiting', label: 'Stock Shortage' }
              ]}
              placeholder="All Stock Status"
              searchPlaceholder="Search status..."
              className="h-9 min-w-[130px] max-w-[160px] text-xs shrink-0"
            />
          </>
        )}

        {!isPendingView && (
          <>
            <Dropdown
              value={historyOrderFilter}
              onValueChange={setHistoryOrderFilter}
              options={[{ value: '', label: 'All Orders' }, ...historyFilterOptions.orders.map(o => ({ value: o, label: o }))]}
              placeholder="All Orders"
              searchPlaceholder="Search orders..."
              className="h-9 min-w-[120px] max-w-[150px] text-xs shrink-0"
            />

            <Dropdown
              value={historyGodownFilter}
              onValueChange={setHistoryGodownFilter}
              options={[{ value: '', label: 'All Godowns' }, ...historyFilterOptions.godowns.map(g => ({ value: g, label: g }))]}
              placeholder="All Godowns"
              searchPlaceholder="Search godowns..."
              className="h-9 min-w-[120px] max-w-[150px] text-xs shrink-0"
            />
            
            <Dropdown
              value={historyCustomerFilter}
              onValueChange={setHistoryCustomerFilter}
              options={[{ value: '', label: 'All Customers' }, ...historyFilterOptions.customers.map(c => ({ value: c, label: c }))]}
              placeholder="All Customers"
              searchPlaceholder="Search customers..."
              className="h-9 min-w-[130px] max-w-[160px] text-xs shrink-0"
            />

            <Dropdown
              value={historyProductFilter}
              onValueChange={setHistoryProductFilter}
              options={[{ value: '', label: 'All Products' }, ...historyFilterOptions.products.map(p => ({ value: p, label: p }))]}
              placeholder="All Products"
              searchPlaceholder="Search products..."
              className="h-9 min-w-[130px] max-w-[160px] text-xs shrink-0"
            />
          </>
        )}

        {((isPendingView ? (productFilter || pendingCustomerFilter || stockStatusFilter) : (historyOrderFilter || historyGodownFilter || historyCustomerFilter || historyProductFilter)) || searchTerm) && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (isPendingView) {
                setProductFilter('');
                setPendingCustomerFilter('');
                setStockStatusFilter('');
              } else {
                setHistoryOrderFilter('');
                setHistoryGodownFilter('');
                setHistoryCustomerFilter('');
                setHistoryProductFilter('');
              }
              onSearchChange?.('');
            }}
            className="h-9 px-2.5 text-xs border-slate-200 hover:bg-slate-50 text-slate-600 shadow-sm shrink-0 gap-1"
            title="Clear all filters"
          >
            <X size={13} />
            Clear
          </Button>
        )}

        <Button size="sm" onClick={() => setDirectModalOpen(true)} className="gap-1.5 text-xs h-9 w-full sm:w-auto shrink-0">
          <Zap size={14} /> Direct
        </Button>

        {isPendingView && (
          <>
            <Button size="sm" onClick={handleBulkDispatch} disabled={dispatchingAll || selectedCount === 0} className="gap-1.5 text-xs h-9 w-full sm:w-auto shrink-0">
              {dispatchingAll ? (
                <div className="animate-spin rounded-full h-3.5 w-3.5 border-t-2 border-b-2 border-white" />
              ) : (
                <Truck size={14} />
              )}
              Dispatch
            </Button>

            <Button size="sm" variant="outline" onClick={handleCancelOrder} disabled={cancellingAll || selectedCount === 0}
              className="gap-1.5 text-xs h-9 w-full sm:w-auto shrink-0 border-red-200 text-red-600 hover:bg-red-50 hover:text-red-700">
              {cancellingAll ? (
                <div className="animate-spin rounded-full h-3.5 w-3.5 border-t-2 border-b-2 border-current" />
              ) : (
                <Ban size={14} />
              )}
              Cancel
            </Button>

            {canDelete && (
              <Button size="sm" variant="destructive" onClick={handleDeleteSelected} disabled={deletingSelected || selectedCount === 0} className="gap-1.5 text-xs h-9 w-full sm:w-auto shrink-0">
                {deletingSelected ? (
                  <div className="animate-spin rounded-full h-3.5 w-3.5 border-t-2 border-b-2 border-current" />
                ) : (
                  <Trash2 size={14} />
                )}
                Delete
              </Button>
            )}
          </>
        )}

        <Button
          size="sm"
          variant="outline"
          type="button"
          onClick={() => openHistorySlips()}
          className="gap-1.5 text-xs h-9 w-full sm:w-auto shrink-0 border-slate-300 text-slate-700 hover:bg-slate-50 cursor-pointer shadow-xs"
          title="Generate and print mini dispatch slips party-wise"
        >
          <Printer size={14} />
          <span>Print Slips</span>
        </Button>
      </div>

      {loading ? (
        <div className="bg-white rounded-xl border border-slate-200 p-12 text-center">
          <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-primary mx-auto mb-3" />
          <p className="text-sm text-slate-400">Loading dispatch items...</p>
        </div>
      ) : (
      <div className="bg-white rounded-xl border border-slate-200 flex flex-col flex-1 min-h-0 overflow-hidden shadow-sm">

        {/* ── legend (shown for both Pending and History) ── */}
        <div className="flex items-center gap-4 px-4 py-2.5 bg-slate-50 border-b border-slate-100 text-[11px] text-slate-400 flex-wrap shrink-0">
          <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-blue-200 inline-block" />Ordered</span>
          <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-emerald-300 inline-block" />Planned</span>
          <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-violet-300 inline-block" />Dispatched</span>
          <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-amber-300 inline-block" />Remaining/Pending</span>
          <span className="text-slate-200">|</span>
          <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-emerald-500 inline-block" />Stock available</span>
          <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-amber-500 inline-block" />Partial stock</span>
          <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-red-500 inline-block" />Stock shortage</span>

          <div className="ml-auto flex items-center gap-3">
            {isPendingView && (
              <label className="flex items-center gap-1.5 text-xs font-medium text-slate-600 cursor-pointer select-none">
                <input type="checkbox"
                  checked={currentItems.length > 0 && currentItems.every(i => selectedForDispatch.has(i.item_id))}
                  onChange={toggleSelectAllPending}
                  className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer" />
                Select All
              </label>
            )}

            {!isPendingView && (
              <span className="font-medium text-slate-500">
                {currentDataset.length} item{currentDataset.length !== 1 ? 's' : ''}
              </span>
            )}

            <div className="flex items-center gap-1 bg-slate-100 p-0.5 rounded-lg border border-slate-200">
              <button
                type="button"
                onClick={() => handleViewModeChange('card')}
                className={`p-1 rounded-md transition-colors ${
                  viewMode === 'card'
                    ? 'bg-white text-primary shadow-xs'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
                title="Card View"
              >
                <LayoutGrid size={15} />
              </button>
              <button
                type="button"
                onClick={() => handleViewModeChange('table')}
                className={`p-1 rounded-md transition-colors ${
                  viewMode === 'table'
                    ? 'bg-white text-primary shadow-xs'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
                title="Table View"
              >
                <LayoutList size={15} />
              </button>
            </div>
          </div>
        </div>

        {/* ══════════════════════ PENDING VIEW ══════════════════════ */}
        {isPendingView && viewMode === 'card' && renderPendingCards()}

        {isPendingView && viewMode === 'table' && (
          <DataTable
            emptyState={
              <div className="p-12 text-center w-full">
                <div className="w-16 h-16 rounded-2xl bg-slate-50 flex items-center justify-center mx-auto mb-4 border border-slate-100">
                  <ClipboardList size={32} className="text-slate-300" />
                </div>
                <h3 className="text-base font-semibold text-slate-600 mb-1">No Dispatch Items</h3>
                <p className="text-sm text-slate-400">
                  {searchTerm
                    ? 'No items match your search.'
                    : 'All orders are fully planned.'}
                </p>
              </div>
            }
            minWidth="2050px"
            viewMode="table"
            headers={[
              {
                label: (
                  <input type="checkbox"
                    checked={currentItems.length > 0 && currentItems.every(i => selectedForDispatch.has(i.item_id))}
                    onChange={toggleSelectAllPending}
                    className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer" />
                ), className: 'w-10 !py-3 !px-4',
              },
              { label: 'Actions', className: '!text-xs !font-semibold !text-slate-500 !py-3 !px-4 text-center w-24' },
              { label: 'Date', className: '!text-xs !font-semibold !text-slate-500 !py-3 !px-4' },
              { label: 'Order No', className: '!text-xs !font-semibold !text-slate-500 !py-3 !px-4' },
              { label: 'Customer Name', className: '!text-xs !font-semibold !text-slate-500 !py-3 !px-4' },
              { label: 'Product Name', className: 'min-w-[160px] !text-xs !font-semibold !text-slate-500 !py-3 !px-4' },
              { label: 'IMS', className: '!text-xs !font-semibold !text-slate-500 !py-3 !px-4' },
              { label: 'Current Stock', className: 'min-w-[110px] !text-xs !font-semibold !text-slate-500 !py-3 !px-4' },
              { label: 'Total Qty', className: '!text-xs !font-semibold !text-slate-500 !py-3 !px-4' },
              { label: <span className="text-amber-600">Pending Qty</span>, className: '!text-xs !font-semibold !py-3 !px-4' },
              { label: <span className="text-primary">Unit</span>, className: 'min-w-[110px] !text-xs !font-semibold !py-3 !px-4' },
              { label: <span className="text-primary">Qty</span>, className: 'min-w-[110px] !text-xs !font-semibold !py-3 !px-4' },
              { label: 'Dispatch Qty', className: 'min-w-[100px] !text-xs !font-semibold !text-slate-500 !py-3 !px-4' },
              { label: <span className="text-primary">Dispatch Date <span className="text-red-500">*</span></span>, className: 'min-w-[150px] !text-xs !font-semibold !py-3 !px-4' },
              { label: 'Unit Price', className: '!text-xs !font-semibold !text-slate-500 !py-3 !px-4' },
              { label: 'Total Amount', className: '!text-xs !font-semibold !text-slate-500 !py-3 !px-4' },
              { label: 'Order Type', className: '!text-xs !font-semibold !text-slate-500 !py-3 !px-4' },
              { label: 'Product No', className: '!text-xs !font-semibold !text-slate-500 !py-3 !px-4' },
            ]}
            data={currentItems}
            currentPage={currentPage}
            totalPages={totalPages}
            itemsPerPage={pageSize}
            onPageChange={setCurrentPage}
            onItemsPerPageChange={setPageSize}
            totalResults={dashboardItems.length}
            itemsPerPageOptions={PAGE_SIZE_OPTIONS}
            renderRow={(item) => {
              const selected = selectedForDispatch.has(item.item_id);
              const converted = getConvertedQtyPreview(item);
              return (
                <tr key={item.item_id} className={`text-xs hover:bg-slate-50/80 transition-colors ${selected ? 'bg-primary/5' : ''}`}>
                  <td className="px-4 py-3 text-center">
                    <input type="checkbox" checked={selected} onChange={() => toggleDispatchSelect(item)}
                      className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer" />
                  </td>
                  <td className="px-4 py-3 text-center whitespace-nowrap w-24" onClick={e => e.stopPropagation()}>
                    <div className="flex items-center justify-center gap-1">
                      <Button
                        variant="ghost"
                        size="icon"
                        type="button"
                        onClick={() => handleRowEditPending(item)}
                        title="Plan / Edit this item"
                        className="p-1.5 text-slate-400 hover:text-primary hover:bg-primary/5 rounded transition-all"
                      >
                        <Edit2 size={15} />
                      </Button>
                      {canDelete && (
                        <Button
                          variant="ghost"
                          size="icon"
                          type="button"
                          onClick={() => handleRowDeletePending(item)}
                          title="Delete order item"
                          className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition-all"
                        >
                          <Trash2 size={15} />
                        </Button>
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-center text-slate-600 whitespace-nowrap">
                    {item.sales_orders?.order_date ? format(new Date(item.sales_orders.order_date), 'dd/MM/yyyy') : '—'}
                  </td>
                  <td className="px-4 py-3 text-center font-semibold text-primary whitespace-nowrap">{item.sales_orders?.order_number || '—'}</td>
                  <td className="px-4 py-3 text-center text-slate-600 whitespace-nowrap">{item.sales_orders?.customers?.name || '—'}</td>
                  <td className="px-4 py-3 text-center">
                    <span className="font-semibold text-slate-800">{item.productName}</span>{' '}
                    <span className="text-[10px] text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded uppercase font-medium">{item.products?.unit || '—'}</span>
                  </td>
                  <td className="px-4 py-3 text-center">
                    <button type="button" onClick={(e) => { e.stopPropagation(); setImsProduct({ productId: item.product_id, productName: item.productName }); }}
                            title="View Ultimate IMS details" className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-primary/30 bg-primary/5 text-primary text-xs font-semibold hover:bg-primary/10 transition-colors">
                            <Boxes size={13} /> IMS
                          </button>
                  </td>
                  {(() => {
                    // Total stock across all godowns (hover for each godown).
                    const stock = item.productStock;
                    const color = stock <= 0 ? 'text-red-500' : stock < item.remaining ? 'text-amber-600' : 'text-emerald-600';
                    const breakdown = item.godownStocks.length
                      ? item.godownStocks.map(gs => `${gs.name}: ${gs.qty}`).join('\n')
                      : 'No stock in any godown';
                    return (
                      <td className={`px-4 py-3 text-center font-semibold tabular-nums whitespace-nowrap ${color}`} title={breakdown}>
                        {`${Number(stock).toLocaleString('en-IN', { maximumFractionDigits: 2 })} ${unitLabel(item.products?.unit)}`}
                      </td>
                    );
                  })()}
                  <td className="px-4 py-3 text-center font-semibold text-slate-900 tabular-nums whitespace-nowrap">{item.effectiveQty}</td>
                  <td className="px-4 py-3 text-center whitespace-nowrap">
                    <span className="inline-flex items-center gap-1 font-semibold text-amber-600 tabular-nums">
                      <StockDot status={item.stockStatus} />
                      {item.remaining}
                    </span>
                  </td>
                  <td className="px-4 py-3 min-w-[110px]">
                    <Dropdown value={getDraft(item, 'unit')}
                      onValueChange={v => setUnitForItem(item, v)}
                      options={UNIT_OPTIONS} placeholder="Unit..."
                      align="start" disabled={!selected}
                      className="h-8 text-xs text-center" />
                  </td>
                  <td className="px-4 py-3">
                    <div className="w-20 mx-auto">
                      <Input type="text" inputMode="decimal" placeholder="Qty"
                        disabled={!selected}
                        value={getDraft(item, 'quantity')}
                        onChange={e => setDraftValue(item.item_id, 'quantity', sanitizeQtyInput(e.target.value))}
                        className="h-8 text-xs text-center" />
                    </div>
                  </td>
                  <td className="px-4 py-3 text-center text-slate-600 tabular-nums whitespace-nowrap">
                    {converted ? `${converted.value} ${unitLabel(converted.unit)}` : '—'}
                  </td>
                  <td className="px-4 py-3 min-w-[150px]">
                    <DatePicker
                      value={getDraft(item, 'dispatch_date')}
                      disabled={!selected}
                      onChange={e => setDispatchDateForSelected(item, e.target.value)}
                      placeholder="Select date..."
                      className="h-8 text-xs text-center" />
                  </td>
                  <td className="px-4 py-3 text-center text-slate-600 tabular-nums whitespace-nowrap">
                    {item.unit_price ? `₹${Number(item.unit_price).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '—'}
                  </td>
                  <td className="px-4 py-3 text-center font-semibold text-slate-800 tabular-nums whitespace-nowrap">
                    {item.unit_price ? `₹${calcKgLineAmount(item.unit_price, item.effectiveQty, item.products, Number(item.cancelled_quantity || 0) === 0 ? item.Selected_Unit : null, item.sales_qty).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '—'}
                  </td>
                  <td className="px-4 py-3 text-center whitespace-nowrap"><OrderTypeBadge processType={item.sales_orders?.process_type} /></td>
                  <td className="px-4 py-3 text-center text-slate-500 whitespace-nowrap">{item.productNo}</td>
                </tr>
              );
            }}
            renderCard={() => null}
          />
        )}

        {/* ══════════════════════ HISTORY VIEW ══════════════════════ */}
        {!isPendingView && viewMode === 'card' && renderHistoryCards()}

        {!isPendingView && viewMode === 'table' && (
          <DataTable
            viewMode="table"
            emptyState={
              <div className="p-12 text-center w-full">
                <div className="w-16 h-16 rounded-2xl bg-slate-50 flex items-center justify-center mx-auto mb-4 border border-slate-100">
                  <ClipboardList size={32} className="text-slate-300" />
                </div>
                <h3 className="text-base font-semibold text-slate-600 mb-1">No Dispatch Items</h3>
                <p className="text-sm text-slate-400">
                  {searchTerm ? 'No items match your search.' : 'No planned dispatches yet.'}
                </p>
              </div>
            }
            minWidth="2050px"
            headers={[
              { label: 'Dispatch No' },
              { label: 'Actions', className: '!text-xs !font-semibold !text-slate-500 !py-3 !px-4 text-center w-24' },
              { label: 'Order Date' }, { label: 'Order No' }, 
              { label: 'Ordered Qty' }, { label: 'Unit' }, { label: 'Dispatch Qty' }, 
              { label: 'Cancel Qty' }, { label: 'Converted Qty' }, { label: 'Dispatch Date' }, 
              { label: 'Dispatch Godown' }, { label: 'Customer Name' }, { label: 'Order Type' }, 
              { label: 'Product No' }, { label: 'Product Name' }, { label: 'Godown Name' }, 
              { label: 'Unit Price' }, { label: 'Total Amount' }, { label: 'Status' }
            ]}
            data={currentHistoryRows}
            currentPage={currentPage}
            totalPages={totalPages}
            itemsPerPage={historyPageSize}
            onPageChange={setCurrentPage}
            onItemsPerPageChange={setHistoryPageSize}
            totalResults={currentDataset.length}
            itemsPerPageOptions={HISTORY_PAGE_SIZE_OPTIONS}
            renderRow={(row) => (
              <tr key={row.key} className={`text-xs hover:bg-slate-50/80 transition-colors ${row.status === 'Dispatch Done' ? 'bg-emerald-50/30' : row.status === 'Cancelled' ? 'bg-red-50/30' : ''}`}>
                <td className="px-4 py-2 text-center font-semibold text-slate-700 whitespace-nowrap">{row.dispatchNo}</td>
                <td className="px-4 py-2 text-center whitespace-nowrap w-24" onClick={e => e.stopPropagation()}>
                  <div className="flex items-center justify-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      type="button"
                      onClick={() => openHistorySlips([row])}
                      title="Print Mini Dispatch Slip"
                      className="p-1.5 text-slate-400 hover:text-primary hover:bg-primary/5 rounded transition-all"
                    >
                      <Printer size={15} />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      type="button"
                      onClick={() => handleRowEditHistory(row)}
                      title="Edit dispatch plan"
                      className="p-1.5 text-slate-400 hover:text-primary hover:bg-primary/5 rounded transition-all"
                    >
                      <Edit2 size={15} />
                    </Button>
                    {canDelete && (
                      <Button
                        variant="ghost"
                        size="icon"
                        type="button"
                        onClick={() => handleRowDeleteHistory(row)}
                        title="Delete dispatch plan"
                        className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition-all"
                      >
                        <Trash2 size={15} />
                      </Button>
                    )}
                  </div>
                </td>
                <td className="px-4 py-2 text-center text-slate-600 whitespace-nowrap">{row.orderDate ? format(new Date(row.orderDate), 'dd/MM/yyyy') : '—'}</td>
                <td className="px-4 py-2 text-center font-semibold text-primary whitespace-nowrap">{row.orderNumber}</td>
                <td className="px-4 py-2 text-center font-semibold text-slate-900 tabular-nums whitespace-nowrap">{row.orderedQty}</td>
                <td className="px-4 py-2 text-center whitespace-nowrap">
                  <span className="text-[10px] text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded uppercase font-medium">{row.unit}</span>
                </td>
                <td className="px-4 py-2 text-center font-semibold text-violet-600 tabular-nums whitespace-nowrap">{row.status === 'Cancelled' ? '—' : row.dispatchQty}</td>
                <td className="px-4 py-2 text-center font-semibold text-red-600 tabular-nums whitespace-nowrap">{row.status === 'Cancelled' ? row.dispatchQty : '—'}</td>
                <td className="px-4 py-2 text-center text-slate-600 tabular-nums whitespace-nowrap">{row.convertedQty} {unitLabel(row.unit)}</td>
                <td className="px-4 py-2 text-center text-slate-600 whitespace-nowrap">{row.dispatchDate ? format(new Date(row.dispatchDate), 'dd/MM/yyyy') : '—'}</td>
                <td className="px-4 py-2 text-center text-slate-600 whitespace-nowrap">{row.dispatchGodownName}</td>
                <td className="px-4 py-2 text-center text-slate-600 whitespace-nowrap">{row.customerName}</td>
                <td className="px-4 py-2 text-center whitespace-nowrap"><OrderTypeBadge processType={row.processType} /></td>
                <td className="px-4 py-2 text-center text-slate-500 whitespace-nowrap">{row.productNo}</td>
                <td className="px-4 py-2 text-center">
                  <span className="font-semibold text-slate-800">{row.productName}</span>
                </td>
                <td className="px-4 py-2 text-center text-slate-600 whitespace-nowrap">{row.godownName}</td>
                <td className="px-4 py-2 text-center text-slate-600 tabular-nums whitespace-nowrap">
                  {row.unitPrice ? `₹${row.unitPrice.toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '—'}
                </td>
                <td className="px-4 py-2 text-center font-semibold text-slate-800 tabular-nums whitespace-nowrap">
                  {row.totalAmount ? `₹${row.totalAmount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '—'}
                </td>
                <td className="px-4 py-2 text-center whitespace-nowrap">
                  {row.status === 'Cancelled' ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] uppercase font-medium bg-red-50 text-red-600 border border-red-100">Cancelled</span>
                  ) : row.status === 'Dispatch Done' ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] uppercase font-medium bg-emerald-50 text-emerald-700 border border-emerald-100">Dispatch Done</span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] uppercase font-medium bg-slate-100 text-slate-500 border border-slate-200">{row.status || 'Pending'}</span>
                  )}
                </td>
              </tr>
            )}
            renderCard={() => null}
          />
        )}

        {/* Card View Pagination Footer */}
        {viewMode === 'card' && (
          <div className="shrink-0 px-4 py-2.5 border-t border-royal-600/25 bg-blue-50 flex flex-col sm:flex-row items-center justify-between gap-4 rounded-b-xl">
            <div className="flex items-center gap-2">
              <select
                value={activePageSize}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  if (isPendingView) {
                    setPageSize(val);
                  } else {
                    setHistoryPageSize(val);
                  }
                  setCurrentPage(1);
                }}
                className="ring-1 ring-royal-600/25 rounded-xl px-2 py-1 focus:outline-none focus:ring-2 focus:ring-royal-500/30 bg-white font-medium text-xs md:text-sm"
              >
                {activePageSizeOptions.map((val) => (
                  <option key={val} value={val}>{val}</option>
                ))}
              </select>
              <span className="text-[10px] md:text-sm text-slate-600 whitespace-nowrap font-medium hidden sm:inline">
                {currentDataset.length > 0
                  ? ((currentPage - 1) * activePageSize) + 1
                  : 0}
                -
                {Math.min(
                  currentPage * activePageSize,
                  currentDataset.length
                )}{' '}
                of {currentDataset.length}
              </span>
            </div>

            <div className="flex items-center gap-2 md:gap-4 text-slate-700">
              <button
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                disabled={currentPage === 1}
                className="p-1.5 md:px-2 md:py-1 ring-1 ring-royal-600/25 rounded-xl bg-white disabled:opacity-50 disabled:cursor-not-allowed hover:bg-royal-50 transition flex items-center justify-center text-royal-600"
              >
                <ChevronLeft size={16} strokeWidth={2.5} />
              </button>
              <div className="flex items-center text-xs md:text-sm font-semibold text-slate-600">
                {currentPage} / {totalPages || 1}
              </div>
              <button
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                disabled={currentPage === Math.max(1, totalPages)}
                className="p-1.5 md:px-2 md:py-1 ring-1 ring-royal-600/25 rounded-xl bg-white disabled:opacity-50 disabled:cursor-not-allowed hover:bg-royal-50 transition flex items-center justify-center text-royal-600"
              >
                <ChevronRight size={16} strokeWidth={2.5} />
              </button>
            </div>
          </div>
        )}
      </div>
      )}

      <DirectOrderModal
        isOpen={directModalOpen}
        onClose={() => setDirectModalOpen(false)}
        user={user}
        products={products || []}
        godowns={godowns || []}
        customers={customers || []}
        ranks={ranks || []}
        productGroups={productGroups || []}
        onImportProducts={onImportProducts}
        onImportCustomers={onImportCustomers}
        onSuccess={async () => { await loadItems(); onSave?.(); }}
      />
      <ProductImsModal product={imsProduct} onClose={() => setImsProduct(null)} />

      {editingOrderItem && (
        <EditOrderItemModal
          isOpen={!!editingOrderItem}
          onClose={() => setEditingOrderItem(null)}
          item={editingOrderItem}
          products={products}
          customers={customers}
          godowns={godowns}
          user={user}
          onSuccess={async () => {
            await loadItems();
            onSave?.();
          }}
        />
      )}

      {editingHistoryPlan && (
        <EditDispatchPlanModal
          isOpen={!!editingHistoryPlan}
          onClose={() => setEditingHistoryPlan(null)}
          plan={editingHistoryPlan}
          godowns={godowns}
          user={user}
          onSuccess={async () => {
            await loadItems();
            onSave?.();
          }}
          isCompleted={editingHistoryPlan.dispatch_status === 'Dispatch Done'}
        />
      )}

      <DispatchSlipModal
        isOpen={slipModalOpen}
        onClose={() => setSlipModalOpen(false)}
        slips={selectedSlips}
      />
    </div>
  );
};

export default DispatchPlanningTable;
