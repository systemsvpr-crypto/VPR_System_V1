import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Warehouse, Users, Package, Truck, CheckCircle2, Search, Download, RefreshCw,
  RotateCcw, ChevronDown, ChevronRight, PencilLine, Hand, PauseCircle, Boxes,
  ClipboardList, Calendar, Printer, Layers, PackageX,
} from 'lucide-react';
import { format } from 'date-fns';
import toast from 'react-hot-toast';
import { getAllOrderItemsForDispatch } from '../../../services/salesService';
import { getAllProductStock } from '../../../services/masterService';
import { getInTransitAawakDeliveries, getPendingDeliveryItemsForPlanning, getPackagingSize } from '../../../services/purchaseService';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { sanitizeQtyInput, roundQty, formatQty } from '@/lib/qty';
import { useConfirm } from '@/hooks/useConfirm';
import DispatchSlipModal from './DispatchSlipModal';
import SmartDispatchModal from './SmartDispatchModal';
import FormatMenu from '@/components/FormatMenu';
import { downloadTable } from '@/lib/spreadsheetIO';

const OVERRIDES_KEY = 'smart_dispatch_overrides';
const PARTY_TYPES_KEY = 'smart_dispatch_party_types';
const ALL_LOCATIONS = 'ALL';

const DISPATCH_TYPES = [
  { value: 'planned', label: 'Planned Dispatch' },
  { value: 'self_pickup', label: 'Self Pickup' },
  { value: 'hold', label: 'Hold' },
];

const STATUS_META = {
  full:    { label: 'Fully Dispatched', pill: 'bg-emerald-50 text-emerald-700 border-emerald-100' },
  partial: { label: 'Partial',          pill: 'bg-amber-50 text-amber-700 border-amber-100' },
  none:    { label: 'Not Dispatched',   pill: 'bg-red-50 text-red-600 border-red-100' },
};

const AVATAR_COLORS = ['bg-sky-600', 'bg-emerald-600', 'bg-violet-600', 'bg-amber-500', 'bg-rose-500', 'bg-teal-600', 'bg-indigo-600', 'bg-pink-600'];

// localStorage can be unavailable (private mode, blocked site data) — the
// plan must still work, it just won't remember edits across reloads.
const readStore = (key) => {
  try { return JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch { return {}; }
};
const writeStore = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
};

const initials = (name) =>
  String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
const avatarColor = (name) => {
  let h = 0;
  for (const ch of String(name || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
};
const fmtDate = (d) => (d ? format(new Date(d), 'dd MMM yy') : '—');

const StatusPill = ({ status }) => {
  const meta = STATUS_META[status] || STATUS_META.none;
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium border whitespace-nowrap ${meta.pill}`}>
      {meta.label}
    </span>
  );
};

const statusOf = (suggested, pending) => {
  if (pending > 0 && suggested >= pending) return 'full';
  if (suggested > 0) return 'partial';
  return 'none';
};

// Oldest order first, then the smaller batch first.
const comparePriority = (a, b) => {
  const da = new Date(a.orderDate || 0) - new Date(b.orderDate || 0);
  if (da !== 0) return da;
  return a.remaining - b.remaining;
};

/* ──────────────────────────────────────────────────────────
   Allocation engine — pure, so the same logic backs the
   on-screen plan and the "Export All Locations" file.
────────────────────────────────────────────────────────── */
// Orders no longer carry a godown (it's picked in Dispatch Completed), so a
// line without one is a candidate at every location; older orders that still
// have a godown stay with that one.
const lineAtLocation = (line, locationId) => !line.godownId || line.godownId === locationId;

const getGodownsWithStock = (productId, stockMap, locations = [], excludeLocationId = null) =>
  locations
    .filter(loc => loc.godown_id !== excludeLocationId)
    .map(loc => ({
      godownId: loc.godown_id,
      godownName: loc.name,
      available: roundQty(Math.max(0, stockMap[productId]?.[loc.godown_id] ?? 0)),
    }))
    .filter(g => g.available > 0)
    .sort((a, b) => (b.available - a.available) || a.godownName.localeCompare(b.godownName));

const allocateProductLines = ({ sorted, overrides, getLeft, consume, getNoStockReason }) => {
  const rankOf = new Map(sorted.map((l, i) => [l.itemId, i + 1]));
  const result = new Map();

  // 1. Manual edits are honoured first — recalculation never overwrites
  //    them — but still can't exceed what's physically in the godown(s).
  sorted.filter(l => overrides[l.itemId] !== undefined).forEach(l => {
    const wanted = Math.min(roundQty(overrides[l.itemId]), l.remaining);
    const canTake = roundQty(Math.max(0, Math.min(wanted, getLeft(l))));
    const allocations = canTake > 0 ? consume(l, canTake) : [];
    const qty = roundQty(allocations.reduce((s, a) => s + a.qty, 0));
    const capped = qty < wanted;
    result.set(l.itemId, {
      suggested: qty,
      manual: true,
      capped,
      godownAllocations: allocations,
      reason: capped
        ? `Manually edited to ${formatQty(wanted)} — capped at ${formatQty(qty)} (only that much stock left)`
        : 'Manually edited by user',
    });
  });

  // 2. Oldest first, smaller batch first: fully cover every order that fits.
  const skipped = [];
  sorted.filter(l => !result.has(l.itemId)).forEach(l => {
    if (getLeft(l) >= l.remaining) {
      const allocations = consume(l, l.remaining);
      const rank = rankOf.get(l.itemId);
      result.set(l.itemId, {
        suggested: l.remaining,
        manual: false,
        godownAllocations: allocations,
        reason: rank === 1
          ? `Oldest order (${fmtDate(l.orderDate)}) — given first priority`
          : `Priority #${rank} (ordered ${fmtDate(l.orderDate)}) — stock available`,
      });
    } else {
      skipped.push(l);
    }
  });

  // 3. Whatever stock is left is split partially among the bigger orders.
  skipped.forEach(l => {
    const canTake = roundQty(Math.max(0, Math.min(getLeft(l), l.remaining)));
    const allocations = canTake > 0 ? consume(l, canTake) : [];
    const qty = roundQty(allocations.reduce((s, a) => s + a.qty, 0));
    let reason;
    if (qty > 0) reason = `Partial — only ${formatQty(qty)} ${l.unit} left after higher-priority orders; ${formatQty(l.remaining - qty)} short`;
    else if (!l.hasStock) reason = getNoStockReason(l);
    else reason = 'Stock used up by older / smaller orders';
    result.set(l.itemId, { suggested: qty, manual: false, godownAllocations: allocations, reason });
  });

  return result;
};

const buildPartyGroups = (lines, extraByParty = null) => {
  const partyMap = new Map();
  lines.forEach(l => {
    if (!partyMap.has(l.partyName)) partyMap.set(l.partyName, []);
    partyMap.get(l.partyName).push(l);
  });
  return [...partyMap.entries()].map(([partyName, pl]) => {
    const pending = roundQty(pl.reduce((s, l) => s + l.remaining, 0));
    const suggested = roundQty(pl.reduce((s, l) => s + l.suggested, 0));
    const status = pl.every(l => l.status === 'full') ? 'full' : suggested > 0 ? 'partial' : 'none';
    const extra = extraByParty?.get(partyName);
    return {
      partyName,
      lines: [...pl].sort(comparePriority),
      itemCount: new Set(pl.map(l => l.productId)).size,
      orderCount: new Set(pl.map(l => l.orderNumber)).size,
      pending,
      suggested,
      balance: roundQty(pending - suggested),
      status,
      hasManual: pl.some(l => l.manual),
      oldest: pl.reduce((m, l) => (!m || new Date(l.orderDate) < new Date(m) ? l.orderDate : m), null),
      noStockCount: extra?.count || 0,
      noStockQty: extra?.qty || 0,
    };
  }).sort((a, b) => new Date(a.oldest || 0) - new Date(b.oldest || 0));
};

