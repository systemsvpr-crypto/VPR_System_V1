import { useState, useEffect, useMemo } from 'react';
import { Users, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { createCustomer, updateCustomer, deleteCustomer } from '../../../services/customerService';
import { getAllRanks } from '../../../services/rankService';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Button } from '@/components/ui/button';
import { Dropdown } from '@/components/ui/dropdown';
import { FieldError, errorInputClass } from '@/components/ui/field-error';
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter, ModalTitle } from '@/components/ui/modal';
import { canEditOrDelete } from '@/lib/permissions';
import { useConfirm } from '@/hooks/useConfirm';

const CustomerModal = ({ isOpen, onClose, onSuccess, editingCustomer, user, onDelete, ranks: propRanks = [] }) => {
  const confirm = useConfirm();
  const [name, setName] = useState('');
  const [location, setLocation] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [email, setEmail] = useState('');
  const [gstNumber, setGstNumber] = useState('');
  const [rankId, setRankId] = useState('');
  const [crmFollowUp, setCrmFollowUp] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [ranksList, setRanksList] = useState(propRanks);
  const [errors, setErrors] = useState({});

  const isEditing = !!editingCustomer;
  const canDeleteCustomer = canEditOrDelete(user);

  useEffect(() => {
    if (propRanks && propRanks.length > 0) {
      setRanksList(propRanks);
    }
  }, [propRanks]);

  useEffect(() => {
    if (isOpen && (!propRanks || propRanks.length === 0)) {
      getAllRanks().then(setRanksList).catch(() => {});
    }
  }, [isOpen, propRanks]);

  useEffect(() => {
    setErrors({});
    if (!isOpen) {
      if (!editingCustomer) {
        setName(''); setLocation(''); setPhoneNumber(''); setEmail(''); setGstNumber(''); setRankId(''); setCrmFollowUp('');
      }
    } else if (editingCustomer) {
      setName(editingCustomer.name || '');
      setLocation(editingCustomer.location || '');
      setPhoneNumber(editingCustomer.phone_number || '');
      setEmail(editingCustomer.email || '');
      setGstNumber(editingCustomer.gst_number || '');
      setRankId(editingCustomer.rank_id || '');
      setCrmFollowUp(editingCustomer.crm_follow_up || '');
    }
  }, [isOpen, editingCustomer]);

  const rankOptions = useMemo(() => {
    const list = (ranksList || []).map((r) => ({
      value: r.rank_id,
      label: r.rank_name,
    }));
    if (rankId) {
      return [{ value: '', label: '— Clear / No Rank —' }, ...list];
    }
    return list;
  }, [ranksList, rankId]);

  const validatePhone = (phone) => /^\d{10}$/.test(phone);
  const validateEmail = (email) => !email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

  const handleSubmit = async (e) => {
    e.preventDefault();
    const nextErrors = {};
    if (!name.trim()) nextErrors.name = 'Customer name is required.';
    if (phoneNumber && !validatePhone(phoneNumber)) nextErrors.phoneNumber = 'Phone number must be exactly 10 digits.';
    if (email && !validateEmail(email)) nextErrors.email = 'Please enter a valid email address.';
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }
    setErrors({});
    setSubmitting(true);
    try {
      const payload = {
        name: name.trim(),
        location: location.trim(),
        phone_number: phoneNumber.trim(),
        email: email.trim(),
        gst_number: gstNumber.trim(),
        rank_id: rankId || null,
        crm_follow_up: crmFollowUp.trim(),
      };
      if (isEditing) {
        const updated = await updateCustomer({ ...payload, customer_id: editingCustomer.customer_id });
        toast.success('Customer updated successfully');
        onClose();
        onSuccess(updated);
      } else {
        const created = await createCustomer(payload);
        toast.success('Customer created successfully');
        onClose();
        onSuccess(created);
      }
    } catch (err) { toast.error(err.message); }
    setSubmitting(false);
  };

  const handleDelete = async () => {
    if (!(await confirm(`Delete customer "${editingCustomer?.name}"? This cannot be undone.`))) return;
    setDeleting(true);
    try {
      await deleteCustomer(editingCustomer.customer_id);
      toast.success('Customer deleted successfully');
      onClose();
      onSuccess();
      if (onDelete) onDelete();
    } catch (err) { toast.error(err.message); }
    setDeleting(false);
  };

  return (
    <Modal open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
      <ModalContent className="max-w-lg w-[calc(100%-1.5rem)] sm:w-full max-h-[90dvh]">
        <ModalHeader>
          <div className="bg-primary/10 p-2 rounded-lg"><Users size={20} className="text-primary" /></div>
          <ModalTitle asChild>
            <h2 className="text-xl font-bold text-slate-800">{isEditing ? 'Edit Customer' : 'Add Customer'}</h2>
          </ModalTitle>
        </ModalHeader>
        <form onSubmit={handleSubmit} noValidate className="flex flex-col flex-1 min-h-0">
          <ModalBody className="px-4 sm:px-6">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <label className="block text-sm font-medium text-slate-700 mb-1">Customer Name <span className="text-red-500">*</span></label>
                <Input
                  value={name}
                  onChange={(e) => { setName(e.target.value); setErrors((p) => ({ ...p, name: undefined })); }}
                  placeholder="Enter customer name"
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
              <div className="sm:col-span-2">
                <label className="block text-sm font-medium text-slate-700 mb-1">Rank</label>
                <Dropdown
                  value={rankId}
                  onValueChange={(val) => setRankId(val)}
                  placeholder="Select Rank (Optional)"
                  options={rankOptions}
                  searchPlaceholder="Search rank..."
                  emptyText="No ranks found."
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-sm font-medium text-slate-700 mb-1">CRM Follow Up</label>
                <Textarea value={crmFollowUp} onChange={(e) => setCrmFollowUp(e.target.value)} placeholder="Enter follow-up notes" rows={3} />
              </div>
            </div>
          </ModalBody>
          <ModalFooter className="px-4 sm:px-6 flex-wrap">
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            {isEditing && canDeleteCustomer && (
              <Button type="button" variant="destructive" onClick={handleDelete} disabled={deleting} className="mr-auto">
                <Trash2 size={16} className="mr-1" />
                {deleting ? 'Deleting...' : 'Delete'}
              </Button>
            )}
            <Button type="submit" disabled={submitting}>{submitting ? 'Saving...' : isEditing ? 'Update Customer' : 'Save Customer'}</Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
};

export default CustomerModal;
