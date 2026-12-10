import { useState, useEffect, useMemo } from 'react';
import { CalendarClock, ArrowRight, CheckCircle2, AlertTriangle, Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { previewBulkDateShift, bulkShiftTransactionDates } from '../../../services/stockService';
import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { FieldError, errorInputClass } from '@/components/ui/field-error';
import {
  Modal, ModalContent, ModalHeader, ModalBody, ModalFooter, ModalTitle, ModalDescription,
} from '@/components/ui/modal';
import { formatQty } from '@/lib/qty';

const IN_TYPES = ['OPEN_STOCK', 'IN_FACTORY', 'PRODUCTION_IN', 'TRANSFER_IN', 'ADJUSTMENT_IN', 'PURCHASE_IN', 'PURCHASE_IN(TPT)'];

const getLocalDateStr = (offsetDays = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const formatDisplayDate = (isoDate) => {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate || '—';
  const [y, m, d] = isoDate.split('-');
  return `${d}/${m}/${y}`;
};

const formatTypeBadge = (type) => {
  if (type === 'IN_FACTORY') return 'GODOWN IN';
  return String(type || '').replace(/_/g, ' ');
};

const BulkDateShiftModal = ({ isOpen, onClose, selectedTransactions, user, onSuccess }) => {
  const today = getLocalDateStr(0);
  const yesterday = getLocalDateStr(-1);

  const [targetDate, setTargetDate] = useState(yesterday);
  const [preview, setPreview] = useState(null);
  const [previewStatus, setPreviewStatus] = useState('idle'); // 'idle' | 'loading' | 'done' | 'error'
  const [previewError, setPreviewError] = useState('');
  const [dateError, setDateError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const txnIds = useMemo(
    () => (selectedTransactions || []).map((t) => t.txn_id).filter(Boolean),
    [selectedTransactions]
  );

  useEffect(() => {
    if (!isOpen) {
      setTargetDate(getLocalDateStr(-1));
      setPreview(null);
      setPreviewStatus('idle');
      setPreviewError('');
      setDateError('');
      setSubmitting(false);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || txnIds.length === 0 || !targetDate) {
      setPreview(null);
      setPreviewStatus('idle');
      setPreviewError('');
      return;
    }

    if (targetDate > today) {
      setPreview(null);
      setPreviewStatus('error');
      setPreviewError('You cannot pick a date that has not come yet. Please pick today or an older date.');
      return;
    }

    let cancelled = false;
    setPreviewStatus('loading');
    setPreviewError('');

    const timer = setTimeout(async () => {
      try {
        const res = await previewBulkDateShift(txnIds, targetDate);
        if (cancelled) return;
        setPreview(res);
        setPreviewStatus('done');
      } catch (err) {
        if (cancelled) return;
        setPreview(null);
        setPreviewStatus('error');
        setPreviewError(err?.message || 'Something went wrong while checking this date. Please try again.');
      }
    }, 200);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOpen, txnIds, targetDate, today]);

  const handleConfirm = async () => {
    if (!targetDate) {
      setDateError('Please pick a date.');
      return;
    }
    if (targetDate > today) {
      setDateError('You cannot pick a date that has not come yet. Please pick today or an older date.');
      return;
    }
    setDateError('');
    if (!preview?.passed || preview.itemsToShift.length === 0) return;

    setSubmitting(true);
    try {
      const res = await bulkShiftTransactionDates(txnIds, targetDate, user?.user_id);
      toast.success(
        `Shifted ${res.shiftedCount} ${res.shiftedCount === 1 ? 'entry' : 'entries'} to ${formatDisplayDate(targetDate)}`
      );
      onSuccess?.();
      onClose();
    } catch (err) {
      toast.error(err?.message || 'We could not change the date. Please try again.');
    }
    setSubmitting(false);
  };

  const displayItems = preview?.items || [];
  const shiftCount = preview?.itemsToShift?.length || 0;
  const skippedCount = preview?.skippedItems?.length || 0;
  const canSubmit = !submitting && previewStatus === 'done' && preview?.passed && shiftCount > 0;

  return (
    <Modal open={isOpen} onOpenChange={(open) => { if (!open && !submitting) onClose(); }}>
      <ModalContent className="max-w-4xl">
        <ModalHeader>
          <div className="bg-blue-50 p-2 rounded-lg">
            <CalendarClock size={20} className="text-primary" />
          </div>
          <div>
            <ModalTitle asChild>
              <h2 className="text-xl font-bold text-slate-800">Shift Selected Transactions Date</h2>
            </ModalTitle>
            <ModalDescription className="text-xs text-slate-500 mt-0.5">
              Move selected Stock In, Transfer, and Dispatch Out entries to a new date. Transfer pairs move both legs together.
            </ModalDescription>
          </div>
        </ModalHeader>

        <ModalBody className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-end bg-slate-50/70 p-4 rounded-xl border border-slate-200">
            <div className="sm:col-span-5">
              <label className="block text-xs font-semibold text-slate-600 uppercase tracking-wider mb-1.5">
                Shift To Date
              </label>
              <DatePicker
                value={targetDate}
                onChange={(e) => { setTargetDate(e.target.value); setDateError(''); }}
                placeholder="Select target date"
                className={`w-full h-10 bg-white ${errorInputClass(dateError)}`}
                calendarProps={{ disabled: { after: new Date() } }}
              />
              <FieldError message={dateError} />
            </div>

            <div className="sm:col-span-7 flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant={targetDate === yesterday ? 'default' : 'outline'}
                size="sm"
                onClick={() => setTargetDate(yesterday)}
                className="h-9 text-xs"
              >
                Yesterday ({formatDisplayDate(yesterday)})
              </Button>
              <Button
                type="button"
                variant={targetDate === today ? 'default' : 'outline'}
                size="sm"
                onClick={() => setTargetDate(today)}
                className="h-9 text-xs"
              >
                Today ({formatDisplayDate(today)})
              </Button>
            </div>
          </div>

          {previewStatus === 'loading' && (
            <div className="flex items-center gap-2.5 px-4 py-3 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-600">
              <Loader2 size={16} className="animate-spin text-primary shrink-0" />
              <span>Checking stock balances and dependencies for {formatDisplayDate(targetDate)}...</span>
            </div>
          )}

          {previewStatus === 'error' && (
            <div className="flex items-start gap-2.5 px-4 py-3 rounded-xl bg-rose-50 border border-rose-200 text-sm text-rose-700">
              <AlertTriangle size={17} className="shrink-0 mt-0.5" />
              <span>{previewError}</span>
            </div>
          )}

          {previewStatus === 'done' && preview && !preview.passed && (
            <div className="px-4 py-3 rounded-xl bg-rose-50 border border-rose-200 space-y-1.5">
              <div className="flex items-center gap-2 text-sm font-semibold text-rose-800">
                <AlertTriangle size={16} className="shrink-0" />
                <span>We cannot move to {formatDisplayDate(targetDate)} because the stock would go below zero:</span>
              </div>
              <ul className="list-disc pl-5 text-xs text-rose-700 space-y-1">
                {preview.fsgErrors.map((err, i) => (
                  <li key={i}>{err.message}</li>
                ))}
              </ul>
            </div>
          )}

          {previewStatus === 'done' && preview && preview.passed && (
            <div className={`flex items-center justify-between gap-3 px-4 py-3 rounded-xl border text-sm ${
              shiftCount > 0
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-amber-50 border-amber-200 text-amber-800'
            }`}>
              <div className="flex items-center gap-2">
                <CheckCircle2 size={16} className="shrink-0" />
                <span>
                  {shiftCount > 0 ? (
                    <>
                      <strong>{shiftCount}</strong> {shiftCount === 1 ? 'entry' : 'entries'} ready to shift to{' '}
                      <strong>{formatDisplayDate(targetDate)}</strong>.
                      {skippedCount > 0 && ` (${skippedCount} already on this date will be skipped.)`}
                    </>
                  ) : (
                    <>All selected entries are already on {formatDisplayDate(targetDate)}.</>
                  )}
                </span>
              </div>
            </div>
          )}

          {displayItems.length > 0 && (
            <div className="border border-slate-200 rounded-xl overflow-hidden">
              <div className="max-h-72 overflow-y-auto overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold sticky top-0">
                    <tr>
                      <th className="px-3 py-2.5">Product</th>
                      <th className="px-3 py-2.5">Type</th>
                      <th className="px-3 py-2.5">Godown</th>
                      <th className="px-3 py-2.5 text-right">Qty</th>
                      <th className="px-3 py-2.5 text-center">Date Change</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 bg-white">
                    {displayItems.map((item) => {
                      const isTransfer = item.kind === 'transfer';
                      const row = isTransfer ? item.outLeg : item.txn;
                      const isSameDate = isTransfer
                        ? (item.outLeg.txn_date === targetDate && item.inLeg.txn_date === targetDate)
                        : (item.txn.txn_date === targetDate && (!item.txn.dispatch_plan_id || item.displayDate === targetDate));
                      const isIn = !isTransfer && IN_TYPES.includes(row.txn_type);

                      return (
                        <tr key={item.key} className={isSameDate ? 'bg-slate-50/60 text-slate-400' : ''}>
                          <td className="px-3 py-2 font-medium text-slate-800">
                            {row.products?.name || '—'}
                          </td>
                          <td className="px-3 py-2">
                            <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${
                              isTransfer ? 'bg-amber-50 text-amber-700' :
                              isIn ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
                            }`}>
                              {isTransfer ? 'TRANSFER PAIR' : formatTypeBadge(row.txn_type)}
                            </span>
                          </td>
                          <td className="px-3 py-2 text-slate-600">
                            {isTransfer ? (
                              <span className="inline-flex items-center gap-1">
                                <span>{item.outLeg.godowns?.name || '—'}</span>
                                <ArrowRight size={11} className="text-slate-400" />
                                <span>{item.inLeg.godowns?.name || '—'}</span>
                              </span>
                            ) : (
                              row.godowns?.name || '—'
                            )}
                          </td>
                          <td className={`px-3 py-2 text-right font-semibold tabular-nums ${
                            isTransfer ? 'text-amber-700' : isIn ? 'text-emerald-600' : 'text-rose-600'
                          }`}>
                            {isTransfer ? '' : isIn ? '+' : '-'}{formatQty(row.qty)}
                          </td>
                          <td className="px-3 py-2 text-center whitespace-nowrap">
                            {isSameDate ? (
                              <span className="text-slate-400">Already {formatDisplayDate(targetDate)}</span>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 font-medium">
                                <span className="text-slate-500">{formatDisplayDate(item.displayDate)}</span>
                                <ArrowRight size={12} className="text-primary" />
                                <span className="text-primary font-semibold">{formatDisplayDate(targetDate)}</span>
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </ModalBody>

        <ModalFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button type="button" onClick={handleConfirm} disabled={!canSubmit}>
            {submitting
              ? 'Shifting...'
              : shiftCount > 0
                ? `Shift ${shiftCount} ${shiftCount === 1 ? 'Entry' : 'Entries'}`
                : 'Shift Date'}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
};

export default BulkDateShiftModal;
