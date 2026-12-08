import React, { useState, useEffect } from 'react';
import { PackagePlus, Warehouse, Calendar, AlertCircle } from 'lucide-react';
import toast from 'react-hot-toast';
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { bulkAddProductionStock } from '../../../services/stockService';
import { sanitizeQtyInput, roundQty, formatQty } from '@/lib/qty';

const getTodayLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const RecordProductionModal = ({
  isOpen,
  onClose,
  items = [],
  ownGodowns = [],
  defaultGodownId = '',
  user,
  onSuccess,
}) => {
  const [txnDate, setTxnDate] = useState(getTodayLocal());
  const [rows, setRows] = useState([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setTxnDate(getTodayLocal());
    const fallbackGodown =
      defaultGodownId ||
      ownGodowns.find(g => g.name.trim().toLowerCase() === 'godown')?.godown_id ||
      ownGodowns[0]?.godown_id ||
      '';

    setRows(
      items.map(item => {
        const preferredGodown =
          defaultGodownId ||
          item.targetGodowns?.[0]?.godownId ||
          item.assignedGodowns?.[0]?.godownId ||
          item.assignedGodown?.godownId ||
          fallbackGodown;
        return {
          productId: item.productId,
          productName: item.productName,
          unit: item.unit,
          minProductionQty: item.minProductionQty,
          qty: item.plannedProdQty > 0 ? String(item.plannedProdQty) : String(item.minProductionQty || ''),
          godownId: preferredGodown,
          checked: true,
        };
      })
    );
  }, [isOpen, items, defaultGodownId, ownGodowns]);

  const applyGodownToAll = (godownId) => {
    setRows(prev => prev.map(r => ({ ...r, godownId })));
  };

  const handleSubmit = async () => {
    if (!txnDate) {
      toast.error('Select a production date.');
      return;
    }
    if (txnDate > getTodayLocal()) {
      toast.error('Production date cannot be in the future.');
      return;
    }
    const selected = rows.filter(r => r.checked);
    if (selected.length === 0) {
      toast.error('Select at least one product to record.');
      return;
    }
    const missingGodown = selected.find(r => !r.godownId);
    if (missingGodown) {
      toast.error(`Select a destination godown for ${missingGodown.productName}.`);
      return;
    }
    const invalidQty = selected.find(r => !r.qty || Number(r.qty) <= 0);
    if (invalidQty) {
      toast.error(`Enter a valid quantity for ${invalidQty.productName}.`);
      return;
    }

    setSubmitting(true);
    try {
      const payload = selected.map(r => ({
        product_id: r.productId,
        godown_id: r.godownId,
        qty: roundQty(r.qty),
        txn_date: txnDate,
        created_by: user?.user_id,
      }));
      await bulkAddProductionStock(payload);
      toast.success(`Recorded production for ${payload.length} product${payload.length !== 1 ? 's' : ''}`);
      onSuccess?.(selected.map(r => r.productId));
      onClose();
    } catch (err) {
      toast.error(err.message || 'Failed to record production');
    }
    setSubmitting(false);
  };

  const selectedCount = rows.filter(r => r.checked).length;

  return (
    <Modal open={isOpen} onOpenChange={(open) => { if (!open && !submitting) onClose(); }}>
      <ModalContent className="max-w-3xl">
        <ModalHeader>
          <div className="flex items-center gap-3 pr-10">
            <div className="p-2 rounded-lg bg-emerald-50 text-emerald-600">
              <PackagePlus size={20} />
            </div>
            <div>
              <h2 className="text-lg font-bold text-slate-800">Record Production Stock In</h2>
              <p className="text-xs text-slate-500">
                Posts <span className="font-semibold text-indigo-600">PRODUCTION_IN</span> entries into live godown stock and updates shortages immediately.
              </p>
            </div>
          </div>
        </ModalHeader>

        <ModalBody>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-slate-50 p-3 rounded-xl border border-slate-200">
            <div>
              <label className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide flex items-center gap-1 mb-1">
                <Calendar size={12} /> Production Date
              </label>
              <DatePicker
                value={txnDate}
                onChange={(e) => setTxnDate(e.target.value)}
                calendarProps={{ disabled: { after: new Date() } }}
                className="h-9 text-xs bg-white"
              />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide flex items-center gap-1 mb-1">
                <Warehouse size={12} /> Set Godown for All
              </label>
              <select
                value={rows[0]?.godownId || ''}
                onChange={(e) => applyGodownToAll(e.target.value)}
                className="w-full h-9 px-2.5 text-xs rounded-md border border-slate-200 bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-primary/30"
              >
                <option value="">Select Godown...</option>
                {ownGodowns.map(g => (
                  <option key={g.godown_id} value={g.godown_id}>{g.name}</option>
                ))}
              </select>
            </div>
          </div>

          {ownGodowns.length === 0 ? (
            <div className="flex items-center gap-2 p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs">
              <AlertCircle size={16} /> No active Own godowns found. Add an Own godown in Master first.
            </div>
          ) : (
            <div className="rounded-xl border border-slate-200 overflow-hidden">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-[10px] uppercase text-slate-500">
                  <tr>
                    <th className="px-3 py-2 text-left w-8">
                      <input
                        type="checkbox"
                        checked={rows.length > 0 && rows.every(r => r.checked)}
                        onChange={(e) => setRows(prev => prev.map(r => ({ ...r, checked: e.target.checked })))}
                        className="rounded border-slate-300"
                      />
                    </th>
                    <th className="px-3 py-2 text-left">Product</th>
                    <th className="px-3 py-2 text-right">Min Needed</th>
                    <th className="px-3 py-2 text-left w-44">Godown</th>
                    <th className="px-3 py-2 text-right w-32">Produce Qty</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {rows.map((r, idx) => (
                    <tr key={r.productId} className={r.checked ? 'bg-white' : 'bg-slate-50/50 opacity-60'}>
                      <td className="px-3 py-2">
                        <input
                          type="checkbox"
                          checked={r.checked}
                          onChange={(e) => setRows(prev => prev.map((row, i) => i === idx ? { ...row, checked: e.target.checked } : row))}
                          className="rounded border-slate-300"
                        />
                      </td>
                      <td className="px-3 py-2">
                        <div className="font-semibold text-slate-800">{r.productName}</div>
                        <div className="text-[10px] text-slate-400">Unit: {r.unit}</div>
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-rose-600 font-semibold">
                        {formatQty(r.minProductionQty)} {r.unit}
                      </td>
                      <td className="px-3 py-2">
                        <select
                          disabled={!r.checked}
                          value={r.godownId}
                          onChange={(e) => setRows(prev => prev.map((row, i) => i === idx ? { ...row, godownId: e.target.value } : row))}
                          className="w-full h-8 px-2 text-xs rounded-md border border-slate-200 bg-white text-slate-700"
                        >
                          <option value="">Select Godown...</option>
                          {ownGodowns.map(g => (
                            <option key={g.godown_id} value={g.godown_id}>{g.name}</option>
                          ))}
                        </select>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <input
                          disabled={!r.checked}
                          inputMode="decimal"
                          value={r.qty}
                          onChange={(e) => setRows(prev => prev.map((row, i) => i === idx ? { ...row, qty: sanitizeQtyInput(e.target.value) } : row))}
                          className="w-full h-8 px-2 text-right tabular-nums rounded-md border border-slate-200 font-semibold text-emerald-700 focus:outline-none focus:ring-2 focus:ring-primary/30"
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </ModalBody>

        <ModalFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button size="sm" onClick={handleSubmit} disabled={submitting || selectedCount === 0 || ownGodowns.length === 0} className="gap-1.5">
            <PackagePlus size={14} />
            {submitting ? 'Saving...' : `Record Production (${selectedCount})`}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
};

export default RecordProductionModal;
