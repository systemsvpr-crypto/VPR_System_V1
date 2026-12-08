import { useState, useEffect, useMemo } from 'react';
import { AlertTriangle } from 'lucide-react';
import { getAllProductStock, getAllGodowns } from '../services/masterService';
import { getUndispatchedOrderQtyByProduct } from '../services/salesService';
import { roundQty } from '../lib/qty';
import { ImsButton } from './ProductImsModal';

const fmtStock = (n) => Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });

// Live godown stock for every product, loaded while `isOpen` is true (a
// form/modal being open). Returns { [product_id]: { [godown_id]: qty } }.
export const useGodownStock = (isOpen) => {
  const [stockByProduct, setStockByProduct] = useState({});
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    getAllProductStock()
      .then(rows => {
        if (cancelled) return;
        const map = {};
        (rows || []).forEach(s => {
          if (!map[s.product_id]) map[s.product_id] = {};
          map[s.product_id][s.godown_id] = (map[s.product_id][s.godown_id] || 0) + (Number(s.current_stock) || 0);
        });
        setStockByProduct(map);
      })
      .catch(() => { if (!cancelled) setStockByProduct({}); });
    return () => { cancelled = true; };
  }, [isOpen]);
  return stockByProduct;
};

// Undispatched ordered qty per product across open (non-void, non-skip) orders.
// Loaded while `isOpen` is true so order forms can show how much current stock
// is already committed to pending / undispatched orders.
export const useUndispatchedOrderQty = (isOpen, excludeOrderId = null) => {
  const [pendingByProduct, setPendingByProduct] = useState({});
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    getUndispatchedOrderQtyByProduct(excludeOrderId)
      .then(map => { if (!cancelled) setPendingByProduct(map || {}); })
      .catch(() => { if (!cancelled) setPendingByProduct({}); });
    return () => { cancelled = true; };
  }, [isOpen, excludeOrderId]);
  return pendingByProduct;
};

// Current stock per product = total across own godowns (Transporter godowns
// left out — that stock hasn't arrived yet). Loaded once on mount; used by
// the Current Stock column in the Purchase tables. Returns { [product_id]: qty }.
export const useOwnStockTotals = () => {
  const [totals, setTotals] = useState({});
  useEffect(() => {
    let cancelled = false;
    Promise.all([getAllProductStock(), getAllGodowns()])
      .then(([rows, godownList]) => {
        if (cancelled) return;
        const own = new Set((godownList || []).filter(g => (g.godown_type || 'Own') === 'Own').map(g => g.godown_id));
        const map = {};
        (rows || []).forEach(s => {
          if (!own.has(s.godown_id)) return;
          map[s.product_id] = (map[s.product_id] || 0) + (Number(s.current_stock) || 0);
        });
        setTotals(map);
      })
      .catch(() => { if (!cancelled) setTotals({}); });
    return () => { cancelled = true; };
  }, []);
  return totals;
};

// Current Stock table cell for one product (used next to the IMS column).
export const StockCell = ({ totals, productId, className = 'px-3 py-3' }) => {
  const qty = productId ? (totals[productId] || 0) : null;
  return (
    <td className={`${className} text-center whitespace-nowrap tabular-nums font-semibold ${qty == null ? 'text-slate-300' : qty <= 0 ? 'text-red-500' : 'text-slate-800'}`}>
      {qty == null ? '—' : fmtStock(qty)}
    </td>
  );
};

/**
 * Full-width stock panel shown under a product row in Create Order / Create
 * Indent: total stock across own godowns, a status badge, and the stock in
 * each own godown holding any.
 * - `requiredQty` (Create Order): the badge says whether stock covers it.
 *   Omitted (Create Indent), the badge just says In stock / Out of stock.
 * - `pendingOrderQty` (Create Order): total qty across existing orders that
 *   hasn't been dispatched yet (so still sitting in Current Stock).
 * - `onShowIms` adds an IMS button that opens the product's IMS details.
 */
