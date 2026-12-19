import { useState, useEffect, useMemo } from 'react';
import { ArrowLeftRight, ArrowRight, ChevronDown, Package, Search, Warehouse, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { bulkTransferStock, editTransfer, getStockBalance, getStockBalanceBeforeTxn, getAffectedTransactionsImpact, computeTxnAt } from '../../../services/stockService';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import {
  Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue,
} from '@/components/ui/Select';
import { Dropdown } from '@/components/ui/dropdown';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
import { FieldError, errorInputClass } from '@/components/ui/field-error';
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter, ModalTitle, ModalDescription } from '@/components/ui/modal';
import ImpactPreview from './ImpactPreview';
import { sanitizeQtyInput, formatQty } from '@/lib/qty';
import { getProductGrouping } from '@/lib/productGrouping';
import { canAccessProductTransfer } from '@/lib/pageAccess';

const EMPTY_FORM = () => ({
  product_id: '',
  from_product_id: '',
  to_product_id: '',
  from_godown_id: '',
  to_godown_id: '',
  qty: '',
  txn_date: new Date().toISOString().split('T')[0],
});

// Create-new Transfer has two modes:
// - 'godown': multi-select Product Groupings, moving each product across godowns.
// - 'product': move stock from one product to another (same or different godown).
// Editing an existing transfer keeps the single-pair form (supporting both
// same-product godown transfers and cross-product transfers) with Impact Preview.
const TransferModal = ({ isOpen, onClose, products, godowns, productStockMap = {}, user, onSuccess, editingTransaction, initialMode = 'godown', canProductTransfer }) => {
  const allowProductTransfer = canProductTransfer ?? canAccessProductTransfer(user);
  const [transferMode, setTransferMode] = useState(allowProductTransfer ? initialMode : 'godown');
  const [form, setForm] = useState(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [stockBalance, setStockBalance] = useState(null);
  const [impactData, setImpactData] = useState(null);
  const [impactStatus, setImpactStatus] = useState('idle');

  // Multi-group picker state — selected Groupings, per-group collapse & bulk
  // From/To Godown config, and per-product { checked, from_godown_id,
  // to_godown_id, qty } selections.
  const [selectedGroupings, setSelectedGroupings] = useState([]);
  const [groupConfigs, setGroupConfigs] = useState({});
  const [groupingRows, setGroupingRows] = useState({});
  const [groupPickerOpen, setGroupPickerOpen] = useState(false);
  const [groupSearch, setGroupSearch] = useState('');
  const [errors, setErrors] = useState({ rowErrors: {} });

  const isEditing = !!editingTransaction;
  const isProductMode = !isEditing && allowProductTransfer && transferMode === 'product';
  const useGroupingPicker = !isEditing && (!allowProductTransfer || transferMode === 'godown');
  const isCrossProductEdit = isEditing && Boolean(form.from_product_id && form.to_product_id && form.from_product_id !== form.to_product_id);
  const sourceProductId = isEditing ? (form.from_product_id || form.product_id) : (isProductMode ? form.from_product_id : form.product_id);

  // Own godowns listed first (the common case), then Transporter
  // stock-tracking godowns below — same grouping/order used elsewhere
  // (e.g. FactoryInModal's godown picker) so the two lists read consistently.
  const activeGodowns = godowns.filter(g => g.is_active);
  const isOwnGodown = (g) => (g.godown_type || 'Own') === 'Own';
  const byGodownName = (a, b) => a.name.localeCompare(b.name);
  const ownGodowns = activeGodowns.filter(isOwnGodown).sort(byGodownName);
  const transporterGodowns = activeGodowns.filter(g => !isOwnGodown(g)).sort(byGodownName);
  const sortedGodowns = [...ownGodowns, ...transporterGodowns];

  const { productGroupings, productsByGrouping } = useMemo(() => {
    const grouped = {};
    products.forEach(p => {
      const grouping = getProductGrouping(p);
      if (!grouping) return;
      if (!grouped[grouping]) grouped[grouping] = [];
      grouped[grouping].push(p);
    });
    Object.values(grouped).forEach(list => list.sort((a, b) => a.name.localeCompare(b.name)));
    const names = Object.keys(grouped).sort((a, b) => a.localeCompare(b));
    return { productGroupings: names, productsByGrouping: grouped };
  }, [products]);

  const filteredGroupings = useMemo(() => {
    const q = groupSearch.trim().toLowerCase();
    return q ? productGroupings.filter(g => g.toLowerCase().includes(q)) : productGroupings;
  }, [productGroupings, groupSearch]);

  useEffect(() => {
    setErrors({ rowErrors: {} });
    if (isOpen) {
      setTransferMode(allowProductTransfer ? initialMode : 'godown');
    } else {
      setTransferMode('godown');
      setForm(EMPTY_FORM());
      setSelectedGroupings([]);
      setGroupConfigs({});
      setGroupingRows({});
      setGroupPickerOpen(false);
      setGroupSearch('');
      setStockBalance(null);
      setImpactData(null);
      setImpactStatus('idle');
    }
  }, [isOpen, initialMode, allowProductTransfer]);

  useEffect(() => {
    if (!groupPickerOpen) setGroupSearch('');
  }, [groupPickerOpen]);

  useEffect(() => {
    if (editingTransaction && isOpen) {
      const isOut = editingTransaction.txn_type === 'TRANSFER_OUT';
      const outLeg = isOut ? editingTransaction : editingTransaction.pair;
      const inLeg = isOut ? editingTransaction.pair : editingTransaction;
      setForm({
        product_id: editingTransaction.product_id,
        from_product_id: editingTransaction.from_product_id || outLeg?.product_id || editingTransaction.product_id || '',
        to_product_id: editingTransaction.to_product_id || inLeg?.product_id || editingTransaction.product_id || '',
        from_godown_id: editingTransaction.from_godown_id || '',
        to_godown_id: editingTransaction.to_godown_id || '',
        qty: String(Number(editingTransaction.qty)),
        txn_date: editingTransaction.txn_date,
      });
    }
  }, [editingTransaction, isOpen]);

  useEffect(() => {
    if (sourceProductId && form.from_godown_id) {
      if (isEditing) {
        const outLeg = editingTransaction.txn_type === 'TRANSFER_OUT' ? editingTransaction : editingTransaction.pair;
        getStockBalanceBeforeTxn(sourceProductId, form.from_godown_id, outLeg.txn_id, outLeg.txn_date)
          .then(setStockBalance).catch(() => setStockBalance(null));
      } else {
        getStockBalance(sourceProductId, form.from_godown_id).then(setStockBalance).catch(() => setStockBalance(null));
      }
    } else {
      setStockBalance(null);
    }
  }, [sourceProductId, form.from_godown_id, isEditing]);

  useEffect(() => {
    if (!isEditing || !isOpen || !editingTransaction.pair) {
      setImpactData(null);
      setImpactStatus('idle');
      return;
    }

    const t = setTimeout(async () => {
      if (!sourceProductId || !form.from_godown_id || !form.to_godown_id) {
        setImpactData(null);
        setImpactStatus('idle');
        return;
      }

      setImpactStatus('loading');
      try {
        const newQty = Number(form.qty || 0);
        const isOut = editingTransaction.txn_type === 'TRANSFER_OUT';
        const outLeg = isOut ? editingTransaction : editingTransaction.pair;
        const inLeg = isOut ? editingTransaction.pair : editingTransaction;
        const crossProduct = outLeg.product_id !== inLeg.product_id;

        const isOutSameProduct = outLeg.product_id === inLeg.product_id;
        const newOutProductId = form.from_product_id || (isOutSameProduct && form.product_id ? form.product_id : outLeg.product_id);
        const newInProductId = form.to_product_id || (isOutSameProduct && form.product_id ? form.product_id : inLeg.product_id);
        const newOut = {
          txn_id: 'new-out',
          product_id: newOutProductId,
          godown_id: form.from_godown_id,
          txn_date: form.txn_date,
          txn_type: 'TRANSFER_OUT',
          qty: newQty,
          created_at: new Date().toISOString(),
          txn_at: computeTxnAt(form.txn_date, 'TRANSFER_OUT', outLeg),
        };
        const newIn = {
          txn_id: 'new-in',
          product_id: newInProductId,
          godown_id: form.to_godown_id,
          txn_date: form.txn_date,
          txn_type: 'TRANSFER_IN',
          qty: newQty,
          created_at: new Date().toISOString(),
          txn_at: computeTxnAt(form.txn_date, 'TRANSFER_IN', inLeg),
        };

        const srcFromDate = form.txn_date < outLeg.txn_date ? form.txn_date : outLeg.txn_date;
        const dstFromDate = form.txn_date < inLeg.txn_date ? form.txn_date : inLeg.txn_date;

        const srcGodownChanged = form.from_godown_id !== outLeg.godown_id;
        const srcProductChanged = newOutProductId !== outLeg.product_id;
        const dstGodownChanged = form.to_godown_id !== inLeg.godown_id;
        const dstProductChanged = newInProductId !== inLeg.product_id;

        const srcPromise = (srcGodownChanged || srcProductChanged)
          ? getAffectedTransactionsImpact(outLeg.product_id, outLeg.godown_id, outLeg.txn_date, { removeTxnIds: [outLeg.txn_id], addRows: [] })
          : getAffectedTransactionsImpact(newOutProductId, form.from_godown_id, srcFromDate, { removeTxnIds: [outLeg.txn_id], addRows: [newOut] });

        const dstPromise = (dstGodownChanged || dstProductChanged)
          ? getAffectedTransactionsImpact(inLeg.product_id, inLeg.godown_id, inLeg.txn_date, { removeTxnIds: [inLeg.txn_id], addRows: [] })
          : getAffectedTransactionsImpact(newInProductId, form.to_godown_id, dstFromDate, { removeTxnIds: [inLeg.txn_id], addRows: [newIn] });

        const [srcImpact, dstImpact] = await Promise.all([srcPromise, dstPromise]);
        const showProductLabel = newOutProductId !== newInProductId;
        setImpactData([
          {
            ...srcImpact,
            godownName: godowns.find(g => g.godown_id === srcImpact.godownId)?.name,
            ...(showProductLabel ? { productName: products.find(p => p.product_id === newOutProductId)?.name } : {}),
          },
          {
            ...dstImpact,
            godownName: godowns.find(g => g.godown_id === dstImpact.godownId)?.name,
            ...(showProductLabel ? { productName: products.find(p => p.product_id === newInProductId)?.name } : {}),
          },
        ]);
        setImpactStatus('done');
      } catch (e) {
        console.error('Impact preview error:', e);
        setImpactStatus('error');
      }
    }, 500);

    return () => clearTimeout(t);
  }, [sourceProductId, form.product_id, form.qty, form.from_godown_id, form.to_godown_id, form.txn_date, isOpen, isEditing]);

  // Selecting/deselecting a Grouping preserves other selected groups while
  // clearing any removed group's checklist & bulk godown config so stale
  // rows don't linger unseen if the group is re-added later.
  const toggleGroupingSelection = (groupingName) => {
    const isSelected = selectedGroupings.includes(groupingName);
    if (isSelected) {
      const removedIds = new Set((productsByGrouping[groupingName] || []).map(p => p.product_id));
      setSelectedGroupings(prev => prev.filter(g => g !== groupingName));
      setGroupConfigs(prev => {
        const next = { ...prev };
        delete next[groupingName];
        return next;
      });
      setGroupingRows(prev => {
        const next = { ...prev };
        removedIds.forEach(id => { delete next[id]; });
        return next;
      });
      return;
    }

    setSelectedGroupings(prev => [...prev, groupingName]);
    setGroupConfigs(prev => ({
      ...prev,
      [groupingName]: prev[groupingName] || { collapsed: false, bulkFrom: '', bulkTo: '' },
    }));
  };

  const clearSelectedGroupings = () => {
    setSelectedGroupings([]);
    setGroupConfigs({});
    setGroupingRows({});
  };

  const toggleGroupCollapsed = (groupingName) => {
    setGroupConfigs(prev => {
      const cur = prev[groupingName] || { collapsed: false, bulkFrom: '', bulkTo: '' };
      return { ...prev, [groupingName]: { ...cur, collapsed: !cur.collapsed } };
    });
  };

  const applyBulkDefaultsToRow = (row, bulkFrom, bulkTo) => {
    const next = { ...row, checked: true };
    if (!next.from_godown_id && bulkFrom && next.to_godown_id !== bulkFrom) {
      next.from_godown_id = bulkFrom;
    }
    if (!next.to_godown_id && bulkTo && next.from_godown_id !== bulkTo) {
      next.to_godown_id = bulkTo;
    }
    return next;
  };

  const toggleGroupingProduct = (groupingName, productId) => {
    const { bulkFrom = '', bulkTo = '' } = groupConfigs[groupingName] || {};
    setGroupingRows(prev => {
      const current = prev[productId] || {};
      const nextChecked = !current.checked;
      return {
        ...prev,
        [productId]: nextChecked ? applyBulkDefaultsToRow(current, bulkFrom, bulkTo) : { ...current, checked: false },
      };
    });
  };

  const toggleSelectAllInGroup = (groupingName, selectAll) => {
    const groupProducts = productsByGrouping[groupingName] || [];
    const { bulkFrom = '', bulkTo = '' } = groupConfigs[groupingName] || {};
    setGroupingRows(prev => {
      const next = { ...prev };
      groupProducts.forEach(p => {
        const current = next[p.product_id] || {};
        next[p.product_id] = selectAll ? applyBulkDefaultsToRow(current, bulkFrom, bulkTo) : { ...current, checked: false };
      });
      return next;
    });
  };

  const applyGroupBulkGodown = (groupingName, bulkField, godownId) => {
    const fieldMap = {
      bulkFrom: { rowField: 'from_godown_id', oppositeRowField: 'to_godown_id', oppositeBulkField: 'bulkTo' },
      bulkTo: { rowField: 'to_godown_id', oppositeRowField: 'from_godown_id', oppositeBulkField: 'bulkFrom' },
    };
    const { rowField, oppositeRowField, oppositeBulkField } = fieldMap[bulkField];
    const groupProducts = productsByGrouping[groupingName] || [];

    setGroupConfigs(prev => {
      const cur = prev[groupingName] || { collapsed: false, bulkFrom: '', bulkTo: '' };
      return {
        ...prev,
        [groupingName]: {
          ...cur,
          [bulkField]: godownId,
          ...(cur[oppositeBulkField] === godownId ? { [oppositeBulkField]: '' } : {}),
        },
      };
    });

    setGroupingRows(prev => {
      const next = { ...prev };
      groupProducts.forEach(p => {
        const current = next[p.product_id];
        if (!current?.checked) return;
        next[p.product_id] = {
          ...current,
          [rowField]: godownId,
          ...(current[oppositeRowField] === godownId ? { [oppositeRowField]: '' } : {}),
        };
      });
      return next;
    });
  };

  const setGroupingQty = (productId, value) => {
    setErrors(prev => {
      if (!prev.rowErrors?.[productId]?.qty) return prev;
      return { ...prev, rowErrors: { ...prev.rowErrors, [productId]: { ...prev.rowErrors[productId], qty: undefined } } };
    });
    setGroupingRows(prev => ({
      ...prev,
      [productId]: { ...prev[productId], qty: sanitizeQtyInput(value) },
    }));
  };

  const setGroupingGodown = (productId, field, godownId) => {
    setErrors(prev => {
      if (!prev.rowErrors?.[productId]) return prev;
      return {
        ...prev,
        rowErrors: {
          ...prev.rowErrors,
          [productId]: { ...prev.rowErrors[productId], [field]: undefined, sameGodown: undefined },
        },
      };
    });
    const oppositeField = field === 'from_godown_id' ? 'to_godown_id' : 'from_godown_id';
    setGroupingRows(prev => {
      const current = prev[productId] || {};
      return {
        ...prev,
        [productId]: {
          ...current,
          [field]: godownId,
          ...(current[oppositeField] === godownId ? { [oppositeField]: '' } : {}),
        },
      };
    });
  };

  const selectedCheckedRows = useMemo(() => {
    const rows = [];
    selectedGroupings.forEach(groupingName => {
      (productsByGrouping[groupingName] || []).forEach(p => {
        const row = groupingRows[p.product_id];
        if (!row?.checked) return;
        rows.push({
          groupingName,
          product: p,
          qty: row.qty ?? '',
          from_godown_id: row.from_godown_id || '',
          to_godown_id: row.to_godown_id || '',
        });
      });
    });
    return rows;
  }, [selectedGroupings, productsByGrouping, groupingRows]);

  const activeSelectedGroupCount = useMemo(
    () => new Set(selectedCheckedRows.map(r => r.groupingName)).size,
    [selectedCheckedRows]
  );

  const handleSubmit = async (e) => {
    e.preventDefault();
    const nextErrors = { rowErrors: {} };
    if (!form.from_godown_id) nextErrors.from_godown_id = 'Select source godown.';
    if (!form.to_godown_id) nextErrors.to_godown_id = 'Select destination godown.';
    else if (!isCrossProductEdit && form.from_godown_id && form.from_godown_id === form.to_godown_id) {
      nextErrors.to_godown_id = 'Source and destination must be different.';
    }
    if (form.qty === '' || form.qty === undefined || form.qty === null || Number(form.qty) <= 0) {
      nextErrors.qty = 'Enter a valid quantity.';
    }
    if (!form.txn_date) nextErrors.txn_date = 'Select a date.';
    if (nextErrors.from_godown_id || nextErrors.to_godown_id || nextErrors.qty || nextErrors.txn_date) {
      setErrors(nextErrors);
      return;
    }
    setErrors({ rowErrors: {} });
    setSubmitting(true);
    try {
      await editTransfer(editingTransaction.pair_id, { ...form, created_by: user?.user_id });
      toast.success('Transfer updated');
      onClose();
      onSuccess();
    } catch (err) { toast.error(err.message); }
    setSubmitting(false);
  };

  const handleFromProductChange = (pid) => {
    setErrors(prev => ({ ...prev, from_product_id: undefined, to_product_id: undefined }));
    const positiveGodowns = (productStockMap[pid] || []).filter(
      (s) => Number(s.qty) > 0 && activeGodowns.some((g) => g.godown_id === s.godownId)
    );
    const autoGodownId = positiveGodowns.length === 1 ? positiveGodowns[0].godownId : '';
    setForm((prev) => ({
      ...prev,
      from_product_id: pid,
      to_product_id: prev.to_product_id === pid ? '' : prev.to_product_id,
      from_godown_id: autoGodownId || prev.from_godown_id,
      to_godown_id: prev.to_godown_id || autoGodownId || prev.from_godown_id,
    }));
  };

  const handleFromGodownChangeInProductMode = (gid) => {
    setErrors(prev => ({ ...prev, from_godown_id: undefined }));
    setForm((prev) => ({
      ...prev,
      from_godown_id: gid,
      to_godown_id: prev.to_godown_id || gid,
    }));
  };

  const handleProductTransferSave = async () => {
    if (!allowProductTransfer) {
      toast.error('Permission denied. You do not have access to Product Transfer.');
      return;
    }
    const nextErrors = { rowErrors: {} };
    if (!form.txn_date) nextErrors.txn_date = 'Select a date.';
    if (!form.from_product_id) nextErrors.from_product_id = 'Select a source product.';
    if (!form.from_godown_id) nextErrors.from_godown_id = 'Select a source godown.';
    if (!form.to_product_id) nextErrors.to_product_id = 'Select a destination product.';
    else if (form.from_product_id && form.from_product_id === form.to_product_id) {
      nextErrors.to_product_id = 'Source and destination products must be different.';
    }
    if (!form.to_godown_id) nextErrors.to_godown_id = 'Select a destination godown.';
    if (!form.qty || Number(form.qty) <= 0) nextErrors.qty = 'Enter a valid quantity.';
    if (
      nextErrors.txn_date || nextErrors.from_product_id || nextErrors.from_godown_id ||
      nextErrors.to_product_id || nextErrors.to_godown_id || nextErrors.qty
    ) {
      setErrors(nextErrors);
      return;
    }
    setErrors({ rowErrors: {} });

    setSubmitting(true);
    try {
      const srcName = products.find(p => p.product_id === form.from_product_id)?.name || 'Source';
      const dstName = products.find(p => p.product_id === form.to_product_id)?.name || 'Destination';
      const result = await bulkTransferStock([{
        from_product_id: form.from_product_id,
        to_product_id: form.to_product_id,
        productName: `${srcName} → ${dstName}`,
        from_godown_id: form.from_godown_id,
        to_godown_id: form.to_godown_id,
        qty: form.qty,
        txn_date: form.txn_date,
      }], user?.user_id);

      if (result.errorCount > 0) {
        toast.error(result.errors[0].message);
      } else if (result.successCount > 0) {
        toast.success(`Transferred ${formatQty(form.qty)} from ${srcName} to ${dstName}`);
        onClose();
        onSuccess();
      }
    } catch (err) { toast.error(err.message); }
    setSubmitting(false);
  };

  // Multi-group picker: reads checked rows across every selected Grouping —
  // each group carries its own independent bulk From/To Godown defaults and
  // per-product overrides, while Date is shared. All checked rows submit
  // in a single bulkTransferStock() batch.
  const handleSaveAll = async () => {
    const nextErrors = { rowErrors: {} };
    if (!form.txn_date) nextErrors.txn_date = 'Select a date.';

    const checkedRows = selectedCheckedRows;
    if (checkedRows.length === 0) {
      nextErrors.selection = 'Select at least one product.';
    } else {
      checkedRows.forEach(({ product, qty, from_godown_id, to_godown_id }) => {
        const rowErr = {};
        if (!from_godown_id) rowErr.from_godown_id = 'Select source.';
        if (!to_godown_id) rowErr.to_godown_id = 'Select dest.';
        else if (from_godown_id && from_godown_id === to_godown_id) {
          rowErr.to_godown_id = 'Must differ from source.';
        }
        if (qty === '' || Number(qty) <= 0) rowErr.qty = 'Enter valid qty.';
        if (Object.keys(rowErr).length > 0) nextErrors.rowErrors[product.product_id] = rowErr;
      });
    }

    if (nextErrors.txn_date || nextErrors.selection || Object.keys(nextErrors.rowErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }
    setErrors({ rowErrors: {} });

    setSubmitting(true);
    try {
      const payload = checkedRows.map(({ product, qty, from_godown_id, to_godown_id }) => ({
        product_id: product.product_id,
        productName: product.name,
        from_godown_id,
        to_godown_id,
        qty,
        txn_date: form.txn_date,
      }));
      const result = await bulkTransferStock(payload, user?.user_id);
      if (result.errorCount > 0) {
        toast.error(`${result.errorCount} row${result.errorCount === 1 ? '' : 's'} failed: ${result.errors[0].message}${result.errorCount > 1 ? ' (and more)' : ''}`);
      }
      if (result.successCount > 0) {
        toast.success(`Transferred ${result.successCount} product${result.successCount === 1 ? '' : 's'} successfully`);
        onClose();
        onSuccess();
      }
    } catch (err) { toast.error(err.message); }
    setSubmitting(false);
  };

  const selectedProduct = products.find(p => p.product_id === form.product_id);
  const selectedFromProduct = products.find(p => p.product_id === form.from_product_id);
  const selectedToProduct = products.find(p => p.product_id === form.to_product_id);
  const productName = isCrossProductEdit
    ? `${selectedFromProduct?.name || ''} → ${selectedToProduct?.name || ''}`
    : (selectedProduct?.name || '');

  const productOptions = useMemo(
    () => products.map(p => ({ value: p.product_id, label: p.name })),
    [products]
  );

  const renderGodownSelectItems = (excludeGodownId = null) => (
    <>
      <SelectGroup>
        <SelectLabel>Own</SelectLabel>
        {ownGodowns.filter(g => g.godown_id !== excludeGodownId).map(g => (
          <SelectItem key={g.godown_id} value={g.godown_id}>{g.name}</SelectItem>
        ))}
      </SelectGroup>
      {transporterGodowns.length > 0 && (
        <SelectGroup>
          <SelectLabel>Transporter</SelectLabel>
          {transporterGodowns.filter(g => g.godown_id !== excludeGodownId).map(g => (
            <SelectItem key={g.godown_id} value={g.godown_id}>{g.name}</SelectItem>
          ))}
        </SelectGroup>
      )}
    </>
  );

  const renderProductOption = (option) => {
    const pId = option.value;
    const pName = option.label;
    const stockEntries = productStockMap[pId];
    if (stockEntries && stockEntries.length > 0) {
      return (
        <span className="flex items-center justify-between gap-2 w-full">
          <span className="font-medium truncate">{pName}</span>
          <span className="flex items-center gap-1 flex-wrap justify-end shrink-0">
            {stockEntries.map((s) => (
              <span key={s.godownId} className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-xs font-medium border ${s.badge}`}>
                <span>{s.godownName}:</span>
                <span className="font-semibold">{s.qty}</span>
              </span>
            ))}
          </span>
        </span>
      );
    }
    return pName;
  };

  return (
    <Modal open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
      <ModalContent className={isEditing ? "max-w-5xl" : "max-w-3xl"}>
        <ModalHeader>
          <div className="bg-amber-50 p-2 rounded-lg"><ArrowLeftRight size={20} className="text-amber-600" /></div>
          <ModalTitle asChild>
            <h2 className="text-xl font-bold text-slate-800">{isEditing ? 'Edit Transfer' : 'Transfer Stock'}</h2>
          </ModalTitle>
          <ModalDescription className="sr-only">
            {isEditing ? 'Editing transfer entry' : 'Transfer stock between godowns or between products'}
          </ModalDescription>
        </ModalHeader>
        <form onSubmit={isEditing ? handleSubmit : (e) => e.preventDefault()} noValidate className="flex flex-col flex-1 min-h-0 overflow-hidden">
          <ModalBody>
            {!isEditing && allowProductTransfer && (
              <div className="inline-flex p-1 rounded-xl bg-slate-100 border border-slate-200 mb-4">
                <button
                  type="button"
                  onClick={() => { setTransferMode('godown'); setErrors({ rowErrors: {} }); }}
                  className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                    transferMode === 'godown'
                      ? 'bg-white text-slate-800 shadow-xs'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  <Warehouse size={14} />
                  Godown Transfer
                </button>
                <button
                  type="button"
                  onClick={() => { setTransferMode('product'); setErrors({ rowErrors: {} }); }}
                  className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                    transferMode === 'product'
                      ? 'bg-white text-slate-800 shadow-xs'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  <Package size={14} />
                  Product Transfer
                </button>
              </div>
            )}
            <div className={isEditing ? "grid grid-cols-1 lg:grid-cols-5 gap-4 lg:gap-6" : ""}>
              <div className={isEditing ? "lg:col-span-2 space-y-4" : "space-y-4"}>
                {useGroupingPicker ? (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div className="sm:col-span-2">
                        <label className="block text-sm font-medium text-slate-700 mb-1">
                          Product Groups <span className="text-xs font-normal text-slate-400">(Multi-select)</span>
                        </label>
                        <Popover open={groupPickerOpen} onOpenChange={setGroupPickerOpen} modal={true}>
                          <PopoverTrigger asChild>
                            <div
                              role="button"
                              tabIndex={0}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  setGroupPickerOpen(o => !o);
                                }
                              }}
                              className="flex min-h-10 w-full items-center justify-between gap-2 rounded-lg border border-input bg-transparent px-2.5 py-1.5 text-sm transition-colors outline-none select-none cursor-pointer focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
                            >
                              <div className="flex flex-wrap items-center gap-1.5 flex-1 min-w-0">
                                {selectedGroupings.length === 0 ? (
                                  <span className="text-muted-foreground">Select Product Groups...</span>
                                ) : selectedGroupings.map(g => (
                                  <span
                                    key={g}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-medium bg-amber-50 text-amber-800 border border-amber-200"
                                  >
                                    <span className="truncate max-w-44">{g}</span>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        toggleGroupingSelection(g);
                                      }}
                                      aria-label={`Remove ${g}`}
                                      className="rounded hover:bg-amber-200/60 p-0.5 text-amber-700 cursor-pointer"
                                    >
                                      <X size={12} />
                                    </button>
                                  </span>
                                ))}
                              </div>
                              <ChevronDown className={`size-4 text-muted-foreground shrink-0 transition-transform duration-200 ${groupPickerOpen ? 'rotate-180' : ''}`} />
                            </div>
                          </PopoverTrigger>
                          <PopoverContent
                            align="start"
                            collisionPadding={8}
                            className="p-0 w-auto overflow-hidden"
                            style={{
                              minWidth: "max(260px, var(--radix-popover-trigger-width))",
                              maxHeight: "var(--radix-popover-content-available-height)",
                            }}
                          >
                            <div className="relative shrink-0 border-b border-input">
                              <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
                              <input
                                type="text"
                                value={groupSearch}
                                onChange={(e) => setGroupSearch(e.target.value)}
                                placeholder="Search product groups..."
                                className="h-9 w-full border-0 bg-transparent pl-8 pr-8 text-sm outline-none placeholder:text-muted-foreground focus:ring-0"
                                autoFocus
                              />
                              {groupSearch && (
                                <button
                                  type="button"
                                  onClick={() => setGroupSearch('')}
                                  className="absolute right-1.5 top-1/2 -translate-y-1/2 flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
                                >
                                  <X className="size-3.5" />
                                </button>
                              )}
                            </div>
                            <div className="max-h-60 min-h-0 flex-1 overflow-y-auto p-1">
                              {filteredGroupings.length > 0 ? filteredGroupings.map(g => {
                                const isSelected = selectedGroupings.includes(g);
                                const count = (productsByGrouping[g] || []).length;
                                return (
                                  <button
                                    key={g}
                                    type="button"
                                    onClick={() => toggleGroupingSelection(g)}
                                    className={`flex w-full items-center justify-between gap-2 rounded-md py-1.5 px-2.5 text-sm outline-none select-none transition-colors hover:bg-accent hover:text-accent-foreground ${isSelected ? 'bg-accent/70 font-medium' : ''}`}
                                  >
                                    <span className="flex items-center gap-2 min-w-0">
                                      <input
                                        type="checkbox"
                                        checked={isSelected}
                                        readOnly
                                        className="w-4 h-4 rounded border-slate-300 text-primary pointer-events-none shrink-0"
                                      />
                                      <span className="truncate text-left">{g}</span>
                                    </span>
                                    <span className="text-xs text-muted-foreground shrink-0">{count} item{count === 1 ? '' : 's'}</span>
                                  </button>
                                );
                              }) : (
                                <div className="px-2.5 py-6 text-center text-sm text-muted-foreground">No product groups found.</div>
                              )}
                            </div>
                            {selectedGroupings.length > 0 && (
                              <div className="shrink-0 border-t border-input p-1.5 flex items-center justify-between text-xs px-2.5">
                                <span className="text-muted-foreground">{selectedGroupings.length} group{selectedGroupings.length === 1 ? '' : 's'} selected</span>
                                <button
                                  type="button"
                                  onClick={clearSelectedGroupings}
                                  className="text-red-600 hover:underline font-medium cursor-pointer"
                                >
                                  Clear all
                                </button>
                              </div>
                            )}
                          </PopoverContent>
                        </Popover>
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-slate-700 mb-1">Date</label>
                        <DatePicker value={form.txn_date}
                          onChange={(e) => { setForm({ ...form, txn_date: e.target.value }); setErrors(p => ({ ...p, txn_date: undefined })); }}
                          className={errorInputClass(errors.txn_date)} />
                        <FieldError message={errors.txn_date} />
                      </div>
                    </div>

                    {selectedGroupings.length === 0 ? (
                      <div className="border border-dashed border-slate-200 rounded-xl py-8 px-4 text-center text-xs text-slate-400">
                        Select one or more Product Groups above to start transferring stock.
                      </div>
                    ) : (
                      <div className="space-y-4">
                        {selectedGroupings.map((groupingName, idx) => {
                          const groupProducts = productsByGrouping[groupingName] || [];
                          const cfg = groupConfigs[groupingName] || { collapsed: false, bulkFrom: '', bulkTo: '' };
                          const checkedCount = groupProducts.filter(p => groupingRows[p.product_id]?.checked).length;
                          const allChecked = groupProducts.length > 0 && checkedCount === groupProducts.length;

                          return (
                            <div key={groupingName} className="border border-slate-200 rounded-xl overflow-hidden bg-white">
                              <div className={`px-3 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 ${checkedCount > 0 ? 'bg-amber-50/70' : 'bg-slate-50/80'}`}>
                                <div className="flex items-center gap-2 min-w-0">
                                  <button
                                    type="button"
                                    onClick={() => toggleGroupCollapsed(groupingName)}
                                    className="p-1 rounded hover:bg-slate-200/60 text-slate-500 cursor-pointer"
                                    title={cfg.collapsed ? 'Expand group' : 'Collapse group'}
                                  >
                                    <ChevronDown size={15} className={`transition-transform duration-150 ${cfg.collapsed ? '-rotate-90' : ''}`} />
                                  </button>
                                  <span className="text-xs font-bold text-slate-800 truncate">
                                    Group {idx + 1}: {groupingName}
                                  </span>
                                  <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0 ${checkedCount > 0 ? 'bg-amber-100 text-amber-800' : 'bg-slate-200/70 text-slate-600'}`}>
                                    {checkedCount} / {groupProducts.length} selected
                                  </span>
                                </div>

                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-[11px] font-medium text-slate-500">
                                    {checkedCount > 0 ? `Apply to ${checkedCount}:` : 'Group Godowns:'}
                                  </span>
                                  <Dropdown
                                    value={cfg.bulkFrom}
                                    onValueChange={(v) => applyGroupBulkGodown(groupingName, 'bulkFrom', v)}
                                    options={sortedGodowns.filter(g => g.godown_id !== cfg.bulkTo).map(g => ({ value: g.godown_id, label: g.name }))}
                                    placeholder="From Godown..."
                                    searchPlaceholder="Search godowns..."
                                    className="w-36 h-8 text-xs bg-white"
                                  />
                                  <span className="text-slate-400 text-xs">→</span>
                                  <Dropdown
                                    value={cfg.bulkTo}
                                    onValueChange={(v) => applyGroupBulkGodown(groupingName, 'bulkTo', v)}
                                    options={sortedGodowns.filter(g => g.godown_id !== cfg.bulkFrom).map(g => ({ value: g.godown_id, label: g.name }))}
                                    placeholder="To Godown..."
                                    searchPlaceholder="Search godowns..."
                                    className="w-36 h-8 text-xs bg-white"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => toggleGroupingSelection(groupingName)}
                                    className="p-1 rounded hover:bg-red-50 text-slate-400 hover:text-red-600 cursor-pointer"
                                    title={`Remove ${groupingName}`}
                                  >
                                    <X size={14} />
                                  </button>
                                </div>
                              </div>

                              {!cfg.collapsed && (
                                <div className="max-h-60 overflow-y-auto overflow-x-auto">
                                  <table className="w-full text-sm text-left">
                                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 font-semibold text-xs sticky top-0 z-10">
                                      <tr>
                                        <th className="px-3 py-2 w-12 text-center">
                                          <div className="flex flex-col items-center justify-center gap-1">
                                            <span>Select</span>
                                            <input
                                              type="checkbox"
                                              checked={allChecked}
                                              onChange={(e) => toggleSelectAllInGroup(groupingName, e.target.checked)}
                                              className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer"
                                            />
                                          </div>
                                        </th>
                                        <th className="px-3 py-2">Product Name</th>
                                        <th className="px-3 py-2 w-32">From Godown</th>
                                        <th className="px-3 py-2 w-32">To Godown</th>
                                        <th className="px-3 py-2 w-24">Quantity</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                      {groupProducts.length === 0 ? (
                                        <tr>
                                          <td colSpan={5} className="px-3 py-4 text-center text-slate-400 text-xs">No products in this grouping.</td>
                                        </tr>
                                      ) : groupProducts.map(p => {
                                        const row = groupingRows[p.product_id] || {};
                                        const stockEntries = productStockMap[p.product_id];
                                        const rowErr = errors.rowErrors?.[p.product_id] || {};
                                        return (
                                          <tr key={p.product_id} className={row.checked ? 'bg-primary/5' : ''}>
                                            <td className="px-3 py-2 text-center">
                                              <input
                                                type="checkbox"
                                                checked={!!row.checked}
                                                onChange={() => {
                                                  toggleGroupingProduct(groupingName, p.product_id);
                                                  setErrors(prev => ({ ...prev, selection: undefined }));
                                                }}
                                                className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer"
                                              />
                                            </td>
                                            <td className="px-3 py-2">
                                              <div className="font-medium text-slate-800">{p.name}</div>
                                              {stockEntries?.length > 0 && (
                                                <div className="flex flex-wrap gap-1 mt-0.5">
                                                  {stockEntries.map((s, i) => (
                                                    <span key={i} className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-medium border ${s.badge}`}>
                                                      {s.godownName}: {s.qty}
                                                    </span>
                                                  ))}
                                                </div>
                                              )}
                                            </td>
                                            <td className="px-3 py-2 align-top">
                                              <Dropdown
                                                value={row.from_godown_id || ''}
                                                onValueChange={(v) => setGroupingGodown(p.product_id, 'from_godown_id', v)}
                                                options={sortedGodowns.filter(g => g.godown_id !== row.to_godown_id).map(g => ({ value: g.godown_id, label: g.name }))}
                                                placeholder="From..."
                                                searchPlaceholder="Search godowns..."
                                                className={`w-full h-8 text-xs ${errorInputClass(rowErr.from_godown_id)}`}
                                              />
                                              <FieldError message={rowErr.from_godown_id} />
                                            </td>
                                            <td className="px-3 py-2 align-top">
                                              <Dropdown
                                                value={row.to_godown_id || ''}
                                                onValueChange={(v) => setGroupingGodown(p.product_id, 'to_godown_id', v)}
                                                options={sortedGodowns.filter(g => g.godown_id !== row.from_godown_id).map(g => ({ value: g.godown_id, label: g.name }))}
                                                placeholder="To..."
                                                searchPlaceholder="Search godowns..."
                                                className={`w-full h-8 text-xs ${errorInputClass(rowErr.to_godown_id)}`}
                                              />
                                              <FieldError message={rowErr.to_godown_id} />
                                            </td>
                                            <td className="px-3 py-2 align-top">
                                              <Input
                                                type="text"
                                                inputMode="decimal"
                                                placeholder="Qty"
                                                value={row.qty || ''}
                                                onChange={(e) => setGroupingQty(p.product_id, e.target.value)}
                                                className={`h-8 text-xs text-center w-20 ${errorInputClass(rowErr.qty)}`}
                                              />
                                              <FieldError message={rowErr.qty} />
                                            </td>
                                          </tr>
                                        );
                                      })}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                            </div>
                          );
                        })}
                        <FieldError message={errors.selection} />
                      </div>
                    )}
                  </>
                ) : isProductMode ? (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div className="p-3.5 rounded-xl border border-rose-200/80 bg-rose-50/30 space-y-3">
                        <div className="text-xs font-semibold text-rose-700 uppercase tracking-wider">From (Stock Out)</div>
                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">From Product</label>
                          <Dropdown
                            value={form.from_product_id}
                            onValueChange={handleFromProductChange}
                            options={productOptions}
                            placeholder="Select source product..."
                            searchPlaceholder="Search products..."
                            renderOption={renderProductOption}
                            className={`bg-white ${errorInputClass(errors.from_product_id)}`}
                            contentClassName="w-full"
                          >
                            {selectedFromProduct?.name}
                          </Dropdown>
                          <FieldError message={errors.from_product_id} />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">From Godown</label>
                          <Select value={form.from_godown_id} onValueChange={handleFromGodownChangeInProductMode}>
                            <SelectTrigger className={`w-full h-10 bg-white ${errorInputClass(errors.from_godown_id)}`}><SelectValue placeholder="Source godown" /></SelectTrigger>
                            <SelectContent>{renderGodownSelectItems()}</SelectContent>
                          </Select>
                          <FieldError message={errors.from_godown_id} />
                        </div>
                        {stockBalance !== null && (
                          <div className="bg-white border border-amber-200 rounded-lg px-3 py-1.5 text-xs text-amber-800 flex items-center justify-between gap-2">
                            <span>
                              Available: <span className="font-semibold">{formatQty(stockBalance)}</span>
                              {selectedFromProduct?.unit ? ` ${selectedFromProduct.unit}` : ''}
                            </span>
                            {Number(stockBalance) > 0 && (
                              <button
                                type="button"
                                onClick={() => { setForm(prev => ({ ...prev, qty: String(Number(stockBalance)) })); setErrors(p => ({ ...p, qty: undefined })); }}
                                className="text-primary hover:underline font-semibold cursor-pointer"
                              >
                                Use Max
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="p-3.5 rounded-xl border border-emerald-200/80 bg-emerald-50/30 space-y-3">
                        <div className="text-xs font-semibold text-emerald-700 uppercase tracking-wider">To (Stock In)</div>
                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">To Product</label>
                          <Dropdown
                            value={form.to_product_id}
                            onValueChange={(v) => { setForm(prev => ({ ...prev, to_product_id: v })); setErrors(p => ({ ...p, to_product_id: undefined })); }}
                            options={productOptions.filter(p => p.value !== form.from_product_id)}
                            placeholder="Select destination product..."
                            searchPlaceholder="Search products..."
                            renderOption={renderProductOption}
                            className={`bg-white ${errorInputClass(errors.to_product_id)}`}
                            contentClassName="w-full"
                          >
                            {selectedToProduct?.name}
                          </Dropdown>
                          <FieldError message={errors.to_product_id} />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">To Godown</label>
                          <Select value={form.to_godown_id} onValueChange={(v) => { setForm(prev => ({ ...prev, to_godown_id: v })); setErrors(p => ({ ...p, to_godown_id: undefined })); }}>
                            <SelectTrigger className={`w-full h-10 bg-white ${errorInputClass(errors.to_godown_id)}`}><SelectValue placeholder="Destination godown" /></SelectTrigger>
                            <SelectContent>{renderGodownSelectItems()}</SelectContent>
                          </Select>
                          <FieldError message={errors.to_godown_id} />
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label className="block text-sm font-medium text-slate-700 mb-1">Quantity</label>
                        <div className="flex gap-2">
                          <Input
                            type="number"
                            step="0.01"
                            min="0"
                            placeholder="Enter qty to transfer"
                            value={form.qty}
                            onChange={(e) => { setForm(prev => ({ ...prev, qty: sanitizeQtyInput(e.target.value) })); setErrors(p => ({ ...p, qty: undefined })); }}
                            className={`flex-1 ${errorInputClass(errors.qty)}`}
                          />
                          {selectedFromProduct?.unit && (
                            <Input
                              type="text"
                              disabled
                              value={selectedFromProduct.unit}
                              className="w-20 bg-slate-50 text-slate-500 font-semibold text-center border-slate-200 shadow-none shrink-0 disabled:opacity-80"
                            />
                          )}
                        </div>
                        <FieldError message={errors.qty} />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-slate-700 mb-1">Date</label>
                        <DatePicker
                          value={form.txn_date}
                          onChange={(e) => { setForm(prev => ({ ...prev, txn_date: e.target.value })); setErrors(p => ({ ...p, txn_date: undefined })); }}
                          className={errorInputClass(errors.txn_date)}
                        />
                        <FieldError message={errors.txn_date} />
                      </div>
                    </div>

                    {selectedFromProduct && selectedToProduct && form.from_godown_id && form.to_godown_id && Number(form.qty) > 0 && (
                      <div className="rounded-xl border border-amber-200 bg-amber-50/50 px-4 py-2.5 text-xs text-slate-700 flex flex-wrap items-center gap-2">
                        <span className="font-medium text-rose-700">
                          {selectedFromProduct.name} ({godowns.find(g => g.godown_id === form.from_godown_id)?.name}): -{formatQty(form.qty)}
                        </span>
                        <ArrowRight size={14} className="text-amber-600 shrink-0" />
                        <span className="font-medium text-emerald-700">
                          {selectedToProduct.name} ({godowns.find(g => g.godown_id === form.to_godown_id)?.name}): +{formatQty(form.qty)}
                        </span>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    {isCrossProductEdit ? (
                      <div className="space-y-3">
                        <div>
                          <label className="block text-sm font-medium text-slate-700 mb-1">From Product</label>
                          <Dropdown value={form.from_product_id} onValueChange={() => {}} options={productOptions} placeholder="Select Product" renderOption={renderProductOption} disabled={true} contentClassName="w-full">
                            {selectedFromProduct?.name}
                          </Dropdown>
                        </div>
                        <div>
                          <label className="block text-sm font-medium text-slate-700 mb-1">To Product</label>
                          <Dropdown value={form.to_product_id} onValueChange={() => {}} options={productOptions} placeholder="Select Product" renderOption={renderProductOption} disabled={true} contentClassName="w-full">
                            {selectedToProduct?.name}
                          </Dropdown>
                        </div>
                      </div>
                    ) : (
                      <div>
                        <label className="block text-sm font-medium text-slate-700 mb-1">Product</label>
                        <Dropdown value={form.product_id} onValueChange={(v) => setForm({ ...form, product_id: v })} options={productOptions} placeholder="Select Product" renderOption={renderProductOption} contentClassName="w-full">
                          {selectedProduct?.name}
                        </Dropdown>
                      </div>
                    )}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-sm font-medium text-slate-700 mb-1">From Godown</label>
                        <Select value={form.from_godown_id} onValueChange={(v) => { setForm({ ...form, from_godown_id: v }); setErrors(p => ({ ...p, from_godown_id: undefined, to_godown_id: undefined })); }}>
                          <SelectTrigger className={`w-full h-10 ${errorInputClass(errors.from_godown_id)}`}><SelectValue placeholder="Source" /></SelectTrigger>
                          <SelectContent>{renderGodownSelectItems(isCrossProductEdit ? null : form.to_godown_id)}</SelectContent>
                        </Select>
                        <FieldError message={errors.from_godown_id} />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-slate-700 mb-1">To Godown</label>
                        <Select value={form.to_godown_id} onValueChange={(v) => { setForm({ ...form, to_godown_id: v }); setErrors(p => ({ ...p, to_godown_id: undefined })); }}>
                          <SelectTrigger className={`w-full h-10 ${errorInputClass(errors.to_godown_id)}`}><SelectValue placeholder="Destination" /></SelectTrigger>
                          <SelectContent>{renderGodownSelectItems(isCrossProductEdit ? null : form.from_godown_id)}</SelectContent>
                        </Select>
                        <FieldError message={errors.to_godown_id} />
                      </div>
                    </div>
                    {stockBalance !== null && (
                      <div className="bg-slate-50 rounded-lg px-3 py-1.5 text-sm text-amber-700">
                        {isEditing ? 'At time of entry' : 'Available at source'}: <span className="font-semibold">{formatQty(stockBalance)}</span>
                      </div>
                    )}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-sm font-medium text-slate-700 mb-1">Quantity</label>
                        <Input type="number" step="0.01" min="0" placeholder="Qty" value={form.qty}
                          onChange={(e) => { setForm({ ...form, qty: sanitizeQtyInput(e.target.value) }); setErrors(p => ({ ...p, qty: undefined })); }}
                          className={errorInputClass(errors.qty)} />
                        <FieldError message={errors.qty} />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-slate-700 mb-1">Date</label>
                        <DatePicker value={form.txn_date}
                          onChange={(e) => { setForm({ ...form, txn_date: e.target.value }); setErrors(p => ({ ...p, txn_date: undefined })); }}
                          className={errorInputClass(errors.txn_date)} />
                        <FieldError message={errors.txn_date} />
                      </div>
                    </div>
                  </>
                )}
              </div>
              {isEditing && (
                <div className="lg:col-span-3 space-y-4">
                  <ImpactPreview loading={impactStatus === 'loading'} error={impactStatus === 'error'} data={impactData} productName={productName} />
                </div>
              )}
            </div>
          </ModalBody>
          <ModalFooter className={!isEditing ? 'justify-between' : ''}>
            {!isEditing && (
              <div className="text-xs text-slate-500">
                {isProductMode ? (
                  <span>Moves stock from one product to another in the ledger</span>
                ) : selectedCheckedRows.length > 0 ? (
                  <span>
                    <span className="font-semibold text-slate-700">{selectedCheckedRows.length}</span> product{selectedCheckedRows.length === 1 ? '' : 's'} selected across{' '}
                    <span className="font-semibold text-slate-700">{activeSelectedGroupCount}</span> group{activeSelectedGroupCount === 1 ? '' : 's'}
                  </span>
                ) : (
                  <span>0 products selected</span>
                )}
              </div>
            )}
            <div className="flex items-center gap-3">
              <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
              {isEditing ? (
                <Button type="submit" disabled={submitting}>{submitting ? 'Saving...' : 'Update Transfer'}</Button>
              ) : isProductMode ? (
                <Button
                  type="button"
                  onClick={handleProductTransferSave}
                  disabled={submitting}
                >
                  {submitting ? 'Transferring...' : 'Transfer Product Stock'}
                </Button>
              ) : (
                <Button type="button" onClick={handleSaveAll}
                  disabled={submitting || selectedCheckedRows.length === 0}>
                  {submitting ? 'Saving...' : `Save All${selectedCheckedRows.length > 0 ? ` (${selectedCheckedRows.length})` : ''}`}
                </Button>
              )}
            </div>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
};

export default TransferModal;