const finalizePlan = ({ allocated, excluded, items }) => {
  const inStockLines = allocated.filter(l => l.hasStock);
  const noStockLines = allocated.filter(l => !l.hasStock);

  const noStockByParty = new Map();
  noStockLines.forEach(l => {
    const prev = noStockByParty.get(l.partyName) || { count: 0, qty: 0 };
    noStockByParty.set(l.partyName, {
      count: prev.count + 1,
      qty: roundQty(prev.qty + l.remaining),
    });
  });

  const parties = buildPartyGroups(allocated, noStockByParty);
  const inStockParties = buildPartyGroups(inStockLines, noStockByParty);
  const noStockParties = buildPartyGroups(noStockLines);

  const sortedItems = [...items].sort((a, b) => a.productName.localeCompare(b.productName));
  const inStockItems = [];
  const noStockItems = [];

  sortedItems.forEach(item => {
    const itemInStockLines = item.lines.filter(l => l.hasStock);
    const itemNoStockLines = item.lines.filter(l => !l.hasStock);
    if (item.available > 0 && itemInStockLines.length > 0) {
      inStockItems.push({
        ...item,
        lines: itemInStockLines,
        parties: [...new Set(itemInStockLines.map(l => l.partyName))],
        remainingOrders: itemInStockLines.filter(l => l.balance > 0).length,
        remainingQty: roundQty(itemInStockLines.reduce((s, l) => s + l.balance, 0)),
      });
    }
    if (itemNoStockLines.length > 0) {
      noStockItems.push({
        ...item,
        lines: itemNoStockLines,
        parties: [...new Set(itemNoStockLines.map(l => l.partyName))],
        remainingOrders: itemNoStockLines.length,
        remainingQty: roundQty(itemNoStockLines.reduce((s, l) => s + l.remaining, 0)),
      });
    }
  });

  const totalPending = roundQty(allocated.reduce((s, l) => s + l.remaining, 0));
  const inStockPending = roundQty(inStockLines.reduce((s, l) => s + l.remaining, 0));
  const noStockQty = roundQty(noStockLines.reduce((s, l) => s + l.remaining, 0));
  const totalSuggested = roundQty(allocated.reduce((s, l) => s + l.suggested, 0));
  const availableStock = roundQty(inStockItems.reduce((s, i) => s + i.available, 0));
  const stockRemaining = roundQty(inStockItems.reduce((s, i) => s + i.balanceStock, 0));
  const orderKeys = new Map();
  allocated.forEach(l => {
    const prev = orderKeys.get(l.orderNumber);
    orderKeys.set(l.orderNumber, prev === undefined ? l.status === 'full' : prev && l.status === 'full');
  });
  const fullyDispatchedOrders = [...orderKeys.values()].filter(Boolean).length;

  return {
    allocated,
    parties,
    inStockParties,
    noStockParties,
    items: sortedItems,
    inStockItems,
    noStockItems,
    excluded,
    totals: {
      parties: parties.length,
      inStockParties: inStockParties.length,
      noStockParties: noStockParties.length,
      noStockCount: noStockLines.length,
      noStockQty,
      inStockPending,
      availableStock,
      stockRemaining,
      pending: totalPending,
      suggested: totalSuggested,
      remaining: roundQty(totalPending - totalSuggested),
      pct: totalPending > 0 ? Math.round((totalSuggested / totalPending) * 100) : 0,
      orders: orderKeys.size,
      fullyDispatchedOrders,
      partialOrders: orderKeys.size - fullyDispatchedOrders,
      manualEdits: allocated.filter(l => l.manual).length,
    },
  };
};

const computePlan = ({ lines, locationId, locationName, stockMap, inTransitMap = new Map(), overrides, partyTypes, locations = [] }) => {
  const locLines = lines.filter(l => lineAtLocation(l, locationId));
  const planned = [];
  const excluded = [];
  locLines.forEach(l => ((partyTypes[l.partyName] || 'planned') === 'planned' ? planned : excluded).push(l));

  const byProduct = new Map();
  planned.forEach(l => {
    if (!byProduct.has(l.productId)) byProduct.set(l.productId, []);
    byProduct.get(l.productId).push(l);
  });

  const allocated = [];
  const items = [];

  byProduct.forEach((productLines, productId) => {
    const available = roundQty(Math.max(0, stockMap[productId]?.[locationId] ?? 0));
    const otherGodowns = getGodownsWithStock(productId, stockMap, locations, locationId);
    const inTransit = inTransitMap.get(`${productId}_${locationId}`) || inTransitMap.get(String(productId)) || null;
    const recvQty = inTransit?.totalQty || 0;
    const recvDate = inTransit?.earliestDate || null;
    const inTransitLifts = inTransit?.deliveries || [];

    const sorted = [...productLines].sort(comparePriority).map(l => ({ ...l, hasStock: available > 0 }));
    let left = available;

    const result = allocateProductLines({
      sorted,
      overrides,
      getLeft: () => left,
      consume: (_l, qty) => {
        const taken = roundQty(Math.min(left, qty));
        left = roundQty(left - taken);
        return taken > 0 ? [{ godownId: locationId, godownName: locationName, qty: taken }] : [];
      },
      getNoStockReason: () => `No stock of this item at ${locationName}`,
    });

    const productAllocated = sorted.map(l => {
      const r = result.get(l.itemId);
      const balance = roundQty(l.remaining - r.suggested);
      return {
        ...l,
        ...r,
        availableStock: available,
        balance,
        status: statusOf(r.suggested, l.remaining),
        recvQty,
        recvDate,
        inTransitLifts,
        otherGodowns,
      };
    });
    allocated.push(...productAllocated);

    const suggested = roundQty(productAllocated.reduce((s, l) => s + l.suggested, 0));
    items.push({
      productId,
      productName: sorted[0].productName,
      unit: sorted[0].unit,
      available,
      godownStocks: available > 0 ? [{ godownId: locationId, godownName: locationName, available }] : [],
      otherGodowns,
      inTransitQty: recvQty,
      inTransitDate: recvDate,
      inTransitLifts,
      suggested,
      balanceStock: roundQty(available - suggested),
      parties: [...new Set(sorted.map(l => l.partyName))],
      remainingOrders: productAllocated.filter(l => l.balance > 0).length,
      remainingQty: roundQty(productAllocated.reduce((s, l) => s + l.balance, 0)),
      lines: productAllocated,
    });
  });

  return finalizePlan({ allocated, excluded, items });
};

const computeAllLocationsPlan = ({ lines, locations, stockMap, inTransitMap = new Map(), overrides, partyTypes }) => {
  const planned = [];
  const excluded = [];
  lines.forEach(l => ((partyTypes[l.partyName] || 'planned') === 'planned' ? planned : excluded).push(l));

  const byProduct = new Map();
  planned.forEach(l => {
    if (!byProduct.has(l.productId)) byProduct.set(l.productId, []);
    byProduct.get(l.productId).push(l);
  });

  const allocated = [];
  const items = [];

  byProduct.forEach((productLines, productId) => {
    const locStocks = getGodownsWithStock(productId, stockMap, locations);
    const totalAvailable = roundQty(locStocks.reduce((s, g) => s + g.available, 0));
    const leftByLoc = new Map(locStocks.map(g => [g.godownId, g.available]));

    const inTransit = inTransitMap.get(String(productId)) || null;
    const recvQty = inTransit?.totalQty || 0;
    const recvDate = inTransit?.earliestDate || null;
    const inTransitLifts = inTransit?.deliveries || [];

    const eligibleGodownsForLine = (l) => (
      l.godownId ? locStocks.filter(g => g.godownId === l.godownId) : locStocks
    );
    const initialAvailForLine = (l) =>
      roundQty(eligibleGodownsForLine(l).reduce((s, g) => s + g.available, 0));

    const sorted = [...productLines]
      .sort(comparePriority)
      .map(l => ({ ...l, hasStock: initialAvailForLine(l) > 0 }));

    const getLeft = (l) =>
      roundQty(eligibleGodownsForLine(l).reduce((s, g) => s + (leftByLoc.get(g.godownId) || 0), 0));

    const consume = (l, qty) => {
      const candidates = eligibleGodownsForLine(l)
        .map(g => ({ ...g, left: leftByLoc.get(g.godownId) || 0 }))
        .filter(g => g.left > 0)
        .sort((a, b) => (b.left - a.left) || a.godownName.localeCompare(b.godownName));

      // Prefer fulfilling from a single godown when one can cover the full qty.
      const single = candidates.find(g => g.left >= qty);
      if (single) {
        leftByLoc.set(single.godownId, roundQty(single.left - qty));
        return [{ godownId: single.godownId, godownName: single.godownName, qty }];
      }

      const allocations = [];
      let need = qty;
      for (const g of candidates) {
        if (need <= 0) break;
        const take = roundQty(Math.min(g.left, need));
        if (take > 0) {
          leftByLoc.set(g.godownId, roundQty(g.left - take));
          allocations.push({ godownId: g.godownId, godownName: g.godownName, qty: take });
          need = roundQty(need - take);
        }
      }
      return allocations;
    };

    const result = allocateProductLines({
      sorted,
      overrides,
      getLeft,
      consume,
      getNoStockReason: (l) => (l.godownId ? 'No stock of this item at assigned godown' : 'No stock in any godown'),
    });

    const productAllocated = sorted.map(l => {
      const r = result.get(l.itemId);
      const balance = roundQty(l.remaining - r.suggested);
      return {
        ...l,
        ...r,
        availableStock: initialAvailForLine(l),
        balance,
        status: statusOf(r.suggested, l.remaining),
        recvQty,
        recvDate,
        inTransitLifts,
        otherGodowns: eligibleGodownsForLine(l),
      };
    });
    allocated.push(...productAllocated);

    const suggested = roundQty(productAllocated.reduce((s, l) => s + l.suggested, 0));
    items.push({
      productId,
      productName: sorted[0].productName,
      unit: sorted[0].unit,
      available: totalAvailable,
      godownStocks: locStocks,
      otherGodowns: locStocks,
      inTransitQty: recvQty,
      inTransitDate: recvDate,
      inTransitLifts,
      suggested,
      balanceStock: roundQty(totalAvailable - suggested),
      parties: [...new Set(sorted.map(l => l.partyName))],
      remainingOrders: productAllocated.filter(l => l.balance > 0).length,
      remainingQty: roundQty(productAllocated.reduce((s, l) => s + l.balance, 0)),
      lines: productAllocated,
    });
  });

  return finalizePlan({ allocated, excluded, items });
};

/* ─── CSV export ─────────────────────────────────────────── */
// always Excel (.xlsx).
const downloadCsv = (rows, filename, fileFormat = 'xlsx', sheetName = 'Sheet1') =>
  downloadTable({ rows: rows.map(r => r.map(c => c ?? '')), filename, format: fileFormat, sheetName });