const ProductStockPanel = ({ product, stockByProduct, godowns = [], requiredQty, pendingOrderQty = 0, onShowIms }) => {
  const ownGodowns = useMemo(() => godowns
    .filter(g => g.is_active && (g.godown_type || 'Own') === 'Own')
    .sort((a, b) => a.name.localeCompare(b.name)), [godowns]);

  if (!product) return null;
  const perGodown = stockByProduct[product.product_id] || {};
  const unit = (product.unit || '').toUpperCase();
  const total = roundQty(ownGodowns.reduce((sum, g) => sum + (perGodown[g.godown_id] || 0), 0));
  const pending = roundQty(pendingOrderQty || 0);
  const freeStock = roundQty(Math.max(0, total - pending));
  const effectiveAvailable = pending > 0 ? freeStock : total;
  const withStock = ownGodowns
    .filter(g => (perGodown[g.godown_id] || 0) !== 0)
    .sort((a, b) => perGodown[b.godown_id] - perGodown[a.godown_id]);

  const hasReq = requiredQty != null && requiredQty > 0;
  const status = total <= 0
    ? { text: 'Out of stock', panel: 'bg-red-50 border-red-200', value: 'text-red-600', badge: 'bg-red-100 text-red-700' }
    : hasReq && requiredQty > effectiveAvailable
      ? {
          text: pending > 0
            ? `Short by ${fmtStock(requiredQty - effectiveAvailable)} ${unit} (after pending dispatch)`
            : `Short by ${fmtStock(requiredQty - effectiveAvailable)} ${unit}`,
          panel: 'bg-amber-50 border-amber-200',
          value: 'text-amber-700',
          badge: 'bg-amber-100 text-amber-800',
        }
      : {
          text: hasReq
            ? (pending > 0 ? `Enough stock (${fmtStock(freeStock)} ${unit} free)` : 'Enough stock for this order')
            : 'In stock',
          panel: 'bg-emerald-50 border-emerald-200',
          value: 'text-emerald-700',
          badge: 'bg-emerald-100 text-emerald-800',
        };

  return (
    <div className={`col-span-full rounded-lg border px-3 py-2 flex flex-col gap-1.5 ${status.panel}`}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-slate-600 uppercase tracking-wide">Current Stock</span>
          <span className={`text-base font-bold tabular-nums ${status.value}`}>{fmtStock(total)} {unit}</span>
          <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${status.badge}`}>{status.text}</span>
        </div>
        <div className="flex items-center gap-1.5 flex-wrap">
          {withStock.length === 0 ? (
            <span className="text-sm text-red-600">No stock in any godown</span>
          ) : withStock.map(g => (
            <span key={g.godown_id}
              className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-sm bg-white ${perGodown[g.godown_id] < 0 ? 'border-red-200 text-red-600' : 'border-slate-200 text-slate-700'}`}>
              <span className="font-medium">{g.name}</span>
              <span className="font-bold tabular-nums">{fmtStock(perGodown[g.godown_id])}</span>
            </span>
          ))}
        </div>
        {onShowIms && (
          <div className="ml-auto">
            <ImsButton onClick={onShowIms} />
          </div>
        )}
      </div>
      {pending > 0 && (
        <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-amber-100/80 border border-amber-300/80 text-xs font-medium text-amber-900">
          <AlertTriangle size={13} className="text-amber-600 shrink-0" />
          <span>
            <strong className="font-bold tabular-nums">{fmtStock(pending)} {unit}</strong> ordered (not dispatched yet)
            {total > 0 ? (
              <>
                {' '}out of <strong className="font-bold tabular-nums">{fmtStock(total)} {unit}</strong> stock
                {' · '}Net available: <strong className="font-bold tabular-nums">{fmtStock(freeStock)} {unit}</strong>
              </>
            ) : (
              <> · 0 {unit} in stock</>
            )}
          </span>
        </div>
      )}
    </div>
  );
};

export default ProductStockPanel;
