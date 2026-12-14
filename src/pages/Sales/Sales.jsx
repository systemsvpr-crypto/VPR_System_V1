import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Search, ShoppingCart, Plus, ClipboardList, Sparkles, Factory, Bell, CheckCircle, Mail, Truck, Download, Upload, ChevronLeft, ChevronRight, Trash2, X } from 'lucide-react';
import toast from 'react-hot-toast';
import useAuthStore from '../../store/authStore';
import { getOrdersPage, deleteOrder, deleteOrdersBulk } from '../../services/salesService';
import { getAllProducts, getAllGodowns, getAllProductStock } from '../../services/masterService';
import { getAllCustomers } from '../../services/customerService';
import { getAllRanks } from '../../services/rankService';
import { getAllPricingGroups } from '../../services/pricingService';
import { getPageSizeOptions, resolvePageSize } from '@/lib/pagination';
import { useConfirm } from '@/hooks/useConfirm';
import { canEditOrDelete } from '@/lib/permissions';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { TabSwitcher } from '@/components/StandardButtons';
import OrderTable from './components/OrderTable';
import OrderModal from './components/OrderModal';
import BulkOrderProductsModal from './components/BulkOrderProductsModal';
import DispatchPlanningTable from './components/DispatchPlanningTable';
import SmartDispatchPlanning from './components/SmartDispatchPlanning';
import ProductionPlanning from './components/ProductionPlanning';
import DispatchCompletedTable from './components/DispatchCompletedTable';
import InformAfterDispatchTable from './components/InformAfterDispatchTable';
import SkipDeliveredTable from './components/SkipDeliveredTable';
import FormatMenu from '@/components/FormatMenu';
import { downloadTable } from '@/lib/spreadsheetIO';
import { prefetchTab } from '../../lib/prefetch';

const TABS = [
  { id: 'orders', label: 'Orders', icon: ShoppingCart },
  { id: 'smart-dispatch', label: 'Smart Dispatch Planning', icon: Sparkles },
  { id: 'production-planning', label: 'Production Planning', icon: Factory },
  { id: 'dispatch-planning', label: 'Dispatch Planning', icon: ClipboardList },
  { id: 'dispatch-completed', label: 'Dispatch Completed', icon: CheckCircle },
  { id: 'skip-delivered', label: 'Skip Delivered', icon: Truck, hidden: true },
  { id: 'inform-after-dispatch', label: 'Inform After Dispatch', icon: Mail, hidden: true },
];

const PAGE_SIZE_OPTIONS = [50, 100, 200];

