import { useState, useEffect, useMemo } from 'react';
import { Package, Trash2, AlertTriangle, Plus, FolderPlus, ArrowLeft } from 'lucide-react';
import toast from 'react-hot-toast';
import { createProduct, updateProduct, deleteProduct, getAllProducts, getProductOpeningStock, saveProductOpeningStock } from '../../../services/masterService';
import { getAllGroups } from '../../../services/productGroupingService';
import { Input } from '@/components/ui/input';
import { DatePicker } from '@/components/ui/date-picker';
import { sanitizeQtyInput, hasValidQtyPrecision } from '@/lib/qty';
import { Button } from '@/components/ui/button';
import { FieldError, errorInputClass } from '@/components/ui/field-error';
import {
  Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue,
} from '@/components/ui/Select';
import { Dropdown } from '@/components/ui/dropdown';
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter, ModalTitle } from '@/components/ui/modal';
import { canEditOrDelete } from '@/lib/permissions';
import { useConfirm } from '@/hooks/useConfirm';
import { normalizeGroupKey, buildProductGroupName } from '@/lib/productGrouping';

const createEmptyProduct = (defaultUnit = 'bag') => ({
  id: Date.now() + Math.random(),
  product_type: '',
  unit: defaultUnit,
  mux: '',
  lead_time: '',
  safety_factor: '',
  opening: [],
});

const createEmptyOpeningRow = () => ({ id: Date.now() + Math.random(), godown_id: '', qty: '' });

const todayStr = () => new Date().toLocaleDateString('en-CA');

const createEmptyGroupBlock = () => ({
  id: Date.now() + Math.random(),
  group_id: '',
  isCreatingNewGroup: false,
  brand_name: '',
  category: '',
  products: [createEmptyProduct()],
});

