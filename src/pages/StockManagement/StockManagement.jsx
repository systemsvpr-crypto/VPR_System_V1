import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Factory, ArrowLeftRight, Truck, Warehouse, Download, PackagePlus, Search, X, CalendarClock } from 'lucide-react';
import FormatMenu from '@/components/FormatMenu';
import { downloadTable } from '@/lib/spreadsheetIO';
import toast from 'react-hot-toast';
import useAuthStore from '../../store/authStore';
import { getAllProducts, getAllGodowns, getAllProductStock } from '../../services/masterService';
import { getTransactionsPage, getTransactionByPairId, deleteTransactionRow, getLedgerForBalances } from '../../services/stockService';
import { resolvePageSize } from '@/lib/pagination';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { formatQty } from '@/lib/qty';

const GODOWN_COLORS = [
  { badge: 'bg-blue-50 text-blue-600 border-blue-100' },
  { badge: 'bg-emerald-50 text-emerald-600 border-emerald-100' },
  { badge: 'bg-purple-50 text-purple-600 border-purple-100' },
  { badge: 'bg-orange-50 text-orange-600 border-orange-100' },
  { badge: 'bg-rose-50 text-rose-600 border-rose-100' },
  { badge: 'bg-cyan-50 text-cyan-600 border-cyan-100' },
  { badge: 'bg-amber-50 text-amber-600 border-amber-100' },
  { badge: 'bg-teal-50 text-teal-600 border-teal-100' },
  { badge: 'bg-indigo-50 text-indigo-600 border-indigo-100' },
  { badge: 'bg-pink-50 text-pink-600 border-pink-100' },
];
import FactoryInModal from './components/FactoryInModal';
import TransferModal from './components/TransferModal';
import DispatchModal from './components/DispatchModal';
import BulkDispatchModal from './components/BulkDispatchModal';
import BulkDateShiftModal from './components/BulkDateShiftModal';
import DeleteConfirmModal from './components/DeleteConfirmModal';
import { TransactionFilters, TransactionTable } from './components/TransactionTable';
import { canEditOrDelete } from '@/lib/permissions';
import { canAccessProductTransfer } from '@/lib/pageAccess';

// Stock-in types (everything else takes stock out) — for the Balance column.
const BALANCE_IN_TYPES = ['OPEN_STOCK', 'IN_FACTORY', 'PRODUCTION_IN', 'TRANSFER_IN', 'ADJUSTMENT_IN', 'PURCHASE_IN', 'PURCHASE_IN(TPT)'];

const ACTIONS = [
  { id: 'factory-in', label: 'Godown in', icon: Factory, color: 'bg-blue-50 text-blue-600 border-blue-200' },
  { id: 'production', label: 'Production', icon: PackagePlus, color: 'bg-indigo-50 text-indigo-600 border-indigo-200' },
  { id: 'transfer', label: 'Transfer Stock', icon: ArrowLeftRight, color: 'bg-amber-50 text-amber-600 border-amber-200' },
  { id: 'dispatch', label: 'Dispatch Out', icon: Truck, color: 'bg-rose-50 text-rose-600 border-rose-200' },
];


