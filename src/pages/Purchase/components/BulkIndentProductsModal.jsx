import { useState, useRef, useMemo } from 'react';
import { Upload, FileSpreadsheet, ArrowLeft, Download, Info, FileText, Layers, Trash2, PlusCircle } from 'lucide-react';
import * as XLSX from 'xlsx';
import FormatMenu from '@/components/FormatMenu';
import { downloadWorksheet } from '@/lib/spreadsheetIO';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { Dropdown } from '@/components/ui/dropdown';
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter } from '@/components/ui/modal';
import { createIndent, generateNextIndentNumber, getPackagingSize } from '../../../services/purchaseService';
import { sanitizeQtyInput, roundQty, normalizeBulkUnit } from '@/lib/qty';
import { parseFileDate } from '@/lib/parseFileDate';
import ProductModal from '../../Master/components/ProductModal';
import VendorModal from '../../Master/components/VendorModal';

const COLUMN_ALIASES = {
  'Indent Date': ['indent date', 'indentdate', 'date', 'indent_date', 'order date', 'orderdate', 'order_date'],
  'Godown Name': ['godown name', 'godown', 'godownname', 'warehouse', 'warehouse name', 'location', 'godown_name'],
  'Vendor Name': ['vendor name', 'vendorname', 'vendor', 'supplier', 'supplier name', 'party name', 'party', 'vendor_name'],
  'Remarks': ['remarks', 'remark', 'notes', 'note', 'description'],
  'Product Name': ['product name', 'product', 'productname', 'item name', 'item', 'itemname', 'product_name'],
  'Quantity': ['quantity', 'qty', 'qnty', 'count', 'amount', 'units'],
  'Unit': ['unit', 'uom', 'unit of measure', 'unit_of_measure', 'measure'],
  'Rate': ['rate', 'unit rate', 'unit price', 'unitprice', 'price', 'cost', 'unit cost', 'amount/unit'],
};

// Bag <-> Kg conversion. Qty is entered in whichever unit the row's Unit is
// set to (`fromUnit`, defaulting to the product's master unit) — whichever
// of Bag/Kg matches that entry unit just mirrors Qty as-is, the other
// (Indent Qty) is derived via this row's own Pkg/Bag (Mux) figure.
const convertQty = (qty, fromUnit, targetUnit, pkgSize) => {
  const amount = Number(qty) || 0;
  const mux = Number(pkgSize) || 0;
  const from = (fromUnit || '').toLowerCase();
  const target = (targetUnit || from).toLowerCase();
  if (!from || target === from) return amount;
  if (from === 'bag' && target === 'kg') return mux > 0 ? amount * mux : amount;
  if (from === 'kg' && target === 'bag') return mux > 0 ? amount / mux : amount;
  return amount;
};

const normalizeHeader = (header) => {
  if (!header) return '';
  const h = String(header).trim().toLowerCase();
  for (const [standard, aliases] of Object.entries(COLUMN_ALIASES)) {
    if (aliases.includes(h)) return standard;
  }
  return String(header).trim();
};

// Case doesn't matter and neither does spacing/punctuation — only the actual
// letters and numbers need to line up (so "Yatra Milky 13*16 (30 Kg)" matches
// "yatra milky 13-16 30kg" etc.) for both exact matching and similarity scoring.
const normalizeKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Edit distance between two strings, used to score how close an unmatched
// file value is to an existing product name.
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
  // A short/partial value that's fully contained in the full name (or vice
  // versa) is a strong signal even when the raw length difference would tank
  // a plain edit-distance score — e.g. a bulk file listing just "10*15"
  // against the full product name "51 Mic Ld 10*15 (30 Kg)". Plain
  // Levenshtein penalizes that gap so heavily (edit distance grows with the
  // number of inserted characters) that a real, obvious partial match can
  // score below any reasonable cutoff — so containment gets scored on its
  // own, more forgiving scale instead.
  if (a.length >= 3 && b.length >= 3 && (a.includes(b) || b.includes(a))) {
    const shorter = Math.min(a.length, b.length);
    const longer = Math.max(a.length, b.length);
    return 0.6 + 0.4 * (shorter / longer); // always >= 0.6
  }
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
};