const planToCsvRows = (plan, locationName, includeGodown = false) => {
  const rows = [
    [`Location: ${locationName}`],
    includeGodown
      ? ['Party', 'Item', 'Order No.', 'Unit', 'Godown(s)', 'Pending Qty', 'Recv Qty (In Transit)', 'Recv Date', 'Dispatch Qty', 'Balance Qty', 'Manually Edited']
      : ['Party', 'Item', 'Order No.', 'Unit', 'Pending Qty', 'Recv Qty (In Transit)', 'Recv Date', 'Dispatch Qty', 'Balance Qty', 'Manually Edited'],
  ];
  plan.parties.forEach(p => {
    const dispatchLines = p.lines.filter(l => l.suggested > 0 || l.remaining > 0);
    if (dispatchLines.length === 0) return;
    dispatchLines.forEach(l => {
      const godownsText = (l.godownAllocations || []).map(g => `${g.godownName} (${formatQty(g.qty)})`).join(', ');
      rows.push(
        includeGodown
          ? [
              p.partyName, l.productName, l.orderNumber, l.unit, godownsText, l.remaining,
              l.recvQty > 0 ? l.recvQty : '', l.recvDate ? fmtDate(l.recvDate) : '',
              l.suggested, l.balance, l.manual ? 'Yes' : '',
            ]
          : [
              p.partyName, l.productName, l.orderNumber, l.unit, l.remaining,
              l.recvQty > 0 ? l.recvQty : '', l.recvDate ? fmtDate(l.recvDate) : '',
              l.suggested, l.balance, l.manual ? 'Yes' : '',
            ]
      );
    });
    const partyTotal = roundQty(p.lines.filter(l => l.suggested > 0).reduce((s, l) => s + l.suggested, 0));
    rows.push(
      includeGodown
        ? ['', `Total — ${p.partyName}`, '', '', '', '', '', '', partyTotal, '', '']
        : ['', `Total — ${p.partyName}`, '', '', '', '', '', partyTotal, '', '']
    );
  });
  rows.push([]);
  rows.push(['Item-wise Summary']);
  rows.push(['Item', 'Unit', 'Available Stock', 'In-Transit Recv Qty', 'In-Transit Recv Date', 'Dispatch Qty', 'Balance Stock', 'Remaining Orders']);
  plan.items.forEach(i => rows.push([
    i.productName, i.unit, i.available,
    i.inTransitQty > 0 ? i.inTransitQty : '', i.inTransitDate ? fmtDate(i.inTransitDate) : '',
    i.suggested, i.balanceStock, i.remainingOrders,
  ]));
  rows.push([]);
  rows.push(['Grand Total Dispatch', '', '', '', '', plan.totals.suggested]);
  rows.push([]);
  return rows;
};

/* ─── small UI pieces ────────────────────────────────────── */
// Column templates — rows stack as cards below md and line up as a table above it.
const PARTY_COLS = 'md:grid-cols-[minmax(0,2.2fr)_repeat(3,minmax(0,1fr))_minmax(0,1.1fr)_140px_20px]';
const ITEM_COLS = 'md:grid-cols-[minmax(0,2fr)_repeat(4,minmax(0,1fr))_minmax(0,1.1fr)_20px]';
const LINE_COLS = 'md:grid-cols-[minmax(0,1.4fr)_minmax(0,0.85fr)_minmax(0,0.9fr)_minmax(0,0.75fr)_minmax(0,0.8fr)_minmax(0,0.9fr)_minmax(0,0.85fr)_minmax(0,0.75fr)_minmax(0,1fr)]';

const StatCard = ({ icon: Icon, label, value, sub, tone }) => {
  const tones = {
    blue:    'bg-blue-50 text-blue-600',
    emerald: 'bg-emerald-50 text-emerald-600',
    indigo:  'bg-indigo-50 text-indigo-600',
    amber:   'bg-amber-50 text-amber-600',
  };
  return (
    <div className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white p-3 sm:p-4">
      <div className={`w-9 h-9 sm:w-10 sm:h-10 rounded-lg flex items-center justify-center shrink-0 ${tones[tone]}`}>
        <Icon size={18} />
      </div>
      <div className="min-w-0">
        <div className="text-[11px] text-slate-500 leading-tight">{label}</div>
        <div className="text-lg sm:text-xl font-bold text-slate-800 tabular-nums leading-tight">{value}</div>
        {sub && <div className="text-[10px] text-slate-400 leading-tight">{sub}</div>}
      </div>
    </div>
  );
};

const PartyAvatar = ({ name }) => (
  <span className={`w-8 h-8 rounded-full ${avatarColor(name)} text-white text-[11px] font-semibold flex items-center justify-center shrink-0`}>
    {initials(name)}
  </span>
);

