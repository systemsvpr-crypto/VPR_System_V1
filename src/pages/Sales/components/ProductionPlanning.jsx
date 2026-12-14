import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Factory, Warehouse, Package, Boxes, Users, ClipboardList, Search, Download,
  RefreshCw, RotateCcw, ChevronDown, ChevronRight, Printer, Layers, CheckCircle2,
  AlertTriangle, PackagePlus, Truck, Calendar, Clock, PencilLine, Scale, IndianRupee,
} from 'lucide-react';
import { format, differenceInCalendarDays } from 'date-fns';
import toast from 'react-hot-toast';
import { getAllOrderItemsForDispatch, calcKgLineAmount } from '../../../services/salesService';
import { getAllProductStock, getAllProducts, getAllGodownProductLinks, isMultiProductGodown } from '../../../services/masterService';
import { getGroupProductionFactories } from '../../../services/productGroupingService';
import { isProductionFactory } from '@/lib/productionFactory';
import { getReorderStatusItems, getPackagingSize } from '../../../services/purchaseService';
import { isReceivedStatus, isAtTransporterGodown } from '@/lib/imsData';
import { getProductGrouping } from '@/lib/productGrouping';
import { sanitizeQtyInput, roundQty, formatQty } from '@/lib/qty';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/hooks/useConfirm';
import ProductImsModal, { ImsButton } from '@/components/ProductImsModal';
import ProductionPrintModal from './ProductionPrintModal';
import RecordProductionModal from './RecordProductionModal';
import FormatMenu from '@/components/FormatMenu';
import { downloadTable } from '@/lib/spreadsheetIO';

const ALL_LOCATIONS = 'ALL';
const UNASSIGNED_LOCATION = 'UNASSIGNED';
const PLAN_OVERRIDES_KEY = 'sales_production_plan_qty';

const readStore = (key) => {
  try { return JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch { return {}; }
};
const writeStore = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
};

const fmtDate = (d) => (d ? format(new Date(d), 'dd MMM yy') : '—');
const fmtCurrency = (v) =>
  `₹${(Number(v) || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;

const STATUS_META = {
  critical:   { label: 'No Stock — Produce Full', pill: 'bg-rose-50 text-rose-700 border-rose-200' },
  partial:    { label: 'Partial Shortage',        pill: 'bg-amber-50 text-amber-700 border-amber-200' },
  sufficient: { label: 'Sufficient Stock',        pill: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
};

const LINE_STATUS_META = {
  covered: { label: 'Covered by Stock', pill: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  partial: { label: 'Partial Shortage', pill: 'bg-amber-50 text-amber-700 border-amber-200' },
  short:   { label: 'Needs Production', pill: 'bg-rose-50 text-rose-700 border-rose-200' },
};

const StatusPill = ({ status, metaMap = STATUS_META }) => {
  const meta = metaMap[status] || metaMap.sufficient || STATUS_META.sufficient;
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border whitespace-nowrap ${meta.pill}`}>
      {meta.label}
    </span>
  );
};

const StatCard = ({ icon: Icon, label, value, sub, tone = 'blue', highlight = false }) => {
  const tones = {
    blue:    'bg-blue-50 text-blue-600',
    emerald: 'bg-emerald-50 text-emerald-600',
    indigo:  'bg-indigo-50 text-indigo-600',
    amber:   'bg-amber-50 text-amber-600',
    rose:    'bg-rose-50 text-rose-600',
  };
  return (
    <div className={`flex items-center gap-3 rounded-xl border p-3 sm:p-4 bg-white ${highlight ? 'border-rose-200 ring-1 ring-rose-100' : 'border-slate-200'}`}>
      <div className={`w-9 h-9 sm:w-10 sm:h-10 rounded-lg flex items-center justify-center shrink-0 ${tones[tone]}`}>
        <Icon size={18} />
      </div>
      <div className="min-w-0">
        <div className="text-[11px] text-slate-500 leading-tight">{label}</div>
        <div className={`text-lg sm:text-xl font-bold tabular-nums leading-tight ${highlight ? 'text-rose-700' : 'text-slate-800'}`}>{value}</div>
        {sub && <div className="text-[10px] text-slate-400 leading-tight mt-0.5 truncate" title={sub}>{sub}</div>}
      </div>
    </div>
  );
};

const Metric = ({ label, value, sub, className = 'text-slate-700' }) => (
  <div className="min-w-0 md:text-right">
    <div className="text-[10px] text-slate-400 uppercase tracking-wide md:hidden">{label}</div>
    <div className={`text-sm font-semibold tabular-nums ${className}`}>{value}</div>
    {sub && <div className="text-[10px] text-slate-400 tabular-nums leading-tight">{sub}</div>}
  </div>
);

const compareLinesByPriority = (priority) => (a, b) => {
  if (priority === 'smallest') {
    const diff = a.openDemand - b.openDemand;
    if (diff !== 0) return diff;
    return new Date(a.orderDate || 0) - new Date(b.orderDate || 0);
  }
  if (priority === 'largest') {
    const diff = b.openDemand - a.openDemand;
    if (diff !== 0) return diff;
    return new Date(a.orderDate || 0) - new Date(b.orderDate || 0);
  }
  // Default: 'oldest' — oldest order first, then smaller demand first
  const dateDiff = new Date(a.orderDate || 0) - new Date(b.orderDate || 0);
  if (dateDiff !== 0) return dateDiff;
  return a.openDemand - b.openDemand;
};

const isPPFactoryName = (name) => (name || '').trim().toLowerCase() === 'pp factory';

const isPPGodownName = (name) => (name || '').trim().toLowerCase() === 'pp godown';

const getLineTargetGodowns = (line, productGodownMap, ppFactoryIds = [], ppGodownIds = [], productFactoryMap = null) => {
  // Production factory (set on the product group) decides where a product is
  // planned: only that factory's tab. No factory => Unassigned (purchase).
  // Falls back to the legacy godown-link logic until any factory is configured.
  if (productFactoryMap && productFactoryMap.size > 0) {
    const f = productFactoryMap.get(line.productId);
    return f ? [f] : null;
  }
  let base = null;
  if (line.godownId) base = [line.godownId];
  else if (line.planGodownIds?.length > 0 && line.unplannedQty <= 0) base = line.planGodownIds;
  else {
    const assignedIds = productGodownMap?.get(line.productId);
    if (assignedIds?.length > 0) base = assignedIds;
    else if (line.planGodownIds?.length > 0) base = line.planGodownIds;
  }
  // Every product linked to PP FACTORY always belongs to its production planning,
  // regardless of the order/plan godown (e.g. PP Godown) or stock there.
  // PP Godown demand is also planned at PP FACTORY (production happens only there).
  const linked = productGodownMap?.get(line.productId) || [];
  const isPPProduct = linked.some(id => ppFactoryIds.includes(id) || ppGodownIds.includes(id))
    || (base || []).some(id => ppGodownIds.includes(id));
  if (!isPPProduct || ppFactoryIds.length === 0) return base;
  return [...new Set([...(base || []).filter(id => !ppGodownIds.includes(id)), ...ppFactoryIds])];
};

