import { useState, useEffect } from 'react';
import { Award } from 'lucide-react';
import toast from 'react-hot-toast';
import { createRank, updateRank } from '../../../services/rankService';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { FieldError, errorInputClass } from '@/components/ui/field-error';
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter, ModalTitle } from '@/components/ui/modal';

const RankModal = ({ isOpen, onClose, onSuccess, editingRank }) => {
  const [rankName, setRankName] = useState('');
  const [isActive, setIsActive] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState({});

  const isEditing = !!editingRank;

  useEffect(() => {
    setErrors({});
    if (!isOpen) {
      setRankName('');
      setIsActive(true);
    } else if (editingRank) {
      setRankName(editingRank.rank_name || '');
      setIsActive(editingRank.is_active !== false);
    }
  }, [isOpen, editingRank]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!rankName.trim()) {
      setErrors({ rankName: 'Rank name is required.' });
      return;
    }
    setErrors({});
    setSubmitting(true);
    try {
      if (isEditing) {
        await updateRank(editingRank.rank_id, rankName.trim(), isActive);
        toast.success('Rank updated successfully');
      } else {
        await createRank(rankName.trim(), isActive);
        toast.success('Rank created successfully');
      }
      onClose();
      onSuccess();
    } catch (err) { toast.error(err.message); }
    setSubmitting(false);
  };

  return (
    <Modal open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
      <ModalContent className="max-w-md">
        <ModalHeader>
          <div className="bg-primary/10 p-2 rounded-lg"><Award size={20} className="text-primary" /></div>
          <ModalTitle asChild>
            <h2 className="text-xl font-bold text-slate-800">{isEditing ? 'Edit Rank' : 'Add Rank'}</h2>
          </ModalTitle>
        </ModalHeader>
        <form onSubmit={handleSubmit} noValidate>
          <ModalBody>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Rank Name <span className="text-red-500">*</span></label>
              <Input
                value={rankName}
                onChange={(e) => { setRankName(e.target.value); setErrors((p) => ({ ...p, rankName: undefined })); }}
                placeholder="Enter rank name"
                className={errorInputClass(errors.rankName)}
                autoFocus
              />
              <FieldError message={errors.rankName} />
            </div>
            <div className="mt-4">
              <label className="block text-sm font-medium text-slate-700 mb-1">Status</label>
              <select
                value={isActive ? 'active' : 'inactive'}
                onChange={(e) => setIsActive(e.target.value === 'active')}
                className="w-full h-10 rounded-md border border-slate-300 bg-white px-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
              >
                <option value="active">Active</option>
                <option value="inactive">Inactive</option>
              </select>
              <p className="text-xs text-slate-400 mt-1">Only active ranks appear as a rate column in Pricing.</p>
            </div>
          </ModalBody>
          <ModalFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={submitting}>{submitting ? 'Saving...' : (isEditing ? 'Update Rank' : 'Save Rank')}</Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
};

export default RankModal;
