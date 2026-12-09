import { useState, useEffect } from 'react';
import { Truck, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { createTransporter, updateTransporter, deleteTransporter } from '../../../services/transporterService';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { FieldError, errorInputClass } from '@/components/ui/field-error';
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter, ModalTitle } from '@/components/ui/modal';
import { canEditOrDelete } from '@/lib/permissions';
import { useConfirm } from '@/hooks/useConfirm';

const TransporterModal = ({ isOpen, onClose, onSuccess, editingTransporter, user, onDelete, godowns }) => {
  const confirm = useConfirm();
  const [name, setName] = useState('');
  const [vehicleNumber, setVehicleNumber] = useState('');
  const [driverPhoneNumber, setDriverPhoneNumber] = useState('');
  const [maintainGodown, setMaintainGodown] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [errors, setErrors] = useState({});

  const isEditing = !!editingTransporter;
  const canDeleteTransporter = canEditOrDelete(user);

  useEffect(() => {
    setErrors({});
    if (!isOpen) {
      if (!editingTransporter) {
        setName(''); setVehicleNumber(''); setDriverPhoneNumber(''); setMaintainGodown(true);
      }
    } else if (editingTransporter) {
      setName(editingTransporter.name || '');
      setVehicleNumber(editingTransporter.vehicle_number || '');
      setDriverPhoneNumber(editingTransporter.driver_phone_number || '');
      setMaintainGodown((godowns || []).some(g => g.godown_id === editingTransporter.transporter_id && g.is_active));
    } else {
      setMaintainGodown(true);
    }
  }, [isOpen, editingTransporter, godowns]);

  const validatePhone = (phone) => /^\d{10}$/.test(phone);

  const handleSubmit = async (e) => {
    e.preventDefault();
    const nextErrors = {};
    if (!name.trim()) nextErrors.name = 'Transporter name is required.';
    if (driverPhoneNumber && !validatePhone(driverPhoneNumber)) nextErrors.driverPhoneNumber = 'Phone number must be exactly 10 digits.';
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }
    setErrors({});
    setSubmitting(true);
    try {
      const payload = { name: name.trim(), vehicle_number: vehicleNumber.trim(), driver_phone_number: driverPhoneNumber.trim(), maintainGodown };
      if (isEditing) {
        await updateTransporter({ ...payload, transporter_id: editingTransporter.transporter_id });
        toast.success('Transporter updated successfully');
      } else {
        await createTransporter(payload);
        toast.success('Transporter created successfully');
      }
      onClose();
      onSuccess();
    } catch (err) { toast.error(err.message); }
    setSubmitting(false);
  };

  const handleDelete = async () => {
    if (!(await confirm(`Delete transporter "${editingTransporter?.name}"? This cannot be undone.`))) return;
    setDeleting(true);
    try {
      await deleteTransporter(editingTransporter.transporter_id);
      toast.success('Transporter deleted successfully');
      onClose();
      onSuccess();
      if (onDelete) onDelete();
    } catch (err) { toast.error(err.message); }
    setDeleting(false);
  };

  return (
    <Modal open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
      <ModalContent className="max-w-md">
        <ModalHeader>
          <div className="bg-primary/10 p-2 rounded-lg"><Truck size={20} className="text-primary" /></div>
          <ModalTitle asChild>
            <h2 className="text-xl font-bold text-slate-800">{isEditing ? 'Edit Transporter' : 'Add Transporter'}</h2>
          </ModalTitle>
        </ModalHeader>
        <form onSubmit={handleSubmit} noValidate>
          <ModalBody>
            <div className="flex flex-col gap-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Transporter Name <span className="text-red-500">*</span></label>
                <Input
                  value={name}
                  onChange={(e) => { setName(e.target.value); setErrors((p) => ({ ...p, name: undefined })); }}
                  placeholder="Enter transporter name"
                  className={errorInputClass(errors.name)}
                  autoFocus
                />
                <FieldError message={errors.name} />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Vehicle Number</label>
                <Input value={vehicleNumber} onChange={(e) => setVehicleNumber(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} placeholder="CG04AR5695" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Driver Phone Number</label>
                <div className="relative">
                  <span className="absolute inset-y-0 left-0 flex items-center pl-3 text-slate-500 text-sm font-medium pointer-events-none">+91</span>
                  <Input
                    value={driverPhoneNumber}
                    onChange={(e) => { setDriverPhoneNumber(e.target.value.replace(/\D/g, '').slice(0, 10)); setErrors((p) => ({ ...p, driverPhoneNumber: undefined })); }}
                    placeholder="Enter driver phone number"
                    className={`pl-12 ${errorInputClass(errors.driverPhoneNumber)}`}
                  />
                </div>
                <FieldError message={errors.driverPhoneNumber} />
              </div>
              <label className="flex items-start gap-2.5 cursor-pointer">
                <input type="checkbox" checked={maintainGodown} onChange={(e) => setMaintainGodown(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer" />
                <span className="text-sm">
                  <span className="font-medium text-slate-700">Maintain Godown</span>
                  <span className="block text-xs text-slate-400">
                    {maintainGodown
                      ? 'Also stored as a godown, so it shows up in Live Stock / Godown Summary.'
                      : "Won't be stored as a godown — this transporter shows in Transporters only."}
                  </span>
                </span>
              </label>
            </div>
          </ModalBody>
          <ModalFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            {isEditing && canDeleteTransporter && (
              <Button type="button" variant="destructive" onClick={handleDelete} disabled={deleting} className="mr-auto">
                <Trash2 size={16} className="mr-1" />
                {deleting ? 'Deleting...' : 'Delete'}
              </Button>
            )}
            <Button type="submit" disabled={submitting}>{submitting ? 'Saving...' : isEditing ? 'Update Transporter' : 'Save Transporter'}</Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
};

export default TransporterModal;