const Sales = () => {
  const confirm = useConfirm();
  const { user } = useAuthStore();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get('tab') || 'orders';
  const setActiveTab = (tab) => setSearchParams({ tab });

  const [orders, setOrders] = useState([]);
  const [totalOrders, setTotalOrders] = useState(0);
  const [products, setProducts] = useState([]);
  const [godowns, setGodowns] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [ranks, setRanks] = useState([]);
  const [productGroups, setProductGroups] = useState([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [bulkModalOpen, setBulkModalOpen] = useState(false);

  const [editingOrder, setEditingOrder] = useState(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE_OPTIONS[0]);
  const [dispatchFilter, setDispatchFilter] = useState('pending');
  const [completeFilter, setCompleteFilter] = useState('pending');
  const [afterFilter, setAfterFilter] = useState('pending');
  const [skipFilter, setSkipFilter] = useState('pending');
  const [godownFilter, setGodownFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('pending');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [selectedOrderIds, setSelectedOrderIds] = useState(new Set());
  const [deletingSelectedOrders, setDeletingSelectedOrders] = useState(false);
  const fetchSeqRef = useRef(0);
  const refLoadedRef = useRef(false);
  const godownsLoadedRef = useRef(false);

  const canDeleteOrders = canEditOrDelete(user);

  const visibleTabs = useMemo(() => {
    const allowedTabs = user?.tab_access?.sales;
    if (!allowedTabs || allowedTabs.length === 0) return [];
    // Smart Dispatch Planning & Production Planning were split out of Dispatch
    // Planning, so anyone who already had that tab keeps access without a settings change.
    const canSee = (id) => allowedTabs.includes(id) ||
      (id === 'smart-dispatch' && allowedTabs.includes('dispatch-planning')) ||
      (id === 'production-planning' && (allowedTabs.includes('dispatch-planning') || allowedTabs.includes('smart-dispatch')));
    return TABS.filter(tab => canSee(tab.id) && !tab.hidden);
  }, [user]);

  // Orders are only ever fulfilled from a real "own" godown, not a
  // transporter's auto-created stock-tracking godown — so keep those out of
  // the filter dropdown.
  const ownGodowns = useMemo(() =>
    godowns.filter(g => (g.godown_type || 'Own') === 'Own'),
    [godowns],
  );

  const pageSizeOptions = getPageSizeOptions(totalOrders, PAGE_SIZE_OPTIONS);
  const effectivePageSize = resolvePageSize(pageSize, totalOrders, PAGE_SIZE_OPTIONS);
  const totalPages = Math.max(1, Math.ceil(totalOrders / effectivePageSize));
  const currentOrders = orders;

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

  // A stale selection referencing orders that just scrolled off-page/out of
  // view (new search, filter, or page) is confusing more than useful — clear
  // it any time what's actually visible changes.
  useEffect(() => { setSelectedOrderIds(new Set()); }, [debouncedSearch, activeTab, godownFilter, typeFilter, statusFilter, dateFrom, dateTo, currentPage]);

  useEffect(() => {
    if (visibleTabs.length > 0 && !visibleTabs.some(t => t.id === activeTab)) {
      setActiveTab(visibleTabs[0].id);
    }
  }, [visibleTabs, activeTab]);

  // Load lightweight godowns once
  useEffect(() => {
    if (!godownsLoadedRef.current) {
      godownsLoadedRef.current = true;
      getAllGodowns().then(setGodowns).catch(() => {});
    }
  }, []);

  // Lazily load heavy modal/dropdown master lists only when needed
  useEffect(() => {
    const needsFullRefs = modalOpen || bulkModalOpen || ['dispatch-planning', 'dispatch-completed', 'skip-delivered'].includes(activeTab);
    if (!needsFullRefs || refLoadedRef.current) return;
    refLoadedRef.current = true;
    Promise.all([
      getAllProducts(),
      getAllCustomers(),
      getAllRanks().catch(() => []),
      getAllPricingGroups().catch(() => []),
    ])
      .then(([p, c, r, grps]) => {
        setProducts(p);
        setCustomers(c);
        setRanks(r || []);
        setProductGroups(grps || []);
      })
      .catch(() => toast.error('Failed to load reference data'));
  }, [modalOpen, bulkModalOpen, activeTab]);

  const loadData = useCallback(async () => {
    if (activeTab !== 'orders') {
      setLoading(false);
      return;
    }
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    try {
      const res = await getOrdersPage({
        page: currentPage,
        pageSize,
        search: debouncedSearch,
        godownFilter,
        typeFilter,
        statusFilter,
        dateFrom,
        dateTo,
      });
      if (seq !== fetchSeqRef.current) return;
      setOrders(res.data || []);
      setTotalOrders(res.total || 0);
    } catch (err) {
      if (seq === fetchSeqRef.current) {
        setOrders([]);
        setTotalOrders(0);
      }
    }
    if (seq === fetchSeqRef.current) setLoading(false);
  }, [activeTab, currentPage, pageSize, debouncedSearch, godownFilter, typeFilter, statusFilter, dateFrom, dateTo]);

  useEffect(() => { loadData(); }, [loadData]);

  const exportOrdersCSV = async (fileFormat = 'xlsx') => {
    const toastId = toast.loading('Exporting orders...');
    try {
      const res = await getOrdersPage({
        all: true,
        search: searchTerm,
        godownFilter,
        typeFilter,
        statusFilter,
        dateFrom,
        dateTo,
      });
      const data = res.data || [];
      if (data.length === 0) {
        toast.error('No orders to export.', { id: toastId });
        return;
      }
      const godownNameById = new Map(godowns.map(g => [g.godown_id, g.name]));
      // Fallback for items with no godown yet: the godown(s) holding that product's stock.
      const stockGodownsByProduct = new Map();
      try {
        (await getAllProductStock() || []).forEach(r => {
          if (!(Number(r.current_stock) > 0)) return;
          const n = godownNameById.get(r.godown_id);
          if (!n) return;
          if (!stockGodownsByProduct.has(r.product_id)) stockGodownsByProduct.set(r.product_id, new Set());
          stockGodownsByProduct.get(r.product_id).add(n);
        });
      } catch { /* fallback only */ }
      // One row per order item, so item name / qty / rate / godown are visible.
      // Order-level Total Amount is shown only on the first row of each order.
      const rows = [
        ['Order Date', 'Order No.', 'Customer', 'Item Name', 'Quantity', 'Unit', 'Rate', 'Godown', 'Item Amount', 'Total Amount', 'Created'],
      ];
      data.forEach(o => {
        // Godown filter applies to items too: only that godown's items are exported.
        const items = (o.sales_order_items || []).filter(it => !godownFilter || it.godown_id === godownFilter);
        const base = [
          new Date(o.order_date).toLocaleDateString('en-IN'),
          o.order_number || '',
          o.customers?.name || '',
        ];
        const created = new Date(o.created_at).toLocaleDateString('en-IN');
        const total = Number(o.total_amount).toFixed(2);
        if (items.length === 0) {
          rows.push([...base, '', '', '', '', '', '', total, created]);
          return;
        }
        items.forEach((it, idx) => {
          // Godown is usually chosen at dispatch planning, not on the item itself.
          // Prefer where stock actually went out from (dispatch transactions),
          // then the planned godown, then the item's own godown.
          const actual = new Set();
          const planned = new Set();
          (it.dispatch_plans || []).forEach(pl => {
            if (pl.dispatch_status === 'Cancelled') return;
            (pl.dispatched_godown_ids || []).forEach(id => {
              const n = godownNameById.get(id);
              if (n) actual.add(n);
            });
            const pn = pl.godowns?.name || godownNameById.get(pl.godown_id);
            if (pn) planned.add(pn);
          });
          const godownNames = actual.size ? actual : planned.size ? planned : new Set(it.godowns?.name ? [it.godowns.name] : (stockGodownsByProduct.get(it.product_id) || []));
          const qty = Number(it.quantity || 0);
          const rate = Number(it.unit_price || 0);
          rows.push([
            ...base,
            it.products?.name || '',
            qty,
            it.products?.unit || '',
            rate,
            [...godownNames].join(', ') || '',
            Number((qty * rate).toFixed(2)),
            idx === 0 ? total : '',
            created,
          ]);
        });
      });
      downloadTable({
        rows,
        filename: `orders_export_${new Date().toISOString().slice(0, 10)}`,
        format: fileFormat,
        sheetName: 'Orders',
      });
      toast.success('Orders exported', { id: toastId });
    } catch {
      toast.error('Failed to export orders', { id: toastId });
    }
  };

  const handleEditOrder = (order) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can edit orders.');
      return;
    }
    setEditingOrder(order);
    setModalOpen(true);
  };

  const handleCloseModal = () => {
    setModalOpen(false);
    setEditingOrder(null);
  };

  const handleDeleteOrder = async (order) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can delete orders.');
      return;
    }
    if (!(await confirm(`Permanently delete order ${order.order_number}? This cannot be undone.`))) return;
    try {
      await deleteOrder(order.order_id);
      toast.success('Order deleted.');
      loadData();
    } catch (err) { toast.error(err.message || 'Failed to delete order.'); }
  };

  const handleToggleSelectOrder = (orderId) => {
    setSelectedOrderIds(prev => {
      const next = new Set(prev);
      if (next.has(orderId)) next.delete(orderId);
      else next.add(orderId);
      return next;
    });
  };

  // Selects/deselects every order on the CURRENT page (matching how the
  // header checkbox itself is checked — see OrderTable) rather than every
  // filtered order, same "select all on this page" convention Dispatch
  // Planning already uses.
  const handleToggleSelectAllOrders = () => {
    setSelectedOrderIds(prev => {
      const allSelected = currentOrders.length > 0 && currentOrders.every(o => prev.has(o.order_id));
      if (allSelected) return new Set();
      return new Set(currentOrders.map(o => o.order_id));
    });
  };

  const handleDeleteSelectedOrders = async () => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can delete orders.');
      return;
    }
    if (selectedOrderIds.size === 0) { toast.error('No orders selected.'); return; }
    if (!(await confirm(`Permanently delete ${selectedOrderIds.size} selected order${selectedOrderIds.size !== 1 ? 's' : ''}? This cannot be undone.`))) return;
    setDeletingSelectedOrders(true);
    try {
      const { deletedOrderCount } = await deleteOrdersBulk([...selectedOrderIds]);
      toast.success(`Deleted ${deletedOrderCount} order${deletedOrderCount !== 1 ? 's' : ''}.`);
      setSelectedOrderIds(new Set());
      loadData();
    } catch (err) {
      toast.error(err.message || 'Failed to delete selected orders.');
    }
    setDeletingSelectedOrders(false);
  };

  return (
    <div className="flex flex-col gap-3 pb-2 font-sans">
      <div className="flex justify-start w-full shrink-0 overflow-x-auto pb-1 custom-scrollbar">
        <TabSwitcher
          activeTab={activeTab}
          onTabChange={setActiveTab}
          tabs={visibleTabs.map(tab => ({
            id: tab.id,
            label: <div className="flex items-center gap-2" onMouseEnter={() => prefetchTab('sales', tab.id)} onTouchStart={() => prefetchTab('sales', tab.id)}><tab.icon size={15} /><span>{tab.label}</span></div>
          }))}
        />
      </div>

      {visibleTabs.length === 0 ? (
        <div className="p-12 text-center">
          <div className="w-16 h-16 rounded-2xl bg-slate-50 flex items-center justify-center mx-auto mb-4 border border-slate-100">
            <ShoppingCart size={32} className="text-slate-300" />
          </div>
          <h3 className="text-base font-semibold text-slate-600 mb-1">No Tabs Available</h3>
          <p className="text-sm text-slate-400">You don't have access to any Sales tabs. Contact your administrator.</p>
        </div>
      ) : (
      <div className="flex flex-col gap-4 flex-1">
      {activeTab === 'orders' && (
        <div className="flex flex-col gap-3 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2.5 shrink-0">
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <div className="relative w-44 sm:w-52 lg:w-60 shrink-0">
                <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 z-10" size={15} />
                <Input
                  type="text"
                  placeholder="Search order no, customer, product..."
                  className="pl-8 h-9 text-xs w-full bg-white shadow-sm border-slate-200"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                />
              </div>

              <select
                value={godownFilter}
                onChange={e => { setGodownFilter(e.target.value); setCurrentPage(1); }}
                className="h-9 px-2.5 text-xs rounded-md border border-slate-200 bg-white text-slate-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30 shrink-0 min-w-[120px] max-w-[160px]"
              >
                <option value="">All Godowns</option>
                {ownGodowns.map(g => (
                  <option key={g.godown_id} value={String(g.godown_id)}>{g.name}</option>
                ))}
              </select>

              <select
                value={typeFilter}
                onChange={e => { setTypeFilter(e.target.value); setCurrentPage(1); }}
                className="h-9 px-2.5 text-xs rounded-md border border-slate-200 bg-white text-slate-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30 shrink-0 min-w-[100px] max-w-[140px]"
              >
                <option value="">All Types</option>
                <option value="order_process">Process</option>
                <option value="direct">Direct</option>
                <option value="skip_delivered">Skip</option>
              </select>

              <select
                value={statusFilter}
                onChange={e => { setStatusFilter(e.target.value); setCurrentPage(1); }}
                className="h-9 px-2.5 text-xs rounded-md border border-slate-200 bg-white text-slate-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30 shrink-0 min-w-[110px] max-w-[150px]"
              >
                <option value="pending">Pending Orders</option>
                <option value="completed">Completed Orders</option>
                <option value="all">All Statuses</option>
              </select>

              <div className="flex items-center gap-1 shrink-0">
                <input
                  type="date"
                  value={dateFrom}
                  max={dateTo || undefined}
                  onChange={e => { setDateFrom(e.target.value); setCurrentPage(1); }}
                  title="From date"
                  className="h-9 px-2 text-xs rounded-md border border-slate-200 bg-white text-slate-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                />
                <span className="text-xs text-slate-400">to</span>
                <input
                  type="date"
                  value={dateTo}
                  min={dateFrom || undefined}
                  onChange={e => { setDateTo(e.target.value); setCurrentPage(1); }}
                  title="To date"
                  className="h-9 px-2 text-xs rounded-md border border-slate-200 bg-white text-slate-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                />
              </div>

              {(godownFilter || typeFilter || statusFilter !== 'pending' || searchTerm || dateFrom || dateTo) && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => { setGodownFilter(''); setTypeFilter(''); setStatusFilter('pending'); setSearchTerm(''); setDateFrom(''); setDateTo(''); setCurrentPage(1); }}
                  className="h-9 px-2.5 text-xs border-slate-200 hover:bg-slate-50 text-slate-600 shadow-sm shrink-0 gap-1"
                  title="Clear all filters"
                >
                  <X size={13} />
                  Clear
                </Button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0 ml-auto">
              {!loading && totalOrders > 0 && (
                <FormatMenu onSelect={exportOrdersCSV}>
                  <Button variant="outline" size="sm" className="h-9 gap-1.5 px-3 text-xs font-medium text-slate-600 border-slate-200 hover:bg-slate-50 shrink-0">
                    <Download size={14} /><span>Export</span>
                  </Button>
                </FormatMenu>
              )}
              {!loading && (
                <>
                  <Button variant="outline" size="sm" onClick={() => setBulkModalOpen(true)} className="h-9 gap-1.5 px-3 text-xs font-medium text-slate-700 border-slate-200 hover:bg-slate-50 shrink-0">
                    <Upload size={14} /><span>Bulk Upload</span>
                  </Button>
                  {canDeleteOrders && (
                    <Button variant="destructive" size="sm" onClick={handleDeleteSelectedOrders} disabled={deletingSelectedOrders || selectedOrderIds.size === 0}
                      className="h-9 gap-1.5 px-3 text-xs font-medium shrink-0">
                      <Trash2 size={14} /><span>Delete{selectedOrderIds.size > 0 ? ` (${selectedOrderIds.size})` : ''}</span>
                    </Button>
                  )}
                  <Button size="sm" onClick={() => { setEditingOrder(null); setModalOpen(true); }} className="h-9 gap-1.5 px-3.5 text-xs font-medium shrink-0 shadow-2xs">
                    <Plus size={15} /><span>Add Order</span>
                  </Button>
                </>
              )}
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 shadow-sm flex flex-col">
            <OrderTable orders={currentOrders} totalItems={totalOrders} loading={loading}
              onEdit={handleEditOrder} onDelete={handleDeleteOrder} searchTerm={searchTerm}
              selectedIds={selectedOrderIds} onToggleSelect={handleToggleSelectOrder} onToggleSelectAll={handleToggleSelectAllOrders} />
            {!loading && totalOrders > 0 && (
              <div className="shrink-0 px-4 py-2.5 border-t border-slate-100 bg-blue-50 flex flex-col sm:flex-row items-center justify-between gap-4">
                <div className="flex items-center gap-2">
                  <select
                    value={effectivePageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value));
                      setCurrentPage(1);
                    }}
                    className="border border-slate-300 rounded-md px-2 py-1 focus:outline-none focus:border-primary bg-white font-medium text-xs shadow-sm"
                  >
                    {pageSizeOptions.map((val) => (
                      <option key={val} value={val}>{val}</option>
                    ))}
                  </select>
                  <span className="text-xs text-slate-500 whitespace-nowrap font-medium hidden sm:inline">
                    {totalOrders > 0 ? ((currentPage - 1) * effectivePageSize) + 1 : 0}-{Math.min(currentPage * effectivePageSize, totalOrders)} of {totalOrders}
                  </span>
                </div>

                <div className="flex items-center gap-3">
                  <button
                    onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                    disabled={currentPage === 1}
                    className="p-1.5 border border-slate-300 rounded-md bg-white disabled:opacity-50 disabled:cursor-not-allowed hover:bg-slate-50 transition-colors flex items-center justify-center text-primary"
                  >
                    <ChevronLeft size={16} strokeWidth={2.5} />
                  </button>
                  <div className="flex items-center text-xs font-semibold text-slate-600">
                    Page {currentPage} of {totalPages || 1}
                  </div>
                  <button
                    onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                    disabled={currentPage === Math.max(1, totalPages)}
                    className="p-1.5 border border-slate-300 rounded-md bg-white disabled:opacity-50 disabled:cursor-not-allowed hover:bg-slate-50 transition-colors flex items-center justify-center text-primary"
                  >
                    <ChevronRight size={16} strokeWidth={2.5} />
                  </button>
                </div>
              </div>
            )}
          </div>

          <OrderModal isOpen={modalOpen} onClose={handleCloseModal}
            user={user} onSuccess={loadData} editingOrder={editingOrder}
            products={products} godowns={godowns} customers={customers}
            ranks={ranks} productGroups={productGroups}
            onImportProducts={(product) => setProducts(prev => [...prev, product])}
            onImportCustomers={(customer) => setCustomers(prev => [...prev, customer])} />

          <BulkOrderProductsModal
            isOpen={bulkModalOpen}
            onClose={() => setBulkModalOpen(false)}
            user={user}
            products={products}
            godowns={godowns}
            customers={customers}
            ranks={ranks}
            productGroups={productGroups}
            onImportProducts={(product) => setProducts(prev => [...prev, product])}
            onImportCustomers={(customer) => setCustomers(prev => [...prev, customer])}
            onSuccess={loadData}
          />
        </div>
      )}

      {activeTab === 'smart-dispatch' && (
        <div className="flex flex-col flex-1">
          <SmartDispatchPlanning godowns={godowns} user={user} onDispatched={loadData} />
        </div>
      )}

      {activeTab === 'production-planning' && (
        <div className="flex flex-col flex-1">
          <ProductionPlanning godowns={godowns} products={products} user={user} onProductionSaved={loadData} />
        </div>
      )}

      {activeTab === 'dispatch-planning' && (
        <div className="flex flex-col flex-1">
          <DispatchPlanningTable godowns={godowns} searchTerm={searchTerm} dispatchFilter={dispatchFilter}
            onSearchChange={setSearchTerm} onFilterChange={setDispatchFilter}
            onSave={loadData} user={user} products={products} customers={customers}
            ranks={ranks} productGroups={productGroups}
            onImportProducts={(product) => setProducts(prev => [...prev, product])}
            onImportCustomers={(customer) => setCustomers(prev => [...prev, customer])} />
        </div>
      )}

      {activeTab === 'dispatch-completed' && (
        <div className="flex flex-col flex-1">
          <DispatchCompletedTable searchTerm={searchTerm} onSearchChange={setSearchTerm} completeFilter={completeFilter} onFilterChange={setCompleteFilter} onSave={loadData} products={products} godowns={godowns} user={user} />
        </div>
      )}

      {activeTab === 'inform-after-dispatch' && (
        <div className="flex flex-col gap-3 flex-1">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 shrink-0">
            <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3">
              <div className="relative w-full md:w-72">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 z-10" size={18} />
                <Input type="text" placeholder="Search dispatch plans..." className="pl-9 h-9 text-xs"
                  value={searchTerm} onChange={(e) => setSearchTerm(e.target.value)} />
              </div>
              <div className="flex items-center gap-1 bg-slate-100 rounded-lg p-1">
                {[
                  { id: 'pending', label: 'Pending' },
                  { id: 'informed', label: 'Informed' },
                ].map(f => (
                  <button key={f.id} onClick={() => setAfterFilter(f.id)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-all ${
                      afterFilter === f.id
                        ? 'bg-white text-slate-800 shadow-sm'
                        : 'text-slate-500 hover:text-slate-700'
                    }`}>
                    {f.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <InformAfterDispatchTable searchTerm={searchTerm} afterFilter={afterFilter} onSave={loadData} />
        </div>
      )}

      {activeTab === 'skip-delivered' && (
        <div className="flex flex-col gap-3 flex-1">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 shrink-0">
            <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3">
              <div className="relative w-full md:w-72">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 z-10" size={18} />
                <Input type="text" placeholder="Search items..." className="pl-9 h-9 text-xs"
                  value={searchTerm} onChange={(e) => setSearchTerm(e.target.value)} />
              </div>
              <div className="flex items-center gap-1 bg-slate-100 rounded-lg p-1">
                {[
                  { id: 'pending', label: 'Pending' },
                  { id: 'partial', label: 'Partial' },
                  { id: 'skip-done', label: 'Skip Done' },
                ].map(f => (
                  <button key={f.id} onClick={() => setSkipFilter(f.id)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-all ${
                      skipFilter === f.id
                        ? 'bg-white text-slate-800 shadow-sm'
                        : 'text-slate-500 hover:text-slate-700'
                    }`}>
                    {f.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <SkipDeliveredTable searchTerm={searchTerm} skipFilter={skipFilter} onSave={loadData} products={products} godowns={godowns} user={user} customers={customers} />
        </div>
      )}
      </div>
      )}
    </div>
  );
};

export default Sales;