// Finds the closest-named existing products for a file value that didn't
// match exactly, so the user can pick the intended one with one click
// instead of searching the whole product list.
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

const BulkIndentProductsModal = ({ isOpen, onClose, user, products = [], godowns = [], vendors = [], onImportProducts, onImportVendors, onSuccess }) => {
  const fileInputRef = useRef(null);
  const [step, setStep] = useState('upload');
  const [fileName, setFileName] = useState('');
  const [rawRows, setRawRows] = useState([]);
  const [submitting, setSubmitting] = useState(false);

  // Products/vendors created on the fly (via the "+ Add New Product/Vendor"
  // row pinned inside their dropdowns) — kept alongside the lists loaded
  // from the parent so a just-created record is immediately selectable/
  // matchable without waiting for a full page reload.
  const [extraProducts, setExtraProducts] = useState([]);
  const [extraVendors, setExtraVendors] = useState([]);
  const [productQuickAddOpen, setProductQuickAddOpen] = useState(false);
  const [vendorQuickAddOpen, setVendorQuickAddOpen] = useState(false);
  const [quickAddProductRow, setQuickAddProductRow] = useState(null); // row id that asked for a new product
  const [quickAddVendorGroup, setQuickAddVendorGroup] = useState(null); // group key that asked for a new vendor

  // De-duplicated by id: a quick-added record lives in extraProducts/extraVendors
  // immediately, and — once the parent syncs its own list back down as an updated
  // prop — the very same record also arrives via products/vendors. Merging by id
  // (last one wins) keeps it appearing exactly once in the dropdown either way.
  const allProducts = useMemo(() => {
    const map = new Map();
    [...products, ...extraProducts].forEach(p => map.set(p.product_id, p));
    return Array.from(map.values());
  }, [products, extraProducts]);

  const allVendors = useMemo(() => {
    const map = new Map();
    [...vendors, ...extraVendors].forEach(v => map.set(v.vendor_id, v));
    return Array.from(map.values());
  }, [vendors, extraVendors]);

  // Only real (Own) godowns are valid delivery destinations for an indent —
  // Transporter-type godowns are just stock-tracking placeholders.
  const activeGodowns = useMemo(() => godowns.filter(g => g.is_active && (g.godown_type || 'Own') === 'Own'), [godowns]);

  const productOptions = useMemo(() => {
    return allProducts.map(p => ({ value: p.product_id, label: p.name }));
  }, [allProducts]);

  const godownOptions = useMemo(() => {
    return activeGodowns.map(g => ({ value: g.godown_id, label: g.name }));
  }, [activeGodowns]);

  const vendorOptions = useMemo(() => {
    return allVendors.map(v => ({ value: v.vendor_id, label: v.name }));
  }, [allVendors]);

  // For every unmatched product name in the file, precompute the closest
  // existing products so we can offer one-click "Did you mean...?" picks.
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
    setExtraVendors([]);
    setQuickAddProductRow(null);
    setQuickAddVendorGroup(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleClose = () => {
    reset();
    onClose();
  };

  // New product saved from the "+ Add New Product" row inside that item's
  // dropdown — make it usable everywhere in this preview (dropdown,
  // suggestions) and drop it straight into the row that asked for it, same
  // as picking it manually.
  const handleProductQuickAdded = (product, allProducts = [product]) => {
    setExtraProducts(prev => [...prev, ...allProducts]);
    if (quickAddProductRow !== null) {
      handleUpdateRow(quickAddProductRow, 'product_id', product.product_id);
    }
    allProducts.forEach(p => onImportProducts?.(p));
    setQuickAddProductRow(null);
  };

  // Same idea for a new vendor — applies to every row in the group that asked for it.
  const handleVendorQuickAdded = (vendor) => {
    setExtraVendors(prev => [...prev, vendor]);
    if (quickAddVendorGroup !== null) {
      handleGroupHeaderChange(quickAddVendorGroup, 'vendor_id', vendor.vendor_id);
    }
    onImportVendors?.(vendor);
    setQuickAddVendorGroup(null);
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
        const rateKey = Object.keys(normalizedMap).find(k => normalizedMap[k] === 'Rate');

        if (!productKey || !qtyKey) {
          toast.error(`Missing required item columns ("Product Name" and "Quantity"). Found: ${headers.join(', ')}`);
          return;
        }

        const indentDateKey = Object.keys(normalizedMap).find(k => normalizedMap[k] === 'Indent Date');
        const godownKey = Object.keys(normalizedMap).find(k => normalizedMap[k] === 'Godown Name');
        const vendorKey = Object.keys(normalizedMap).find(k => normalizedMap[k] === 'Vendor Name');
        const remarksKey = Object.keys(normalizedMap).find(k => normalizedMap[k] === 'Remarks');
        const unitKey = Object.keys(normalizedMap).find(k => normalizedMap[k] === 'Unit');

        const defaultDate = getTodayLocal();
        const parsedRows = json.map((row, idx) => {
          const rawProd = String(row[productKey] || '').trim();
          const rawQty = Number(row[qtyKey]) || 0;
          const rawRate = rateKey && row[rateKey] !== '' ? String(row[rateKey]) : '';
          const rawVendor = vendorKey ? String(row[vendorKey] || '').trim() : '';
          const rawGodown = godownKey ? String(row[godownKey] || '').trim() : '';
          const rawDate = indentDateKey ? String(row[indentDateKey] || '').trim() : '';
          const rawRemarks = remarksKey ? String(row[remarksKey] || '').trim() : '';
          // Unit is optional — if the file gives a valid Bag/Kg value, Qty
          // above is treated as entered in that unit; otherwise it falls
          // back to the matched product's own master unit (Qty read as-is,
          // same behavior as before this column existed).
          const fileUnit = unitKey ? normalizeBulkUnit(row[unitKey]) : '';

          const parsedDate = parseFileDate(rawDate) || defaultDate;
          const matchedProd = products.find(p => normalizeKey(p.name) === normalizeKey(rawProd));
          const matchedVendor = vendors.find(v => normalizeKey(v.name) === normalizeKey(rawVendor));
          const matchedGodown = activeGodowns.find(g => normalizeKey(g.name) === normalizeKey(rawGodown));

          return {
            id: idx,
            indent_date: parsedDate,
            rawVendorName: rawVendor,
            // Only pre-fill Vendor/Godown when the file's value actually
            // matched one — never silently pick the first one. Vendor is
            // required before import (see handleConfirmImport); Godown stays
            // optional and can be decided on Vendor Approval.
            vendor_id: matchedVendor ? matchedVendor.vendor_id : '',
            rawGodownName: rawGodown,
            godown_id: matchedGodown ? matchedGodown.godown_id : '',
            rawProductName: rawProd,
            product_id: matchedProd ? matchedProd.product_id : '',
            rate: rawRate,
            quantity: rawQty > 0 ? String(rawQty) : '1',
            direct_indent_unit: fileUnit || normalizeBulkUnit(matchedProd?.unit) || (matchedProd?.unit || '').toLowerCase(),
            process_type: 'direct',
            remarks: rawRemarks,
          };
        }).filter(r => r.rawProductName || r.product_id);

        if (parsedRows.length === 0) {
          toast.error('No valid product rows found in the uploaded document.');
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

  // Rows are identified by their stable `id` (assigned once when the file was
  // parsed) rather than array position — array position shifts every time a
  // row is removed, which was causing the wrong row to be targeted.
  const handleUpdateRow = (id, field, value) => {
    setRawRows(prev => prev.map(row => {
      if (row.id !== id) return row;
      // Picking/changing the product (manually, or via a "Did you mean"
      // suggestion) defaults Unit to that product's own master unit — but
      // only when the row doesn't already have one (e.g. from the file's
      // own Unit column), so that pick isn't silently overwritten.
      if (field === 'product_id') {
        const product = allProducts.find(p => p.product_id === value);
        return { ...row, product_id: value, direct_indent_unit: row.direct_indent_unit || normalizeBulkUnit(product?.unit) || (product?.unit || '').toLowerCase() };
      }
      return { ...row, [field]: value };
    }));
  };

  const handleRemoveRow = (id) => {
    setRawRows(prev => prev.filter(row => row.id !== id));
  };

  // Unit defaults to the product's master unit; Qty (raw, as typed in that
  // unit) is the row's own `quantity` field.
  const getRowUnit = (row, product) => row.direct_indent_unit || normalizeBulkUnit(product?.unit) || (product?.unit || '').toLowerCase();
  const getRowRawQty = (row) => row.quantity ?? '';

  // Indent Qty is auto-calculated from the Unit + Qty inputs, converted into
  // the product's master unit via that product's Pkg/Bag (Mux) figure —
  // this is what actually gets saved as quantity (the value that drives the
  // rest of the purchase pipeline).
  const getRowComputedQty = (row, product) => {
    const raw = getRowRawQty(row);
    if (raw === '' || !Number(raw)) return 0;
    const masterUnit = (product?.unit || '').toLowerCase();
    const unit = getRowUnit(row, product);
    return roundQty(convertQty(raw, unit, masterUnit, getPackagingSize(product)));
  };

  // Switching Unit re-bases whatever Qty is currently showing into the
  // newly picked unit (e.g. 20 bags becomes 640 when switching to Kg) so a
  // stale number typed in the old unit doesn't linger under a new one.
  const handleUnitChange = (id, newUnit) => {
    setRawRows(prev => prev.map(row => {
      if (row.id !== id) return row;
      const product = allProducts.find(p => p.product_id === row.product_id);
      const currentUnit = getRowUnit(row, product);
      const currentQty = getRowRawQty(row);
      const requantified = convertQty(currentQty, currentUnit, newUnit, getPackagingSize(product));
      return { ...row, direct_indent_unit: newUnit, quantity: requantified ? String(roundQty(requantified)) : '' };
    }));
  };

  // Group rows by unique (Date, Vendor) combination — same rule as Sales
  // bulk import, so multiple products for the same date+vendor share one
  // auto-generated order number instead of getting one each.
  const groupedOrders = useMemo(() => {
    const groups = {};
    rawRows.forEach(row => {
      const vendorKey = row.vendor_id || row.rawVendorName || 'unassigned';
      const key = `${row.indent_date}_${vendorKey}`;
      if (!groups[key]) {
        const vendorObj = allVendors.find(v => v.vendor_id === row.vendor_id);
        groups[key] = {
          key,
          indent_date: row.indent_date,
          vendor_id: row.vendor_id,
          vendor_name: vendorObj ? vendorObj.name : (row.rawVendorName || 'Unknown Vendor'),
          godown_id: row.godown_id,
          process_type: 'direct',
          remarks: row.remarks || '',
          items: [],
        };
      }
      groups[key].items.push(row);
    });
    return Object.values(groups);
  }, [rawRows, allVendors]);

  const handleGroupHeaderChange = (groupKey, field, value) => {
    const updated = rawRows.map(row => {
      const vKey = row.vendor_id || row.rawVendorName || 'unassigned';
      const k = `${row.indent_date}_${vKey}`;
      if (k === groupKey) {
        return { ...row, [field]: value };
      }
      return row;
    });
    setRawRows(updated);
  };

  const handleConfirmImport = async () => {
    // Product, Quantity, Vendor and Rate are required (same as Create
    // Indent); Godown is optional and can be decided on Vendor Approval.
    const invalidCount = rawRows.filter(r => !r.product_id || !Number(r.quantity)).length;
    if (invalidCount > 0) {
      toast.error(`Please select a valid product and quantity for all rows (${invalidCount} incomplete).`);
      return;
    }
    const noVendorCount = rawRows.filter(r => !r.vendor_id).length;
    if (noVendorCount > 0) {
      toast.error(`Select a vendor for every order group (${noVendorCount} row${noVendorCount !== 1 ? 's' : ''} without a vendor).`);
      return;
    }
    const noRateCount = rawRows.filter(r => !(Number(r.rate) > 0)).length;
    if (noRateCount > 0) {
      toast.error(`Enter a rate for every row (${noRateCount} row${noRateCount !== 1 ? 's' : ''} without a rate).`);
      return;
    }

    setSubmitting(true);
    try {

      // Automatically create indents for each (Date, Vendor) group
      // with system-generated order numbers. Fetched fresh right before each
      // create (rather than as one pre-computed batch) so a slow-running
      // import doesn't hand out numbers another indent (this batch or a
      // concurrent one) may have already claimed by the time it's used —
      // createIndent itself also retries on that exact conflict as a
      // second line of defense.
      for (let i = 0; i < groupedOrders.length; i++) {
        const grp = groupedOrders[i];
        const autoIndentNumber = await generateNextIndentNumber();

        await createIndent({
          indent_date: grp.indent_date,
          indent_number: autoIndentNumber,
          godown_id: grp.godown_id,
          vendor_id: grp.vendor_id,
          remarks: grp.remarks,
          // quantity sent here is always the product's real master-unit
          // figure (see getRowComputedQty) — direct_indent_unit/_qty are
          // kept alongside purely as a record of the raw Unit + Qty entry.
          items: grp.items.map(item => {
            const product = allProducts.find(p => p.product_id === item.product_id);
            const rawQty = getRowRawQty(item);
            return {
              product_id: item.product_id,
              group_id: product?.group_id || null,
              quantity: getRowComputedQty(item, product),
              rate: item.rate,
              direct_indent_unit: getRowUnit(item, product),
              direct_indent_qty: rawQty === '' ? null : Number(rawQty),
            };
          }),
          created_by: user?.user_id,
          process_type: 'direct',
        });
      }

      toast.success(`Successfully generated and created ${groupedOrders.length} order(s) with ${rawRows.length} item(s)!`);
      if (onSuccess) onSuccess();
      handleClose();
    } catch (err) {
      toast.error('Failed to create orders: ' + err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleExportHeaderOnly = () => {
    const ws = XLSX.utils.aoa_to_sheet([['Indent Date', 'Vendor Name', 'Godown Name', 'Remarks', 'Product Name', 'Quantity', 'Unit', 'Rate']]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Format_Headers');
    XLSX.writeFile(wb, 'Indent_Bulk_Import_Headers_Only.csv');
  };

  const handleDownloadTemplate = (fileFormat = 'xlsx') => {
    const sampleVendor1 = vendors[0]?.name || 'Reliable Traders';
    const sampleVendor2 = vendors[1]?.name || vendors[0]?.name || 'Apex Distributors';
    const sampleGodown = activeGodowns[0]?.name || 'Main Godown';
    const sampleProduct1 = products[0]?.name || 'Cement Grade A';
    const sampleProduct2 = products[1]?.name || 'Steel Rods 10mm';
    const sampleUnit1 = (products[0]?.unit || 'bag').toUpperCase();
    const sampleUnit2 = (products[1]?.unit || 'bag').toUpperCase();

    const ws = XLSX.utils.json_to_sheet([
      {
        'Indent Date': getTodayLocal(),
        'Vendor Name': sampleVendor1,
        'Godown Name': sampleGodown,
        'Remarks': 'Urgent purchase',
        'Product Name': sampleProduct1,
        'Quantity': 100,
        'Unit': sampleUnit1,
        'Rate': 320
      },
      {
        'Indent Date': getTodayLocal(),
        'Vendor Name': sampleVendor1,
        'Godown Name': sampleGodown,
        'Remarks': 'Urgent purchase',
        'Product Name': sampleProduct2,
        'Quantity': 250,
        'Unit': sampleUnit2,
        'Rate': 600
      },
      {
        'Indent Date': getTodayLocal(),
        'Vendor Name': sampleVendor2,
        'Godown Name': sampleGodown,
        'Remarks': 'Regular supply',
        'Product Name': sampleProduct1,
        'Quantity': 50,
        'Unit': sampleUnit1,
        'Rate': 315
      }
    ]);
    downloadWorksheet(ws, 'Indent_Bulk_Upload_Template.xlsx', fileFormat, 'Indent_Import_Template');
  };

  const validRowsCount = useMemo(() => {
    return rawRows.filter(r => r.product_id && Number(r.quantity) > 0 && r.vendor_id && Number(r.rate) > 0).length;
  }, [rawRows]);

  return (
    <>
      <Modal open={isOpen} onOpenChange={(open) => { if (!open) handleClose(); }}>
        <ModalContent className="max-w-4xl">
          <ModalHeader>
            <div className="flex items-center gap-3">
              <div className="bg-primary/10 p-2 rounded-lg">
                <FileSpreadsheet size={20} className="text-primary" />
              </div>
              <div>
                <h2 className="text-xl font-bold text-slate-800">Bulk Upload Indent / Orders</h2>
                <p className="text-xs text-slate-500">Import orders via Excel or CSV. Order numbers will be auto-generated for each unique date & vendor.</p>
              </div>
            </div>
          </ModalHeader>

          {step === 'upload' && (
            <>
              <ModalBody className="space-y-4">
                <div className="bg-slate-50 border border-slate-200/80 rounded-xl p-3.5 shadow-2xs">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <div className="p-1.5 rounded-lg bg-primary/10 text-primary">
                        <FileText size={16} />
                      </div>
                      <span className="font-semibold text-slate-800 text-sm flex items-center gap-1.5">
                        <Info size={15} className="text-primary" /> Document Format & Auto Order-Number Guidelines
                      </span>
                    </div>

                  </div>
                  <div className="mt-2 text-xs text-slate-600 space-y-1 pl-8">
                    <p>• <strong>Order Numbers are auto-generated:</strong> Do not include Order/Indent Number in your file.</p>
                    <p>• <strong>Process Type is auto-set to Direct:</strong> Do not include Process Type in your file.</p>
                    <p>• <strong>Unit is optional (Bag/Kg):</strong> when given, Quantity is read in that unit and converted to Indent Qty in the product's own master unit; otherwise Quantity is read as already being in the product's master unit.</p>
                    <p>• <strong>Grouping Logic:</strong> Rows with the <em>same Indent Date and Vendor Name</em> will be assigned the <strong>same auto-generated order number</strong>.</p>
                  </div>
                </div>

                <div
                  onDrop={handleDrop}
                  onDragOver={handleDragOver}
                  onClick={() => fileInputRef.current?.click()}
                  className="border-2 border-dashed border-slate-300 rounded-xl p-8 text-center cursor-pointer hover:border-primary hover:bg-primary/5 transition-all group"
                >
                  <div className="w-12 h-12 rounded-2xl bg-slate-100 group-hover:bg-white flex items-center justify-center mx-auto mb-3 border border-slate-200 shadow-2xs transition-all">
                    <Upload size={24} className="text-slate-500 group-hover:text-primary transition-colors" />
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
                    className="text-primary hover:underline flex items-center gap-1.5 font-semibold transition-colors"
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
                      Detected <span className="font-semibold text-slate-800">{groupedOrders.length} Order Group(s)</span> across <span className="font-semibold text-slate-800">{rawRows.length} item(s)</span> ({validRowsCount} fully matched)
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => setStep('upload')}
                      className="text-xs text-slate-600 hover:text-primary flex items-center gap-1 font-medium"
                    >
                      <ArrowLeft size={12} /> Change Document
                    </button>
                  </div>
                </div>

                {/* Grouped Orders Preview */}
                <div className="space-y-4">
                  {groupedOrders.map((group, gIdx) => (
                    <div key={group.key} className="bg-slate-50 p-3.5 rounded-xl border border-slate-200 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/80 pb-2">
                        <div className="flex items-center gap-2">
                          <span className="bg-primary/10 text-primary font-bold text-xs px-2.5 py-1 rounded-md flex items-center gap-1">
                            <Layers size={13} /> Order Group #{gIdx + 1}
                          </span>
                          <span className="text-xs font-semibold text-slate-600">
                            System Order No: <span className="text-primary font-mono italic">VPR/IN-AUTO-{String(gIdx + 1).padStart(2, '0')}</span>
                          </span>
                          <span className="bg-slate-200/70 text-slate-700 text-[11px] font-semibold px-2 py-0.5 rounded">
                            Direct
                          </span>
                        </div>
                        <span className="text-xs text-slate-500 font-medium">
                          {group.items.length} product(s) in this order
                        </span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
                        <div>
                          <label className="block text-slate-500 font-medium mb-1">Order Date</label>
                          <DatePicker
                            value={group.indent_date}
                            onChange={(e) => handleGroupHeaderChange(group.key, 'indent_date', e.target.value)}
                          />
                        </div>
                        <div>
                          <label className="block text-slate-500 font-medium mb-1">Vendor <span className="text-red-500">*</span></label>
                          <Dropdown
                            value={group.vendor_id}
                            onValueChange={(val) => handleGroupHeaderChange(group.key, 'vendor_id', val)}
                            options={vendorOptions}
                            placeholder={group.vendor_name ? `Match "${group.vendor_name}"...` : "Select vendor..."}
                            searchPlaceholder="Search vendors..."
                            align="start"
                            onAddNew={() => { setQuickAddVendorGroup(group.key); setVendorQuickAddOpen(true); }}
                            addNewLabel="+ Add New Vendor"
                          />
                        </div>
                        <div>
                          <label className="block text-slate-500 font-medium mb-1">Godown <span className="text-slate-400 font-normal">(optional)</span></label>
                          <Dropdown
                            value={group.godown_id}
                            onValueChange={(val) => handleGroupHeaderChange(group.key, 'godown_id', val)}
                            options={godownOptions}
                            placeholder="Decide later..."
                            searchPlaceholder="Search godowns..."
                            align="start"
                          />
                        </div>
                        <div>
                          <label className="block text-slate-500 font-medium mb-1">Remarks</label>
                          <input
                            type="text"
                            value={group.remarks}
                            onChange={(e) => handleGroupHeaderChange(group.key, 'remarks', e.target.value)}
                            placeholder="Remarks..."
                            className="w-full h-8 px-2.5 rounded-md border border-slate-200 text-xs outline-none focus:border-primary bg-white"
                          />
                        </div>
                      </div>

                      {/* Products Table for this group */}
                      <div className="border border-slate-200 rounded-lg overflow-hidden bg-white">
                        <div className="overflow-x-auto"><table className="w-full text-xs text-left">
                          <thead className="bg-slate-100 border-b border-slate-200 font-semibold text-slate-700">
                            <tr>
                              <th className="px-3 py-1.5">#</th>
                              <th className="px-3 py-1.5 w-4/12">Product <span className="text-red-500">*</span></th>
                              <th className="px-3 py-1.5 w-2/12">Rate <span className="text-red-500">*</span></th>
                              <th className="px-3 py-1.5 w-2/12">Unit</th>
                              <th className="px-3 py-1.5 w-2/12 text-right">Qty <span className="text-red-500">*</span></th>
                              <th className="px-3 py-1.5 w-2/12 text-right text-emerald-700">Indent Qty</th>
                              <th className="px-2 py-1.5 text-center w-1/12"></th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {group.items.map((row, i) => {
                              const origIdx = row.id;
                              const isMatched = !!row.product_id && Number(row.rate) > 0;
                              const rowProduct = allProducts.find(p => p.product_id === row.product_id);
                              const computedQty = getRowComputedQty(row, rowProduct);
                              return (
                                <tr key={origIdx} className={isMatched ? 'hover:bg-slate-50' : 'bg-amber-50/40 hover:bg-amber-50/70'}>
                                  <td className="px-3 py-1.5 text-slate-400 font-mono">{i + 1}</td>
                                  <td className="px-3 py-1.5">
                                    <Dropdown
                                      value={row.product_id}
                                      onValueChange={(val) => handleUpdateRow(origIdx, 'product_id', val)}
                                      options={productOptions}
                                      placeholder={row.rawProductName ? `Match "${row.rawProductName}"...` : "Select product..."}
                                      searchPlaceholder="Search products..."
                                      align="start"
                                      onAddNew={() => { setQuickAddProductRow(origIdx); setProductQuickAddOpen(true); }}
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
                                                onClick={() => handleUpdateRow(origIdx, 'product_id', p.product_id)}
                                                className="text-[10px] px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 font-medium transition-colors"
                                              >
                                                {p.name}
                                              </button>
                                            ))}
                                          </div>
                                        )}
                                        <button
                                          type="button"
                                          onClick={() => { setQuickAddProductRow(origIdx); setProductQuickAddOpen(true); }}
                                          className="mt-1 inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-primary/5 text-primary border border-primary/30 hover:bg-primary/10 font-semibold transition-colors"
                                        >
                                          <PlusCircle size={11} /> Add New Product
                                        </button>
                                      </div>
                                    )}
                                  </td>
                                  <td className="px-3 py-1.5">
                                    <input
                                      type="number"
                                      step="0.01"
                                      min="0"
                                      value={row.rate}
                                      onChange={(e) => handleUpdateRow(origIdx, 'rate', e.target.value)}
                                      placeholder="0.00"
                                      className="w-full h-7 px-2 rounded-md border border-slate-200 text-xs outline-none focus:border-primary bg-white"
                                    />
                                  </td>
                                  <td className="px-3 py-1.5">
                                    <select
                                      value={getRowUnit(row, rowProduct)}
                                      onChange={(e) => handleUnitChange(origIdx, e.target.value)}
                                      className="w-full h-7 px-1.5 rounded-md border border-slate-200 text-xs outline-none focus:border-primary bg-white"
                                    >
                                      <option value="bag">BAG</option>
                                      <option value="kg">KG</option>
                                    </select>
                                  </td>
                                  <td className="px-3 py-1.5 text-right">
                                    <input
                                      type="number"
                                      step="0.01"
                                      min="1"
                                      value={row.quantity}
                                      onChange={(e) => handleUpdateRow(origIdx, 'quantity', sanitizeQtyInput(e.target.value))}
                                      placeholder="1"
                                      className="w-20 h-7 px-2 rounded-md border border-slate-200 text-xs text-right outline-none focus:border-primary bg-white"
                                    />
                                  </td>
                                  <td className="px-3 py-1.5 text-right font-semibold text-emerald-600 tabular-nums">
                                    {computedQty || <span className="text-slate-300">—</span>}
                                  </td>
                                  <td className="px-2 py-1.5 text-center">
                                    <button
                                      type="button"
                                      onClick={() => handleRemoveRow(origIdx)}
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
                    </div>
                  ))}
                </div>
              </ModalBody>
              <ModalFooter>
                <Button type="button" variant="outline" onClick={handleClose}>Cancel</Button>
                <Button type="button" onClick={handleConfirmImport} disabled={validRowsCount === 0 || submitting}>
                  {submitting ? 'Generating Orders...' : `Import & Create ${groupedOrders.length} Order(s)`}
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
      <VendorModal
        isOpen={vendorQuickAddOpen}
        onClose={() => setVendorQuickAddOpen(false)}
        onSuccess={handleVendorQuickAdded}
        user={user}
      />
    </>
  );
};

export default BulkIndentProductsModal;
