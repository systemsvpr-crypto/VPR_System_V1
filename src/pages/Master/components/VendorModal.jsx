import { useState, useEffect } from 'react';
import { Building2, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { createVendor, updateVendor, deleteVendor } from '../../../services/vendorService';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { FieldError, errorInputClass } from '@/components/ui/field-error';
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter, ModalTitle } from '@/components/ui/modal';
import { canEditOrDelete } from '@/lib/permissions';
import { useConfirm } from '@/hooks/useConfirm';

const VendorModal = ({ isOpen, onClose, onSuccess, editingVendor, user, onDelete }) => {
  const confirm = useConfirm();
  const [name, setName] = useState('');
  const [location, setLocation] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [email, setEmail] = useState('');
  const [gstNumber, setGstNumber] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [errors, setErrors] = useState({});

  const isEditing = !!editingVendor;
  const canDeleteVendor = canEditOrDelete(user);

  useEffect(() => {
    setErrors({});
    if (!isOpen) {
      if (!editingVendor) {
        setName(''); setLocation(''); setPhoneNumber(''); setEmail(''); setGstNumber('');
      }
    } else if (editingVendor) {
      setName(editingVendor.name || '');
      setLocation(editingVendor.location || '');
      setPhoneNumber(editingVendor.phone_number || '');
      setEmail(editingVendor.email || '');
      setGstNumber(editingVendor.gst_number || '');
    }
  }, [isOpen, editingVendor]);

  const validatePhone = (phone) => /^\d{10}$/.test(phone);
  const validateEmail = (email) => !email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

  const handleSubmit = async (e) => {
    e.preventDefault();
    const nextErrors = {};
    if (!name.trim()) nextErrors.name = 'Vendor name is required.';
    if (phoneNumber && !validatePhone(phoneNumber)) nextErrors.phoneNumber = 'Phone number must be exactly 10 digits.';
    if (email && !validateEmail(email)) nextErrors.email = 'Please enter a valid email address.';
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }
    setErrors({});
    setSubmitting(true);
    try {
      const payload = { name: name.trim(), location: location.trim(), phone_number: phoneNumber.trim(), email: email.trim(), gst_number: gstNumber.trim() };
      if (isEditing) {
        const updated = await updateVendor({ ...payload, vendor_id: editingVendor.vendor_id });
        toast.success('Vendor updated successfully');
        onClose();
        onSuccess(updated);
      } else {
        const created = await createVendor(payload);
        toast.success('Vendor created successfully');
        onClose();
        onSuccess(created);
      }
    } catch (err) { toast.error(err.message); }
    setSubmitting(false);
  };

  const handleDelete = async () => {
    if (!(await confirm(`Delete vendor "${editingVendor?.name}"? This cannot be undone.`))) return;
    setDeleting(true);
    try {
      await deleteVendor(editingVendor.vendor_id);
      toast.success('Vendor deleted successfully');
      onClose();
      onSuccess();
      if (onDelete) onDelete();
    } catch (err) { toast.error(err.message); }
    setDeleting(false);
  };

  return (
    <Modal open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
      <ModalContent className="max-w-lg">
        <ModalHeader>
          <div className="bg-primary/10 p-2 rounded-lg"><Building2 size={20} className="text-primary" /></div>
          <ModalTitle asChild>
            <h2 className="text-xl font-bold text-slate-800">{isEditing ? 'Edit Vendor' : 'Add Vendor'}</h2>
          </ModalTitle>
        </ModalHeader>
        <form onSubmit={handleSubmit} noValidate>
          <ModalBody>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <label className="block text-sm font-medium text-slate-700 mb-1">Vendor Name <span className="text-red-500">*</span></label>
                <Input
                  value={name}
                  onChange={(e) => { setName(e.target.value); setErrors((p) => ({ ...p, name: undefined })); }}
                  placeholder="Enter vendor name"
                  className={errorInputClass(errors.name)}
                  autoFocus
                />
                <FieldError message={errors.name} />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Location</label>
                <Input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Enter location" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Phone Number</label>
                <div className="relative">
                  <span className="absolute inset-y-0 left-0 flex items-center pl-3 text-slate-500 text-sm font-medium pointer-events-none">+91</span>
                  <Input
                    value={phoneNumber}
                    onChange={(e) => { setPhoneNumber(e.target.value.replace(/\D/g, '').slice(0, 10)); setErrors((p) => ({ ...p, phoneNumber: undefined })); }}
                    placeholder="Enter phone number"
                    className={`pl-12 ${errorInputClass(errors.phoneNumber)}`}
                  />
                </div>
                <FieldError message={errors.phoneNumber} />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Email</label>
                <Input
                  value={email}
                  onChange={(e) => { setEmail(e.target.value); setErrors((p) => ({ ...p, email: undefined })); }}
                  placeholder="Enter email"
                  className={errorInputClass(errors.email)}
                />
                <FieldError message={errors.email} />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">GST Number</label>
                <Input value={gstNumber} onChange={(e) => setGstNumber(e.target.value)} placeholder="Enter GST number" />
              </div>
            </div>
          </ModalBody>
          <ModalFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            {isEditing && canDeleteVendor && (
              <Button type="button" variant="destructive" onClick={handleDelete} disabled={deleting} className="mr-auto">
                <Trash2 size={16} className="mr-1" />
                {deleting ? 'Deleting...' : 'Delete'}
              </Button>
            )}
            <Button type="submit" disabled={submitting}>{submitting ? 'Saving...' : isEditing ? 'Update Vendor' : 'Save Vendor'}</Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
};

export default VendorModal;
