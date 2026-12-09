import { useState, useEffect } from 'react';
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter, ModalTitle } from '@/components/ui/modal';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { FieldError, errorInputClass } from '@/components/ui/field-error';
import { CheckCircle2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { sanitizeQtyInput } from '@/lib/qty';

const getTodayLocalString = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const getEndOfToday = () => {
  const d = new Date();
  d.setHours(23, 59, 59, 999);
  return d;
};

const ArriveConfirmModal = ({ isOpen, onClose, delivery, onConfirm }) => {
  const [qty, setQty] = useState('');
  const [date, setDate] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState({});

  useEffect(() => {
    setErrors({});
    if (isOpen && delivery) {
      setQty(String(delivery.received_quantity || ''));
      setDate(delivery.delivery_date ? delivery.delivery_date.split('T')[0] : '');
    }
  }, [isOpen, delivery]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    const parsedQty = Number(qty);
    const nextErrors = {};
    if (!qty || parsedQty <= 0) nextErrors.qty = 'Please enter a valid quantity.';
    if (!date) {
      nextErrors.date = 'Please select a lifting date.';
    } else {
      const today = getTodayLocalString();
      if (date.slice(0, 10) > today) {
        nextErrors.date = 'Lifting date cannot be a future date when marking as Arrived.';
      }
    }
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }
    setErrors({});

    setSubmitting(true);
    try {
      await onConfirm(delivery.delivery_id, parsedQty, date);
      onClose();
    } catch (err) {
      toast.error(err.message || 'Failed to update status');
    } finally {
      setSubmitting(false);
    }
  };

  if (!delivery) return null;

  return (
    <Modal open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
      <ModalContent className="max-w-md">
        <ModalHeader>
          <div className="flex items-center gap-2">
            <div className="bg-emerald-50 p-1.5 rounded-lg text-emerald-600">
              <CheckCircle2 size={16} />
            </div>
            <ModalTitle className="text-base font-bold text-slate-800">Confirm Arrival</ModalTitle>
          </div>
        </ModalHeader>

        <form onSubmit={handleSubmit} noValidate>
          <ModalBody className="flex flex-col gap-4">
            <p className="text-xs text-slate-500 leading-relaxed">
              Confirming arrival for lift <strong className="text-teal-700">{delivery.lifting_number}</strong>. This will finalize the status to <strong>Arrived</strong> and update the stock directly.
            </p>

            <div className="rounded-lg bg-slate-50 border border-slate-100 p-3 flex flex-col gap-1.5 text-xs text-slate-600">
              <div className="flex justify-between">
                <span>Lift No.:</span>
                <span className="font-semibold text-slate-800">{delivery.lifting_number || '—'}</span>
              </div>
              <div className="flex justify-between">
                <span>Planned Qty:</span>
                <span className="font-semibold text-slate-800">{delivery.received_quantity || 0}</span>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Lifting Date <span className="text-red-500">*</span>
              </label>
              <DatePicker
                name="delivery_date"
                placeholder="Select date"
                value={date}
                onChange={(val) => { setDate(val.target ? val.target.value : val); setErrors(p => ({ ...p, date: undefined })); }}
                className={errorInputClass(errors.date)}
                calendarProps={{ disabled: { after: getEndOfToday() } }}
              />
              <FieldError message={errors.date} />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Actual Received Qty <span className="text-red-500">*</span>
              </label>
              <Input
                type="number"
                step="0.01"
                min="1"
                value={qty}
                onChange={(e) => { setQty(sanitizeQtyInput(e.target.value)); setErrors(p => ({ ...p, qty: undefined })); }}
                placeholder="Enter actual received quantity"
                className={`text-xs ${errorInputClass(errors.qty)}`}
              />
              <FieldError message={errors.qty} />
            </div>
          </ModalBody>

          <ModalFooter>
            <Button variant="outline" size="sm" type="button" onClick={onClose} disabled={submitting}>
              Cancel
            </Button>
            <Button size="sm" type="submit" disabled={submitting} className="bg-emerald-600 hover:bg-emerald-700 text-white gap-1.5 border-none shadow-sm">
              {submitting ? (
                <div className="animate-spin rounded-full h-4 w-4 border-t-2 border-b-2 border-white" />
              ) : (
                <CheckCircle2 size={13} />
              )}
              Confirm & Arrive
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
};

export default ArriveConfirmModal;
