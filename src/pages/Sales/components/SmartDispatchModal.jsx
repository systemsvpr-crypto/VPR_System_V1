import { useState, useEffect, useMemo } from 'react';
import { Truck, Plus, Trash2, MessageCircle, AlertTriangle, Warehouse } from 'lucide-react';
import toast from 'react-hot-toast';
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dropdown } from '@/components/ui/dropdown';
import { DatePicker } from '@/components/ui/date-picker';
import { sanitizeQtyInput, roundQty, formatQty } from '@/lib/qty';
import {
  saveDispatchPlan, completeDispatchWithStockOut, batchUpdateInformAfterDispatch, deleteDispatchPlansBulk,
} from '../../../services/salesService';

const WHATSAPP_KEY = 'dispatch_confirmation_whatsapp'; // shared with Dispatch Completed

const getTodayLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

let rowSeq = 0;
const newRowKey = () => `r${++rowSeq}`;

// One row per (order line, godown). A line the plan splits across several
// godowns (All Available) starts as one row per godown; the user can add or
// remove splits. Each row becomes its own dispatch (DN-xxxx).
const buildRows = (lines, defaultGodownId, defaultDate) => {
  const today = defaultDate || getTodayLocal();
  const rows = [];
  lines.forEach(l => {
    const allocs = (l.godownAllocations || []).filter(a => a.qty > 0);
    if (allocs.length > 0) {
      allocs.forEach(a => rows.push({
        key: newRowKey(), line: l, godownId: a.godownId, dispatchDate: today, quantity: String(a.qty),
      }));
    } else {
      rows.push({
        key: newRowKey(), line: l, godownId: defaultGodownId || '', dispatchDate: today,
        quantity: String(l.suggested > 0 ? l.suggested : l.remaining),
      });
    }
  });
  return rows;
};

/**
 * Dispatch straight from Smart Dispatch Planning — same manual inputs as
 * Dispatch Completed (godown, dispatch date, dispatch qty, WhatsApp), in one
 * step: each row books a dispatch plan for the order line and completes it
 * with stock out, then marks it Informed (+ WhatsApp confirmation).
 */