const DispatchTypeSelect = ({ value, onChange, className = '' }) => (
  <select
    value={value}
    onClick={e => e.stopPropagation()}
    onChange={e => onChange(e.target.value)}
    className={`h-8 px-2 text-xs rounded-md border border-slate-200 bg-white text-slate-600 focus:outline-none focus:ring-2 focus:ring-primary/30 ${className}`}
  >
    {DISPATCH_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
  </select>
);

// A number cell: shows its own label on mobile (where there's no header row).
const Metric = ({ label, value, className = 'text-slate-700' }) => (
  <div className="min-w-0 md:text-right">
    <div className="text-[10px] text-slate-400 uppercase tracking-wide md:hidden">{label}</div>
    <div className={`text-sm font-semibold tabular-nums ${className}`}>{value}</div>
  </div>
);

const HeaderRow = ({ cols, labels }) => (
  <div className={`hidden md:grid ${cols} gap-3 px-4 py-2.5 bg-slate-50 border-b border-slate-200`}>
    {labels.map((l, i) => (
      <div key={i} className={`text-[11px] font-semibold text-slate-500 uppercase tracking-wide ${l.right ? 'text-right' : ''}`}>{l.text}</div>
    ))}
  </div>
);

/* ──────────────────────────────────────────────────────────
   Main component
────────────────────────────────────────────────────────── */
const SmartDispatchPlanning = ({ godowns, user, onDispatched }) => {
  const confirm = useConfirm();
  const [rawItems, setRawItems] = useState([]);
  const [stockRows, setStockRows] = useState([]);
  const [inTransitDeliveries, setInTransitDeliveries] = useState([]);
  const [pendingDeliveryItems, setPendingDeliveryItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState(null);

  const [activeLocation, setActiveLocation] = useState(ALL_LOCATIONS);
  const [viewMode, setViewMode] = useState('party'); // 'party' | 'item'
  const [search, setSearch] = useState('');
  const [itemFilter, setItemFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [expanded, setExpanded] = useState(new Set());
  const [noStockExpanded, setNoStockExpanded] = useState(true);
  const [showSlipModal, setShowSlipModal] = useState(false);
  const [selected, setSelected] = useState(() => new Set()); // order item ids ticked for dispatch
  const [showDispatchModal, setShowDispatchModal] = useState(false);
  // Default dispatch date for the Dispatch popup and the printed slips (each row can still be changed there).
  const [dispatchDate, setDispatchDate] = useState(() => format(new Date(), 'yyyy-MM-dd'));

  const [overrides, setOverrides] = useState(() => readStore(OVERRIDES_KEY));
  const [partyTypes, setPartyTypes] = useState(() => readStore(PARTY_TYPES_KEY));
  const [editDrafts, setEditDrafts] = useState({}); // raw text while typing

  useEffect(() => { writeStore(OVERRIDES_KEY, overrides); }, [overrides]);
  useEffect(() => { writeStore(PARTY_TYPES_KEY, partyTypes); }, [partyTypes]);

  const loadData = useCallback(async (silent = false) => {
    silent ? setRefreshing(true) : setLoading(true);
    try {
      const [data, stock, inTransit, pendingDelivery] = await Promise.all([
        getAllOrderItemsForDispatch(),
        getAllProductStock().catch(() => []),
        getInTransitAawakDeliveries().catch(() => []),
        getPendingDeliveryItemsForPlanning().catch(() => []),
      ]);
      setRawItems(data || []);
      setStockRows(stock || []);
      setInTransitDeliveries(inTransit || []);
      setPendingDeliveryItems(pendingDelivery || []);
      setLastUpdated(new Date());
    } catch {
      toast.error('Failed to load dispatch data');
    }
    silent ? setRefreshing(false) : setLoading(false);
  }, []);

  useEffect(() => { loadData(); }, [loadData]);

  // Stock changes elsewhere (production, purchase receipts) — re-pull when
  // the user comes back to this tab so the suggestions stay current.
  useEffect(() => {
    const onFocus = () => loadData(true);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [loadData]);

  const locations = useMemo(() =>
    (godowns || [])
      .filter(g => g.is_active !== false && (g.godown_type || 'Own') === 'Own')
      .sort((a, b) => a.name.localeCompare(b.name)),
    [godowns],
  );

  const stockMap = useMemo(() => {
    const map = {};
    stockRows.forEach(s => {
      if (!map[s.product_id]) map[s.product_id] = {};
      map[s.product_id][s.godown_id] = (map[s.product_id][s.godown_id] || 0) + (Number(s.current_stock) || 0);
    });
    return map;
  }, [stockRows]);

  const inTransitMap = useMemo(() => {
    const map = new Map();

    const addEntry = (prodId, godownId, qty, date, meta) => {
      if (!prodId || qty <= 0) return;
      if (godownId) {
        const locKey = `${prodId}_${godownId}`;
        if (!map.has(locKey)) {
          map.set(locKey, { totalQty: 0, earliestDate: null, dates: [], deliveries: [] });
        }
        const entry = map.get(locKey);
        entry.totalQty = roundQty(entry.totalQty + qty);
        if (date) {
          entry.dates.push(date);
          if (!entry.earliestDate || new Date(date) < new Date(entry.earliestDate)) {
            entry.earliestDate = date;
          }
        }
        entry.deliveries.push(meta);
      }

      const prodKey = String(prodId);
      if (!map.has(prodKey)) {
        map.set(prodKey, { totalQty: 0, earliestDate: null, dates: [], deliveries: [] });
      }
      const prodEntry = map.get(prodKey);
      prodEntry.totalQty = roundQty(prodEntry.totalQty + qty);
      if (date) {
        prodEntry.dates.push(date);
        if (!prodEntry.earliestDate || new Date(date) < new Date(prodEntry.earliestDate)) {
          prodEntry.earliestDate = date;
        }
      }
      prodEntry.deliveries.push(meta);
    };

    // 1. Aawak Details (In Transit)
    (inTransitDeliveries || []).forEach(del => {
      const prodId = del.purchase_indent_items?.product_id;
      if (!prodId) return;
      const godownId = del.purchase_delivery_godowns?.[0]?.godown_id || del.purchase_indent_items?.approved_godown_id || '';

      let qty = 0;
      if (del.received_quantity != null && Number(del.received_quantity) > 0) {
        qty = Number(del.received_quantity);
      } else {
        const unit = (del.purchase_indent_items?.products?.unit || '').toLowerCase();
        const fallback = unit === 'kg' ? del.dispatch_qty_kg : del.dispatch_qty_bag;
        qty = Number(fallback || del.dispatch_qty_bag || del.dispatch_qty_kg || 0);
      }

      const date = del.receiving_date || del.expected_delivery_date || del.delivery_date || null;
      addEntry(prodId, godownId, qty, date, { ...del, _source: 'aawak_in_transit' });
    });

    // 2. Delivery Section (Pending)
    (pendingDeliveryItems || []).forEach(item => {
      const prodId = item.product_id;
      if (!prodId) return;
      const godownId = item.approved_godown_id || '';
      const qty = Number(item.remaining_alloc_qty ?? item.remaining_qty ?? 0);
      const date = item.expected_dispatch_date || item.planning_date || null;
      addEntry(prodId, godownId, qty, date, { ...item, _source: 'delivery_pending' });
    });

    return map;
  }, [inTransitDeliveries, pendingDeliveryItems]);

  /* ── pending order lines (same remaining-qty rule as Dispatch Planning) ── */
  const pendingLines = useMemo(() =>
    rawItems
      .filter(item => item.sales_orders?.process_type !== 'skip_delivered')
      .map(item => {
        const activePlans = (item.dispatch_plans || []).filter(p => p.dispatch_status !== 'Cancelled');
        const effectiveQty = Number(item.quantity) - Number(item.cancelled_quantity || 0);
        const planned = activePlans.reduce((s, p) => s + Number(p.quantity), 0);
        return {
          itemId: item.item_id,
          godownId: item.godown_id,
          productId: item.product_id,
          productName: item.products?.name || '—',
          unit: (item.products?.unit || '').toUpperCase(),
          unitPrice: Number(item.unit_price) || 0,
          packSize: getPackagingSize(item.products) || 0,
          partyName: item.sales_orders?.customers?.name || '—',
          orderNumber: item.sales_orders?.order_number || '—',
          orderDate: item.sales_orders?.order_date,
          remaining: roundQty(effectiveQty - planned),
        };
      })
      .filter(l => l.remaining > 0),
    [rawItems],
  );

  useEffect(() => {
    if (locations.length > 0 && activeLocation !== ALL_LOCATIONS && !locations.some(l => l.godown_id === activeLocation)) {
      setActiveLocation(ALL_LOCATIONS);
    }
  }, [locations, activeLocation]);

  useEffect(() => { setExpanded(new Set()); setItemFilter(''); }, [activeLocation, viewMode]);
  // Godown allocations differ per location tab, so a selection only holds for the tab it was made on.
  useEffect(() => { setSelected(new Set()); }, [activeLocation]);

  const isAllMode = activeLocation === ALL_LOCATIONS;
  const activeLocationName = isAllMode
    ? 'All Available'
    : (locations.find(l => l.godown_id === activeLocation)?.name || '');

  const plansByLocation = useMemo(() => {
    const map = new Map();
    locations.forEach(loc => {
      map.set(loc.godown_id, computePlan({
        lines: pendingLines,
        locationId: loc.godown_id,
        locationName: loc.name,
        stockMap,
        inTransitMap,
        overrides,
        partyTypes,
        locations,
      }));
    });
    return map;
  }, [pendingLines, locations, stockMap, inTransitMap, overrides, partyTypes]);

  const allPlan = useMemo(() => computeAllLocationsPlan({
    lines: pendingLines,
    locations,
    stockMap,
    inTransitMap,
    overrides,
    partyTypes,
  }), [pendingLines, locations, stockMap, inTransitMap, overrides, partyTypes]);

  const plan = isAllMode ? allPlan : (plansByLocation.get(activeLocation) || allPlan);

  const { godownsWithStock, godownsWithoutStock } = useMemo(() => {
    const withStock = [];
    const withoutStock = [];
    locations.forEach(loc => {
      const locPlan = plansByLocation.get(loc.godown_id);
      if ((locPlan?.inStockItems?.length || 0) > 0) withStock.push(loc);
      else withoutStock.push(loc);
    });
    return { godownsWithStock: withStock, godownsWithoutStock: withoutStock };
  }, [locations, plansByLocation]);

  /* ── filters ── */
  const term = search.trim().toLowerCase();
  const lineMatches = (l) =>
    (!itemFilter || String(l.productId) === itemFilter) && (!statusFilter || l.status === statusFilter);

  const filterParties = (partyList) => partyList
    .filter(p => !term || p.partyName.toLowerCase().includes(term) || p.lines.some(l => l.productName.toLowerCase().includes(term)))
    .filter(p => (!itemFilter && !statusFilter) || p.lines.some(lineMatches));

  const filterItems = (itemList) => itemList
    .filter(i => !itemFilter || String(i.productId) === itemFilter)
    .filter(i => !term || i.productName.toLowerCase().includes(term) || i.parties.some(p => p.toLowerCase().includes(term)))
    .filter(i => !statusFilter || i.lines.some(l => l.status === statusFilter));

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const visibleParties = useMemo(() => filterParties(plan.inStockParties), [plan, term, itemFilter, statusFilter]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const visibleNoStockParties = useMemo(
    () => (!statusFilter || statusFilter === 'none') ? filterParties(plan.noStockParties) : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [plan, term, itemFilter, statusFilter],
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const visibleItems = useMemo(() => filterItems(plan.inStockItems), [plan, term, itemFilter, statusFilter]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const visibleNoStockItems = useMemo(
    () => (!statusFilter || statusFilter === 'none') ? filterItems(plan.noStockItems) : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [plan, term, itemFilter, statusFilter],
  );

  const excludedByType = useMemo(() => {
    const groups = { self_pickup: new Map(), hold: new Map() };
    plan.excluded.forEach(l => {
      const type = partyTypes[l.partyName];
      const g = groups[type];
      if (!g) return;
      if (!g.has(l.partyName)) g.set(l.partyName, []);
      g.get(l.partyName).push(l);
    });
    return groups;
  }, [plan, partyTypes]);

  /* ── edit handlers ── */
  const toggleExpand = (key) => setExpanded(prev => {
    const next = new Set(prev);
    next.has(key) ? next.delete(key) : next.add(key);
    return next;
  });

  const commitEdit = (line) => {
    const raw = editDrafts[line.itemId];
    if (raw === undefined) return;
    setEditDrafts(prev => { const { [line.itemId]: _, ...rest } = prev; return rest; });
    if (raw === '') return;
    const qty = roundQty(raw);
    if (qty > line.remaining) toast.error(`Can't dispatch more than pending (${formatQty(line.remaining)} ${line.unit})`);
    setOverrides(prev => ({ ...prev, [line.itemId]: Math.min(qty, line.remaining) }));
  };

  const resetLine = (itemId) => setOverrides(prev => { const { [itemId]: _, ...rest } = prev; return rest; });

  /* ── dispatch selection ── */
  const toggleSelect = (itemId) => setSelected(prev => {
    const next = new Set(prev);
    next.has(itemId) ? next.delete(itemId) : next.add(itemId);
    return next;
  });
  // Ticks / unticks every line of a party or item at once.
  const toggleSelectMany = (itemIds) => setSelected(prev => {
    const next = new Set(prev);
    const allOn = itemIds.length > 0 && itemIds.every(id => next.has(id));
    itemIds.forEach(id => (allOn ? next.delete(id) : next.add(id)));
    return next;
  });
  const selectedLines = useMemo(
    () => plan.allocated.filter(l => selected.has(l.itemId)),
    [plan, selected],
  );
  const openDispatch = () => {
    if (selectedLines.length === 0) { toast.error('Tick the order lines you want to dispatch.'); return; }
    setShowDispatchModal(true);
  };
  const handleDispatched = (itemIds) => {
    const done = new Set(itemIds);
    setSelected(prev => new Set([...prev].filter(id => !done.has(id))));
    // Those lines' pending qty has changed — drop their manual edits.
    setOverrides(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => !done.has(Number(id)) && !done.has(id))));
    loadData(true);
    onDispatched?.();
  };

  const resetLocation = async () => {
    const targetLines = isAllMode ? pendingLines : pendingLines.filter(l => lineAtLocation(l, activeLocation));
    const ids = new Set(targetLines.map(l => l.itemId));
    const count = Object.keys(overrides).filter(id => ids.has(Number(id)) || ids.has(id)).length;
    if (count === 0) { toast('No manual edits to reset.'); return; }
    const scopeLabel = isAllMode ? 'across all godowns' : `at ${activeLocationName}`;
    if (!(await confirm(`Discard ${count} manual edit${count !== 1 ? 's' : ''} ${scopeLabel} and restore the suggested plan?`))) return;
    setOverrides(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => !ids.has(Number(id)) && !ids.has(id))));
    toast.success('Reset to suggested plan.');
  };

  const setPartyType = (partyName, type) => {
    setPartyTypes(prev => {
      if (type === 'planned') { const { [partyName]: _, ...rest } = prev; return rest; }
      return { ...prev, [partyName]: type };
    });
    const label = DISPATCH_TYPES.find(t => t.value === type)?.label;
    toast.success(`${partyName} → ${label}`);
  };

  /* ── export ── */
  const stamp = () => new Date().toISOString().slice(0, 10);
  const allModeSlips = useMemo(() => {
    if (!isAllMode) return null;
    const today = dispatchDate;
    const byPartyGodown = new Map();
    (plan.inStockParties || []).forEach(p => {
      p.lines.forEach(l => {
        if (Number(l.suggested) <= 0) return;
        const allocs = l.godownAllocations?.length
          ? l.godownAllocations
          : [{ godownName: 'Godown', qty: Number(l.suggested) }];
        allocs.forEach(a => {
          if (a.qty <= 0) return;
          const key = `${p.partyName}__${a.godownName}`;
          if (!byPartyGodown.has(key)) {
            byPartyGodown.set(key, {
              partyName: p.partyName,
              locationName: a.godownName,
              dispatchDate: today,
              items: [],
            });
          }
          byPartyGodown.get(key).items.push({
            productName: l.productName || '—',
            quantity: a.qty,
            unit: l.unit || 'BAG',
            orderNumber: l.orderNumber || '—',
            orderDate: l.orderDate || '',
            unitPrice: l.unitPrice || 0,
            packSize: l.packSize || 0,
          });
        });
      });
    });
    return [...byPartyGodown.values()].map((s, idx) => ({
      ...s,
      slipId: `SLIP-${idx + 1}`,
      totalItems: s.items.length,
      totalQty: roundQty(s.items.reduce((sum, it) => sum + Number(it.quantity || 0), 0)),
    }));
  }, [isAllMode, plan, dispatchDate]);

  const handlePrintSlips = () => {
    if (!plan || plan.totals?.suggested <= 0) {
      toast.error(isAllMode
        ? 'Nothing to dispatch across any godown (Stock is 0).'
        : `Nothing to dispatch at "${activeLocationName}" (Stock is 0). Please select a godown tab that has stock.`);
      return;
    }
    setShowSlipModal(true);
  };
  const exportLocation = (fileFormat = 'xlsx') => {
    if (plan.totals.suggested <= 0) { toast.error('Nothing to dispatch at this location.'); return; }
    if (isAllMode) {
      downloadCsv(planToCsvRows(plan, 'All Available Godowns', true), `dispatch_plan_all_available_${stamp()}.xlsx`, fileFormat, 'Dispatch Plan');
      return;
    }
    const safe = activeLocationName.replace(/[^\w-]+/g, '_');
    downloadCsv(planToCsvRows(plan, activeLocationName, false), `dispatch_plan_${safe}_${stamp()}.xlsx`, fileFormat, 'Dispatch Plan');
  };
  const exportAll = (fileFormat = 'xlsx') => {
    const rows = [];
    let grand = 0;
    locations.forEach(loc => {
      const p = plansByLocation.get(loc.godown_id);
      if (!p || p.totals.suggested <= 0) return;
      grand += p.totals.suggested;
      rows.push(...planToCsvRows(p, loc.name, false));
    });
    if (rows.length === 0) { toast.error('Nothing to dispatch at any location.'); return; }
    rows.push(['All Locations — Grand Total Dispatch', '', '', '', '', roundQty(grand)]);
    downloadCsv(rows, `dispatch_plan_all_locations_${stamp()}.xlsx`, fileFormat, 'All Locations');
  };


  /* ── order lines inside an expanded party / item (shared by both views) ── */
  const renderLines = (lines, { showParty }) => (
    <div className="rounded-lg border border-slate-200 bg-white divide-y divide-slate-100">
      <div className={`hidden md:grid ${LINE_COLS} gap-3 px-3 py-2 bg-slate-50 rounded-t-lg`}>
        {[
          { text: showParty ? 'Party' : 'Item' },
          { text: 'Order' },
          { text: 'In Stock', right: true },
          { text: 'Pending', right: true },
          { text: 'Recv Qty', right: true },
          { text: 'Recv Date', center: true },
          { text: 'Dispatch', right: true },
          { text: 'Balance', right: true },
          { text: 'Status' },
        ].map((h, i) => (
          <div key={i} className={`text-[10px] font-semibold text-slate-500 uppercase tracking-wide ${h.right ? 'text-right' : h.center ? 'text-center' : ''}`}>{h.text}</div>
        ))}
      </div>
      {lines.length === 0 && <div className="px-3 py-4 text-xs text-slate-400 text-center">No lines match the filters.</div>}
      {lines.map(l => {
        const draft = editDrafts[l.itemId];
        return (
          <div key={l.itemId} className={`px-3 py-2.5 ${l.manual ? 'bg-violet-50/50' : ''}`}>
            <div className={`grid grid-cols-2 gap-x-3 gap-y-2 ${LINE_COLS} md:items-center`}>
              <div className="min-w-0 col-span-2 md:col-span-1">
                <label className="flex items-start gap-2 cursor-pointer">
                  <input type="checkbox" checked={selected.has(l.itemId)} onChange={() => toggleSelect(l.itemId)}
                    title="Select for dispatch"
                    className="w-4 h-4 mt-px rounded border-slate-300 text-primary focus:ring-primary cursor-pointer shrink-0" />
                  <span className="text-xs font-semibold text-slate-800 break-words">{showParty ? l.partyName : l.productName}</span>
                </label>
                {isAllMode && l.godownAllocations?.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-1">
                    {l.godownAllocations.map(g => (
                      <span
                        key={g.godownId}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-blue-50 text-blue-700 border border-blue-200"
                      >
                        <Warehouse size={9} /> {g.godownName}: {formatQty(g.qty)} {l.unit}
                      </span>
                    ))}
                  </div>
                )}
                {l.manual && (
                  <span className="inline-flex items-center gap-1 mt-0.5 text-[9px] font-semibold uppercase tracking-wide text-violet-600">
                    <PencilLine size={9} /> Manually Edited
                  </span>
                )}
              </div>
              <div className="text-xs text-slate-500">
                <span className="md:hidden text-slate-400">Order: </span>{l.orderNumber}
                <span className="block text-[10px] text-slate-400">{fmtDate(l.orderDate)}</span>
              </div>
              <div className="md:hidden flex items-start justify-end"><StatusPill status={l.status} /></div>
              <div className="col-span-2 grid grid-cols-2 sm:grid-cols-6 gap-2 md:contents">
                <div className="min-w-0 md:text-right">
                  <div className="text-[10px] text-slate-400 uppercase tracking-wide md:hidden">In Stock</div>
                  <div className={`text-sm font-semibold tabular-nums ${l.availableStock > 0 ? 'text-emerald-700' : 'text-rose-600'}`}>
                    {formatQty(l.availableStock)} {l.unit}
                  </div>
                  {isAllMode && l.otherGodowns?.length > 0 && (
                    <div className="text-[10px] text-slate-400 leading-tight truncate"
                      title={l.otherGodowns.map(g => `${g.godownName}: ${formatQty(g.available)} ${l.unit}`).join(', ')}>
                      {l.otherGodowns.map(g => `${g.godownName}: ${formatQty(g.available)}`).join(', ')}
                    </div>
                  )}
                </div>
                <Metric label="Pending" value={`${formatQty(l.remaining)} ${l.unit}`} />
                <div className="min-w-0 md:text-right">
                  <div className="text-[10px] text-slate-400 uppercase tracking-wide md:hidden">Recv Qty</div>
                  {l.recvQty > 0 ? (
                    <span className="inline-flex items-center gap-1 text-xs font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-100 whitespace-nowrap">
                      {formatQty(l.recvQty)} {l.unit}
                    </span>
                  ) : (
                    <span className="text-xs text-slate-400 font-medium">—</span>
                  )}
                </div>
                <div className="min-w-0 md:text-center">
                  <div className="text-[10px] text-slate-400 uppercase tracking-wide md:hidden">Recv Date</div>
                  {l.recvDate ? (
                    <span
                      className="inline-flex items-center gap-1 text-xs font-medium text-slate-700 bg-slate-100 px-2 py-0.5 rounded border border-slate-200 whitespace-nowrap"
                      title={l.inTransitLifts?.length > 1 ? `${l.inTransitLifts.length} in-transit lifts arriving` : undefined}
                    >
                      <Calendar size={11} className="text-slate-400" />
                      {fmtDate(l.recvDate)}
                      {l.inTransitLifts?.length > 1 && (
                        <span className="text-[10px] text-blue-600 font-bold">+{l.inTransitLifts.length - 1}</span>
                      )}
                    </span>
                  ) : (
                    <span className="text-xs text-slate-400 font-medium">—</span>
                  )}
                </div>
                <div className="min-w-0 md:text-right">
                  <div className="text-[10px] text-slate-400 uppercase tracking-wide md:hidden">Dispatch</div>
                  <div className="flex items-center gap-1 md:justify-end">
                    <input
                      inputMode="decimal"
                      value={draft !== undefined ? draft : String(l.suggested)}
                      onChange={e => setEditDrafts(prev => ({ ...prev, [l.itemId]: sanitizeQtyInput(e.target.value) }))}
                      onBlur={() => commitEdit(l)}
                      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                      className={`w-full max-w-[80px] h-8 px-2 text-right tabular-nums rounded-md border text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-primary/30 ${
                        l.manual ? 'border-violet-300 text-violet-700 bg-white' : 'border-slate-200 text-blue-700'
                      }`}
                    />
                    {l.manual && (
                      <button type="button" onClick={() => resetLine(l.itemId)} title="Reset to suggested"
                        className="p-1 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 shrink-0">
                        <RotateCcw size={12} />
                      </button>
                    )}
                  </div>
                </div>
                <Metric label="Balance" value={formatQty(l.balance)} className={l.balance > 0 ? 'text-amber-600' : 'text-slate-500'} />
              </div>
              <div className="hidden md:block"><StatusPill status={l.status} /></div>
            </div>
            <p className={`mt-1.5 text-[11px] leading-snug ${l.capped ? 'text-red-600' : 'text-slate-500'}`}>
              <span className="font-medium text-slate-400">Reason: </span>{l.reason}
            </p>
          </div>
        );
      })}
    </div>
  );

  const ViewPlanChevron = ({ open }) => (
    <span className="text-slate-400 shrink-0">{open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
  );

  /* ── render ── */
  if (loading) {
    return (
      <div className="bg-white rounded-xl border border-slate-200 p-12 flex flex-col items-center justify-center gap-3 text-slate-400">
        <RefreshCw size={22} className="animate-spin" />
        <span className="text-sm">Building dispatch plan…</span>
      </div>
    );
  }

  if (locations.length === 0) {
    return (
      <div className="bg-white rounded-xl border border-slate-200 p-12 text-center">
        <Warehouse size={32} className="text-slate-300 mx-auto mb-3" />
        <h3 className="text-sm font-semibold text-slate-600">No active godowns</h3>
        <p className="text-xs text-slate-400 mt-1">Add an Own godown in Master to start dispatch planning.</p>
      </div>
    );
  }

  const { totals } = plan;
  const selfPickupCount = excludedByType.self_pickup.size;
  const holdCount = excludedByType.hold.size;
  const list = viewMode === 'party' ? visibleParties : visibleItems;
  const noStockList = viewMode === 'party' ? visibleNoStockParties : visibleNoStockItems;
  const hasNoStockVisible = noStockList.length > 0;

  const renderOtherGodownBadges = (otherGodowns, recvQty, recvDate, unit) => (
    <div className="flex flex-wrap items-center gap-1.5 mt-1">
      {otherGodowns?.length > 0 ? (
        <>
          <span className="text-[10px] text-slate-400">Stock at:</span>
          {otherGodowns.map(g => (
            <button
              key={g.godownId}
              type="button"
              onClick={() => setActiveLocation(g.godownId)}
              title={`Switch to ${g.godownName}`}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 transition-colors cursor-pointer"
            >
              <Warehouse size={9} /> {g.godownName}: {formatQty(g.available)} {unit}
            </button>
          ))}
        </>
      ) : (
        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-red-50 text-red-600 border border-red-100">
          No stock in any godown
        </span>
      )}
      {recvQty > 0 && (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-sky-50 text-sky-700 border border-sky-200">
          <Truck size={9} /> +{formatQty(recvQty)} {unit} incoming{recvDate ? ` (${fmtDate(recvDate)})` : ''}
        </span>
      )}
    </div>
  );

  const renderGodownTab = (loc, hasStock) => {
    const isActive = loc.godown_id === activeLocation;
    const locPlan = plansByLocation.get(loc.godown_id);
    const inStockCount = locPlan?.inStockItems?.length || 0;
    const availStock = locPlan?.totals?.availableStock || 0;
    const dispatchQty = locPlan?.totals?.suggested || 0;
    return (
      <button
        key={loc.godown_id}
        type="button"
        onClick={() => setActiveLocation(loc.godown_id)}
        className={`flex items-center gap-2.5 px-3 sm:px-4 py-2 rounded-lg border text-left transition-colors ${
          isActive
            ? 'bg-blue-50 border-blue-300 ring-1 ring-blue-200'
            : hasStock
              ? 'border-slate-200 hover:bg-slate-50'
              : 'border-slate-200/80 bg-slate-50/60 hover:bg-slate-100/70 opacity-75 hover:opacity-100'
        }`}
      >
        <Warehouse size={18} className={`shrink-0 ${isActive ? 'text-blue-600' : hasStock ? 'text-emerald-600' : 'text-slate-400'}`} />
        <div className="min-w-0">
          <div className={`text-sm font-semibold leading-tight truncate ${isActive ? 'text-blue-700' : hasStock ? 'text-slate-700' : 'text-slate-500'}`}>
            {loc.name}
          </div>
          <div className={`text-[10px] leading-tight font-medium ${hasStock ? 'text-emerald-600' : 'text-slate-400'}`}>
            {hasStock ? `Stock: ${formatQty(availStock)} • ${inStockCount} item${inStockCount !== 1 ? 's' : ''} (${formatQty(dispatchQty)} dispatch)` : 'No stock'}
          </div>
        </div>
      </button>
    );
  };

  return (
    <div className="flex flex-col gap-3 flex-1 min-h-0 overflow-hidden">
      {/* ── location + view toggles ── */}
      <div className="bg-white rounded-xl border border-slate-200 p-2 sm:p-3 flex flex-col lg:flex-row lg:items-center gap-3 shrink-0">
        <div className="grid grid-cols-2 sm:flex sm:flex-wrap sm:items-center gap-2 flex-1">
          <button
            type="button"
            onClick={() => setActiveLocation(ALL_LOCATIONS)}
            className={`flex items-center gap-2.5 px-3 sm:px-4 py-2 rounded-lg border text-left transition-colors ${
              isAllMode ? 'bg-blue-50 border-blue-300 ring-1 ring-blue-200' : 'border-slate-200 hover:bg-slate-50'
            }`}
          >
            <Layers size={18} className={`shrink-0 ${isAllMode ? 'text-blue-600' : 'text-emerald-600'}`} />
            <div className="min-w-0">
              <div className={`text-sm font-semibold leading-tight truncate ${isAllMode ? 'text-blue-700' : 'text-slate-700'}`}>
                All Available
              </div>
              <div className={`text-[10px] leading-tight font-medium ${allPlan.inStockItems.length > 0 ? 'text-emerald-600' : 'text-slate-400'}`}>
                {allPlan.inStockItems.length > 0
                  ? `Stock: ${formatQty(allPlan.totals.availableStock)} • ${allPlan.inStockItems.length} item${allPlan.inStockItems.length !== 1 ? 's' : ''} (${formatQty(allPlan.totals.suggested)} dispatch)`
                  : 'No stock'}
              </div>
            </div>
          </button>
          {godownsWithStock.map(loc => renderGodownTab(loc, true))}
          {godownsWithStock.length > 0 && godownsWithoutStock.length > 0 && (
            <span className="hidden sm:block w-px h-8 bg-slate-200 mx-0.5" aria-hidden="true" />
          )}
          {godownsWithoutStock.map(loc => renderGodownTab(loc, false))}
        </div>
        <div className="grid grid-cols-2 bg-slate-100 rounded-lg p-1 shrink-0">
          {[{ id: 'party', label: 'Party-wise', icon: Users }, { id: 'item', label: 'Item-wise', icon: Boxes }].map(v => (
            <button key={v.id} type="button" onClick={() => setViewMode(v.id)}
              className={`flex items-center justify-center gap-1.5 px-4 py-2 rounded-md text-xs font-semibold transition-all ${
                viewMode === v.id ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-500 hover:text-slate-700'
              }`}>
              <v.icon size={14} />{v.label}
            </button>
          ))}
        </div>
      </div>

      {/* ── summary ── */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 shrink-0">
        <StatCard
          icon={Users}
          label="Parties With Stock"
          value={totals.inStockParties}
          sub={totals.noStockCount > 0 ? `${totals.parties} total • ${totals.noStockCount} no-stock lines` : (isAllMode ? 'across available godowns' : `in ${activeLocationName}`)}
          tone="blue"
        />
        <StatCard
          icon={Boxes}
          label="Available Stock"
          value={formatQty(totals.availableStock)}
          sub={`${plan.inStockItems.length} item${plan.inStockItems.length !== 1 ? 's' : ''} • ${formatQty(totals.stockRemaining)} left after`}
          tone="emerald"
        />
        <StatCard
          icon={Package}
          label="Total Pending Qty"
          value={formatQty(totals.pending)}
          sub={totals.noStockQty > 0 ? `${formatQty(totals.inStockPending)} in-stock • ${formatQty(totals.noStockQty)} no-stock` : 'across all parties'}
          tone="emerald"
        />
        <StatCard icon={Truck} label="Suggested Dispatch" value={formatQty(totals.suggested)} sub={`${totals.pct}% of pending`} tone="indigo" />
        <StatCard icon={CheckCircle2} label="Remaining After Dispatch" value={formatQty(totals.remaining)} sub={`${totals.pending > 0 ? 100 - totals.pct : 0}% still pending`} tone="amber" />
      </div>

      {/* ── toolbar ── */}
      <div className="flex flex-col md:flex-row md:items-center gap-2 shrink-0">
        <div className="grid grid-cols-2 md:flex gap-2 flex-1">
          <div className="relative col-span-2 md:w-64">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 z-10" size={15} />
            <Input value={search} onChange={e => setSearch(e.target.value)}
              placeholder={viewMode === 'party' ? 'Search party or item...' : 'Search item or party...'} className="pl-8 h-9 text-xs w-full" />
          </div>
          <select value={itemFilter} onChange={e => setItemFilter(e.target.value)}
            className="h-9 px-2.5 text-xs rounded-md border border-slate-200 bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-primary/30 min-w-0">
            <option value="">All Items</option>
            {plan.items.map(i => <option key={i.productId} value={String(i.productId)}>{i.productName}</option>)}
          </select>
          <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)}
            className="h-9 px-2.5 text-xs rounded-md border border-slate-200 bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-primary/30 min-w-0">
            <option value="">All Status</option>
            <option value="full">Fully Dispatched</option>
            <option value="partial">Partial</option>
            <option value="none">Not Dispatched</option>
          </select>
        </div>
        <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => loadData(true)} disabled={refreshing}
            className="h-9 gap-1.5 px-3 text-xs font-medium text-slate-600 border-slate-200">
            <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} /><span>Recalculate</span>
          </Button>
          <Button variant="outline" size="sm" onClick={resetLocation} disabled={totals.manualEdits === 0}
            className="h-9 gap-1.5 px-3 text-xs font-medium text-slate-600 border-slate-200">
            <RotateCcw size={14} /><span>Reset{totals.manualEdits > 0 ? ` (${totals.manualEdits})` : ''}</span>
          </Button>
          <FormatMenu onSelect={exportAll}>
            <Button variant="outline" size="sm"
              className="h-9 gap-1.5 px-3 text-xs font-medium text-slate-600 border-slate-200">
              <Download size={14} /><span>Export All</span>
            </Button>
          </FormatMenu>
          <FormatMenu onSelect={exportLocation}>
            <Button size="sm" className="h-9 gap-1.5 px-3.5 text-xs font-medium shadow-2xs">
              <Download size={14} /><span className="truncate">Export {activeLocationName}</span>
            </Button>
          </FormatMenu>
          <Button
            variant="outline"
            size="sm"
            onClick={handlePrintSlips}
            className="h-9 gap-1.5 px-3 text-xs font-medium text-slate-700 border-slate-300 hover:bg-slate-50 cursor-pointer"
            title="Generate and print mini dispatch slips party-wise"
          >
            <Printer size={14} />
            <span>Print Slips</span>
          </Button>
          <div className="flex items-center gap-1.5 col-span-2 sm:col-span-1" title="Dispatch date — used in the Dispatch popup and on printed slips">
            <span className="text-[11px] font-semibold text-slate-500 whitespace-nowrap">Dispatch Date</span>
            <DatePicker
              value={dispatchDate}
              onChange={(e) => setDispatchDate(e.target.value || format(new Date(), 'yyyy-MM-dd'))}
              name="smart_dispatch_date"
              placeholder="Dispatch date"
              className="h-9 w-36 text-xs bg-white"
            />
          </div>
          <Button
            size="sm"
            onClick={openDispatch}
            disabled={selectedLines.length === 0}
            className="h-9 gap-1.5 px-3.5 text-xs font-medium bg-emerald-600 hover:bg-emerald-700 text-white shadow-2xs"
            title="Dispatch the ticked lines now — pick godown, date and qty, stock goes out"
          >
            <Truck size={14} />
            <span>Dispatch{selectedLines.length > 0 ? ` (${selectedLines.length})` : ''}</span>
          </Button>
        </div>
      </div>
      {lastUpdated && (
        <p className="-mt-1 text-[11px] text-slate-400 flex items-center gap-1.5 shrink-0">
          <Calendar size={11} /> Updated {format(lastUpdated, 'dd MMM yyyy, hh:mm a')} · Showing items with available stock first; out-of-stock items are grouped separately below.
        </p>
      )}

      {/* ── scrollable main content area (in-stock list, no-stock section, excluded, what remains) ── */}
      <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar flex flex-col gap-3 pr-0.5">
        {/* ── party-wise / item-wise in-stock list ── */}
        <div className="bg-white rounded-xl border border-slate-200">
        {list.length === 0 ? (
          <div className="p-8 text-center">
            <ClipboardList size={28} className="text-slate-300 mx-auto mb-2.5" />
            <p className="text-sm font-medium text-slate-600">
              {hasNoStockVisible
                ? `No items with available stock ${isAllMode ? 'across any godown' : `at ${activeLocationName}`}`
                : `No pending orders with available stock ${isAllMode ? '' : `at ${activeLocationName}`}`}
            </p>
            <p className="text-xs text-slate-400 mt-1">
              {hasNoStockVisible
                ? 'Out-of-stock items are listed in the No Stock section below.'
                : 'Try another location or clear the filters.'}
            </p>
          </div>
        ) : viewMode === 'party' ? (
          <>
            <HeaderRow cols={PARTY_COLS} labels={[
              { text: 'Party' }, { text: 'Pending', right: true }, { text: 'Dispatch', right: true }, { text: 'Balance', right: true },
              { text: 'Status' }, { text: 'Dispatch Type' }, { text: '' },
            ]} />
            <div className="divide-y divide-slate-100">
              {visibleParties.map(p => {
                const key = `p:${p.partyName}`;
                const isOpen = expanded.has(key);
                return (
                  <div key={key} className={isOpen ? 'bg-slate-50/70' : ''}>
                    <div onClick={() => toggleExpand(key)}
                      className={`cursor-pointer px-4 py-3 hover:bg-slate-50 flex flex-col gap-3 md:grid ${PARTY_COLS} md:gap-3 md:items-center`}>
                      <div className="flex items-center gap-2.5 min-w-0">
                        {(() => {
                          const ids = p.lines.filter(lineMatches).map(l => l.itemId);
                          return (
                            <input type="checkbox"
                              checked={ids.length > 0 && ids.every(id => selected.has(id))}
                              onClick={e => e.stopPropagation()}
                              onChange={() => toggleSelectMany(ids)}
                              title="Select all lines of this party for dispatch"
                              className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer shrink-0" />
                          );
                        })()}
                        <PartyAvatar name={p.partyName} />
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-semibold text-slate-800 break-words flex items-center gap-1.5 flex-wrap">
                            <span>{p.partyName}</span>
                            {p.hasManual && <PencilLine size={11} className="text-violet-500 shrink-0" />}
                            {p.noStockCount > 0 && (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200">
                                +{p.noStockCount} no stock
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-400">
                            {p.itemCount} item{p.itemCount !== 1 ? 's' : ''} • {p.orderCount} order{p.orderCount !== 1 ? 's' : ''}
                          </div>
                        </div>
                        <span className="md:hidden flex items-center gap-2"><StatusPill status={p.status} /><ViewPlanChevron open={isOpen} /></span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 md:contents">
                        <Metric label="Pending" value={formatQty(p.pending)} />
                        <Metric label="Dispatch" value={formatQty(p.suggested)} className="text-blue-700" />
                        <Metric label="Balance" value={formatQty(p.balance)} className={p.balance > 0 ? 'text-amber-600' : 'text-slate-500'} />
                      </div>
                      <div className="hidden md:block"><StatusPill status={p.status} /></div>
                      <DispatchTypeSelect value="planned" onChange={t => setPartyType(p.partyName, t)} className="w-full" />
                      <span className="hidden md:block"><ViewPlanChevron open={isOpen} /></span>
                    </div>
                    {isOpen && <div className="px-3 sm:px-4 pb-4">{renderLines(p.lines.filter(lineMatches), { showParty: false })}</div>}
                  </div>
                );
              })}
            </div>
          </>
        ) : (
          <>
            <HeaderRow cols={ITEM_COLS} labels={[
              { text: 'Item' }, { text: 'Available', right: true }, { text: 'Dispatch', right: true }, { text: 'Balance Stock', right: true },
              { text: 'Remaining Orders', right: true }, { text: 'Parties' }, { text: '' },
            ]} />
            <div className="divide-y divide-slate-100">
              {visibleItems.map(i => {
                const key = `i:${i.productId}`;
                const isOpen = expanded.has(key);
                const lines = i.lines.filter(l => (!statusFilter || l.status === statusFilter) &&
                  (!term || i.productName.toLowerCase().includes(term) || l.partyName.toLowerCase().includes(term)));
                return (
                  <div key={key} className={isOpen ? 'bg-slate-50/70' : ''}>
                    <div onClick={() => toggleExpand(key)}
                      className={`cursor-pointer px-4 py-3 hover:bg-slate-50 flex flex-col gap-3 md:grid ${ITEM_COLS} md:gap-3 md:items-center`}>
                      <div className="flex items-center gap-2.5 min-w-0">
                        <input type="checkbox"
                          checked={lines.length > 0 && lines.every(l => selected.has(l.itemId))}
                          onClick={e => e.stopPropagation()}
                          onChange={() => toggleSelectMany(lines.map(l => l.itemId))}
                          title="Select all orders of this item for dispatch"
                          className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer shrink-0" />
                        <span className="w-8 h-8 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center shrink-0"><Package size={16} /></span>
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-semibold text-slate-800 break-words flex items-center gap-1.5 flex-wrap">
                            <span>{i.productName}</span>
                            {i.inTransitQty > 0 && (
                              <span
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 shrink-0"
                                title={`Incoming shipments: ${formatQty(i.inTransitQty)} ${i.unit}${i.inTransitDate ? ` arriving/expected ${fmtDate(i.inTransitDate)}` : ''}`}
                              >
                                <Truck size={10} /> +{formatQty(i.inTransitQty)} {i.unit} incoming{i.inTransitDate ? ` (${fmtDate(i.inTransitDate)})` : ''}
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-400 flex items-center gap-1.5 flex-wrap mt-0.5">
                            <span>{i.unit || '—'}</span>
                            {isAllMode && i.godownStocks?.length > 0 && i.godownStocks.map(g => (
                              <span
                                key={g.godownId}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-600 border border-slate-200"
                              >
                                {g.godownName}: {formatQty(g.available)}
                              </span>
                            ))}
                          </div>
                        </div>
                        <span className="md:hidden"><ViewPlanChevron open={isOpen} /></span>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 md:contents">
                        <Metric label="Available" value={formatQty(i.available)} />
                        <Metric label="Dispatch" value={formatQty(i.suggested)} className="text-blue-700" />
                        <Metric label="Balance Stock" value={formatQty(i.balanceStock)} />
                        <Metric label="Remaining Orders"
                          value={i.remainingQty > 0 ? `${i.remainingOrders} (${formatQty(i.remainingQty)} short)` : i.remainingOrders}
                          className={i.remainingOrders > 0 ? 'text-amber-600' : 'text-emerald-600'} />
                      </div>
                      <div className="text-xs text-slate-500 min-w-0">
                        <span className="md:hidden text-[10px] text-slate-400 uppercase tracking-wide block">Parties</span>
                        <span className="font-medium text-slate-700">{i.parties.length}</span> — {i.parties.join(', ')}
                      </div>
                      <span className="hidden md:block"><ViewPlanChevron open={isOpen} /></span>
                    </div>
                    {isOpen && <div className="px-3 sm:px-4 pb-4">{renderLines(lines, { showParty: true })}</div>}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      {/* ── No Stock section (displayed separately) ── */}
      {hasNoStockVisible && (
        <div className="bg-white rounded-xl border border-rose-200/80">
          <div
            onClick={() => setNoStockExpanded(prev => !prev)}
            className="cursor-pointer px-4 py-3 border-b border-rose-100 bg-rose-50/40 rounded-t-xl flex items-center justify-between gap-2"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="p-1.5 rounded-lg bg-rose-100 text-rose-600 shrink-0"><PackageX size={16} /></span>
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-slate-800 flex items-center gap-2 flex-wrap">
                  <span>{isAllMode ? 'No Stock in Any Godown' : `No Stock at ${activeLocationName}`}</span>
                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-100 text-rose-700">
                    {viewMode === 'party'
                      ? `${visibleNoStockParties.length} part${visibleNoStockParties.length !== 1 ? 'ies' : 'y'}`
                      : `${visibleNoStockItems.length} item${visibleNoStockItems.length !== 1 ? 's' : ''}`}
                    {' · '}
                    {formatQty(roundQty(
                      viewMode === 'party'
                        ? visibleNoStockParties.reduce((s, p) => s + p.lines.filter(lineMatches).reduce((ls, l) => ls + l.remaining, 0), 0)
                        : visibleNoStockItems.reduce((s, i) => s + i.remainingQty, 0)
                    ))} pending
                  </span>
                </h3>
                <p className="text-[11px] text-slate-500">
                  {isAllMode
                    ? 'These items currently have zero stock across all Own godowns.'
                    : `Zero stock at ${activeLocationName}. Click an available godown badge to switch directly.`}
                </p>
              </div>
            </div>
            <ViewPlanChevron open={noStockExpanded} />
          </div>

          {noStockExpanded && (
            <div className="divide-y divide-slate-100">
              {viewMode === 'party' ? (
                visibleNoStockParties.map(p => {
                  const matchingLines = p.lines.filter(lineMatches);
                  return (
                    <div key={`ns-p:${p.partyName}`} className="px-4 py-3 flex flex-col gap-2">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <PartyAvatar name={p.partyName} />
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-slate-800 break-words">{p.partyName}</div>
                            <div className="text-[11px] text-slate-400">
                              {matchingLines.length} no-stock item{matchingLines.length !== 1 ? 's' : ''} • Pending {formatQty(roundQty(matchingLines.reduce((s, l) => s + l.remaining, 0)))}
                            </div>
                          </div>
                        </div>
                        <DispatchTypeSelect value="planned" onChange={t => setPartyType(p.partyName, t)} className="w-full sm:w-40" />
                      </div>
                      <div className="pl-0 sm:pl-10 space-y-2">
                        {matchingLines.map(l => (
                          <div key={l.itemId} className="rounded-lg border border-slate-200/80 bg-slate-50/50 px-3 py-2">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <div className="font-semibold text-slate-700">{l.productName}</div>
                              <div className="flex items-center gap-2 text-[11px]">
                                <span className="text-slate-400">{l.orderNumber} · {fmtDate(l.orderDate)}</span>
                                <span className="font-bold text-rose-600 tabular-nums">{formatQty(l.remaining)} {l.unit}</span>
                              </div>
                            </div>
                            {renderOtherGodownBadges(l.otherGodowns, l.recvQty, l.recvDate, l.unit)}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })
              ) : (
                visibleNoStockItems.map(i => (
                  <div key={`ns-i:${i.productId}`} className="px-4 py-3 flex flex-col gap-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="w-7 h-7 rounded-lg bg-rose-50 text-rose-600 flex items-center justify-center shrink-0"><PackageX size={14} /></span>
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-slate-800 break-words">{i.productName}</div>
                          <div className="text-[11px] text-slate-400">
                            {i.lines.length} order{i.lines.length !== 1 ? 's' : ''} · {i.parties.join(', ')}
                          </div>
                        </div>
                      </div>
                      <div className="text-xs font-bold text-rose-600 tabular-nums">
                        {formatQty(i.remainingQty)} {i.unit} pending
                      </div>
                    </div>
                    <div className="pl-0 sm:pl-9">
                      {renderOtherGodownBadges(i.otherGodowns, i.inTransitQty, i.inTransitDate, i.unit)}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}

      {/* ── self pickup / hold ── */}
      {(selfPickupCount > 0 || holdCount > 0) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {[
            { type: 'self_pickup', title: 'Self Pickup Pending', icon: Hand, tone: 'text-sky-600 bg-sky-50' },
            { type: 'hold', title: 'On Hold', icon: PauseCircle, tone: 'text-slate-600 bg-slate-100' },
          ].filter(s => excludedByType[s.type].size > 0).map(section => (
            <div key={section.type} className="bg-white rounded-xl border border-slate-200">
              <div className="px-4 py-3 border-b border-slate-100 flex items-center gap-2">
                <span className={`p-1.5 rounded-lg ${section.tone}`}><section.icon size={15} /></span>
                <div>
                  <h3 className="text-sm font-semibold text-slate-800">{section.title}</h3>
                  <p className="text-[11px] text-slate-400">Not included in the automatic plan {isAllMode ? 'across godowns' : `at ${activeLocationName}`}</p>
                </div>
              </div>
              <div className="divide-y divide-slate-100">
                {[...excludedByType[section.type].entries()].map(([partyName, lines]) => (
                  <div key={partyName} className="px-4 py-3 flex flex-col sm:flex-row sm:items-start gap-2.5">
                    <div className="flex items-start gap-2.5 flex-1 min-w-0">
                      <PartyAvatar name={partyName} />
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-800 break-words">{partyName}</div>
                        <div className="text-[11px] text-slate-500 mt-0.5 space-y-0.5">
                          {lines.map(l => (
                            <div key={l.itemId}>{l.productName} — <span className="font-medium text-slate-700">{formatQty(l.remaining)} {l.unit}</span> <span className="text-slate-400">({l.orderNumber})</span></div>
                          ))}
                        </div>
                      </div>
                    </div>
                    <DispatchTypeSelect value={section.type} onChange={t => setPartyType(partyName, t)} className="w-full sm:w-40" />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ── what remains after dispatch ── */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 bg-white rounded-xl border border-slate-200 p-4">
          <div className="flex items-center gap-2 mb-3">
            <Boxes size={16} className="text-slate-500" />
            <h3 className="text-sm font-semibold text-slate-800">Stock Remaining After Dispatch</h3>
          </div>
          {plan.inStockItems.length === 0 ? (
            <p className="text-xs text-slate-400">No items with available stock {isAllMode ? 'across any godown' : `at ${activeLocationName}`}.</p>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-2">
              {plan.inStockItems.map(i => (
                <div key={i.productId} className="rounded-lg border border-slate-200 p-2.5">
                  <div className="text-[11px] text-slate-500 leading-tight break-words">{i.productName}</div>
                  <div className="text-sm font-bold text-slate-800 tabular-nums mt-1">
                    {formatQty(i.balanceStock)} <span className="text-[10px] font-normal text-slate-400">{i.unit}</span>
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5 tabular-nums">
                    Stock: {formatQty(i.available)} • Dispatch: {formatQty(i.suggested)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-4">
          <div className="flex items-center gap-2 mb-2">
            <ClipboardList size={16} className="text-slate-500" />
            <h3 className="text-sm font-semibold text-slate-800">Pending Orders After Dispatch</h3>
          </div>
          <dl className="text-xs divide-y divide-slate-100">
            {[
              ['Total Orders', totals.orders],
              ['Fully Dispatched', totals.fullyDispatchedOrders],
              ['Partial / Pending', totals.partialOrders],
              ['Manual Edits', totals.manualEdits],
              ['Self Pickup Parties', selfPickupCount],
              ['On Hold Parties', holdCount],
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between py-2">
                <dt className="text-slate-500">{k}</dt><dd className="font-semibold text-slate-800 tabular-nums">{v}</dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
      </div>

      <DispatchSlipModal
        isOpen={showSlipModal}
        onClose={() => setShowSlipModal(false)}
        slips={isAllMode ? allModeSlips : null}
        parties={isAllMode ? null : (plan?.inStockParties || [])}
        locationName={activeLocationName}
        dispatchDate={dispatchDate}
      />

      <SmartDispatchModal
        isOpen={showDispatchModal}
        onClose={() => setShowDispatchModal(false)}
        lines={selectedLines}
        locations={locations}
        stockMap={stockMap}
        defaultGodownId={isAllMode ? '' : activeLocation}
        defaultDispatchDate={dispatchDate}
        user={user}
        onDispatched={handleDispatched}
      />
    </div>
  );
};

export default SmartDispatchPlanning;
