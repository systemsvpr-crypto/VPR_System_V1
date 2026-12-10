import { useState, useRef, useMemo } from 'react';
import { Upload, FileSpreadsheet, ArrowLeft, Download, Info, FileText, Trash2, PlusCircle, AlertCircle, Plus } from 'lucide-react';
import * as XLSX from 'xlsx';
import FormatMenu from '@/components/FormatMenu';
import { downloadWorksheet } from '@/lib/spreadsheetIO';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/button';
import { Dropdown } from '@/components/ui/dropdown';
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter } from '@/components/ui/modal';
import { DatePicker } from '@/components/ui/date-picker';
import { bulkAddManualDispatchStock } from '../../../services/stockService';
import { sanitizeQtyInput } from '@/lib/qty';
import { parseFileDate } from '@/lib/parseFileDate';
import ProductModal from '../../Master/components/ProductModal';

const COLUMN_ALIASES = {
  'Date': ['date', 'txn date', 'txndate', 'transaction date', 'entry date', 'dispatch date'],
  'Product Name': ['product name', 'product', 'productname', 'item name', 'item', 'itemname', 'product_name'],
  'Godown Name': ['godown name', 'godown', 'godownname', 'warehouse', 'warehouse name', 'location', 'godown_name', 'store id', 'store'],
  'Quantity': ['quantity', 'qty', 'qnty', 'count', 'amount', 'units'],
};

const normalizeHeader = (header) => {
  if (!header) return '';
  const h = String(header).trim().toLowerCase();
  for (const [standard, aliases] of Object.entries(COLUMN_ALIASES)) {
    if (aliases.includes(h)) return standard;
  }
  return String(header).trim();
};

const normalizeKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const levenshtein = (a, b) => {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[m][n];
};

const similarity = (a, b) => {
  if (!a || !b) return 0;
  if (a.length >= 3 && b.length >= 3 && (a.includes(b) || b.includes(a))) {
    const shorter = Math.min(a.length, b.length);
    const longer = Math.max(a.length, b.length);
    return 0.6 + 0.4 * (shorter / longer);
  }
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
};

const getProductSuggestions = (rawName, allProducts, limit = 3) => {
  const raw = normalizeKey(rawName);
  if (!raw) return [];
  return allProducts
    .map(p => ({ product: p, score: similarity(raw, normalizeKey(p.name)) }))
    .filter(x => x.score >= 0.3)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(x => x.product);
};

const getTodayLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const BulkDispatchModal = ({ isOpen, onClose, user, products = [], godowns = [], productStockMap = {}, onImportProducts, onSuccess }) => {
  const fileInputRef = useRef(null);
  const [step, setStep] = useState('upload');
  const [fileName, setFileName] = useState('');
  const [rawRows, setRawRows] = useState([]);
  const [submitting, setSubmitting] = useState(false);

  const [extraProducts, setExtraProducts] = useState([]);
  const [productQuickAddOpen, setProductQuickAddOpen] = useState(false);
  const [quickAddProductRow, setQuickAddProductRow] = useState(null);

  const allProducts = useMemo(() => {
    const map = new Map();
    [...products, ...extraProducts].forEach(p => map.set(p.product_id, p));
    return Array.from(map.values());
  }, [products, extraProducts]);

  const activeGodowns = useMemo(() => godowns
    .filter(g => g.is_active)
    .sort((a, b) => {
      const typeA = a.godown_type || 'Own';
      const typeB = b.godown_type || 'Own';
      if (typeA === typeB) return a.name.localeCompare(b.name);
      return typeA === 'Own' ? -1 : 1;
    }), [godowns]);

  const productOptions = useMemo(() => {
    return allProducts.map(p => ({ value: p.product_id, label: p.name }));
  }, [allProducts]);

  const godownOptions = useMemo(() => {
    return activeGodowns.map(g => ({ value: g.godown_id, label: g.name }));
  }, [activeGodowns]);

  const productSuggestionsMap = useMemo(() => {
    const map = {};
    rawRows.forEach(row => {
      if (!row.product_id && row.rawProductName && !map[row.rawProductName]) {
        map[row.rawProductName] = getProductSuggestions(row.rawProductName, allProducts, 3);
      }
    });
    return map;
  }, [rawRows, allProducts]);

  const reset = () => {
    setStep('upload');
    setFileName('');
    setRawRows([]);
    setSubmitting(false);
    setExtraProducts([]);
    setQuickAddProductRow(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleClose = () => {
    reset();
    onClose();
  };

  const handleProductQuickAdded = (product, allProducts = [product]) => {
    setExtraProducts(prev => [...prev, ...allProducts]);
    if (quickAddProductRow !== null) {
      setRawRows(prev => prev.map((row, i) => (
        i === quickAddProductRow
          ? { ...row, product_id: product.product_id }
          : row
      )));
    }
    allProducts.forEach(p => onImportProducts?.(p));
    setQuickAddProductRow(null);
  };

  const handleFile = (file) => {
    if (!file) return;
    const ext = file.name.split('.').pop().toLowerCase();
    if (!['xlsx', 'xls', 'csv'].includes(ext)) {
      toast.error('Please upload a valid document (.xlsx, .xls, or .csv).');
      return;
    }

    setFileName(file.name);

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target.result);
        const workbook = XLSX.read(data, { type: 'array' });
        const sheet = workbook.Sheets[workbook.SheetNames[0]];
        const json = XLSX.utils.sheet_to_json(sheet, { defval: '' });

        if (!json || json.length === 0) {
          toast.error('The uploaded document is empty.');
          return;
        }

        const headers = Object.keys(json[0]);
        const normalizedMap = {};
        for (const h of headers) {
          normalizedMap[h] = normalizeHeader(h);
        }

        const productKey = Object.keys(normalizedMap).find(k => normalizedMap[k] === 'Product Name');
        const qtyKey = Object.keys(normalizedMap).find(k => normalizedMap[k] === 'Quantity');
        const godownKey = Object.keys(normalizedMap).find(k => normalizedMap[k] === 'Godown Name');
        const dateKey = Object.keys(normalizedMap).find(k => normalizedMap[k] === 'Date');

        if (!productKey || !qtyKey || !godownKey) {
          toast.error(`Missing required columns ("Product Name", "Godown Name", "Quantity"). Found: ${headers.join(', ')}`);
          return;
        }

        const defaultDate = getTodayLocal();
        const parsedRows = json.map((row, idx) => {
          const rawProd = String(row[productKey] || '').trim();
          const rawGodown = String(row[godownKey] || '').trim();
          const rawQty = Number(row[qtyKey]) || 0;
          const rawDate = dateKey ? String(row[dateKey] || '').trim() : '';

          const parsedDate = parseFileDate(rawDate) || defaultDate;
          const matchedProd = products.find(p => normalizeKey(p.name) === normalizeKey(rawProd));
          const matchedGodown = activeGodowns.find(g => normalizeKey(g.name) === normalizeKey(rawGodown));

          return {
            id: idx,
            txn_date: parsedDate,
            rawGodownName: rawGodown,
            godown_id: matchedGodown ? matchedGodown.godown_id : '',
            rawProductName: rawProd,
            product_id: matchedProd ? matchedProd.product_id : '',
            qty: rawQty > 0 ? String(rawQty) : '',
          };
        }).filter(r => r.rawProductName || r.product_id);

        if (parsedRows.length === 0) {
          toast.error('No valid data rows found in the uploaded document.');
          return;
        }

        setRawRows(parsedRows);
        setStep('preview');
      } catch (err) {
        toast.error('Failed to parse document: ' + err.message);
      }
    };
    reader.readAsArrayBuffer(file);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    handleFile(file);
  };

  const handleDragOver = (e) => {
    e.preventDefault();
  };

  const handleUpdateRow = (index, field, value) => {
    const updated = [...rawRows];
    updated[index] = { ...updated[index], [field]: value };
    setRawRows(updated);
  };

  const handleRemoveRow = (index) => {
    const updated = rawRows.filter((_, i) => i !== index);
    setRawRows(updated);
  };

  // Lets the user add a product that was never in the uploaded file at all —
  // a blank row dropped in at the end of the same table, filled in (and, via
  // "+ Add New Product", created) exactly like any parsed row.
  const handleAddRow = () => {
    setRawRows(prev => [...prev, {
      id: prev.length,
      txn_date: getTodayLocal(),
      rawGodownName: '',
      godown_id: '',
      rawProductName: '',
      product_id: '',
      qty: '',
    }]);
  };

  const handleConfirmImport = async () => {
    const invalidCount = rawRows.filter(r => !r.product_id || !r.godown_id || !Number(r.qty)).length;
    if (invalidCount > 0) {
      toast.error(`Please select a valid product, godown, and quantity for all rows (${invalidCount} incomplete).`);
      return;
    }

    setSubmitting(true);
    try {
      const payload = rawRows.map(r => ({
        product_id: r.product_id,
        godown_id: r.godown_id,
        qty: Number(r.qty),
        txn_date: r.txn_date,
        created_by: user?.user_id
      }));

      await bulkAddManualDispatchStock(payload);
      toast.success(`Successfully dispatched ${rawRows.length} entries`);
      
      if (onSuccess) onSuccess();
      handleClose();
    } catch (err) {
      toast.error('Failed to bulk dispatch stock: ' + err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleDownloadTemplate = (fileFormat = 'xlsx') => {
    const sampleGodown = activeGodowns[0]?.name || 'Main Godown';
    const sampleProduct = products[0]?.name || 'Sample Product';
    
    const ws = XLSX.utils.json_to_sheet([
      {
        'Date': getTodayLocal(),
        'Godown Name': sampleGodown,
        'Product Name': sampleProduct,
        'Quantity': 50,
      },
      {
        'Date': getTodayLocal(),
        'Godown Name': activeGodowns[1]?.name || sampleGodown,
        'Product Name': products[1]?.name || sampleProduct,
        'Quantity': 100,
      }
    ]);
    downloadWorksheet(ws, 'Bulk_Dispatch_Out_Template.xlsx', fileFormat, 'Dispatch_Out_Template');
  };

  const getRowSufficiencyStatus = (row, index) => {
    if (!row.product_id || !row.godown_id || !Number(row.qty)) return { ok: true };
    const stockEntries = productStockMap[row.product_id];
    const available = stockEntries?.find(s => s.godownId === row.godown_id)?.qty || 0;
    
    const previousRequested = rawRows
      .slice(0, index)
      .filter(r => r.product_id === row.product_id && r.godown_id === row.godown_id)
      .reduce((sum, r) => sum + Number(r.qty || 0), 0);
      
    const totalRequested = previousRequested + Number(row.qty);
    const product = allProducts.find(p => p.product_id === row.product_id);
    
    if (totalRequested > available && !product?.allow_negative_stock) {
      return {
        ok: false,
        msg: `Need ${totalRequested} total (Available: ${available})`
      };
    }
    return { ok: true };
  };

  const validRowsCount = useMemo(() => {
    return rawRows.filter(r => r.product_id && r.godown_id && Number(r.qty) > 0).length;
  }, [rawRows]);

  return (
    <>
    <Modal open={isOpen} onOpenChange={(open) => { if (!open) handleClose(); }}>
      <ModalContent className="max-w-5xl">
        <ModalHeader>
          <div className="flex items-center gap-3">
            <div className="bg-rose-50 p-2 rounded-lg">
              <FileSpreadsheet size={20} className="text-rose-600" />
            </div>
            <div>
              <h2 className="text-xl font-bold text-slate-800">Bulk Dispatch Out</h2>
              <p className="text-xs text-slate-500">Import multiple dispatch entries from an Excel or CSV file.</p>
            </div>
          </div>
        </ModalHeader>

        {step === 'upload' && (
          <>
            <ModalBody className="space-y-4">
              <div className="bg-slate-50 border border-slate-200/80 rounded-xl p-3.5 shadow-sm">
                <div className="flex items-center gap-2">
                  <div className="p-1.5 rounded-lg bg-rose-50 text-rose-600">
                    <FileText size={16} />
                  </div>
                  <span className="font-semibold text-slate-800 text-sm flex items-center gap-1.5">
                    <Info size={15} className="text-rose-500" /> Required Columns
                  </span>
                </div>
                <div className="mt-2 text-xs text-slate-600 space-y-1 pl-8">
                  <p>• <strong>Product Name:</strong> Matches your existing products or allows adding new ones.</p>
                  <p>• <strong>Godown Name:</strong> Matches your existing godowns/stores.</p>
                  <p>• <strong>Quantity:</strong> Valid positive number. (Must have sufficient stock!)</p>
                  <p>• <strong>Date:</strong> Optional (defaults to today).</p>
                </div>
              </div>

              <div
                onDrop={handleDrop}
                onDragOver={handleDragOver}
                onClick={() => fileInputRef.current?.click()}
                className="border-2 border-dashed border-slate-300 rounded-xl p-8 text-center cursor-pointer hover:border-rose-500 hover:bg-rose-50 transition-all group"
              >
                <div className="w-12 h-12 rounded-2xl bg-slate-100 group-hover:bg-white flex items-center justify-center mx-auto mb-3 border border-slate-200 shadow-sm transition-all">
                  <Upload size={24} className="text-slate-500 group-hover:text-rose-500 transition-colors" />
                </div>
                <p className="text-sm font-semibold text-slate-700 mb-1">Click to upload document or drag and drop</p>
                <p className="text-xs text-slate-400">Excel spreadsheets (.xlsx, .xls) or CSV files</p>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  onChange={(e) => handleFile(e.target.files[0])}
                  className="hidden"
                />
              </div>

              <div className="flex items-center justify-between bg-slate-50 p-3 rounded-lg border border-slate-200 text-xs">
                <span className="text-slate-600 font-medium">Need a sample document format?</span>
                <FormatMenu onSelect={handleDownloadTemplate}>
                <button
                  type="button"
                  className="text-rose-600 hover:underline flex items-center gap-1.5 font-semibold transition-colors"
                >
                  <Download size={14} /> Download Sample Template
                </button>
                </FormatMenu>
              </div>
            </ModalBody>
            <ModalFooter>
              <Button type="button" variant="outline" onClick={handleClose}>Cancel</Button>
            </ModalFooter>
          </>
        )}

        {step === 'preview' && (
          <>
            <ModalBody className="space-y-4 max-h-[70vh] overflow-y-auto">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-slate-50 p-3 rounded-lg border border-slate-200">
                <div>
                  <p className="text-sm text-slate-700">
                    Document: <span className="font-semibold text-slate-800">{fileName}</span>
                  </p>
                  <p className="text-xs text-slate-500">
                    Detected <span className="font-semibold text-slate-800">{rawRows.length} item(s)</span> ({validRowsCount} fully matched)
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setStep('upload')}
                    className="text-xs text-slate-600 hover:text-rose-600 flex items-center gap-1 font-medium"
                  >
                    <ArrowLeft size={12} /> Change Document
                  </button>
                </div>
              </div>

              <div className="border border-slate-200 rounded-lg overflow-hidden bg-white">
                <div className="overflow-x-auto"><table className="w-full text-xs text-left">
                  <thead className="bg-slate-100 border-b border-slate-200 font-semibold text-slate-700">
                    <tr>
                      <th className="px-3 py-1.5 whitespace-nowrap">#</th>
                      <th className="px-3 py-1.5 w-[120px]">Date</th>
                      <th className="px-3 py-1.5 w-4/12">Product <span className="text-red-500">*</span></th>
                      <th className="px-3 py-1.5 w-3/12">Godown <span className="text-red-500">*</span></th>
                      <th className="px-3 py-1.5 min-w-[72px] text-right">Qty <span className="text-red-500">*</span></th>
                      <th className="px-2 py-1.5 text-center min-w-[40px]"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {rawRows.map((row, i) => {
                      const isMatched = row.product_id && row.godown_id && row.qty;
                      const status = getRowSufficiencyStatus(row, i);
                      
                      let rowClass = isMatched ? 'hover:bg-slate-50' : 'bg-amber-50/40 hover:bg-amber-50/70';
                      if (isMatched && !status.ok) {
                        rowClass = 'bg-rose-50/70 hover:bg-rose-100/70';
                      }
                      
                      return (
                        <tr key={i} className={rowClass}>
                          <td className="px-3 py-1.5 text-slate-400 font-mono">{i + 1}</td>
                          <td className="px-3 py-1.5">
                            <DatePicker
                              value={row.txn_date}
                              onChange={(e) => handleUpdateRow(i, 'txn_date', e.target.value)}
                            />
                          </td>
                          <td className="px-3 py-1.5">
                            <Dropdown
                              value={row.product_id}
                              onValueChange={(val) => handleUpdateRow(i, 'product_id', val)}
                              options={productOptions}
                              placeholder={row.rawProductName ? `Match "${row.rawProductName}"...` : "Select product..."}
                              searchPlaceholder="Search products..."
                              align="start"
                              onAddNew={() => { setQuickAddProductRow(i); setProductQuickAddOpen(true); }}
                              addNewLabel="+ Add New Product"
                            />
                            {!row.product_id && row.rawProductName && (
                              <div className="mt-0.5">
                                <span className="text-[10px] text-amber-600 font-medium block">
                                  File value: "{row.rawProductName}" (Not matched)
                                </span>
                                {productSuggestionsMap[row.rawProductName]?.length > 0 && (
                                  <div className="flex flex-wrap items-center gap-1 mt-1">
                                    <span className="text-[10px] text-slate-400">Did you mean:</span>
                                    {productSuggestionsMap[row.rawProductName].map(p => (
                                      <button
                                        key={p.product_id}
                                        type="button"
                                        onClick={() => handleUpdateRow(i, 'product_id', p.product_id)}
                                        className="text-[10px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100 font-medium transition-colors"
                                      >
                                        {p.name}
                                      </button>
                                    ))}
                                  </div>
                                )}
                                <button
                                  type="button"
                                  onClick={() => { setQuickAddProductRow(i); setProductQuickAddOpen(true); }}
                                  className="mt-1 inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200 hover:bg-slate-200 font-semibold transition-colors"
                                >
                                  <PlusCircle size={11} /> Add New Product
                                </button>
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-1.5">
                            <Dropdown
                              value={row.godown_id}
                              onValueChange={(val) => handleUpdateRow(i, 'godown_id', val)}
                              options={godownOptions}
                              placeholder={row.rawGodownName ? `Match "${row.rawGodownName}"...` : "Select godown..."}
                              searchPlaceholder="Search godowns..."
                              align="start"
                            />
                          </td>
                          <td className="px-3 py-1.5 text-right">
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              value={row.qty}
                              onChange={(e) => handleUpdateRow(i, 'qty', sanitizeQtyInput(e.target.value))}
                              placeholder="0"
                              className={`w-full h-7 px-2 rounded-md border text-xs text-right outline-none focus:border-rose-500 bg-white ${
                                !status.ok ? 'border-rose-300 text-rose-700 placeholder-rose-300' : 'border-slate-200'
                              }`}
                            />
                            {!status.ok && (
                              <div className="text-[10px] text-rose-600 font-semibold mt-0.5 leading-tight flex items-center justify-end gap-1">
                                <AlertCircle size={10} />
                                {status.msg}
                              </div>
                            )}
                          </td>
                          <td className="px-2 py-1.5 text-center">
                            <button
                              type="button"
                              onClick={() => handleRemoveRow(i)}
                              className="p-1 text-slate-400 hover:text-rose-600 transition-colors"
                              title="Remove row"
                            >
                              <Trash2 size={14} />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table></div>
              </div>

              <Button type="button" variant="outline" size="sm" onClick={handleAddRow} className="gap-1.5 text-xs font-medium">
                <Plus size={14} /> Add Product
              </Button>
            </ModalBody>
            <ModalFooter>
              <Button type="button" variant="outline" onClick={handleClose}>Cancel</Button>
              <Button
                type="button" 
                className="bg-rose-600 hover:bg-rose-700" 
                onClick={handleConfirmImport} 
                disabled={validRowsCount === 0 || submitting || rawRows.some((r, i) => !getRowSufficiencyStatus(r, i).ok)}
              >
                {submitting ? 'Dispatching...' : `Import & Dispatch ${rawRows.length} Entry(s)`}
              </Button>
            </ModalFooter>
          </>
        )}
      </ModalContent>
    </Modal>

    <ProductModal
      isOpen={productQuickAddOpen}
      onClose={() => setProductQuickAddOpen(false)}
      onSuccess={handleProductQuickAdded}
      user={user}
      quickAdd
    />
    </>
  );
};

export default BulkDispatchModal;