const SmartDispatchModal = ({ isOpen, onClose, lines, locations, stockMap, defaultGodownId, defaultDispatchDate, user, onDispatched }) => {
  const [rows, setRows] = useState([]);
  const [saving, setSaving] = useState(false);
  const [whatsappEnabled, setWhatsappEnabled] = useState(() => {
    try { return localStorage.getItem(WHATSAPP_KEY) !== 'off'; } catch { return true; }
  });

  // Rows are built once when the modal opens — a background refresh of the
  // plan (window focus, after a dispatch) must not wipe what the user typed.
  useEffect(() => {
    if (isOpen) setRows(buildRows(lines || [], defaultGodownId, defaultDispatchDate));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const getStock = (productId, godownId) => roundQty(Number(stockMap?.[productId]?.[godownId] ?? 0));

  const godownOptions = (productId) => (locations || []).map(g => ({
    value: g.godown_id,
    label: `${g.name} (Stock: ${formatQty(getStock(productId, g.godown_id))})`,
  }));

  const updateRow = (key, field, value) =>
    setRows(prev => prev.map(r => (r.key === key ? { ...r, [field]: value } : r)));
  const removeRow = (key) => setRows(prev => prev.filter(r => r.key !== key));
  const splitRow = (row) => setRows(prev => {
    const idx = prev.findIndex(r => r.key === row.key);
    const copy = { key: newRowKey(), line: row.line, godownId: '', dispatchDate: row.dispatchDate, quantity: '' };
    return [...prev.slice(0, idx + 1), copy, ...prev.slice(idx + 1)];
  });

  // Qty entered per order line (across its splits) and per product+godown
  // (across every row) — for the over-pending and stock warnings.
  const { qtyByLine, qtyByStock } = useMemo(() => {
    const byLine = new Map();
    const byStock = new Map();
    rows.forEach(r => {
      const q = Number(r.quantity) || 0;
      byLine.set(r.line.itemId, roundQty((byLine.get(r.line.itemId) || 0) + q));
      if (r.godownId) {
        const k = `${r.line.productId}|${r.godownId}`;
        byStock.set(k, roundQty((byStock.get(k) || 0) + q));
      }
    });
    return { qtyByLine: byLine, qtyByStock: byStock };
  }, [rows]);

  const totalQty = roundQty(rows.reduce((s, r) => s + (Number(r.quantity) || 0), 0));

  const validate = () => {
    const errors = [];
    rows.forEach(r => {
      const label = `${r.line.partyName} — ${r.line.productName} (${r.line.orderNumber})`;
      if (!r.godownId) errors.push(`${label}: select a godown.`);
      if (!r.dispatchDate) errors.push(`${label}: select a dispatch date.`);
      if (!(Number(r.quantity) > 0)) errors.push(`${label}: enter a valid dispatch qty.`);
    });
    const seen = new Set();
    rows.forEach(r => {
      if (seen.has(r.line.itemId)) return;
      seen.add(r.line.itemId);
      const q = qtyByLine.get(r.line.itemId) || 0;
      if (q > r.line.remaining) {
        errors.push(`${r.line.partyName} — ${r.line.productName}: dispatch qty (${formatQty(q)}) is more than pending (${formatQty(r.line.remaining)}).`);
      }
    });
    return errors;
  };

  const handleDispatch = async () => {
    if (rows.length === 0) { toast.error('Nothing to dispatch.'); return; }
    const errors = validate();
    if (errors.length > 0) { toast.error(errors[0]); return; }

    setSaving(true);
    const failures = [];
    const completedPlanIds = [];
    const qtyByPlan = {};
    const dispatchedItemIds = new Set();
    let partialLines = 0;

    for (const r of rows) {
      const l = r.line;
      const qty = roundQty(Number(r.quantity));
      const label = `${l.partyName} — ${l.productName} (${l.orderNumber})`;
      let planRow = null;
      try {
        // 1. Book the dispatch plan for exactly this qty (master unit).
        planRow = await saveDispatchPlan({
          order_item_id: l.itemId,
          quantity: qty,
          unit: (l.unit || '').toLowerCase() || null,
          converted_qty: qty,
          godown_id: r.godownId,
          unit_price: l.unitPrice,
          dispatch_date: r.dispatchDate,
          created_by: user?.user_id,
        });
        // 2. Complete it with stock out from the chosen godown.
        const result = await completeDispatchWithStockOut({
          plan_id: planRow.plan_id,
          product_id: l.productId,
          godown_id: r.godownId,
          quantity: qty,
          dispatch_date: r.dispatchDate,
          dispatch_number: planRow.dispatch_number,
          created_by: user?.user_id,
        });
        completedPlanIds.push(planRow.plan_id);
        qtyByPlan[planRow.plan_id] = result.dispatched_qty;
        dispatchedItemIds.add(l.itemId);
      } catch (err) {
        // Stock-out failed after the plan was booked — remove the plan so
        // the qty stays in Smart / Dispatch Planning instead of a stray
        // Pending row in Dispatch Completed.
        if (planRow?.plan_id) {
          try { await deleteDispatchPlansBulk([planRow.plan_id]); } catch { /* left pending */ }
        }
        failures.push(`${label}: ${err.message || 'failed'}`);
      }
    }

    dispatchedItemIds.forEach(id => {
      const line = rows.find(r => r.line.itemId === id)?.line;
      if (line && (qtyByLine.get(id) || 0) < line.remaining) partialLines++;
    });

    if (completedPlanIds.length > 0) {
      let notifyResults = [];
      try {
        const res = await batchUpdateInformAfterDispatch(completedPlanIds, 'Informed', qtyByPlan, whatsappEnabled);
        notifyResults = res.notifyResults || [];
      } catch (err) {
        failures.push(`Dispatched, but failed to mark as informed: ${err.message}`);
      }
      const sent = notifyResults.filter(n => n.sent).length;
      const noPhone = notifyResults.filter(n => !n.sent && n.reason === 'no_phone').length;
      const waFailed = notifyResults.length - sent - noPhone;

      let msg = `Dispatched ${completedPlanIds.length} dispatch${completedPlanIds.length !== 1 ? 'es' : ''} with stock out`;
      if (partialLines > 0) msg += ` (${partialLines} partial — rest still pending)`;
      if (whatsappEnabled) {
        if (sent > 0) msg += ` — ${sent} customer(s) notified via WhatsApp`;
        if (noPhone > 0) msg += `, ${noPhone} skipped (no phone number)`;
        if (waFailed > 0) msg += `, ${waFailed} WhatsApp message(s) failed`;
      } else {
        msg += ' (WhatsApp off)';
      }
      waFailed > 0 ? toast.error(msg) : toast.success(msg);
    }
    if (failures.length > 0) {
      toast.error(failures.length === 1 ? failures[0] : `${failures.length} failed — ${failures[0]}`);
    }

    setSaving(false);
    if (completedPlanIds.length > 0) {
      onDispatched?.([...dispatchedItemIds]);
      if (failures.length === 0) onClose();
      else setRows(prev => prev.filter(r => !dispatchedItemIds.has(r.line.itemId)));
    }
  };

  const toggleWhatsapp = () => {
    const next = !whatsappEnabled;
    setWhatsappEnabled(next);
    try { localStorage.setItem(WHATSAPP_KEY, next ? 'on' : 'off'); } catch { /* ignore */ }
  };

  return (
    <Modal open={isOpen} onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <ModalContent className="max-w-5xl max-h-[90vh] flex flex-col">
        <ModalHeader>
          <div className="p-2 rounded-lg bg-primary/10 text-primary"><Truck size={18} /></div>
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-800">Dispatch Now</h2>
            <p className="text-[11px] text-slate-500">
              Pick the godown, date and qty for each line. Stock goes out and the dispatch is marked complete — same as Dispatch Completed.
            </p>
          </div>
        </ModalHeader>

        <ModalBody className="space-y-2 text-xs">
          {rows.length === 0 && (
            <p className="text-center text-slate-400 py-8">No lines selected.</p>
          )}
          {rows.map(r => {
            const l = r.line;
            const stock = r.godownId ? getStock(l.productId, r.godownId) : null;
            const usedHere = r.godownId ? (qtyByStock.get(`${l.productId}|${r.godownId}`) || 0) : 0;
            const lineTotal = qtyByLine.get(l.itemId) || 0;
            const overPending = lineTotal > l.remaining;
            const shortStock = stock !== null && usedHere > stock;
            const splitCount = rows.filter(x => x.line.itemId === l.itemId).length;
            return (
              <div key={r.key} className="rounded-lg border border-slate-200 bg-white p-3 flex flex-col gap-2">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-semibold text-slate-800 break-words">{l.productName}</div>
                    <div className="text-[11px] text-slate-500">
                      {l.partyName} · Order {l.orderNumber} · Pending{' '}
                      <span className="font-semibold text-slate-700">{formatQty(l.remaining)} {l.unit}</span>
                      {splitCount > 1 && <span className="text-blue-600"> · split {formatQty(lineTotal)} total</span>}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <button type="button" onClick={() => splitRow(r)} disabled={saving}
                      title="Dispatch part of this line from another godown"
                      className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 text-[11px] text-slate-600 hover:bg-slate-50">
                      <Plus size={12} /> Split godown
                    </button>
                    <button type="button" onClick={() => removeRow(r.key)} disabled={saving} title="Remove"
                      className="p-1.5 rounded text-slate-400 hover:text-red-600 hover:bg-red-50">
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="text-[10px] font-semibold text-primary uppercase tracking-wider">Godown:</span>
                  <Dropdown
                    value={r.godownId || ''}
                    onValueChange={(v) => updateRow(r.key, 'godownId', v)}
                    options={godownOptions(l.productId)}
                    placeholder="Select godown..."
                    searchPlaceholder="Search godowns..."
                    align="start"
                    disabled={saving}
                    className="h-8 text-xs w-60 bg-white"
                  />
                  <span className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider ml-1">Dispatch Date:</span>
                  <DatePicker
                    value={r.dispatchDate || ''}
                    onChange={(e) => updateRow(r.key, 'dispatchDate', e.target.value)}
                    name="dispatch_date"
                    placeholder="Select date..."
                    className="h-8 text-xs w-36 bg-white"
                    disabled={saving}
                  />
                  <span className="text-[10px] font-semibold text-primary uppercase tracking-wider ml-1">Dispatch Qty:</span>
                  <Input type="text" inputMode="decimal" placeholder="Qty"
                    value={r.quantity}
                    onChange={(e) => updateRow(r.key, 'quantity', sanitizeQtyInput(e.target.value))}
                    disabled={saving}
                    className={`h-8 text-xs w-24 text-center bg-white ${overPending ? 'border-red-400' : ''}`} />
                  <span className="text-[11px] text-slate-500">{l.unit}</span>
                  {stock !== null && (
                    <span className={`text-[11px] font-medium inline-flex items-center gap-1 ${stock <= 0 ? 'text-red-500' : shortStock ? 'text-amber-600' : 'text-emerald-600'}`}>
                      <Warehouse size={11} /> Stock: {formatQty(stock)}
                    </span>
                  )}
                </div>
                {(overPending || shortStock) && (
                  <div className="flex items-center gap-1.5 text-[11px] text-amber-700">
                    <AlertTriangle size={12} />
                    {overPending
                      ? `Total for this line (${formatQty(lineTotal)}) is more than pending (${formatQty(l.remaining)}).`
                      : `Rows using this godown need ${formatQty(usedHere)} but only ${formatQty(stock)} is in stock.`}
                  </div>
                )}
              </div>
            );
          })}
        </ModalBody>

        <ModalFooter className="justify-between">
          <div className="flex items-center gap-3 mr-auto">
            <button
              type="button"
              onClick={toggleWhatsapp}
              className={`h-9 px-2.5 rounded-md border text-xs font-medium flex items-center gap-1.5 transition-all ${whatsappEnabled
                ? 'bg-green-50 border-green-200 text-green-700 hover:bg-green-100'
                : 'bg-slate-50 border-slate-200 text-slate-500 hover:bg-slate-100'}`}
              title="Dispatch confirmation WhatsApp to the customer"
            >
              <MessageCircle size={14} /> WhatsApp {whatsappEnabled ? 'On' : 'Off'}
            </button>
            <span className="text-xs text-slate-500">
              {rows.length} row{rows.length !== 1 ? 's' : ''} · <span className="font-semibold text-slate-700">{formatQty(totalQty)}</span> total
            </span>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="button" size="sm" onClick={handleDispatch} disabled={saving || rows.length === 0} className="gap-1.5">
            <Truck size={14} /> {saving ? 'Dispatching...' : 'Dispatch & Complete'}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
};

export default SmartDispatchModal;