const StockManagement = () => {
  const { user } = useAuthStore();
  const [activeModal, setActiveModal] = useState(null);
  const [editingTransaction, setEditingTransaction] = useState(null);
  const [products, setProducts] = useState([]);
  const [godowns, setGodowns] = useState([]);
  const [productStockMap, setProductStockMap] = useState({});
  const [transactions, setTransactions] = useState([]);
  const [totalTransactions, setTotalTransactions] = useState(0);
  const [txnLoading, setTxnLoading] = useState(true);
  // Running Balance per transaction: { [txn_id]: { product, godown } } —
  // product = that product's total across all godowns after the row,
  // godown = its stock in that row's godown after the row.
  const [balances, setBalances] = useState({});
  const [deletingTransaction, setDeletingTransaction] = useState(null);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [selectedTxnsMap, setSelectedTxnsMap] = useState({});
  const [bulkShiftModalOpen, setBulkShiftModalOpen] = useState(false);
  const [filters, setFilters] = useState({ product_id: '', godown_id: '', txn_type: '', from_date: '', to_date: '' });
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const fetchSeqRef = useRef(0);

  useEffect(() => {
    if (!searchTerm.trim()) {
      setDebouncedSearch('');
      setCurrentPage(1);
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSearch(searchTerm.trim());
      setCurrentPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchTerm]);

  useEffect(() => {
    Promise.all([getAllProducts(), getAllGodowns(), getAllProductStock()])
      .then(([p, g, stockRows]) => {
        setProducts(p);
        setGodowns(g);
        const godownNameMap = Object.fromEntries(g.map(gd => [gd.godown_id, gd.name]));
        const godownColorMap = Object.fromEntries(g.map((gd, i) => [gd.godown_id, GODOWN_COLORS[i % GODOWN_COLORS.length]]));
        const map = {};
        for (const row of stockRows) {
          if (!map[row.product_id]) map[row.product_id] = [];
          map[row.product_id].push({
            godownName: godownNameMap[row.godown_id] || 'Unknown',
            godownId: row.godown_id,
            qty: row.current_stock,
            badge: godownColorMap[row.godown_id]?.badge || 'bg-slate-100 text-slate-700 border-slate-200',
          });
        }
        setProductStockMap(map);
      })
      .catch(() => toast.error('Failed to load masters'));
  }, []);

  const buildBalancesMap = (ledger) => {
    const productBal = {};
    const godownBal = {};
    const map = {};
    for (const t of ledger) {
      const delta = (BALANCE_IN_TYPES.includes(t.txn_type) ? 1 : -1) * (Number(t.qty) || 0);
      const gKey = `${t.product_id}|${t.godown_id}`;
      productBal[t.product_id] = (productBal[t.product_id] || 0) + delta;
      godownBal[gKey] = (godownBal[gKey] || 0) + delta;
      map[t.txn_id] = { product: productBal[t.product_id], godown: godownBal[gKey] };
    }
    return map;
  };

  const fetchTransactions = useCallback(async (f = filters, page = currentPage, size = pageSize, search = debouncedSearch) => {
    const seq = ++fetchSeqRef.current;
    setTxnLoading(true);
    try {
      const res = await getTransactionsPage({
        ...f,
        search,
        page,
        pageSize: size,
      });
      if (seq !== fetchSeqRef.current) return;
      const rows = res.data || [];
      setTransactions(rows);
      setTotalTransactions(res.total || 0);

      const pageProductIds = [...new Set(rows.map((t) => t.product_id).filter(Boolean))];
      const ledger = pageProductIds.length > 0
        ? await getLedgerForBalances({ product_ids: pageProductIds })
        : [];
      if (seq !== fetchSeqRef.current) return;
      setBalances(buildBalancesMap(ledger));
    } catch (err) {
      if (seq === fetchSeqRef.current) toast.error('Failed to load transactions');
    }
    if (seq === fetchSeqRef.current) setTxnLoading(false);
  }, [filters, currentPage, pageSize, debouncedSearch]);

  useEffect(() => {
    fetchTransactions(filters, currentPage, pageSize, debouncedSearch);
  }, [fetchTransactions, filters, currentPage, pageSize, debouncedSearch]);

  // productStockMap (the "Current stock" / "Available at source" figures
  // shown inline in every modal's Product/Grouping picker) was only ever
  // fetched once, on mount — after Godown In/Production/Transfer/Dispatch/
  // Delete actually changed stock, the transaction list refreshed but this
  // never did, so those pickers kept showing stale, page-load-time qty per
  // godown instead of the live figure. Re-fetches godown_stock and rebuilds
  // the map against the (already-loaded) godowns list.
  const refreshProductStock = async () => {
    try {
      const stockRows = await getAllProductStock();
      const godownNameMap = Object.fromEntries(godowns.map(gd => [gd.godown_id, gd.name]));
      const godownColorMap = Object.fromEntries(godowns.map((gd, i) => [gd.godown_id, GODOWN_COLORS[i % GODOWN_COLORS.length]]));
      const map = {};
      for (const row of stockRows) {
        if (!map[row.product_id]) map[row.product_id] = [];
        map[row.product_id].push({
          godownName: godownNameMap[row.godown_id] || 'Unknown',
          godownId: row.godown_id,
          qty: row.current_stock,
          badge: godownColorMap[row.godown_id]?.badge || 'bg-slate-100 text-slate-700 border-slate-200',
        });
      }
      setProductStockMap(map);
    } catch (err) {
      toast.error('Failed to refresh stock levels');
    }
  };

  const handleFilterChange = (key, value) => {
    setFilters((prev) => ({ ...prev, [key]: value }));
    setCurrentPage(1);
  };

  const handleEdit = async (txn) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can edit transactions.');
      return;
    }
    let editTxn = { ...txn, qty: String(Number(txn.qty)) };
    if (txn.pair_id) {
      let pair = transactions.find(t => t.pair_id === txn.pair_id && t.txn_id !== txn.txn_id);
      if (!pair) {
        try {
          const pairRows = await getTransactionByPairId(txn.pair_id);
          pair = pairRows.find(t => t.txn_id !== txn.txn_id);
        } catch {
          pair = null;
        }
      }
      if (!pair) {
        // The other half is gone (e.g. its product was deleted), so the transfer
        // form cannot open. A lone entry can still have its date changed.
        toast.error('A transfer has two parts: stock going OUT and the same stock coming IN. The other part of this transfer is gone (maybe its product was deleted), so this form cannot open. To change only the date, tick this row and use "Shift Date".');
        return;
      }
      if (txn.txn_type === 'TRANSFER_OUT') {
        editTxn.from_godown_id = txn.godown_id;
        editTxn.to_godown_id = pair?.godown_id || '';
        editTxn.from_product_id = txn.product_id;
        editTxn.to_product_id = pair?.product_id || txn.product_id;
      } else {
        editTxn.from_godown_id = pair?.godown_id || '';
        editTxn.to_godown_id = txn.godown_id;
        editTxn.from_product_id = pair?.product_id || txn.product_id;
        editTxn.to_product_id = txn.product_id;
      }
      editTxn.pair = pair;
    }
    setEditingTransaction(editTxn);
    if (txn.txn_type === 'IN_FACTORY' || txn.txn_type === 'ADJUSTMENT_IN' || txn.txn_type === 'OPEN_STOCK' || txn.txn_type === 'PURCHASE_IN') setActiveModal('factory-in');
    else if (txn.txn_type === 'PRODUCTION_IN') setActiveModal('production');
    else if (txn.pair_id) setActiveModal('transfer');
    else if (txn.txn_type === 'OUT_GODOWN' || txn.txn_type === 'ADJUSTMENT_OUT') setActiveModal('dispatch');
  };

  const handleDeleteClick = (txn) => {
    setDeletingTransaction(txn);
  };

  const handleDeleteConfirm = async () => {
    if (!deletingTransaction) return;
    setDeleteLoading(true);
    try {
      await deleteTransactionRow(deletingTransaction.txn_id);
      toast.success('Transaction deleted successfully');
      setSelectedTxnsMap((prev) => {
        if (!prev[deletingTransaction.txn_id]) return prev;
        const next = { ...prev };
        delete next[deletingTransaction.txn_id];
        return next;
      });
      setDeletingTransaction(null);
      fetchTransactions();
      refreshProductStock();
    } catch (err) { toast.error(err.message); }
    setDeleteLoading(false);
  };

  const handleCloseModal = () => {
    setActiveModal(null);
    setEditingTransaction(null);
  };

  const handleSuccess = () => {
    setActiveModal(null);
    setEditingTransaction(null);
    setSelectedTxnsMap({});
    fetchTransactions();
    refreshProductStock();
  };

  const userCanEdit = canEditOrDelete(user);
  const canProductTransfer = canAccessProductTransfer(user);
  const selectedTransactions = useMemo(() => Object.values(selectedTxnsMap), [selectedTxnsMap]);
  const selectedIds = useMemo(() => new Set(Object.keys(selectedTxnsMap)), [selectedTxnsMap]);

  const handleToggleSelect = useCallback((txn) => {
    setSelectedTxnsMap((prev) => {
      const next = { ...prev };
      if (next[txn.txn_id]) {
        delete next[txn.txn_id];
      } else {
        next[txn.txn_id] = txn;
      }
      return next;
    });
  }, []);

  const handleToggleSelectAll = useCallback((rows, checked) => {
    setSelectedTxnsMap((prev) => {
      const next = { ...prev };
      for (const r of rows) {
        if (checked) {
          next[r.txn_id] = r;
        } else {
          delete next[r.txn_id];
        }
      }
      return next;
    });
  }, []);

  const handleBulkShiftSuccess = () => {
    setSelectedTxnsMap({});
    setBulkShiftModalOpen(false);
    fetchTransactions();
    refreshProductStock();
  };

  // Exports every transaction matching current filters and search (not just the
  // current page) — same columns and Type/Lift-Dispatch/Qty-sign conventions
  // as the on-screen table, so the file reads exactly like what's shown.
  const IN_TYPES = ['OPEN_STOCK', 'IN_FACTORY', 'TRANSFER_IN', 'ADJUSTMENT_IN', 'PURCHASE_IN', 'PURCHASE_IN(TPT)'];
  const handleExport = async (fileFormat = 'xlsx') => {
    if (totalTransactions === 0) {
      toast.error('No transactions to export.');
      return;
    }
    const toastId = toast.loading('Exporting transactions...');
    try {
      const res = await getTransactionsPage({ ...filters, search: debouncedSearch, all: true });
      const exportTxns = res.data || [];
      if (exportTxns.length === 0) {
        toast.error('No transactions to export.', { id: toastId });
        return;
      }
      const productIds = [...new Set(exportTxns.map((t) => t.product_id).filter(Boolean))];
      const ledger = productIds.length > 0 ? await getLedgerForBalances({ product_ids: productIds }) : [];
      const exportBalances = buildBalancesMap(ledger);
      const isGodownScope = Boolean(filters.godown_id && filters.godown_id !== 'all');
      const rows = exportTxns.map(t => ({
        'Date': t.dispatch_plans?.dispatch_date || t.txn_date,
        'Product Name': t.products?.name || '-',
        'Unit': t.products?.unit ? t.products.unit.toUpperCase() : '-',
        'Godown': t.godowns?.name || '-',
        'Type': t.txn_type === 'IN_FACTORY' ? 'GODOWN IN' : t.txn_type.replace(/_/g, ' '),
        'Lift/Dispatch #': t.txn_type === 'PURCHASE_IN' ? (t.lifting_number || '—') : (t.dispatch_number || t.lr_number || '—'),
        'Customer / Destination': t.dispatch_plans?.sales_order_items?.sales_orders?.customers?.name || '',
        'Qty': `${IN_TYPES.includes(t.txn_type) ? '+' : '-'}${formatQty(t.qty)}`,
        'Balance': exportBalances[t.txn_id] ? formatQty(isGodownScope ? exportBalances[t.txn_id].godown : exportBalances[t.txn_id].product) : '',
      }));
      downloadTable({
        rows,
        filename: `Transaction_History_${new Date().toISOString().split('T')[0]}`,
        format: fileFormat,
        sheetName: 'Transaction History',
      });
      toast.success('Transactions exported', { id: toastId });
    } catch {
      toast.error('Failed to export transactions', { id: toastId });
    }
  };

  const effectivePageSize = resolvePageSize(pageSize, totalTransactions, [50, 100, 200]);
  const totalTransactionPages = Math.max(1, Math.ceil(totalTransactions / effectivePageSize));

  return (
    <div className="flex flex-col gap-6 shrink-0 pb-2">


      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4 shrink-0">
        {ACTIONS.map(action => (
          <button key={action.id} onClick={() => setActiveModal(activeModal === action.id ? null : action.id)}
            className={`flex items-center gap-3 p-4 rounded-xl border-2 transition-all ${
              activeModal === action.id ? 'border-primary bg-primary/5 shadow-md ring-1 ring-primary/20' : 'border-slate-200 bg-white hover:border-slate-300 hover:shadow-sm'
            }`}>
            <div className={`p-2.5 rounded-lg ${action.color}`}><action.icon size={20} /></div>
            <div className="text-left">
              <span className="font-semibold text-slate-800">{action.label}</span>
              <p className="text-xs text-slate-400 mt-0.5">Click to open</p>
            </div>
          </button>
        ))}
      </div>

      <div className="shrink-0">
        <TransactionFilters filters={filters} onChange={handleFilterChange} products={products} godowns={godowns} />
      </div>
      <div className="bg-white rounded-xl border border-slate-200 flex flex-col flex-1">
        <div className="px-5 py-3.5 border-b border-slate-100 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h3 className="font-semibold text-slate-800">Transaction History</h3>
            <span className="text-xs text-slate-400 font-normal">
              ({totalTransactions})
            </span>
          </div>
          <div className="flex items-center gap-3">
            <div className="relative w-full sm:w-64">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 z-10" size={15} />
              <Input
                type="text"
                placeholder="Search transactions..."
                className="pl-8 pr-8 h-9 text-xs w-full bg-slate-50/50 focus:bg-white"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
              />
              {searchTerm && (
                <button
                  type="button"
                  onClick={() => setSearchTerm('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-0.5"
                >
                  <X size={14} />
                </button>
              )}
            </div>
            <FormatMenu onSelect={handleExport}>
              <button
                type="button"
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline shrink-0"
              >
                <Download size={14} /> Export
              </button>
            </FormatMenu>
          </div>
        </div>
        {selectedTransactions.length > 0 && (
          <div className="px-5 py-2.5 bg-blue-50/80 border-b border-blue-100 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs font-medium text-slate-700">
              <span className="inline-flex items-center justify-center px-2 py-0.5 rounded-full bg-primary text-white font-semibold">
                {selectedTransactions.length}
              </span>
              <span>transaction{selectedTransactions.length === 1 ? '' : 's'} selected</span>
              <button
                type="button"
                onClick={() => setSelectedTxnsMap({})}
                className="text-slate-500 hover:text-slate-800 underline ml-1 cursor-pointer"
              >
                Clear
              </button>
            </div>
            <Button
              type="button"
              size="sm"
              onClick={() => setBulkShiftModalOpen(true)}
              className="h-8 text-xs gap-1.5"
            >
              <CalendarClock size={14} />
              Shift Date
            </Button>
          </div>
        )}
        <TransactionTable 
          transactions={transactions}
          balances={balances}
          balanceScope={filters.godown_id && filters.godown_id !== 'all' ? 'godown' : 'product'} 
          totalItems={totalTransactions}
          searchTerm={searchTerm}
          loading={txnLoading} 
          onEdit={handleEdit}
          onDelete={handleDeleteClick}
          selectedIds={selectedIds}
          onToggleSelect={handleToggleSelect}
          onToggleSelectAll={handleToggleSelectAll}
          currentPage={currentPage}
          totalPages={totalTransactionPages}
          pageSize={pageSize}
          onPageChange={setCurrentPage}
          onPageSizeChange={(size) => { setPageSize(size); setCurrentPage(1); }}
        />
      </div>

      <FactoryInModal isOpen={activeModal === 'factory-in'} onClose={handleCloseModal}
        products={products} godowns={godowns} productStockMap={productStockMap} user={user} onSuccess={handleSuccess}
        onImportProducts={(product) => setProducts(prev => [...prev, product])}
        editingTransaction={['IN_FACTORY', 'ADJUSTMENT_IN', 'OPEN_STOCK', 'PURCHASE_IN'].includes(editingTransaction?.txn_type) ? editingTransaction : null} />
      <FactoryInModal mode="production" isOpen={activeModal === 'production'} onClose={handleCloseModal}
        products={products} godowns={godowns} productStockMap={productStockMap} user={user} onSuccess={handleSuccess}
        onImportProducts={(product) => setProducts(prev => [...prev, product])}
        editingTransaction={editingTransaction?.txn_type === 'PRODUCTION_IN' ? editingTransaction : null} />
      <TransferModal isOpen={activeModal === 'transfer'} onClose={handleCloseModal}
        initialMode="godown"
        canProductTransfer={canProductTransfer}
        products={products} godowns={godowns} productStockMap={productStockMap} user={user} onSuccess={handleSuccess}
        editingTransaction={editingTransaction?.pair_id ? editingTransaction : null} />
      <DispatchModal isOpen={activeModal === 'dispatch'} onClose={handleCloseModal}
        onBulkClick={() => setActiveModal('bulk-dispatch')}
        products={products} godowns={godowns} productStockMap={productStockMap} user={user} onSuccess={handleSuccess}
        editingTransaction={['OUT_GODOWN', 'ADJUSTMENT_OUT'].includes(editingTransaction?.txn_type) ? editingTransaction : null} />
      <BulkDispatchModal isOpen={activeModal === 'bulk-dispatch'} onClose={handleCloseModal}
        user={user} onSuccess={handleSuccess} products={products} godowns={godowns} 
        productStockMap={productStockMap} onImportProducts={(product) => setProducts(prev => [...prev, product])} />
      <BulkDateShiftModal
        isOpen={bulkShiftModalOpen}
        onClose={() => setBulkShiftModalOpen(false)}
        selectedTransactions={selectedTransactions}
        user={user}
        onSuccess={handleBulkShiftSuccess}
      />

      <DeleteConfirmModal isOpen={!!deletingTransaction} onClose={() => setDeletingTransaction(null)}
        transaction={deletingTransaction} onConfirm={handleDeleteConfirm} loading={deleteLoading}
        products={products} godowns={godowns} />
    </div>
  );
};

export default StockManagement;