/* ──────────────────────────────────────────────────────────
   Pure Production Plan Calculation Engine
────────────────────────────────────────────────────────── */
const computeProductionPlan = ({
  orderLines,
  productMap,
  productGodownMap,
  productFactoryMap,
  locations,
  godownNameMap,
  stockMap,
  pipelineMap,
  activeLocation,
  demandScope,
  includeInTransit,
  sortPriority,
  customPlanQty,
}) => {
  const isAll = activeLocation === ALL_LOCATIONS;
  const isUnassigned = activeLocation === UNASSIGNED_LOCATION;
  const ppFactoryIds = [...godownNameMap.entries()].filter(([, n]) => isPPFactoryName(n)).map(([id]) => id);
  const ppGodownIds = [...godownNameMap.entries()].filter(([, n]) => isPPGodownName(n)).map(([id]) => id);
  const isPPFactoryView = ppFactoryIds.includes(activeLocation);

  // Filter order lines by location (using order godown -> plan godown ->
  // assigned godown(s) from godown_products/products) & demand scope.
  const relevantLines = [];
  orderLines.forEach(line => {
    const targets = getLineTargetGodowns(line, productGodownMap, ppFactoryIds, ppGodownIds, productFactoryMap);
    if (isUnassigned) {
      if (targets !== null) return;
    } else if (!isAll) {
      if (!targets || !targets.includes(activeLocation)) return;
    }
    const openDemand = demandScope === 'unplanned_only' ? line.unplannedQty : line.allOpenQty;
    if (openDemand <= 0) return;
    relevantLines.push({ ...line, openDemand });
  });

  // Group lines by product
  const byProduct = new Map();
  relevantLines.forEach(l => {
    if (!byProduct.has(l.productId)) byProduct.set(l.productId, []);
    byProduct.get(l.productId).push(l);
  });

  const items = [];
  const linePriorityCmp = compareLinesByPriority(sortPriority);

  byProduct.forEach((productLines, productId) => {
    const prod = productMap.get(productId) || productLines[0].productMeta || {};
    const productName = prod.name || productLines[0].productName || '—';
    const unit = (prod.unit || productLines[0].unit || '—').toUpperCase();
    const mux = prod.mux || '';
    const pkgSize = getPackagingSize(prod);
    const groupName = prod.product_groups?.group_name || getProductGrouping(prod) || '';
    const leadTime = prod.lead_time ?? null;
    const safetyFactor = prod.safety_factor ?? null;

    // Own godown stocks for this product
    const godownStocks = locations
      .map(loc => ({
        godownId: loc.godown_id,
        godownName: loc.name,
        available: roundQty(stockMap[productId]?.[loc.godown_id] ?? 0),
      }))
      .filter(g => g.available !== 0)
      .sort((a, b) => b.available - a.available || a.godownName.localeCompare(b.godownName));

    const positiveGodownStocks = godownStocks.filter(g => g.available > 0);

    // Target / requirement godowns: product's assigned godown(s) (Master > Godowns),
    // explicit order godown(s), and any pending dispatch plan godown(s).
    // PP products live only in PP FACTORY / PP Godown - no other godown applies.
    const isPPProduct = isPPFactoryView || ppFactoryIds.includes(productFactoryMap?.get(productId));
    const ppOnlyIds = [...ppFactoryIds, ...ppGodownIds];
    const assignedGodowns = (productGodownMap?.get(productId) || [])
      .filter(gid => godownNameMap.has(gid) && (!isPPProduct || ppOnlyIds.includes(gid)))
      .map(gid => ({ godownId: gid, godownName: godownNameMap.get(gid), demandQty: null }));
    const assignedGodown = assignedGodowns[0] || null;

    const orderGodownMap = new Map();
    productLines.forEach(l => {
      if (l.godownId) {
        const gName = l.godownName || godownNameMap.get(l.godownId);
        if (gName) {
          orderGodownMap.set(l.godownId, roundQty((orderGodownMap.get(l.godownId) || 0) + l.openDemand));
        }
      }
      (l.planGodownIds || []).forEach(gid => {
        const gName = godownNameMap.get(gid);
        if (gName && !orderGodownMap.has(gid)) {
          orderGodownMap.set(gid, 0);
        }
      });
    });
    const orderGodowns = [...orderGodownMap.entries()].map(([godownId, qty]) => ({
      godownId,
      godownName: godownNameMap.get(godownId) || 'Godown',
      demandQty: qty,
    }));

    const ppOrderGodowns = isPPProduct ? orderGodowns.filter(g => ppOnlyIds.includes(g.godownId)) : orderGodowns;
    const targetGodowns = ppOrderGodowns.length > 0 ? ppOrderGodowns : assignedGodowns;

    // Stock is counted across ALL own godowns for factory-mapped products and for
    // the Unassigned (purchase) view; the tab's factory is only where it's produced.
    const useTotalStock = isAll || isUnassigned || (productFactoryMap?.size > 0 && productFactoryMap.has(productId));
    // PP products: shortage is checked against PP FACTORY stock first, then PP Godown.
    // Stock in any other godown is ignored for PP planning.
    const ppSourceIds = isPPFactoryView ? [activeLocation, ...ppGodownIds] : [];
    const rawStock = isPPFactoryView
      ? roundQty(ppSourceIds.reduce((s, gid) => s + (stockMap[productId]?.[gid] ?? 0), 0))
      : useTotalStock
        ? roundQty(locations.reduce((s, loc) => s + (stockMap[productId]?.[loc.godown_id] ?? 0), 0))
        : roundQty(stockMap[productId]?.[activeLocation] ?? 0);
    const availableStock = roundQty(Math.max(0, rawStock));
    const otherGodowns = (isAll || isUnassigned)
      ? []
      : isPPProduct ? [] : positiveGodownStocks.filter(g => g.godownId !== activeLocation);

    // Purchase pipeline for this product (scoped by location if selected, or global)
    const pipe = (isAll
      ? pipelineMap.get(String(productId))
      : (pipelineMap.get(`${productId}_${activeLocation}`) || pipelineMap.get(String(productId)))) || {
      orderPendingQty: 0,
      pendingApprovalQty: 0,
      approvedQty: 0,
      inTransitQty: 0,
      atTptQty: 0,
      earliestIncomingDate: null,
      earliestApprovedDate: null,
    };

    const incomingQty = roundQty((pipe.inTransitQty || 0) + (pipe.atTptQty || 0));
    const totalDemand = roundQty(productLines.reduce((s, l) => s + l.openDemand, 0));
    const totalUnplanned = roundQty(productLines.reduce((s, l) => s + l.unplannedQty, 0));
    const totalPlannedPending = roundQty(productLines.reduce((s, l) => s + l.plannedPendingQty, 0));
    const totalOrderValue = roundQty(
      productLines.reduce((s, l) => s + calcKgLineAmount(l.unitPrice, l.openDemand, prod), 0)
    );

    // Core calculation: Demand - Stock = Min Production Needed
    const physicalShortage = roundQty(Math.max(0, totalDemand - availableStock));
    const netAfterIncoming = roundQty(Math.max(0, physicalShortage - incomingQty));
    const minProductionQty = includeInTransit ? netAfterIncoming : physicalShortage;
    const effectiveSupply = roundQty(availableStock + (includeInTransit ? incomingQty : 0));
    const surplusStock = roundQty(Math.max(0, effectiveSupply - totalDemand));
    const stockCoveredQty = roundQty(Math.min(totalDemand, effectiveSupply));

    const hasCustomPlan = customPlanQty[productId] !== undefined && customPlanQty[productId] !== '';
    const plannedProdQty = hasCustomPlan
      ? roundQty(Math.max(0, Number(customPlanQty[productId])))
      : minProductionQty;
    const postProdBalance = roundQty(effectiveSupply + plannedProdQty - totalDemand);

    // Packaging / Weight conversion (Bag <-> Kg via Master Mux)
    let minProdAltQty = null;
    let plannedProdAltQty = null;
    let demandAltQty = null;
    let altUnit = null;
    if (pkgSize > 0) {
      if (unit === 'BAG') {
        altUnit = 'KG';
        minProdAltQty = roundQty(minProductionQty * pkgSize);
        plannedProdAltQty = roundQty(plannedProdQty * pkgSize);
        demandAltQty = roundQty(totalDemand * pkgSize);
      } else if (unit === 'KG') {
        altUnit = 'BAG';
        minProdAltQty = roundQty(minProductionQty / pkgSize);
        plannedProdAltQty = roundQty(plannedProdQty / pkgSize);
        demandAltQty = roundQty(totalDemand / pkgSize);
      }
    }

    // Order-by-order stock coverage & shortage simulation
    const sortedLines = [...productLines].sort(linePriorityCmp);
    let left = effectiveSupply;
    const allocatedLines = sortedLines.map(l => {
      const coveredByStock = roundQty(Math.max(0, Math.min(left, l.openDemand)));
      left = roundQty(left - coveredByStock);
      const shortageQty = roundQty(l.openDemand - coveredByStock);
      const lineStatus = shortageQty <= 0 ? 'covered' : coveredByStock > 0 ? 'partial' : 'short';
      const lineValue = calcKgLineAmount(l.unitPrice, l.openDemand, prod);
      const shortageValue = l.openDemand > 0 ? roundQty((lineValue * shortageQty) / l.openDemand) : 0;

      return {
        ...l,
        productName,
        groupName,
        unit,
        coveredByStock,
        shortageQty,
        lineStatus,
        lineValue,
        shortageValue,
      };
    });

    const shortLines = allocatedLines.filter(l => l.shortageQty > 0);
    const coveredLines = allocatedLines.filter(l => l.shortageQty <= 0);
    const blockedValue = roundQty(shortLines.reduce((s, l) => s + l.shortageValue, 0));

    const status = minProductionQty <= 0
      ? 'sufficient'
      : availableStock > 0
      ? 'partial'
      : 'critical';

    const oldestOrderDate = allocatedLines.reduce(
      (min, l) => (!min || (l.orderDate && new Date(l.orderDate) < new Date(min)) ? l.orderDate : min),
      null
    );
    const maxDaysPending = allocatedLines.reduce((m, l) => Math.max(m, l.daysPending || 0), 0);

    items.push({
      productId,
      productName,
      unit,
      mux,
      pkgSize,
      brandName: prod.brand_name || '',
      category: prod.category || '',
      productType: prod.product_type || '',
      groupName,
      leadTime,
      safetyFactor,
      rawStock,
      availableStock,
      godownStocks,
      positiveGodownStocks,
      otherGodowns,
      assignedGodown,
      assignedGodowns,
      orderGodowns,
      targetGodowns,
      pipeline: pipe,
      incomingQty,
      netAfterIncoming,
      physicalShortage,
      totalDemand,
      totalUnplanned,
      totalPlannedPending,
      totalOrderValue,
      blockedValue,
      stockCoveredQty,
      minProductionQty,
      surplusStock,
      plannedProdQty,
      hasCustomPlan,
      postProdBalance,
      minProdAltQty,
      plannedProdAltQty,
      demandAltQty,
      altUnit,
      status,
      orderCount: new Set(allocatedLines.map(l => l.orderNumber)).size,
      shortOrdersCount: new Set(shortLines.map(l => l.orderNumber)).size,
      coveredOrdersCount: new Set(coveredLines.map(l => l.orderNumber)).size,
      parties: [...new Set(allocatedLines.map(l => l.partyName))],
      shortParties: [...new Set(shortLines.map(l => l.partyName))],
      oldestOrderDate,
      maxDaysPending,
      lines: allocatedLines,
    });
  });

  // Sort: shortage items first (highest minProductionQty first), then alphabetical
  items.sort((a, b) => {
    const aNeed = a.minProductionQty > 0 ? 0 : 1;
    const bNeed = b.minProductionQty > 0 ? 0 : 1;
    if (aNeed !== bNeed) return aNeed - bNeed;
    if (b.minProductionQty !== a.minProductionQty) return b.minProductionQty - a.minProductionQty;
    return a.productName.localeCompare(b.productName);
  });

  // Party-wise summary built from all allocated lines
  const partyMap = new Map();
  items.forEach(item => {
    item.lines.forEach(l => {
      if (!partyMap.has(l.partyName)) partyMap.set(l.partyName, []);
      partyMap.get(l.partyName).push(l);
    });
  });

  const parties = [...partyMap.entries()]
    .map(([partyName, lines]) => {
      const sorted = [...lines].sort(linePriorityCmp);
      const totalDemand = roundQty(sorted.reduce((s, l) => s + l.openDemand, 0));
      const stockCovered = roundQty(sorted.reduce((s, l) => s + l.coveredByStock, 0));
      const shortageQty = roundQty(sorted.reduce((s, l) => s + l.shortageQty, 0));
      const blockedValue = roundQty(sorted.reduce((s, l) => s + l.shortageValue, 0));
      const oldest = sorted.reduce(
        (min, l) => (!min || (l.orderDate && new Date(l.orderDate) < new Date(min)) ? l.orderDate : min),
        null
      );
      const status = shortageQty <= 0 ? 'covered' : stockCovered > 0 ? 'partial' : 'short';
      return {
        partyName,
        lines: sorted,
        itemCount: new Set(sorted.map(l => l.productId)).size,
        shortItemCount: new Set(sorted.filter(l => l.shortageQty > 0).map(l => l.productId)).size,
        orderCount: new Set(sorted.map(l => l.orderNumber)).size,
        totalDemand,
        stockCovered,
        shortageQty,
        blockedValue,
        oldestOrderDate: oldest,
        status,
      };
    })
    .sort((a, b) => {
      if ((b.shortageQty > 0) !== (a.shortageQty > 0)) return b.shortageQty > 0 ? 1 : -1;
      return b.shortageQty - a.shortageQty || a.partyName.localeCompare(b.partyName);
    });

  const shortageItems = items.filter(i => i.minProductionQty > 0);
  const sufficientItems = items.filter(i => i.minProductionQty <= 0);

  const orderStatusMap = new Map();
  items.forEach(item => {
    item.lines.forEach(l => {
      const prev = orderStatusMap.get(l.orderNumber);
      const isShort = l.shortageQty > 0;
      orderStatusMap.set(l.orderNumber, prev ? (prev || isShort) : isShort);
    });
  });
  const totalOrdersCount = orderStatusMap.size;
  const blockedOrdersCount = [...orderStatusMap.values()].filter(Boolean).length;

  const totalMinProdKg = roundQty(
    shortageItems.reduce((s, i) => {
      if (i.unit === 'KG') return s + i.minProductionQty;
      if (i.altUnit === 'KG' && i.minProdAltQty != null) return s + i.minProdAltQty;
      return s;
    }, 0)
  );
  const totalDemandKg = roundQty(
    items.reduce((s, i) => {
      if (i.unit === 'KG') return s + i.totalDemand;
      if (i.altUnit === 'KG' && i.demandAltQty != null) return s + i.demandAltQty;
      return s;
    }, 0)
  );

  return {
    items,
    shortageItems,
    sufficientItems,
    parties,
    totals: {
      orderedProducts: items.length,
      shortageProducts: shortageItems.length,
      sufficientProducts: sufficientItems.length,
      totalDemand: roundQty(items.reduce((s, i) => s + i.totalDemand, 0)),
      totalUnplanned: roundQty(items.reduce((s, i) => s + i.totalUnplanned, 0)),
      totalPlannedPending: roundQty(items.reduce((s, i) => s + i.totalPlannedPending, 0)),
      totalDemandKg,
      totalAvailableStock: roundQty(items.reduce((s, i) => s + i.availableStock, 0)),
      totalStockCovered: roundQty(items.reduce((s, i) => s + i.stockCoveredQty, 0)),
      totalMinProduction: roundQty(shortageItems.reduce((s, i) => s + i.minProductionQty, 0)),
      totalPlannedProduction: roundQty(items.reduce((s, i) => s + i.plannedProdQty, 0)),
      totalMinProdKg,
      totalIncomingForShortage: roundQty(shortageItems.reduce((s, i) => s + i.incomingQty, 0)),
      totalOrdersCount,
      blockedOrdersCount,
      coveredOrdersCount: totalOrdersCount - blockedOrdersCount,
      blockedOrderValue: roundQty(shortageItems.reduce((s, i) => s + i.blockedValue, 0)),
      customEditsCount: items.filter(i => i.hasCustomPlan).length,
    },
  };
};