const ProductModal = ({
  isOpen,
  onClose,
  godowns = [],
  groups: propGroups = [],
  products: propProducts = [],
  user,
  onSuccess,
  editingProduct,
  currentStock = [],
  onDelete,
  quickAdd = false,
  initialValues = null,
}) => {
  const [groups, setGroups] = useState(propGroups);
  const [products, setProducts] = useState(propProducts);

  const [groupBlocks, setGroupBlocks] = useState([createEmptyGroupBlock()]);
  const [submitting, setSubmitting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [duplicateNotice, setDuplicateNotice] = useState('');
  const [asOfDate, setAsOfDate] = useState(todayStr());
  const [openingLoaded, setOpeningLoaded] = useState(true);
  const [errors, setErrors] = useState({ groups: {}, products: {} });

  const isEditing = !!editingProduct;
  const canDeleteProduct = canEditOrDelete(user);

  // Sync prop changes
  useEffect(() => {
    if (propGroups && propGroups.length > 0) {
      setGroups(propGroups);
    }
  }, [propGroups]);

  useEffect(() => {
    if (propProducts && propProducts.length > 0) {
      setProducts(propProducts);
    }
  }, [propProducts]);

  // Fallback fetch if modal opened where parent didn't pass groups or products
  useEffect(() => {
    if (isOpen) {
      if (!propGroups || propGroups.length === 0) {
        getAllGroups().then(setGroups).catch(() => { });
      }
      if (!propProducts || propProducts.length === 0) {
        getAllProducts().then(setProducts).catch(() => { });
      }
    }
  }, [isOpen, propGroups, propProducts]);

  // Map of group_id -> { brand_name, category }
  const groupDetailsMap = useMemo(() => {
    const map = new Map();
    (products || []).forEach(p => {
      if (p.group_id && !map.has(p.group_id)) {
        map.set(p.group_id, {
          brand_name: p.brand_name || '',
          category: p.category || '',
        });
      }
    });
    (groups || []).forEach(g => {
      if (!map.has(g.group_id)) {
        const memberProdId = g.members?.[0]?.product_id || g.allProducts?.[0]?.product_id;
        if (memberProdId) {
          const prod = (products || []).find(p => p.product_id === memberProdId);
          if (prod) {
            map.set(g.group_id, {
              brand_name: prod.brand_name || '',
              category: prod.category || '',
            });
          }
        }
      }
    });
    return map;
  }, [products, groups]);

  const godownOptions = useMemo(() => (
    (godowns || [])
      .filter(g => (g.godown_type || 'Own') === 'Own' && g.is_active !== false)
      .map(g => ({ value: g.godown_id, label: g.name }))
      .sort((a, b) => a.label.localeCompare(b.label))
  ), [godowns]);

  const groupOptions = useMemo(() => {
    return (groups || [])
      .map(g => ({
        value: g.group_id,
        label: g.group_name || 'Unnamed Group',
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [groups]);

  // Initialize or reset form groupBlocks when modal opens / closes
  useEffect(() => {
    if (!isOpen) {
      setGroupBlocks([createEmptyGroupBlock()]);
      setDuplicateNotice('');
      setAsOfDate(todayStr());
      setOpeningLoaded(true);
    } else if (editingProduct) {
      let initialGroupId = editingProduct.group_id || '';
      if (!initialGroupId && (editingProduct.brand_name || editingProduct.category)) {
        const combined = buildProductGroupName(editingProduct.brand_name, editingProduct.category);
        const found = (groups || []).find(g => normalizeGroupKey(g.group_name) === normalizeGroupKey(combined));
        if (found) initialGroupId = found.group_id;
      }
      setGroupBlocks([{
        id: Date.now(),
        group_id: initialGroupId,
        isCreatingNewGroup: false,
        brand_name: editingProduct.brand_name || '',
        category: editingProduct.category || '',
        products: [{
          id: Date.now() + 1,
          product_type: editingProduct.product_type || '',
          unit: editingProduct.unit || 'bag',
          mux: editingProduct.mux || '',
          lead_time: editingProduct.lead_time ?? '',
          safety_factor: editingProduct.safety_factor ?? '',
          opening: [],
        }],
      }]);
      setDuplicateNotice('');
      setOpeningLoaded(false);
      let cancelled = false;
      getProductOpeningStock(editingProduct.product_id).then(rows => {
        if (cancelled) return;
        if (rows.length > 0) setAsOfDate(String(rows[0].txn_date).slice(0, 10));
        const byGodown = new Map();
        rows.forEach(r => byGodown.set(r.godown_id, (byGodown.get(r.godown_id) || 0) + Number(r.qty)));
        const opening = [...byGodown].map(([godown_id, qty]) => ({ id: Date.now() + Math.random(), godown_id, qty: String(qty) }));
        setGroupBlocks(prev => prev.map((g, gi) => gi !== 0 ? g : { ...g, products: g.products.map((p, pi) => pi !== 0 ? p : { ...p, opening }) }));
        setOpeningLoaded(true);
      }).catch(() => { if (!cancelled) toast.error('Could not load existing opening stock'); });
      return () => { cancelled = true; };
    } else if (initialValues) {
      setGroupBlocks([{
        id: Date.now(),
        group_id: initialValues.group_id || '',
        isCreatingNewGroup: false,
        brand_name: initialValues.brand_name || '',
        category: initialValues.category || '',
        products: [{
          id: Date.now() + 1,
          product_type: initialValues.product_type || '',
          unit: initialValues.unit || 'bag',
          mux: initialValues.mux || '',
          lead_time: initialValues.lead_time ?? '',
          safety_factor: initialValues.safety_factor ?? '',
          opening: [],
        }],
      }]);
      setDuplicateNotice('');
      setErrors({ groups: {}, products: {} });
    } else {
      setGroupBlocks([createEmptyGroupBlock()]);
      setDuplicateNotice('');
      setErrors({ groups: {}, products: {} });
    }
  }, [isOpen, editingProduct, initialValues]);

  // If group arrived after modal opened with editingProduct without group_id
  useEffect(() => {
    if (isOpen && editingProduct && groups.length > 0) {
      setGroupBlocks(prev => {
        if (prev.length === 1 && !prev[0].group_id && !prev[0].isCreatingNewGroup) {
          const combined = buildProductGroupName(editingProduct.brand_name, editingProduct.category);
          const found = groups.find(g => normalizeGroupKey(g.group_name) === normalizeGroupKey(combined));
          if (found) {
            return [{ ...prev[0], group_id: found.group_id }];
          }
        }
        return prev;
      });
    }
  }, [isOpen, editingProduct, groups]);

  const addProductToGroup = (gIdx) => {
    setGroupBlocks(prev => {
      const next = [...prev];
      const g = next[gIdx];
      const lastUnit = g.products[g.products.length - 1]?.unit || 'bag';
      next[gIdx] = {
        ...g,
        products: [...g.products, createEmptyProduct(lastUnit)],
      };
      return next;
    });
  };

  const removeProductFromGroup = (gIdx, pIdx) => {
    setGroupBlocks(prev => {
      const next = [...prev];
      const g = next[gIdx];
      next[gIdx] = {
        ...g,
        products: g.products.filter((_, i) => i !== pIdx),
      };
      return next;
    });
  };

  const updateProductInGroup = (gIdx, pIdx, patch) => {
    setDuplicateNotice('');
    const targetProdId = groupBlocks[gIdx]?.products?.[pIdx]?.id;
    if (targetProdId) {
      setErrors(prev => {
        if (!prev.products[targetProdId]) return prev;
        const nextProds = { ...prev.products };
        const prodErr = { ...nextProds[targetProdId] };
        Object.keys(patch).forEach(k => delete prodErr[k]);
        delete prodErr.duplicate;
        if (Object.keys(prodErr).length === 0) delete nextProds[targetProdId];
        else nextProds[targetProdId] = prodErr;
        return { ...prev, products: nextProds };
      });
    }
    setGroupBlocks(prev => {
      const next = [...prev];
      const g = next[gIdx];
      const prods = [...g.products];
      prods[pIdx] = { ...prods[pIdx], ...patch };
      next[gIdx] = { ...g, products: prods };
      return next;
    });
  };

  const updateOpening = (gIdx, pIdx, updater) => {
    setGroupBlocks(prev => prev.map((g, gi) => gi !== gIdx ? g : {
      ...g,
      products: g.products.map((p, pi) => pi !== pIdx ? p : { ...p, opening: updater(p.opening || []) }),
    }));
  };

  const addGroupBlock = () => {
    setGroupBlocks(prev => [...prev, createEmptyGroupBlock()]);
  };

  const removeGroupBlock = (gIdx) => {
    setGroupBlocks(prev => prev.filter((_, i) => i !== gIdx));
  };

  const updateGroupBlock = (gIdx, patch) => {
    setDuplicateNotice('');
    const targetGroupId = groupBlocks[gIdx]?.id;
    if (targetGroupId && 'brand_name' in patch) {
      setErrors(prev => {
        if (!prev.groups[targetGroupId]) return prev;
        const nextGroups = { ...prev.groups };
        delete nextGroups[targetGroupId];
        return { ...prev, groups: nextGroups };
      });
    }
    setGroupBlocks(prev => {
      const next = [...prev];
      next[gIdx] = { ...next[gIdx], ...patch };
      return next;
    });
  };

  const handleGroupChange = (gIdx, groupId) => {
    if (!groupId) {
      updateGroupBlock(gIdx, { group_id: '', brand_name: '', category: '' });
      return;
    }
    const details = groupDetailsMap.get(groupId);
    const selectedGroup = groups.find(g => g.group_id === groupId);
    const brand = details?.brand_name || selectedGroup?.group_name || '';
    const cat = details?.category || '';
    updateGroupBlock(gIdx, { group_id: groupId, brand_name: brand, category: cat });
  };

  // Editing Brand Name or Category directly detaches a mismatched group selection
  // so submit re-resolves (or creates) the matching product_groups row instead of
  // keeping the previous group_id.
  const handleBrandCategoryChange = (gIdx, field, value) => {
    setDuplicateNotice('');
    const targetGroupId = groupBlocks[gIdx]?.id;
    if (targetGroupId && field === 'brand_name') {
      setErrors(prev => {
        if (!prev.groups[targetGroupId]) return prev;
        const nextGroups = { ...prev.groups };
        delete nextGroups[targetGroupId];
        return { ...prev, groups: nextGroups };
      });
    }
    setGroupBlocks(prev => {
      const next = [...prev];
      const g = next[gIdx];
      const updatedBrand = field === 'brand_name' ? value : g.brand_name;
      const updatedCategory = field === 'category' ? value : g.category;
      const candidateKey = normalizeGroupKey(buildProductGroupName(updatedBrand, updatedCategory));

      let nextGroupId = g.group_id;
      let nextIsCreatingNewGroup = g.isCreatingNewGroup;

      const matchedGroup = candidateKey
        ? groups.find(grp => normalizeGroupKey(grp.group_name) === candidateKey)
        : null;

      if (matchedGroup) {
        nextGroupId = matchedGroup.group_id;
        nextIsCreatingNewGroup = false;
      } else if (g.group_id || g.isCreatingNewGroup) {
        const currentGroup = g.group_id ? groups.find(grp => grp.group_id === g.group_id) : null;
        if (!currentGroup || normalizeGroupKey(currentGroup.group_name) !== candidateKey) {
          nextGroupId = '';
          nextIsCreatingNewGroup = true;
        }
      }

      next[gIdx] = {
        ...g,
        [field]: value,
        group_id: nextGroupId,
        isCreatingNewGroup: nextIsCreatingNewGroup,
      };
      return next;
    });
  };

  const totalProductsCount = useMemo(() => {
    return groupBlocks.reduce((sum, g) => sum + g.products.length, 0);
  }, [groupBlocks]);

  const handleSubmit = async (e) => {
    e.preventDefault();

    const nextGroupErrors = {};
    const nextProductErrors = {};
    const setProdErr = (prodId, field, msg) => {
      nextProductErrors[prodId] = { ...(nextProductErrors[prodId] || {}), [field]: msg };
    };

    // Validate all groups and their products
    for (let gIdx = 0; gIdx < groupBlocks.length; gIdx++) {
      const g = groupBlocks[gIdx];
      if (!g.brand_name.trim()) {
        nextGroupErrors[g.id] = { brand_name: 'Brand name is required.' };
      }
      for (let pIdx = 0; pIdx < g.products.length; pIdx++) {
        const p = g.products[pIdx];
        const muxVal = String(p.mux ?? '').trim();
        if (muxVal) {
          const match = muxVal.match(/(\d+(\.\d+)?)/);
          if (!match || parseFloat(match[1]) <= 0) {
            setProdErr(p.id, 'mux', 'Enter a positive weight (e.g., 30 Kg).');
          }
        }
        const seenGodowns = new Set();
        for (const o of p.opening || []) {
          const hasQty = String(o.qty ?? '').trim() !== '';
          if (!o.godown_id && !hasQty) continue;
          if (!o.godown_id) { setProdErr(p.id, 'opening', 'Select a godown for each opening stock row.'); break; }
          if (seenGodowns.has(o.godown_id)) { setProdErr(p.id, 'opening', 'Same godown is added twice in opening stock.'); break; }
          seenGodowns.add(o.godown_id);
          const q = Number(o.qty);
          if (!hasQty || !(q > 0) || !hasValidQtyPrecision(q)) { setProdErr(p.id, 'opening', 'Opening qty must be greater than 0 (max 2 decimals).'); break; }
        }
        for (const [field, label] of [['lead_time', 'Lead Time'], ['safety_factor', 'Safety Factor']]) {
          const v = String(p[field] ?? '').trim();
          if (v && (isNaN(Number(v)) || Number(v) < 0)) {
            setProdErr(p.id, field, `${label} must be 0 or greater.`);
          }
        }
      }
    }

    // Check duplicate keys across the entire form
    const seenKeys = new Set();
    for (let gIdx = 0; gIdx < groupBlocks.length; gIdx++) {
      const g = groupBlocks[gIdx];
      for (let pIdx = 0; pIdx < g.products.length; pIdx++) {
        const p = g.products[pIdx];
        const key = `${(g.brand_name || '').trim().toLowerCase()}|${(g.category || '').trim().toLowerCase()}|${(p.product_type || '').trim().toLowerCase()}|${(p.mux || '').trim().toLowerCase()}`;
        if (seenKeys.has(key)) {
          setProdErr(p.id, 'duplicate', 'Duplicate Brand, Category, Size & Mux in this form.');
        }
        seenKeys.add(key);
      }
    }

    if (Object.keys(nextGroupErrors).length > 0 || Object.keys(nextProductErrors).length > 0) {
      setErrors({ groups: nextGroupErrors, products: nextProductErrors });
      return;
    }

    setErrors({ groups: {}, products: {} });
    setDuplicateNotice('');
    setSubmitting(true);

    try {
      if (isEditing) {
        const g = groupBlocks[0];
        const p = g.products[0];
        let formattedMux = (p.mux || '').trim();
        if (formattedMux && !/kg$/i.test(formattedMux)) {
          formattedMux = `${formattedMux} Kg`;
        }
        const baseName = [g.brand_name, g.category, p.product_type].map(v => (v || '').trim()).filter(Boolean).join(' ');
        const computedName = formattedMux ? `${baseName} (${formattedMux})` : baseName;

        const targetGroupId = g.isCreatingNewGroup ? null : (g.group_id || null);

        const updated = await updateProduct({
          product_id: editingProduct.product_id,
          name: computedName,
          unit: p.unit,
          product_type: p.product_type.trim(),
          brand_name: g.brand_name.trim(),
          category: g.category.trim(),
          mux: formattedMux,
          allow_negative_stock: false,
          group_id: targetGroupId,
          lead_time: p.lead_time,
          safety_factor: p.safety_factor,
        });

        if (openingLoaded) {
          await saveProductOpeningStock({
            product_id: editingProduct.product_id,
            entries: p.opening,
            as_of_date: asOfDate,
            created_by: user?.user_id,
          });
        }

        toast.success('Product updated successfully');
        onClose();
        onSuccess(updated);
      } else {
        const createdProducts = [];
        for (const g of groupBlocks) {
          const targetGroupId = g.isCreatingNewGroup ? null : (g.group_id || null);
          for (const p of g.products) {
            let formattedMux = (p.mux || '').trim();
            if (formattedMux && !/kg$/i.test(formattedMux)) {
              formattedMux = `${formattedMux} Kg`;
            }
            const baseName = [g.brand_name, g.category, p.product_type].map(v => (v || '').trim()).filter(Boolean).join(' ');
            const computedName = formattedMux ? `${baseName} (${formattedMux})` : baseName;

            const created = await createProduct({
              name: computedName,
              unit: p.unit,
              product_type: p.product_type.trim(),
              brand_name: g.brand_name.trim(),
              category: g.category.trim(),
              mux: formattedMux,
              allow_negative_stock: false,
              group_id: targetGroupId,
              created_by: user?.user_id,
              lead_time: p.lead_time,
              safety_factor: p.safety_factor,
              openingEntries: p.opening,
              as_of_date: asOfDate,
            });
            createdProducts.push(created);
          }
        }

        toast.success(
          createdProducts.length > 1
            ? `${createdProducts.length} products created successfully`
            : 'Product created successfully'
        );
        onClose();
        // Second argument carries every product created in this submit (a
        // quick-add popup allows adding several via "+ Add Another
        // Product"/"+ Add New Group" just like the full page) — callers that
        // only care about the row-triggering product can keep using the
        // first argument, but should merge the full list into their own
        // product list so products 2..N aren't invisible until reload.
        onSuccess(createdProducts[0], createdProducts);
      }
    } catch (err) {
      if (err.code === 'DUPLICATE_PRODUCT') {
        setDuplicateNotice(err.message);
      } else {
        toast.error(err.message);
      }
    }
    setSubmitting(false);
  };

  const handleDelete = async () => {
    if (!(await confirm(`Delete product "${editingProduct?.name}"? It will be removed from active products, while all its stock transactions and purchase/sales history will remain preserved.`))) return;
    setDeleting(true);
    try {
      await deleteProduct(editingProduct.product_id);
      toast.success('Product deleted successfully');
      onClose();
      onSuccess();
      if (onDelete) onDelete();
    } catch (err) { toast.error(err.message); }
    setDeleting(false);
  };

  return (
    <Modal open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
      <ModalContent className={`w-[calc(100vw-1.5rem)] sm:w-full max-w-4xl max-h-[92vh] sm:max-h-[90vh] ${quickAdd ? "z-[60]" : ""}`}>
        <ModalHeader className="px-4 sm:px-6 py-3 sm:py-4 pr-12">
          <div className="bg-primary/10 p-2 rounded-lg shrink-0"><Package size={20} className="text-primary" /></div>
          <ModalTitle asChild>
            <h2 className="text-lg sm:text-xl font-bold text-slate-800 truncate">
              {isEditing ? 'Edit Product' : (totalProductsCount > 1 ? `Add Products (${totalProductsCount})` : 'Add Product')}
            </h2>
          </ModalTitle>
        </ModalHeader>
        <form onSubmit={handleSubmit} noValidate className="flex flex-col flex-1 min-h-0 overflow-hidden">
          <ModalBody className="space-y-4 px-3 sm:px-6 py-4 sm:py-5">
            {duplicateNotice && (
              <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-sm text-amber-800">
                <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                <span>{duplicateNotice}</span>
              </div>
            )}

            {groupBlocks.map((group, gIdx) => {
              const derivedGroupName = `${(group.brand_name || '').trim()}${(group.category || '').trim()}`;

              return (
                <div key={group.id} className="p-3 sm:p-4 rounded-xl border border-slate-200 bg-white shadow-xs space-y-3.5 relative">
                  {/* Group Block Header (if multiple groups exist) */}
                  {!isEditing && groupBlocks.length > 1 && (
                    <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-100">
                      <span className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                        <FolderPlus size={14} className="text-primary" /> Group {gIdx + 1}
                      </span>
                      <button
                        type="button"
                        onClick={() => removeGroupBlock(gIdx)}
                        className="text-slate-400 hover:text-red-500 p-1 rounded transition-colors flex items-center gap-1 text-xs"
                        title="Remove this group"
                      >
                        <Trash2 size={14} /> Remove Group
                      </button>
                    </div>
                  )}

                  {/* Single Row: Group Name, Brand Name, Category */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-start">
                    {/* 1. Group Name */}
                    <div>
                      <div className="flex items-center justify-between mb-1 h-5">
                        <label className="block text-xs font-semibold text-slate-700">
                          Group Name <span className="text-red-500">*</span>
                        </label>
                        {group.isCreatingNewGroup ? (
                          <button
                            type="button"
                            onClick={() => updateGroupBlock(gIdx, { isCreatingNewGroup: false, group_id: '', brand_name: '', category: '' })}
                            className="text-[11px] text-primary hover:underline font-medium flex items-center gap-1"
                          >
                            <ArrowLeft size={11} /> Select Group
                          </button>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            {group.group_id && (
                              <button
                                type="button"
                                onClick={() => updateGroupBlock(gIdx, { group_id: '', brand_name: '', category: '' })}
                                className="text-[11px] text-slate-400 hover:text-red-500 font-medium"
                              >
                                Clear
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => updateGroupBlock(gIdx, { isCreatingNewGroup: true, group_id: '', brand_name: '', category: '' })}
                              className="text-[11px] text-primary hover:underline font-medium flex items-center gap-0.5"
                            >
                              <Plus size={11} /> New Group
                            </button>
                          </div>
                        )}
                      </div>

                      {group.isCreatingNewGroup ? (
                        <div className="h-9 px-2.5 rounded-lg border border-primary/20 bg-primary/5 flex items-center justify-between gap-2 text-xs">
                          <div className="flex items-center gap-1.5 truncate">
                            <FolderPlus size={14} className="text-primary shrink-0" />
                            <span className="font-semibold text-slate-800 truncate">
                              {derivedGroupName || <span className="text-slate-400 italic font-normal">Auto (Brand + Category)</span>}
                            </span>
                          </div>
                          <span className="text-[9px] text-primary font-medium bg-primary/10 border border-primary/20 px-1.5 py-0.5 rounded shrink-0">
                            New Group
                          </span>
                        </div>
                      ) : (
                        <Dropdown
                          value={group.group_id}
                          onValueChange={(val) => handleGroupChange(gIdx, val)}
                          options={groupOptions}
                          placeholder="Select Group..."
                          searchPlaceholder="Search group..."
                          className="w-full h-9 text-xs"
                          onAddNew={() => updateGroupBlock(gIdx, { isCreatingNewGroup: true, group_id: '', brand_name: '', category: '' })}
                          addNewLabel="+ Add New Group"
                          renderOption={(opt) => {
                            const details = groupDetailsMap.get(opt.value);
                            return (
                              <div className="flex flex-col py-0.5">
                                <span className="font-medium text-slate-800 text-xs">{opt.label}</span>
                                {details && (details.brand_name || details.category) && (
                                  <span className="text-[10px] text-slate-500">
                                    {[details.brand_name, details.category].filter(Boolean).join(' • ')}
                                  </span>
                                )}
                              </div>
                            );
                          }}
                        />
                      )}
                    </div>

                    {/* 2. Brand Name */}
                    <div>
                      <div className="flex items-center justify-between mb-1 h-5">
                        <label className="block text-xs font-semibold text-slate-700">
                          Brand Name <span className="text-red-500">*</span>
                        </label>
                      </div>
                      <Input
                        value={group.brand_name}
                        onChange={(e) => handleBrandCategoryChange(gIdx, 'brand_name', e.target.value)}
                        placeholder="Ex: Ambuja"
                        className={`h-9 text-xs ${errorInputClass(errors.groups[group.id]?.brand_name)}`}
                      />
                      <FieldError message={errors.groups[group.id]?.brand_name} />
                    </div>

                    {/* 3. Category */}
                    <div>
                      <div className="flex items-center justify-between mb-1 h-5">
                        <label className="block text-xs font-semibold text-slate-700">
                          Category
                        </label>
                      </div>
                      <Input
                        value={group.category}
                        onChange={(e) => handleBrandCategoryChange(gIdx, 'category', e.target.value)}
                        placeholder="Ex: Cement"
                        className="h-9 text-xs"
                      />
                    </div>
                  </div>

                  {/* Single Row: Size, Unit, Mux, Product Name */}
                  <div className="space-y-2 pt-1">
                    {/* Header for Product Row */}
                    <div className="hidden md:grid grid-cols-14 gap-2.5 px-0.5 text-xs font-semibold text-slate-700">
                      <div className="col-span-2">
                        Size <span className="text-slate-400 font-normal">(Type)</span>
                      </div>
                      <div className="col-span-2">Unit</div>
                      <div className="col-span-2">Mux (Weight)</div>
                      <div className="col-span-2">Lead Time <span className="text-slate-400 font-normal">(Days)</span></div>
                      <div className="col-span-2">Safety Factor</div>
                      <div className={group.products.length > 1 && !isEditing ? "col-span-3" : "col-span-4"}>
                        Product Name <span className="text-slate-400 font-normal">(Preview)</span>
                      </div>
                      {group.products.length > 1 && !isEditing && <div className="col-span-1"></div>}
                    </div>

                    {/* Product Rows */}
                    {group.products.map((prod, pIdx) => {
                      const baseName = [group.brand_name, group.category, prod.product_type].map(v => (v || '').trim()).filter(Boolean).join(' ');
                      let formattedMux = (prod.mux || '').trim();
                      if (formattedMux && !/kg$/i.test(formattedMux)) {
                        formattedMux = `${formattedMux} Kg`;
                      }
                      const computedName = formattedMux ? `${baseName} (${formattedMux})` : baseName;

                      const prodErr = errors.products[prod.id] || {};

                      return (
                        <div key={prod.id} className="space-y-1">
                        <div className="grid grid-cols-2 md:grid-cols-14 gap-2.5 items-start p-2.5 md:p-0 rounded-lg border border-slate-100 md:border-0 bg-slate-50/60 md:bg-transparent">
                          {/* 1. Size */}
                          <div className="col-span-1 md:col-span-2 min-w-0">
                            <label className="md:hidden block text-[11px] font-semibold text-slate-600 mb-1">Size</label>
                            <Input
                              value={prod.product_type}
                              onChange={(e) => updateProductInGroup(gIdx, pIdx, { product_type: e.target.value })}
                              placeholder="Ex: 10*12"
                              className="h-9 text-xs"
                            />
                          </div>

                          {/* 2. Unit */}
                          <div className="col-span-1 md:col-span-2 min-w-0">
                            <label className="md:hidden block text-[11px] font-semibold text-slate-600 mb-1">Unit</label>
                            <Select value={prod.unit} onValueChange={(v) => updateProductInGroup(gIdx, pIdx, { unit: v })}>
                              <SelectTrigger className="w-full h-9 text-xs"><SelectValue /></SelectTrigger>
                              <SelectContent>
                                <SelectGroup>
                                  <SelectLabel>Unit</SelectLabel>
                                  {['bag', 'kg'].map(u => (
                                    <SelectItem key={u} value={u}>{u}</SelectItem>
                                  ))}
                                </SelectGroup>
                              </SelectContent>
                            </Select>
                          </div>

                          {/* 3. Mux (Weight) */}
                          <div className="col-span-2 md:col-span-2 min-w-0">
                            <label className="md:hidden block text-[11px] font-semibold text-slate-600 mb-1">Mux (Weight)</label>
                            <Input
                              value={prod.mux}
                              onChange={(e) => updateProductInGroup(gIdx, pIdx, { mux: e.target.value })}
                              placeholder="Ex: 32 Kg"
                              className={`h-9 text-xs ${errorInputClass(prodErr.mux)}`}
                            />
                            <FieldError message={prodErr.mux} />
                          </div>

                          {/* 4. Lead Time (Days) */}
                          <div className="col-span-1 md:col-span-2 min-w-0">
                            <label className="md:hidden block text-[11px] font-semibold text-slate-600 mb-1">Lead Time (Days)</label>
                            <Input
                              type="number"
                              min="0"
                              step="any"
                              value={prod.lead_time}
                              onChange={(e) => updateProductInGroup(gIdx, pIdx, { lead_time: e.target.value })}
                              placeholder="Ex: 7"
                              className={`h-9 text-xs ${errorInputClass(prodErr.lead_time)}`}
                            />
                            <FieldError message={prodErr.lead_time} />
                          </div>

                          {/* 5. Safety Factor */}
                          <div className="col-span-1 md:col-span-2 min-w-0">
                            <label className="md:hidden block text-[11px] font-semibold text-slate-600 mb-1">Safety Factor</label>
                            <Input
                              type="number"
                              min="0"
                              step="any"
                              value={prod.safety_factor}
                              onChange={(e) => updateProductInGroup(gIdx, pIdx, { safety_factor: e.target.value })}
                              placeholder="Ex: 1.5"
                              className={`h-9 text-xs ${errorInputClass(prodErr.safety_factor)}`}
                            />
                            <FieldError message={prodErr.safety_factor} />
                          </div>

                          {/* 6. Product Name */}
                          <div className={`col-span-2 min-w-0 ${group.products.length > 1 && !isEditing ? "md:col-span-3" : "md:col-span-4"}`}>
                            <label className="md:hidden block text-[11px] font-semibold text-slate-600 mb-1">Product Name (Preview)</label>
                            <Input
                              value={computedName}
                              disabled
                              readOnly
                              placeholder="Auto-generated name"
                              className="h-9 text-xs bg-slate-50 text-slate-600 truncate font-medium"
                              title={computedName}
                            />
                          </div>

                          {/* Remove row button */}
                          {group.products.length > 1 && !isEditing && (
                            <div className="col-span-2 md:col-span-1 flex justify-end md:justify-center md:pt-1">
                              <button
                                type="button"
                                onClick={() => removeProductFromGroup(gIdx, pIdx)}
                                className="p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-md transition-colors flex items-center gap-1 text-xs"
                                title="Remove this product"
                              >
                                <Trash2 size={15} /><span className="md:hidden">Remove</span>
                              </button>
                            </div>
                          )}
                        </div>
                        <FieldError message={prodErr.duplicate} />

                        {isEditing && (
                          <div className="flex flex-wrap items-center gap-2 px-0.5">
                            <span className="text-xs font-semibold text-slate-700">Current Stock</span>
                            {currentStock.length > 0 ? currentStock.map(st => (
                              <span key={st.godown_id} className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 border border-blue-100">
                                {st.godown_name}: {st.current_stock}
                              </span>
                            )) : <span className="text-[11px] text-slate-400">No stock</span>}
                          </div>
                        )}

                        {/* Opening Stock — godown-wise */}
                        <div className="ml-0 md:ml-0 rounded-lg border border-dashed border-slate-200 bg-slate-50/50 p-2.5 space-y-2">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="text-xs font-semibold text-slate-700">
                              Opening Stock <span className="text-slate-400 font-normal">(godown-wise, optional)</span>
                            </span>
                            <button
                              type="button"
                              onClick={() => updateOpening(gIdx, pIdx, rows => [...rows, createEmptyOpeningRow()])}
                              className="text-[11px] font-semibold text-primary hover:underline flex items-center gap-1"
                            >
                              <Plus size={12} /> Add Godown
                            </button>
                          </div>
                          {(prod.opening || []).map(o => (
                            <div key={o.id} className="grid grid-cols-12 gap-2 items-center">
                              <div className="col-span-7 min-w-0">
                                <Dropdown
                                  value={o.godown_id}
                                  onValueChange={(v) => { updateOpening(gIdx, pIdx, rows => rows.map(r => r.id === o.id ? { ...r, godown_id: v } : r)); setErrors(prev => ({ ...prev, products: { ...prev.products, [prod.id]: { ...(prev.products[prod.id] || {}), opening: undefined } } })); }}
                                  options={godownOptions}
                                  placeholder="Select Godown..."
                                  searchPlaceholder="Search godown..."
                                  className="w-full h-9 text-xs"
                                />
                              </div>
                              <div className="col-span-4 min-w-0">
                                <Input
                                  inputMode="decimal"
                                  value={o.qty}
                                  onChange={(e) => updateOpening(gIdx, pIdx, rows => rows.map(r => r.id === o.id ? { ...r, qty: sanitizeQtyInput(e.target.value) } : r))}
                                  placeholder={`Qty (${prod.unit})`}
                                  className="h-9 text-xs"
                                />
                              </div>
                              <div className="col-span-1 flex justify-center">
                                <button
                                  type="button"
                                  onClick={() => updateOpening(gIdx, pIdx, rows => rows.filter(r => r.id !== o.id))}
                                  className="p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-md"
                                  title="Remove godown"
                                >
                                  <Trash2 size={14} />
                                </button>
                              </div>
                            </div>
                          ))}
                          <FieldError message={prodErr.opening} />
                        </div>
                        </div>
                      );
                    })}
                  </div>

                  {gIdx === 0 && (
                    <div className="flex items-center gap-3 pt-1">
                      <label className="text-xs font-semibold text-slate-700 shrink-0">Opening Stock Date</label>
                      <div className="w-44"><DatePicker value={asOfDate} onChange={(e) => setAsOfDate(e.target.value)} /></div>
                    </div>
                  )}

                  {/* Actions for this Group: Add Another Product & Add New Group */}
                  {!isEditing && (
                    <div className="flex flex-wrap items-center gap-2.5 pt-2">
                      <button
                        type="button"
                        onClick={() => addProductToGroup(gIdx)}
                        className="text-xs font-semibold text-primary hover:text-primary/90 flex items-center gap-1.5 py-1.5 px-3 rounded-lg bg-primary/5 hover:bg-primary/10 border border-primary/20 transition-all shadow-2xs"
                      >
                        <Plus size={14} /> Add Another Product
                      </button>
                      <button
                        type="button"
                        onClick={addGroupBlock}
                        className="text-xs font-semibold text-slate-700 hover:text-slate-900 flex items-center gap-1.5 py-1.5 px-3 rounded-lg bg-slate-100 hover:bg-slate-200/80 border border-slate-200 transition-all shadow-2xs"
                      >
                        <FolderPlus size={14} className="text-primary" /> Add New Group
                      </button>
                    </div>
                  )}
                </div>
              );
            })}

            {/* Bottom Add New Group Button when multiple groups exist */}
            {!isEditing && groupBlocks.length > 1 && (
              <button
                type="button"
                onClick={addGroupBlock}
                className="w-full py-2.5 px-4 border-2 border-dashed border-slate-200 hover:border-primary/50 rounded-xl text-xs font-semibold text-slate-600 hover:text-primary hover:bg-slate-50/80 transition-all flex items-center justify-center gap-2"
              >
                <FolderPlus size={15} className="text-primary" />
                <span>+ Add New Group</span>
              </button>
            )}
          </ModalBody>
          <ModalFooter className="px-4 sm:px-6 py-3 sm:py-4 flex-wrap gap-2 sm:gap-3">
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            {isEditing && canDeleteProduct && (
              <Button type="button" variant="destructive" onClick={handleDelete} disabled={deleting} className="sm:mr-auto">
                <Trash2 size={16} className="mr-1" />
                {deleting ? 'Deleting...' : 'Delete'}
              </Button>
            )}
            <Button type="submit" disabled={submitting}>
              {submitting
                ? 'Saving...'
                : isEditing
                  ? 'Update Product'
                  : totalProductsCount > 1
                    ? `Save (${totalProductsCount}) Products`
                    : 'Save Product'}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
};

export default ProductModal;
