import { useState, useEffect, useMemo } from 'react';
import { FolderTree, Search, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { getAllGroups, createGroup, updateGroup, deleteGroup, renameGroupBrandCategory, updateGroupProductionFactory } from '../../../../services/productGroupingService';
import { getAllProducts, getAllGodowns } from '../../../../services/masterService';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { FieldError, errorInputClass } from '@/components/ui/field-error';
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter, ModalTitle } from '@/components/ui/modal';
import { canEditOrDelete } from '@/lib/permissions';
import { useConfirm } from '@/hooks/useConfirm';
import { buildProductGroupName } from '@/lib/productGrouping';
import { isProductionFactory } from '@/lib/productionFactory';

const GroupModal = ({ isOpen, onClose, user, onSuccess, editingGroup, onDelete }) => {
  const confirm = useConfirm();
  const [groupName, setGroupName] = useState('');
  const [brandName, setBrandName] = useState('');
  const [category, setCategory] = useState('');
  const [productIds, setProductIds] = useState([]);
  const [products, setProducts] = useState([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [alreadyGroupedProductIds, setAlreadyGroupedProductIds] = useState(new Set());
  const [errors, setErrors] = useState({});
  const [factoryId, setFactoryId] = useState('');
  const [factories, setFactories] = useState([]);

  const isEditing = !!editingGroup;
  const canDeleteGroup = canEditOrDelete(user);

  // Products auto-linked to this group via group_id — their shared Brand Name
  // + Category is what the group name is built from, so editing those two
  // renames the group and rebuilds each product's name.
  const linkedProducts = useMemo(() => (
    isEditing ? products.filter(p => p.group_id === editingGroup.group_id) : []
  ), [products, isEditing, editingGroup]);
  const isBrandCategoryGroup = linkedProducts.length > 0;

  useEffect(() => {
    if (isOpen && isBrandCategoryGroup) {
      setBrandName(linkedProducts[0].brand_name || '');
      setCategory(linkedProducts[0].category || '');
    }
  }, [isOpen, isBrandCategoryGroup, linkedProducts]);

  const derivedGroupName = buildProductGroupName(brandName, category);
  const buildName = (p) => {
    const base = [brandName, category, p.product_type].map(v => (v || '').trim()).filter(Boolean).join(' ');
    return p.mux?.trim() ? `${base} (${p.mux.trim()})` : base;
  };

  useEffect(() => {
    if (isOpen) {
      setErrors({});
      loadProducts();
      loadGroupedProductIds();
      getAllGodowns()
        .then(rows => setFactories((rows || []).filter(g => g.is_active !== false && isProductionFactory(g))))
        .catch(() => toast.error('Failed to load factories'));
      setFactoryId(editingGroup?.production_factory_id || '');
      if (editingGroup) {
        setGroupName(editingGroup.group_name || '');
        setProductIds((editingGroup.members || []).map(m => m.product_id));
      } else {
        setGroupName('');
        setProductIds([]);
      }
      setBrandName('');
      setCategory('');
      setSearchTerm('');
    }
  }, [isOpen, editingGroup]);

  const loadProducts = async () => {
    try {
      const data = await getAllProducts();
      setProducts(data);
    } catch (err) {
      toast.error('Failed to load products');
    }
  };

  const loadGroupedProductIds = async () => {
    try {
      const groups = await getAllGroups();
      const ids = new Set();
      for (const g of groups) {
        if (editingGroup && g.group_id === editingGroup.group_id) continue;
        for (const m of g.members || []) {
          ids.add(m.product_id);
        }
      }
      setAlreadyGroupedProductIds(ids);
    } catch (err) {
      toast.error('Failed to load grouped products');
    }
  };

  const filteredProducts = products.filter(p =>
    p.name?.toLowerCase().includes(searchTerm.toLowerCase()) &&
    !alreadyGroupedProductIds.has(p.product_id)
  );

  const toggleProduct = (productId) => {
    setErrors(prev => ({ ...prev, productIds: undefined }));
    setProductIds(prev =>
      prev.includes(productId)
        ? prev.filter(id => id !== productId)
        : [...prev, productId]
    );
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (isBrandCategoryGroup) {
      if (!brandName.trim()) {
        setErrors({ brandName: 'Brand name is required.' });
        return;
      }
      setErrors({});
      setSubmitting(true);
      try {
        // Only rename when Brand Name / Category was actually changed: saving just
        // the production factory must not rewrite every linked product's name.
        const first = linkedProducts[0];
        const renamed = brandName.trim() !== (first.brand_name || '').trim()
          || category.trim() !== (first.category || '').trim();
        let updatedCount = 0;
        if (renamed) {
          ({ updatedCount } = await renameGroupBrandCategory(editingGroup.group_id, {
            brand_name: brandName,
            category,
          }));
        }
        if ((factoryId || null) !== (editingGroup.production_factory_id || null)) await updateGroupProductionFactory(editingGroup.group_id, factoryId);
        toast.success(renamed
          ? `Group updated — ${updatedCount} product name${updatedCount === 1 ? '' : 's'} renamed`
          : 'Group updated');
        onClose();
        onSuccess();
      } catch (err) {
        toast.error(err.message);
      }
      setSubmitting(false);
      return;
    }
    const nextErrors = {};
    if (!groupName.trim()) nextErrors.groupName = 'Group name is required.';
    if (!isEditing && productIds.length === 0) nextErrors.productIds = 'Select at least one product.';
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }
    setErrors({});
    setSubmitting(true);
    try {
      if (isEditing) {
        await updateGroup(editingGroup.group_id, {
          group_name: groupName.trim(),
          product_ids: (editingGroup.members || []).map(m => m.product_id),
        });
        if ((factoryId || null) !== (editingGroup.production_factory_id || null)) await updateGroupProductionFactory(editingGroup.group_id, factoryId);
        toast.success('Group updated successfully');
      } else {
        await createGroup({
          group_name: groupName.trim(),
          product_ids: productIds,
          created_by: user?.user_id,
          production_factory_id: factoryId || null,
        });
        toast.success('Group created successfully');
      }
      onClose();
      onSuccess();
    } catch (err) {
      toast.error(err.message);
    }
    setSubmitting(false);
  };

  const handleDelete = async () => {
    if (!(await confirm(`Delete group "${editingGroup?.group_name}"? This cannot be undone.`))) return;
    setDeleting(true);
    try {
      await deleteGroup(editingGroup.group_id);
      toast.success('Group deleted successfully');
      onClose();
      onSuccess();
      if (onDelete) onDelete();
    } catch (err) { toast.error(err.message); }
    setDeleting(false);
  };

  return (
    <Modal open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
      <ModalContent className="max-w-xl">
        <ModalHeader>
          <div className="bg-primary/10 p-2 rounded-lg">
            <FolderTree size={20} className="text-primary" />
          </div>
          <ModalTitle asChild>
            <h2 className="text-xl font-bold text-slate-800">
              {isEditing ? 'Edit Product Group' : 'Create Product Group'}
            </h2>
          </ModalTitle>
        </ModalHeader>
        <form onSubmit={handleSubmit} noValidate className="flex flex-col flex-1 min-h-0">
          <ModalBody>
            {isBrandCategoryGroup ? (
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">Brand Name <span className="text-red-500">*</span></label>
                    <Input
                      value={brandName}
                      onChange={(e) => { setBrandName(e.target.value); setErrors(p => ({ ...p, brandName: undefined })); }}
                      placeholder="e.g. AM"
                      className={errorInputClass(errors.brandName)}
                    />
                    <FieldError message={errors.brandName} />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">Category</label>
                    <Input value={category} onChange={(e) => setCategory(e.target.value)} placeholder="e.g. BLK" />
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">
                    Group Name <span className="text-slate-400 font-normal">(Brand + Category)</span>
                  </label>
                  <Input value={derivedGroupName} readOnly disabled />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">
                    Product Names <span className="text-slate-400 font-normal">(Preview — {linkedProducts.length} will be updated)</span>
                  </label>
                  <div className="max-h-36 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
                    {linkedProducts.map(p => {
                      const newName = buildName(p);
                      return (
                        <div key={p.product_id} className="px-3 py-1.5 text-xs flex items-center gap-2 min-w-0">
                          {newName !== p.name ? (
                            <>
                              <span className="text-slate-400 line-through truncate">{p.name}</span>
                              <span className="text-slate-400 shrink-0">→</span>
                              <span className="text-primary font-medium truncate">{newName}</span>
                            </>
                          ) : (
                            <span className="text-slate-700 truncate">{p.name}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            ) : (
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Group Name <span className="text-red-500">*</span></label>
                <Input
                  value={groupName}
                  onChange={(e) => { setGroupName(e.target.value); setErrors(p => ({ ...p, groupName: undefined })); }}
                  placeholder="e.g. AM BLK"
                  className={errorInputClass(errors.groupName)}
                />
                <FieldError message={errors.groupName} />
              </div>
            )}

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">
                Production Factory <span className="text-slate-400 font-normal">(where this group is produced)</span>
              </label>
              <select
                value={factoryId}
                onChange={(e) => setFactoryId(e.target.value)}
                className="w-full h-9 px-3 text-sm rounded-md border border-slate-200 bg-white text-slate-700"
              >
                <option value="">Not produced in-house (Purchase Indent)</option>
                {factories.map(f => (
                  <option key={f.godown_id} value={f.godown_id}>{f.name}</option>
                ))}
              </select>
              <p className="mt-1 text-[11px] text-slate-400">
                Only decides where production is planned. Stock stays per godown as before.
              </p>
            </div>

            {!isEditing && (
              <div>
                <div className="flex items-center justify-between mb-2">
                  <label className="text-sm font-medium text-slate-700">
                    Products ({productIds.length} selected) <span className="text-red-500">*</span>
                  </label>
                </div>
                <div className="relative mb-2">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={16} />
                  <Input
                    type="text"
                    placeholder="Search products..."
                    className="pl-9 h-9 text-sm"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                  />
                </div>
                <div className={`max-h-48 overflow-y-auto border rounded-lg divide-y divide-slate-100 ${errors.productIds ? 'border-red-500' : 'border-slate-200'}`}>
                  {alreadyGroupedProductIds.size > 0 && (
                    <p className="px-3 py-1.5 text-xs text-amber-600 bg-amber-50 border-b border-amber-200">
                      Products already in other groups are hidden.
                    </p>
                  )}
                  {filteredProducts.length === 0 ? (
                    <p className="p-4 text-sm text-slate-400 text-center">No products found.</p>
                  ) : (
                    filteredProducts.map(p => (
                      <label
                        key={p.product_id}
                        className="flex items-center gap-3 px-3 py-2.5 cursor-pointer hover:bg-slate-50 transition-colors"
                      >
                        <input
                          type="checkbox"
                          checked={productIds.includes(p.product_id)}
                          onChange={() => toggleProduct(p.product_id)}
                          className="rounded text-primary focus:ring-primary"
                        />
                        <div className="flex-1 min-w-0">
                          <span className="text-sm font-medium text-slate-700 block truncate">{p.name}</span>
                        </div>
                        <span className="text-xs text-slate-400 uppercase shrink-0">{p.unit}</span>
                      </label>
                    ))
                  )}
                </div>
                <FieldError message={errors.productIds} />
              </div>
            )}
          </ModalBody>
          <ModalFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            {isEditing && canDeleteGroup && (
              <Button type="button" variant="destructive" onClick={handleDelete} disabled={deleting} className="mr-auto">
                <Trash2 size={16} className="mr-1" />
                {deleting ? 'Deleting...' : 'Delete'}
              </Button>
            )}
            <Button type="submit" disabled={submitting}>
              {submitting ? 'Saving...' : (isEditing ? 'Update Group' : 'Create Group')}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
};

export default GroupModal;