/* ─── CSV Export ────────────────────────────────────────── */
// always Excel (.xlsx).
const downloadCsv = (rows, filename, fileFormat = 'xlsx', sheetName = 'Sheet1') =>
  downloadTable({ rows: rows.map(r => r.map(c => c ?? '')), filename, format: fileFormat, sheetName });

/* ──────────────────────────────────────────────────────────
   Main Component
────────────────────────────────────────────────────────── */
const ProductionPlanning = ({ godowns = [], products: propProducts = [], user, onProductionSaved }) => {
  const confirm = useConfirm();
  const [rawItems, setRawItems] = useState([]);
  const [stockRows, setStockRows] = useState([]);
  const [reorderItems, setReorderItems] = useState([]);
  const [fetchedProducts, setFetchedProducts] = useState([]);
  const [godownProductLinks, setGodownProductLinks] = useState([]);
  const [groupFactories, setGroupFactories] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState(null);

  const [activeLocation, setActiveLocation] = useState(ALL_LOCATIONS);
  const [viewMode, setViewMode] = useState('product'); // 'product' | 'party'
  const [statusFilter, setStatusFilter] = useState('shortage'); // 'shortage' | 'sufficient' | 'all'
  const [groupFilter, setGroupFilter] = useState('');
  const [demandScope, setDemandScope] = useState('all_open'); // 'all_open' | 'unplanned_only'
  const [sortPriority, setSortPriority] = useState('oldest'); // 'oldest' | 'smallest' | 'largest'
  const [includeInTransit, setIncludeInTransit] = useState(false);
  const [search, setSearch] = useState('');

  const [expanded, setExpanded] = useState(new Set());
  const [selectedProducts, setSelectedProducts] = useState(new Set());
  const [customPlanQty, setCustomPlanQty] = useState(() => readStore(PLAN_OVERRIDES_KEY));
  const [draftInputs, setDraftInputs] = useState({});

  const [imsProduct, setImsProduct] = useState(null);
  const [printOpen, setPrintOpen] = useState(false);
  const [recordModalItems, setRecordModalItems] = useState(null); // array of items or null

  useEffect(() => { writeStore(PLAN_OVERRIDES_KEY, customPlanQty); }, [customPlanQty]);

  const loadData = useCallback(async (silent = false) => {
    silent ? setRefreshing(true) : setLoading(true);
    try {
      const [orderData, stockData, indentData, prodData, gpData, gfData] = await Promise.all([
        getAllOrderItemsForDispatch(),
        getAllProductStock().catch(() => []),
        getReorderStatusItems().catch(() => []),
        propProducts.length > 0 ? Promise.resolve(propProducts) : getAllProducts().catch(() => []),
        getAllGodownProductLinks().catch(() => []),
        getGroupProductionFactories(),
      ]);
      setRawItems(orderData || []);
      setStockRows(stockData || []);
      setReorderItems(indentData || []);
      if (prodData?.length > 0) setFetchedProducts(prodData);
      setGodownProductLinks(gpData || []);
      setGroupFactories(gfData || []);
      setLastUpdated(new Date());
    } catch {
      toast.error('Failed to load production planning data');
    }
    silent ? setRefreshing(false) : setLoading(false);
  }, [propProducts.length]);

  useEffect(() => { loadData(); }, [loadData]);

  useEffect(() => {
    const onFocus = () => loadData(true);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [loadData]);

  const productsList = propProducts.length > 0 ? propProducts : fetchedProducts;
  const productMap = useMemo(() => {
    const m = new Map();
    productsList.forEach(p => m.set(p.product_id, p));
    return m;
  }, [productsList]);

  const multiGodownIdSet = useMemo(() => new Set(
    (godowns || []).filter(g => isMultiProductGodown(g)).map(g => g.godown_id)
  ), [godowns]);

  // Darba, DP, Dusera, PP Godown, PP FACTORY read from godown_products; other godowns keep using products.godown_id
  const productGodownMap = useMemo(() => {
    const map = new Map();
    const add = (productId, godownId) => {
      if (!productId || !godownId) return;
      if (!map.has(productId)) map.set(productId, []);
      const arr = map.get(productId);
      if (!arr.includes(godownId)) arr.push(godownId);
    };
    (godownProductLinks || []).forEach(link => {
      if (multiGodownIdSet.has(link.godown_id)) {
        add(link.product_id, link.godown_id);
      }
    });
    (productsList || []).forEach(p => {
      if (p.godown_id && !multiGodownIdSet.has(p.godown_id)) {
        add(p.product_id, p.godown_id);
      }
    });
    return map;
  }, [godownProductLinks, productsList, multiGodownIdSet]);

  // productId -> production factory godown id (from the product's group)
  const productFactoryMap = useMemo(() => {
    const byGroup = new Map((groupFactories || []).map(r => [r.group_id, r.production_factory_id]));
    const m = new Map();
    if (byGroup.size === 0) return m;
    (productsList || []).forEach(p => {
      const f = p.group_id && byGroup.get(p.group_id);
      if (f) m.set(p.product_id, f);
    });
    return m;
  }, [groupFactories, productsList]);

  const locations = useMemo(() =>
    (godowns || [])
      .filter(g => g.is_active !== false && (g.godown_type || 'Own') === 'Own')
      .sort((a, b) => a.name.localeCompare(b.name)),
    [godowns]
  );

  const godownNameMap = useMemo(() => {
    const m = new Map();
    (godowns || []).forEach(g => { if (g.godown_id) m.set(g.godown_id, g.name); });
    return m;
  }, [godowns]);

  const stockMap = useMemo(() => {
    const map = {};
    stockRows.forEach(s => {
      if (!map[s.product_id]) map[s.product_id] = {};
      map[s.product_id][s.godown_id] = (map[s.product_id][s.godown_id] || 0) + (Number(s.current_stock) || 0);
    });
    return map;
  }, [stockRows]);

  // Build purchase pipeline map (per product and per product+godown)
  const pipelineMap = useMemo(() => {
    const map = new Map();
    const ensure = (key) => {
      if (!map.has(key)) {
        map.set(key, {
          orderPendingQty: 0,
          pendingApprovalQty: 0,
          approvedQty: 0,
          inTransitQty: 0,
          atTptQty: 0,
          earliestIncomingDate: null,
          earliestApprovedDate: null,
        });
      }
      return map.get(key);
    };

    const bumpDate = (entry, field, d) => {
      if (!d) return;
      const iso = String(d).slice(0, 10);
      if (!entry[field] || iso < entry[field]) entry[field] = iso;
    };

    (reorderItems || []).forEach(item => {
      if (!item.product_id) return;
      const prodKey = String(item.product_id);
      const indentGodownId = item.approved_godown_id || '';
      const isDirect = item.purchase_indents?.process_type === 'direct';
      const isPlanned = isDirect || item.planning_status === 'Planned';
      const isApproved = item.approval_status === 'Approved';
      const qty = Number(item.quantity) || 0;
      let totalDelivered = 0;

      (item.purchase_deliveries || []).forEach(d => {
        const dq = Number(d.received_quantity) || 0;
        totalDelivered += dq;
        if (isReceivedStatus(d.status) || dq <= 0) return;

        const isTpt = isAtTransporterGodown(d.status);
        const expDate = d.expected_delivery_date || d.delivery_date || null;
        const allocs = d.purchase_delivery_godowns || [];

        const globalEntry = ensure(prodKey);
        if (isTpt) globalEntry.atTptQty = roundQty(globalEntry.atTptQty + dq);
        else globalEntry.inTransitQty = roundQty(globalEntry.inTransitQty + dq);
        bumpDate(globalEntry, 'earliestIncomingDate', expDate);

        if (allocs.length > 0) {
          allocs.forEach(a => {
            const aq = Number(a.qty) || 0;
            if (!a.godown_id || aq <= 0) return;
            const locEntry = ensure(`${prodKey}_${a.godown_id}`);
            if (isTpt) locEntry.atTptQty = roundQty(locEntry.atTptQty + aq);
            else locEntry.inTransitQty = roundQty(locEntry.inTransitQty + aq);
            bumpDate(locEntry, 'earliestIncomingDate', expDate);
          });
        } else if (indentGodownId) {
          const locEntry = ensure(`${prodKey}_${indentGodownId}`);
          if (isTpt) locEntry.atTptQty = roundQty(locEntry.atTptQty + dq);
          else locEntry.inTransitQty = roundQty(locEntry.inTransitQty + dq);
          bumpDate(locEntry, 'earliestIncomingDate', expDate);
        }
      });

      const targetEntries = [ensure(prodKey)];
      if (indentGodownId) targetEntries.push(ensure(`${prodKey}_${indentGodownId}`));

      targetEntries.forEach(entry => {
        if (!isPlanned) {
          entry.orderPendingQty = roundQty(entry.orderPendingQty + qty);
        } else if (!isApproved) {
          entry.pendingApprovalQty = roundQty(entry.pendingApprovalQty + qty);
        } else {
          const remApproved = roundQty(Math.max(0, qty - totalDelivered));
          entry.approvedQty = roundQty(entry.approvedQty + remApproved);
          if (remApproved > 0) {
            bumpDate(entry, 'earliestApprovedDate', item.expected_dispatch_date || item.planning_date);
          }
        }
      });
    });

    return map;
  }, [reorderItems]);

  // Pre-normalize order lines
  const orderLines = useMemo(() => {
    const today = new Date();
    return (rawItems || [])
      .filter(item => item.sales_orders?.process_type !== 'skip_delivered')
      .map(item => {
        const effectiveQty = roundQty(Math.max(0, Number(item.quantity) - Number(item.cancelled_quantity || 0)));
        const activePlans = (item.dispatch_plans || []).filter(p => p.dispatch_status !== 'Cancelled');
        const totalPlanned = roundQty(activePlans.reduce((s, p) => s + Number(p.quantity || 0), 0));
        const dispatchedTxnQty = roundQty(activePlans.reduce((s, p) => s + Number(p.already_dispatched || 0), 0));
        const unplannedQty = roundQty(Math.max(0, effectiveQty - totalPlanned));
        const plannedPendingQty = roundQty(Math.max(0, totalPlanned - dispatchedTxnQty));
        const allOpenQty = roundQty(Math.max(0, effectiveQty - dispatchedTxnQty));
        const orderDate = item.sales_orders?.order_date || null;
        const daysPending = orderDate ? Math.max(0, differenceInCalendarDays(today, new Date(orderDate))) : 0;

        const planGodownIds = [...new Set(activePlans.map(p => p.godown_id).filter(Boolean))];

        return {
          itemId: item.item_id,
          productId: item.product_id,
          productMeta: item.products,
          productName: item.products?.name || '—',
          unit: (item.products?.unit || '').toUpperCase(),
          godownId: item.godown_id || null,
          godownName: item.godowns?.name || null,
          planGodownIds,
          partyName: item.sales_orders?.customers?.name || '—',
          orderNumber: item.sales_orders?.order_number || '—',
          orderDate,
          daysPending,
          unitPrice: Number(item.unit_price || 0),
          effectiveQty,
          dispatchedTxnQty,
          plannedPendingQty,
          unplannedQty,
          allOpenQty,
        };
      })
      .filter(l => l.allOpenQty > 0);
  }, [rawItems]);

  // Compute plans for All + each individual Own godown (for location tabs)
  const allPlan = useMemo(() => computeProductionPlan({
    orderLines, productMap, productGodownMap, productFactoryMap, locations, godownNameMap, stockMap, pipelineMap,
    activeLocation: ALL_LOCATIONS, demandScope, includeInTransit, sortPriority, customPlanQty,
  }), [orderLines, productMap, productGodownMap, productFactoryMap, locations, godownNameMap, stockMap, pipelineMap, demandScope, includeInTransit, sortPriority, customPlanQty]);

  const plansByLocation = useMemo(() => {
    const map = new Map();
    locations.forEach(loc => {
      map.set(loc.godown_id, computeProductionPlan({
        orderLines, productMap, productGodownMap, productFactoryMap, locations, godownNameMap, stockMap, pipelineMap,
        activeLocation: loc.godown_id, demandScope, includeInTransit, sortPriority, customPlanQty,
      }));
    });
    return map;
  }, [orderLines, productMap, productGodownMap, productFactoryMap, locations, godownNameMap, stockMap, pipelineMap, demandScope, includeInTransit, sortPriority, customPlanQty]);

  const unassignedPlan = useMemo(() => computeProductionPlan({
    orderLines, productMap, productGodownMap, productFactoryMap, locations, godownNameMap, stockMap, pipelineMap,
    activeLocation: UNASSIGNED_LOCATION, demandScope, includeInTransit, sortPriority, customPlanQty,
  }), [orderLines, productMap, productGodownMap, productFactoryMap, locations, godownNameMap, stockMap, pipelineMap, demandScope, includeInTransit, sortPriority, customPlanQty]);

  const isAllMode = activeLocation === ALL_LOCATIONS;
  const isUnassignedMode = activeLocation === UNASSIGNED_LOCATION;
  const plan = isAllMode
    ? allPlan
    : isUnassignedMode
    ? unassignedPlan
    : (plansByLocation.get(activeLocation) || allPlan);
  const activeLocationName = isAllMode
    ? 'All Own Godowns'
    : isUnassignedMode
    ? 'No Factory (Purchase Indent)'
    : (locations.find(l => l.godown_id === activeLocation)?.name || 'Godown');

  useEffect(() => {
    setExpanded(new Set());
    setSelectedProducts(new Set());
  }, [activeLocation, viewMode]);

  const groupOptions = useMemo(() => {
    const set = new Set();
    plan.items.forEach(i => { if (i.groupName) set.add(i.groupName); });
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [plan.items]);

  const term = search.trim().toLowerCase();

  const visibleItems = useMemo(() => {
    return plan.items.filter(item => {
      if (statusFilter === 'shortage' && item.minProductionQty <= 0) return false;
      if (statusFilter === 'sufficient' && item.minProductionQty > 0) return false;
      if (groupFilter && item.groupName !== groupFilter) return false;
      if (!term) return true;
      return (
        item.productName.toLowerCase().includes(term) ||
        item.groupName.toLowerCase().includes(term) ||
        item.brandName.toLowerCase().includes(term) ||
        item.category.toLowerCase().includes(term) ||
        item.parties.some(p => p.toLowerCase().includes(term)) ||
        item.lines.some(l => l.orderNumber.toLowerCase().includes(term))
      );
    });
  }, [plan.items, statusFilter, groupFilter, term]);

  const visibleParties = useMemo(() => {
    return plan.parties.filter(p => {
      if (statusFilter === 'shortage' && p.shortageQty <= 0) return false;
      if (statusFilter === 'sufficient' && p.shortageQty > 0) return false;
      if (groupFilter && !p.lines.some(l => l.groupName === groupFilter)) {
        return false;
      }
      if (!term) return true;
      return (
        p.partyName.toLowerCase().includes(term) ||
        p.lines.some(l =>
          l.productName.toLowerCase().includes(term) ||
          l.orderNumber.toLowerCase().includes(term)
        )
      );
    });
  }, [plan.parties, statusFilter, groupFilter, term]);

  /* ── Handlers ── */
  const toggleExpand = (key) => setExpanded(prev => {
    const next = new Set(prev);
    next.has(key) ? next.delete(key) : next.add(key);
    return next;
  });

  const toggleSelectProduct = (productId) => setSelectedProducts(prev => {
    const next = new Set(prev);
    next.has(productId) ? next.delete(productId) : next.add(productId);
    return next;
  });

  const allVisibleSelected = visibleItems.length > 0 && visibleItems.every(i => selectedProducts.has(i.productId));
  const toggleSelectAllVisible = () => {
    if (allVisibleSelected) setSelectedProducts(new Set());
    else setSelectedProducts(new Set(visibleItems.map(i => i.productId)));
  };

  const commitPlanEdit = (item) => {
    const raw = draftInputs[item.productId];
    if (raw === undefined) return;
    setDraftInputs(prev => { const { [item.productId]: _, ...rest } = prev; return rest; });
    if (raw === '') {
      setCustomPlanQty(prev => { const { [item.productId]: _, ...rest } = prev; return rest; });
      return;
    }
    const qty = roundQty(raw);
    if (qty < item.minProductionQty) {
      toast(`Note: Planned qty (${formatQty(qty)}) is less than minimum needed (${formatQty(item.minProductionQty)} ${item.unit}).`);
    }
    setCustomPlanQty(prev => ({ ...prev, [item.productId]: qty }));
  };

  const resetItemPlan = (productId) => {
    setCustomPlanQty(prev => { const { [productId]: _, ...rest } = prev; return rest; });
  };

  const resetAllPlans = async () => {
    const count = Object.keys(customPlanQty).length;
    if (count === 0) { toast('No custom production edits to reset.'); return; }
    if (!(await confirm(`Reset ${count} custom production quantity edit${count !== 1 ? 's' : ''} back to minimum required?`))) return;
    setCustomPlanQty({});
    toast.success('Reset to minimum production quantities.');
  };

  const handleExportCsv = (fileFormat = 'xlsx') => {
    if (visibleItems.length === 0) {
      toast.error('Nothing to export under current filters.');
      return;
    }
    const rows = [
      [`Production Planning Report — ${activeLocationName} (${new Date().toISOString().slice(0, 10)})`],
      [`Demand Scope: ${demandScope === 'unplanned_only' ? 'Unplanned Orders Only' : 'All Open Orders'} | In-Transit Deducted: ${includeInTransit ? 'Yes' : 'No'}`],
      [],
      ['PRODUCT-WISE PRODUCTION SUMMARY'],
      [
        'Product Name', 'Grouping', 'Target / Product Godown', 'Stock by Godown',
        'Unit', 'Pkg Size', 'Open Orders', 'Parties',
        'Total Demand', 'Unplanned Qty', 'Planned Pending Dispatch',
        'Available Stock', 'In-Transit Qty', 'Approved Purchase Qty',
        'Min Production Needed', 'Planned Production Qty', 'Alt / Kg Equivalent',
        'Post-Prod Stock Balance', 'Blocked Order Value (Rs)', 'Status',
      ],
    ];

    visibleItems.forEach(i => {
      const targetGodownText = i.targetGodowns?.length > 0
        ? i.targetGodowns.map(g => g.demandQty ? `${g.godownName} (${formatQty(g.demandQty)})` : g.godownName).join(', ')
        : 'All / Any Own Godown';
      const stockByGodownText = i.positiveGodownStocks?.length > 0
        ? i.positiveGodownStocks.map(g => `${g.godownName}: ${formatQty(g.available)}`).join(', ')
        : '0 stock';
      rows.push([
        i.productName,
        i.groupName || '',
        targetGodownText,
        stockByGodownText,
        i.unit,
        i.mux || '',
        i.orderCount,
        i.parties.join('; '),
        i.totalDemand,
        i.totalUnplanned,
        i.totalPlannedPending,
        i.availableStock,
        i.incomingQty,
        i.pipeline.approvedQty || 0,
        i.minProductionQty,
        i.plannedProdQty,
        i.plannedProdAltQty != null ? `${i.plannedProdAltQty} ${i.altUnit}` : '',
        i.postProdBalance,
        i.blockedValue,
        STATUS_META[i.status]?.label || i.status,
      ]);
    });

    rows.push([]);
    rows.push(['ORDER-WISE STOCK ALLOCATION & SHORTAGE BREAKDOWN']);
    rows.push([
      'Product Name', 'Order No.', 'Order Date', 'Days Pending', 'Party Name',
      'Order Godown', 'Effective Order Qty', 'Already Dispatched', 'Planned (Pending)',
      'Unplanned Qty', 'Open Demand', 'Covered By Stock', 'Shortage (Needs Production)', 'Status',
    ]);

    visibleItems.forEach(i => {
      i.lines.forEach(l => {
        rows.push([
          i.productName,
          l.orderNumber,
          l.orderDate ? fmtDate(l.orderDate) : '',
          l.daysPending,
          l.partyName,
          l.godownName || 'Any',
          l.effectiveQty,
          l.dispatchedTxnQty,
          l.plannedPendingQty,
          l.unplannedQty,
          l.openDemand,
          l.coveredByStock,
          l.shortageQty,
          LINE_STATUS_META[l.lineStatus]?.label || l.lineStatus,
        ]);
      });
    });

    const stamp = new Date().toISOString().slice(0, 10);
    downloadCsv(rows, `production_planning_${stamp}.xlsx`, fileFormat, 'Production Planning');
  };

  const openRecordModalForSelected = () => {
    const picked = visibleItems.filter(i => selectedProducts.has(i.productId));
    const target = picked.length > 0 ? picked : visibleItems.filter(i => i.minProductionQty > 0);
    if (target.length === 0) {
      toast.error('Select products or filter to items needing production.');
      return;
    }
    setRecordModalItems(target);
  };

  const handleProductionRecorded = (recordedProductIds = []) => {
    setCustomPlanQty(prev => {
      const next = { ...prev };
      recordedProductIds.forEach(id => { delete next[id]; });
      return next;
    });
    setSelectedProducts(new Set());
    loadData(true);
    onProductionSaved?.();
  };

  /* ── Render ── */
  if (loading) {
    return (
      <div className="bg-white rounded-xl border border-slate-200 p-12 flex flex-col items-center justify-center gap-3 text-slate-400">
        <RefreshCw size={22} className="animate-spin" />
        <span className="text-sm">Calculating production requirements across orders &amp; stock…</span>
      </div>
    );
  }

  const { totals } = plan;
  const printableItems = selectedProducts.size > 0
    ? visibleItems.filter(i => selectedProducts.has(i.productId))
    : visibleItems.filter(i => i.minProductionQty > 0 || i.plannedProdQty > 0);

  return (
    <div className="flex flex-col gap-3 flex-1 min-h-0">
      {/* ── Location & View Switcher ── */}
      <div className="bg-white rounded-xl border border-slate-200 p-2 sm:p-3 flex flex-col lg:flex-row lg:items-center gap-3 shrink-0">
        <div className="grid grid-cols-2 sm:flex sm:flex-wrap sm:items-center gap-2 flex-1">
          <button
            type="button"
            onClick={() => setActiveLocation(ALL_LOCATIONS)}
            className={`flex items-center gap-2.5 px-3 sm:px-4 py-2 rounded-lg border text-left transition-colors ${
              isAllMode ? 'bg-indigo-50 border-indigo-300 ring-1 ring-indigo-200' : 'border-slate-200 hover:bg-slate-50'
            }`}
          >
            <Layers size={18} className={`shrink-0 ${isAllMode ? 'text-indigo-600' : 'text-slate-500'}`} />
            <div className="min-w-0">
              <div className={`text-sm font-semibold leading-tight truncate ${isAllMode ? 'text-indigo-700' : 'text-slate-700'}`}>
                All Godowns
              </div>
              <div className={`text-[10px] leading-tight font-medium ${allPlan.totals.shortageProducts > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                {allPlan.totals.shortageProducts > 0
                  ? `${allPlan.totals.shortageProducts} short • Min Prod: ${formatQty(allPlan.totals.totalMinProduction)}`
                  : 'All orders covered'}
              </div>
            </div>
          </button>

          {locations.filter(loc => !isPPGodownName(loc.name) && (productFactoryMap.size === 0 || isProductionFactory(loc))).map(loc => {
            const locPlan = plansByLocation.get(loc.godown_id);
            const isActive = loc.godown_id === activeLocation;
            const orderedCount = locPlan?.totals?.orderedProducts || 0;
            const shortCount = locPlan?.totals?.shortageProducts || 0;
            const minQty = locPlan?.totals?.totalMinProduction || 0;
            return (
              <button
                key={loc.godown_id}
                type="button"
                onClick={() => setActiveLocation(loc.godown_id)}
                className={`flex items-center gap-2.5 px-3 sm:px-4 py-2 rounded-lg border text-left transition-colors ${
                  isActive
                    ? 'bg-indigo-50 border-indigo-300 ring-1 ring-indigo-200'
                    : orderedCount === 0
                    ? 'border-slate-200/80 bg-slate-50/60 hover:bg-slate-100/70 opacity-75 hover:opacity-100'
                    : 'border-slate-200 hover:bg-slate-50'
                }`}
              >
                <Warehouse size={18} className={`shrink-0 ${
                  isActive ? 'text-indigo-600' : shortCount > 0 ? 'text-amber-600' : orderedCount > 0 ? 'text-emerald-600' : 'text-slate-400'
                }`} />
                <div className="min-w-0">
                  <div className={`text-sm font-semibold leading-tight truncate ${
                    isActive ? 'text-indigo-700' : orderedCount > 0 ? 'text-slate-700' : 'text-slate-500'
                  }`}>
                    {loc.name}
                  </div>
                  <div className={`text-[10px] leading-tight font-medium ${
                    shortCount > 0 ? 'text-rose-600' : orderedCount > 0 ? 'text-emerald-600' : 'text-slate-400'
                  }`}>
                    {shortCount > 0
                      ? `${shortCount} short • Need ${formatQty(minQty)}`
                      : orderedCount > 0
                      ? 'All covered'
                      : 'No orders'}
                  </div>
                </div>
              </button>
            );
          })}

          {unassignedPlan.totals.orderedProducts > 0 && (
            <button
              type="button"
              onClick={() => setActiveLocation(UNASSIGNED_LOCATION)}
              className={`flex items-center gap-2.5 px-3 sm:px-4 py-2 rounded-lg border text-left transition-colors ${
                isUnassignedMode ? 'bg-indigo-50 border-indigo-300 ring-1 ring-indigo-200' : 'border-slate-200 hover:bg-slate-50'
              }`}
            >
              <Warehouse size={18} className={`shrink-0 ${isUnassignedMode ? 'text-indigo-600' : 'text-slate-500'}`} />
              <div className="min-w-0">
                <div className={`text-sm font-semibold leading-tight truncate ${isUnassignedMode ? 'text-indigo-700' : 'text-slate-700'}`}>
                  {productFactoryMap.size > 0 ? 'Purchase Indent' : 'Unassigned'}
                </div>
                <div className={`text-[10px] leading-tight font-medium ${unassignedPlan.totals.shortageProducts > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                  {unassignedPlan.totals.shortageProducts > 0
                    ? `${unassignedPlan.totals.shortageProducts} short • Need ${formatQty(unassignedPlan.totals.totalMinProduction)}`
                    : `${unassignedPlan.totals.orderedProducts} covered`}
                </div>
              </div>
            </button>
          )}
        </div>

        <div className="grid grid-cols-2 bg-slate-100 rounded-lg p-1 shrink-0">
          {[
            { id: 'product', label: 'Product-wise', icon: Boxes },
            { id: 'party', label: 'Order / Party-wise', icon: Users },
          ].map(v => (
            <button
              key={v.id}
              type="button"
              onClick={() => setViewMode(v.id)}
              className={`flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-md text-xs font-semibold transition-all ${
                viewMode === v.id ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              <v.icon size={14} />{v.label}
            </button>
          ))}
        </div>
      </div>

      {/* ── KPI Summary Cards ── */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 shrink-0">
        <StatCard
          icon={AlertTriangle}
          label="Products Short"
          value={`${totals.shortageProducts} / ${totals.orderedProducts}`}
          sub={`${totals.sufficientProducts} sufficient stock`}
          tone={totals.shortageProducts > 0 ? 'amber' : 'emerald'}
        />
        <StatCard
          icon={Package}
          label="Total Open Demand"
          value={formatQty(totals.totalDemand)}
          sub={
            totals.totalPlannedPending > 0
              ? `${formatQty(totals.totalUnplanned)} unplanned + ${formatQty(totals.totalPlannedPending)} planned`
              : `${totals.totalDemandKg > 0 ? `${formatQty(totals.totalDemandKg)} KG eq.` : 'across open orders'}`
          }
          tone="blue"
        />
        <StatCard
          icon={Boxes}
          label="Available Stock"
          value={formatQty(totals.totalAvailableStock)}
          sub={`${formatQty(totals.totalStockCovered)} usable for open orders`}
          tone="emerald"
        />
        <StatCard
          icon={Factory}
          label="Min Production Needed"
          value={formatQty(totals.totalMinProduction)}
          sub={[
            totals.totalMinProdKg > 0 ? `${formatQty(totals.totalMinProdKg)} KG` : null,
            totals.totalIncomingForShortage > 0 ? `${formatQty(totals.totalIncomingForShortage)} incoming` : null,
            totals.customEditsCount > 0 ? `Plan: ${formatQty(totals.totalPlannedProduction)}` : null,
          ].filter(Boolean).join(' • ') || 'Demand minus available stock'}
          tone="rose"
          highlight={totals.totalMinProduction > 0}
        />
        <StatCard
          icon={ClipboardList}
          label="Orders Impacted"
          value={`${totals.blockedOrdersCount} / ${totals.totalOrdersCount}`}
          sub={totals.blockedOrderValue > 0 ? `${fmtCurrency(totals.blockedOrderValue)} value waiting` : `${totals.coveredOrdersCount} fully covered`}
          tone="indigo"
        />
      </div>

      {/* ── Toolbar & Filters ── */}
      <div className="bg-white rounded-xl border border-slate-200 p-3 flex flex-col gap-2.5 shrink-0">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {/* Status segmented pills */}
            <div className="inline-flex items-center bg-slate-100 rounded-lg p-0.5">
              {[
                { id: 'shortage', label: `Needs Production (${totals.shortageProducts})` },
                { id: 'sufficient', label: `Sufficient (${totals.sufficientProducts})` },
                { id: 'all', label: `All (${totals.orderedProducts})` },
              ].map(tab => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  className={`px-2.5 py-1.5 text-xs font-semibold rounded-md transition-all ${
                    statusFilter === tab.id ? 'bg-white text-slate-800 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="relative w-52 sm:w-60">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 z-10" size={14} />
              <Input
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search product, order, party..."
                className="pl-8 h-8 text-xs w-full"
              />
            </div>

            <select
              value={groupFilter}
              onChange={e => setGroupFilter(e.target.value)}
              className="h-8 px-2.5 text-xs rounded-md border border-slate-200 bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-primary/30 max-w-[170px]"
            >
              <option value="">All Groupings</option>
              {groupOptions.map(g => <option key={g} value={g}>{g}</option>)}
            </select>

            <select
              value={demandScope}
              onChange={e => setDemandScope(e.target.value)}
              title="Choose which orders count toward demand"
              className="h-8 px-2.5 text-xs rounded-md border border-slate-200 bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-primary/30"
            >
              <option value="all_open">All Open Orders (Unplanned + Planned)</option>
              <option value="unplanned_only">Unplanned Orders Only</option>
            </select>

            <select
              value={sortPriority}
              onChange={e => setSortPriority(e.target.value)}
              title="Order priority when allocating existing stock"
              className="h-8 px-2.5 text-xs rounded-md border border-slate-200 bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-primary/30"
            >
              <option value="oldest">Stock Priority: Oldest Order First</option>
              <option value="smallest">Stock Priority: Smallest Qty First</option>
              <option value="largest">Stock Priority: Largest Qty First</option>
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-md px-2.5 h-8 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={includeInTransit}
                onChange={e => setIncludeInTransit(e.target.checked)}
                className="rounded border-slate-300 text-indigo-600"
              />
              <span>Deduct In-Transit Stock</span>
            </label>

            <Button variant="outline" size="sm" onClick={() => loadData(true)} disabled={refreshing} className="h-8 gap-1.5 px-2.5 text-xs">
              <RefreshCw size={13} className={refreshing ? 'animate-spin' : ''} />
              <span>Recalculate</span>
            </Button>

            {totals.customEditsCount > 0 && (
              <Button variant="outline" size="sm" onClick={resetAllPlans} className="h-8 gap-1.5 px-2.5 text-xs">
                <RotateCcw size={13} />
                <span>Reset ({totals.customEditsCount})</span>
              </Button>
            )}

            <FormatMenu onSelect={handleExportCsv}>
              <Button variant="outline" size="sm" className="h-8 gap-1.5 px-2.5 text-xs">
                <Download size={13} />
                <span>Export</span>
              </Button>
            </FormatMenu>

            <Button variant="outline" size="sm" onClick={() => setPrintOpen(true)} className="h-8 gap-1.5 px-2.5 text-xs">
              <Printer size={13} />
              <span>Print Sheet</span>
            </Button>

            <Button
              size="sm"
              onClick={openRecordModalForSelected}
              className="h-8 gap-1.5 px-3 text-xs bg-indigo-600 hover:bg-indigo-700 text-white"
            >
              <PackagePlus size={13} />
              <span>
                Record Production{selectedProducts.size > 0 ? ` (${selectedProducts.size})` : ''}
              </span>
            </Button>
          </div>
        </div>

        {lastUpdated && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
            <span className="flex items-center gap-1.5">
              <Calendar size={11} />
              Updated {format(lastUpdated, 'dd MMM yyyy, hh:mm a')} · Formula: <strong className="text-slate-600">Min Production = Total Open Demand − Available Stock</strong>{includeInTransit ? ' − In-Transit' : ''}
            </span>
            {viewMode === 'product' && visibleItems.length > 0 && (
              <label className="inline-flex items-center gap-1.5 text-slate-600 font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  onChange={toggleSelectAllVisible}
                  className="rounded border-slate-300"
                />
                Select all visible ({visibleItems.length})
              </label>
            )}
          </div>
        )}
      </div>

      {/* ── Main Content ── */}
      {viewMode === 'product' ? (
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          {visibleItems.length === 0 ? (
            <div className="p-10 text-center">
              <CheckCircle2 size={34} className="text-emerald-400 mx-auto mb-2.5" />
              <p className="text-sm font-semibold text-slate-700">
                {totals.orderedProducts === 0 && !isAllMode
                  ? `No open orders assigned to ${activeLocationName}.`
                  : statusFilter === 'shortage' && totals.orderedProducts > 0
                  ? 'No production shortage! All open orders are covered by available stock.'
                  : 'No matching products found.'}
              </p>
              <p className="text-xs text-slate-400 mt-1">
                {totals.orderedProducts === 0 && !isAllMode
                  ? 'Only orders/products assigned to this godown appear here.'
                  : statusFilter === 'shortage' && totals.orderedProducts > 0
                  ? 'Switch to "All" above to view all ordered products and surplus stock.'
                  : 'Try adjusting your search or filter selections.'}
              </p>
              {totals.orderedProducts === 0 && !isAllMode ? (
                <Button variant="outline" size="sm" onClick={() => setActiveLocation(ALL_LOCATIONS)} className="mt-3 text-xs">
                  View All Godowns ({allPlan.totals.orderedProducts})
                </Button>
              ) : statusFilter === 'shortage' && totals.orderedProducts > 0 && (
                <Button variant="outline" size="sm" onClick={() => setStatusFilter('all')} className="mt-3 text-xs">
                  View All {totals.orderedProducts} Ordered Products
                </Button>
              )}
            </div>
          ) : (
            <>
              <div className="hidden md:grid md:grid-cols-[28px_minmax(0,2.3fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,1fr)_120px_minmax(0,0.95fr)_130px_24px] gap-3 px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-[11px] font-semibold text-slate-500 uppercase tracking-wide items-center">
                <div />
                <div>Product &amp; Pipeline</div>
                <div className="text-right">Demand</div>
                <div className="text-right">In Stock</div>
                <div className="text-right">Min Prod</div>
                <div className="text-right">Weight / Eq.</div>
                <div className="text-right">Plan Qty</div>
                <div>Status</div>
                <div className="text-right">Action</div>
                <div />
              </div>

              <div className="divide-y divide-slate-100">
                {visibleItems.map(item => {
                  const key = `prod:${item.productId}`;
                  const isOpen = expanded.has(key);
                  const isChecked = selectedProducts.has(item.productId);
                  const draft = draftInputs[item.productId];

                  return (
                    <div key={key} className={isOpen ? 'bg-slate-50/70' : ''}>
                      <div
                        onClick={() => toggleExpand(key)}
                        className="cursor-pointer px-4 py-3 hover:bg-slate-50/90 flex flex-col gap-3 md:grid md:grid-cols-[28px_minmax(0,2.3fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,1fr)_120px_minmax(0,0.95fr)_130px_24px] md:gap-3 md:items-center"
                      >
                        <div onClick={e => e.stopPropagation()} className="flex items-center">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => toggleSelectProduct(item.productId)}
                            className="rounded border-slate-300"
                          />
                        </div>

                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-sm font-semibold text-slate-800 break-words">{item.productName}</span>
                            {item.mux && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-600 border border-slate-200">
                                {item.mux}
                              </span>
                            )}
                            <ImsButton onClick={() => setImsProduct({ productId: item.productId, productName: item.productName })} compact />
                          </div>

                          <div className="text-[11px] text-slate-500 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            {item.groupName && <span className="text-slate-600 font-medium">{item.groupName}</span>}
                            <span>{item.orderCount} order{item.orderCount !== 1 ? 's' : ''} · {item.parties.length} part{item.parties.length !== 1 ? 'ies' : 'y'}</span>
                            {item.maxDaysPending > 0 && (
                              <span className="inline-flex items-center gap-0.5 text-amber-700 font-medium">
                                <Clock size={10} /> Oldest: {item.maxDaysPending}d
                              </span>
                            )}
                          </div>

                          {/* Helpful context badges: target godowns, stock godowns, incoming purchase */}
                          <div className="flex flex-wrap items-center gap-1.5 mt-1">
                            {isAllMode && (
                              item.targetGodowns?.length > 0 ? (
                                item.targetGodowns.map(g => (
                                  <button
                                    key={`tgt-${g.godownId}`}
                                    type="button"
                                    onClick={e => { e.stopPropagation(); setActiveLocation(g.godownId); }}
                                    title={`Switch to ${g.godownName}`}
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100 transition-colors cursor-pointer"
                                  >
                                    <Warehouse size={10} />
                                    Req @ {g.godownName}{g.demandQty ? `: ${formatQty(g.demandQty)}` : ''}
                                  </button>
                                ))
                              ) : (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-600 border border-slate-200">
                                  <Warehouse size={10} /> Any Own Godown
                                </span>
                              )
                            )}
                            {isAllMode && item.positiveGodownStocks?.length > 0 && (
                              item.positiveGodownStocks.map(g => (
                                <button
                                  key={`stk-${g.godownId}`}
                                  type="button"
                                  onClick={e => { e.stopPropagation(); setActiveLocation(g.godownId); }}
                                  title={`Stock available at ${g.godownName} — click to open`}
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 transition-colors cursor-pointer"
                                >
                                  <Boxes size={10} />
                                  Stock @ {g.godownName}: {formatQty(g.available)} {item.unit}
                                </button>
                              ))
                            )}
                            {!isAllMode && item.assignedGodowns?.length > 0 && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-indigo-50 text-indigo-700 border border-indigo-200">
                                <Warehouse size={10} /> Product Gdn: {item.assignedGodowns.map(g => g.godownName).join(', ')}
                              </span>
                            )}
                            {item.incomingQty > 0 && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-sky-50 text-sky-700 border border-sky-200">
                                <Truck size={10} /> +{formatQty(item.incomingQty)} {item.unit} in-transit
                                {item.pipeline.earliestIncomingDate ? ` (${fmtDate(item.pipeline.earliestIncomingDate)})` : ''}
                                {!includeInTransit && item.minProductionQty > 0 && ` · Net: ${formatQty(item.netAfterIncoming)}`}
                              </span>
                            )}
                            {(item.pipeline.approvedQty || 0) > 0 && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">
                                Approved PO: {formatQty(item.pipeline.approvedQty)} {item.unit}
                              </span>
                            )}
                            {item.otherGodowns.length > 0 && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-50 text-amber-800 border border-amber-200">
                                <Warehouse size={10} />
                                Other godowns: {item.otherGodowns.map(g => `${g.godownName} (${formatQty(g.available)})`).join(', ')}
                              </span>
                            )}
                            {item.rawStock < 0 && (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-rose-50 text-rose-700 border border-rose-200">
                                Ledger Stock: {formatQty(item.rawStock)}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 md:contents">
                          <Metric
                            label="Open Demand"
                            value={`${formatQty(item.totalDemand)} ${item.unit}`}
                            sub={item.totalPlannedPending > 0 ? `${formatQty(item.totalUnplanned)} unpl. + ${formatQty(item.totalPlannedPending)} pl.` : null}
                          />

                          <Metric
                            label="In Stock"
                            value={`${formatQty(item.availableStock)} ${item.unit}`}
                            sub={
                              isAllMode && item.positiveGodownStocks?.length > 0
                                ? item.positiveGodownStocks.map(g => `${g.godownName}: ${formatQty(g.available)}`).join(', ')
                                : item.surplusStock > 0
                                ? `+${formatQty(item.surplusStock)} surplus`
                                : null
                            }
                            className={item.availableStock <= 0 ? 'text-rose-600' : item.minProductionQty > 0 ? 'text-amber-700' : 'text-emerald-700'}
                          />

                          <Metric
                            label="Min Production"
                            value={item.minProductionQty > 0 ? `${formatQty(item.minProductionQty)} ${item.unit}` : '0'}
                            sub={
                              item.minProductionQty > 0
                                ? [
                                    `${item.shortOrdersCount} order${item.shortOrdersCount !== 1 ? 's' : ''} short`,
                                    isAllMode && item.targetGodowns?.length > 0
                                      ? `@ ${item.targetGodowns.map(g => g.godownName).join(', ')}`
                                      : null,
                                  ].filter(Boolean).join(' · ')
                                : 'Covered'
                            }
                            className={item.minProductionQty > 0 ? 'text-rose-700 font-bold' : 'text-emerald-600'}
                          />

                          <Metric
                            label="Weight / Eq."
                            value={item.plannedProdAltQty != null ? `${formatQty(item.plannedProdAltQty)} ${item.altUnit}` : '—'}
                            sub={item.pkgSize > 0 ? `@ ${item.pkgSize} Kg/Bag` : 'No mux set'}
                            className="text-slate-600"
                          />
                        </div>

                        {/* Editable Plan Qty */}
                        <div onClick={e => e.stopPropagation()} className="flex flex-col md:items-end gap-0.5">
                          <div className="text-[10px] text-slate-400 uppercase tracking-wide md:hidden">Plan Qty</div>
                          <div className="flex items-center gap-1">
                            <input
                              inputMode="decimal"
                              value={draft !== undefined ? draft : String(item.plannedProdQty)}
                              onChange={e => setDraftInputs(prev => ({ ...prev, [item.productId]: sanitizeQtyInput(e.target.value) }))}
                              onBlur={() => commitPlanEdit(item)}
                              onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                              className={`w-20 h-8 px-2 text-right tabular-nums rounded-md border text-xs font-bold focus:outline-none focus:ring-2 focus:ring-primary/30 ${
                                item.hasCustomPlan ? 'border-violet-300 text-violet-700 bg-violet-50/40' : 'border-slate-200 text-indigo-700 bg-white'
                              }`}
                            />
                            {item.hasCustomPlan && (
                              <button
                                type="button"
                                onClick={() => resetItemPlan(item.productId)}
                                title="Reset to minimum required"
                                className="p-1 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100"
                              >
                                <RotateCcw size={12} />
                              </button>
                            )}
                          </div>
                          <div className="text-[10px] text-slate-400 tabular-nums">
                            After: {item.postProdBalance >= 0 ? `+${formatQty(item.postProdBalance)}` : formatQty(item.postProdBalance)} {item.unit}
                          </div>
                        </div>

                        <div>
                          <StatusPill status={item.status} />
                          {item.blockedValue > 0 && (
                            <div className="text-[10px] text-slate-400 mt-0.5 flex items-center gap-0.5 tabular-nums">
                              <IndianRupee size={9} />{fmtCurrency(item.blockedValue).replace('₹', '')} blocked
                            </div>
                          )}
                        </div>

                        <div onClick={e => e.stopPropagation()} className="flex md:justify-end">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setRecordModalItems([item])}
                            className="h-7 px-2.5 text-[11px] gap-1 text-indigo-700 border-indigo-200 hover:bg-indigo-50"
                          >
                            <PackagePlus size={12} />
                            <span>Log Prod</span>
                          </Button>
                        </div>

                        <span className="hidden md:flex justify-end text-slate-400">
                          {isOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                        </span>
                      </div>

                      {/* ── Expanded Details Panel ── */}
                      {isOpen && (
                        <div className="px-4 pb-4 pt-1 flex flex-col gap-3">
                          {/* Inventory, Pipeline & Master Specs Strip */}
                          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                            <div className="rounded-lg border border-slate-200 bg-white p-2.5">
                              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1 flex items-center gap-1">
                                <Warehouse size={11} /> Godown Stock Breakdown
                              </div>
                              {item.godownStocks.length === 0 ? (
                                <div className="text-xs text-rose-600 font-medium">Zero stock in all Own godowns</div>
                              ) : (
                                <div className="flex flex-wrap gap-1.5">
                                  {item.godownStocks.map(g => (
                                    <span
                                      key={g.godownId}
                                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium border ${
                                        g.available > 0 ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-rose-50 text-rose-700 border-rose-200'
                                      }`}
                                    >
                                      {g.godownName}: <strong>{formatQty(g.available)} {item.unit}</strong>
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>

                            <div className="rounded-lg border border-slate-200 bg-white p-2.5">
                              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1 flex items-center gap-1">
                                <Truck size={11} /> Purchase Pipeline
                              </div>
                              <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-600 tabular-nums">
                                <span>Indent Pending: <strong>{formatQty(item.pipeline.orderPendingQty)}</strong></span>
                                <span>Approval Pending: <strong>{formatQty(item.pipeline.pendingApprovalQty)}</strong></span>
                                <span>Approved PO: <strong className="text-emerald-700">{formatQty(item.pipeline.approvedQty)}</strong></span>
                                <span>In Transit: <strong className="text-sky-700">{formatQty(item.incomingQty)}</strong></span>
                              </div>
                            </div>

                            <div className="rounded-lg border border-slate-200 bg-white p-2.5">
                              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1 flex items-center gap-1">
                                <Scale size={11} /> Product Specs &amp; Production Math
                              </div>
                              <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-600 tabular-nums">
                                <span>Formula: <strong>{formatQty(item.totalDemand)} − {formatQty(item.availableStock)}{includeInTransit && item.incomingQty > 0 ? ` − ${formatQty(item.incomingQty)}` : ''} = {formatQty(item.minProductionQty)} {item.unit}</strong></span>
                                {item.leadTime != null && <span>Lead Time: <strong>{item.leadTime}d</strong></span>}
                                {item.safetyFactor != null && <span>Safety Factor: <strong>{item.safetyFactor}</strong></span>}
                              </div>
                            </div>
                          </div>

                          {/* Order-by-Order Breakdown Table */}
                          <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
                            <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-600">
                                Order-wise Allocation &amp; Shortage ({item.lines.length} line{item.lines.length !== 1 ? 's' : ''})
                              </span>
                              <span className="text-[11px] text-slate-400">
                                Priority: {sortPriority === 'oldest' ? 'Oldest First (FIFO)' : sortPriority === 'smallest' ? 'Smallest Qty First' : 'Largest Qty First'}
                              </span>
                            </div>
                            <div className="overflow-x-auto">
                              <table className="w-full text-xs">
                                <thead className="bg-slate-50/60 border-b border-slate-100 text-[10px] uppercase text-slate-500">
                                  <tr>
                                    <th className="px-3 py-2 text-left">Order No.</th>
                                    <th className="px-3 py-2 text-left">Date</th>
                                    <th className="px-3 py-2 text-left">Party</th>
                                    <th className="px-3 py-2 text-left">Godown</th>
                                    <th className="px-3 py-2 text-right">Ordered</th>
                                    <th className="px-3 py-2 text-right">Dispatched</th>
                                    <th className="px-3 py-2 text-right">Planned (Pend.)</th>
                                    <th className="px-3 py-2 text-right">Unplanned</th>
                                    <th className="px-3 py-2 text-right">Open Demand</th>
                                    <th className="px-3 py-2 text-right">Stock Covered</th>
                                    <th className="px-3 py-2 text-right">Shortage (Produce)</th>
                                    <th className="px-3 py-2 text-left">Status</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100">
                                  {item.lines.map(l => (
                                    <tr key={l.itemId} className="hover:bg-slate-50/70">
                                      <td className="px-3 py-2 font-semibold text-slate-800 whitespace-nowrap">{l.orderNumber}</td>
                                      <td className="px-3 py-2 text-slate-500 whitespace-nowrap">
                                        {fmtDate(l.orderDate)}
                                        {l.daysPending > 0 && <span className="ml-1 text-[10px] text-amber-600">({l.daysPending}d)</span>}
                                      </td>
                                      <td className="px-3 py-2 font-medium text-slate-700">{l.partyName}</td>
                                      <td className="px-3 py-2 text-slate-600 whitespace-nowrap">
                                        {l.godownName
                                          ? l.godownName
                                          : l.planGodownIds?.length > 0
                                          ? l.planGodownIds.map(gid => godownNameMap.get(gid)).filter(Boolean).join(', ')
                                          : item.assignedGodowns?.length > 0
                                          ? `${item.assignedGodowns.map(g => g.godownName).join(', ')} (Prod)`
                                          : 'Any'}
                                      </td>
                                      <td className="px-3 py-2 text-right tabular-nums text-slate-500">{formatQty(l.effectiveQty)}</td>
                                      <td className="px-3 py-2 text-right tabular-nums text-slate-400">{formatQty(l.dispatchedTxnQty)}</td>
                                      <td className="px-3 py-2 text-right tabular-nums text-blue-600">{formatQty(l.plannedPendingQty)}</td>
                                      <td className="px-3 py-2 text-right tabular-nums text-slate-700">{formatQty(l.unplannedQty)}</td>
                                      <td className="px-3 py-2 text-right tabular-nums font-semibold text-slate-800">{formatQty(l.openDemand)} {l.unit}</td>
                                      <td className="px-3 py-2 text-right tabular-nums font-semibold text-emerald-700">{formatQty(l.coveredByStock)}</td>
                                      <td className="px-3 py-2 text-right tabular-nums font-bold text-rose-600">
                                        {l.shortageQty > 0 ? `${formatQty(l.shortageQty)} ${l.unit}` : '0'}
                                      </td>
                                      <td className="px-3 py-2">
                                        <StatusPill status={l.lineStatus} metaMap={LINE_STATUS_META} />
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      ) : (
        /* ── Party / Order-wise View ── */
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          {visibleParties.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-400">
              No parties match the current filters.
            </div>
          ) : (
            <>
              <div className="hidden md:grid md:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))_minmax(0,1fr)_minmax(0,1fr)_24px] gap-3 px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-[11px] font-semibold text-slate-500 uppercase tracking-wide items-center">
                <div>Party / Customer</div>
                <div className="text-right">Open Demand</div>
                <div className="text-right">Covered By Stock</div>
                <div className="text-right">Production Needed</div>
                <div className="text-right">Blocked Value</div>
                <div>Status</div>
                <div />
              </div>

              <div className="divide-y divide-slate-100">
                {visibleParties.map(p => {
                  const key = `party:${p.partyName}`;
                  const isOpen = expanded.has(key);
                  return (
                    <div key={key} className={isOpen ? 'bg-slate-50/70' : ''}>
                      <div
                        onClick={() => toggleExpand(key)}
                        className="cursor-pointer px-4 py-3 hover:bg-slate-50 flex flex-col gap-3 md:grid md:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))_minmax(0,1fr)_minmax(0,1fr)_24px] md:gap-3 md:items-center"
                      >
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-slate-800">{p.partyName}</div>
                          <div className="text-[11px] text-slate-400">
                            {p.orderCount} order{p.orderCount !== 1 ? 's' : ''} · {p.shortItemCount} short item{p.shortItemCount !== 1 ? 's' : ''} (of {p.itemCount}) · Oldest {fmtDate(p.oldestOrderDate)}
                          </div>
                        </div>
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 md:contents">
                          <Metric label="Open Demand" value={formatQty(p.totalDemand)} />
                          <Metric label="Covered" value={formatQty(p.stockCovered)} className="text-emerald-700" />
                          <Metric label="Shortage" value={formatQty(p.shortageQty)} className={p.shortageQty > 0 ? 'text-rose-700 font-bold' : 'text-emerald-600'} />
                          <Metric label="Blocked Value" value={p.blockedValue > 0 ? fmtCurrency(p.blockedValue) : '—'} className="text-slate-600" />
                        </div>
                        <div><StatusPill status={p.status} metaMap={LINE_STATUS_META} /></div>
                        <span className="hidden md:flex justify-end text-slate-400">
                          {isOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                        </span>
                      </div>

                      {isOpen && (
                        <div className="px-4 pb-4">
                          <div className="rounded-lg border border-slate-200 bg-white overflow-x-auto">
                            <table className="w-full text-xs">
                              <thead className="bg-slate-50 border-b border-slate-200 text-[10px] uppercase text-slate-500">
                                <tr>
                                  <th className="px-3 py-2 text-left">Product</th>
                                  <th className="px-3 py-2 text-left">Order No.</th>
                                  <th className="px-3 py-2 text-left">Date</th>
                                  <th className="px-3 py-2 text-right">Open Demand</th>
                                  <th className="px-3 py-2 text-right">Covered By Stock</th>
                                  <th className="px-3 py-2 text-right">Shortage (Produce)</th>
                                  <th className="px-3 py-2 text-left">Status</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100">
                                {p.lines.map(l => (
                                  <tr key={l.itemId}>
                                    <td className="px-3 py-2 font-semibold text-slate-800">{l.productName}</td>
                                    <td className="px-3 py-2 text-slate-600">{l.orderNumber}</td>
                                    <td className="px-3 py-2 text-slate-500">{fmtDate(l.orderDate)}</td>
                                    <td className="px-3 py-2 text-right tabular-nums">{formatQty(l.openDemand)} {l.unit}</td>
                                    <td className="px-3 py-2 text-right tabular-nums text-emerald-700 font-semibold">{formatQty(l.coveredByStock)}</td>
                                    <td className="px-3 py-2 text-right tabular-nums text-rose-600 font-bold">
                                      {l.shortageQty > 0 ? `${formatQty(l.shortageQty)} ${l.unit}` : '0'}
                                    </td>
                                    <td className="px-3 py-2"><StatusPill status={l.lineStatus} metaMap={LINE_STATUS_META} /></td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      {/* ── Modals ── */}
      <ProductImsModal product={imsProduct} onClose={() => setImsProduct(null)} />

      <ProductionPrintModal
        isOpen={printOpen}
        onClose={() => setPrintOpen(false)}
        items={printableItems}
        locationName={activeLocationName}
        includeInTransit={includeInTransit}
        demandScope={demandScope}
      />

      <RecordProductionModal
        isOpen={!!recordModalItems}
        onClose={() => setRecordModalItems(null)}
        items={recordModalItems || []}
        ownGodowns={locations}
        defaultGodownId={!isAllMode && !isUnassignedMode ? activeLocation : ''}
        user={user}
        onSuccess={handleProductionRecorded}
      />
    </div>
  );
};

export default ProductionPlanning;
