import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { BarChart3, Package, Warehouse, Truck, Store, Users, ChevronLeft, ChevronRight, Search, Download, FileText, Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { getDashboardData, getGodownSummary } from '../../services/dashboardService';
import { DatePicker } from '@/components/ui/date-picker';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import GodownSummaryTable from './components/GodownSummaryTable';
import GodownProductsModal from './components/GodownProductsModal';
import ProductStockCard from './components/ProductStockCard';
import TransportGodownStock from './components/TransportGodownStock';
import VendorDashboard from './components/VendorDashboard';
import SalesDashboard from './components/SalesDashboard';
import { exportStockReport } from './exportStockReport';
import FormatMenu from '@/components/FormatMenu';
import { exportStockPdf } from './exportStockPdf';
import DataTable from '@/components/DataTable';
import { TabSwitcher } from '@/components/StandardButtons';
import useAuthStore from '../../store/authStore';
import { resolvePageSize } from '@/lib/pagination';

const PAGE_SIZE_OPTIONS = [50, 100, 200];

const DASHBOARD_TABS = [
  { id: 'live', label: 'Godown Live Stock', icon: Warehouse },
  { id: 'transport', label: 'Transport Godown Stock', icon: Truck },
  { id: 'vendor', label: 'Vendor Dashboard', icon: Store },
  { id: 'sales', label: 'Sales Dashboard', icon: Users },
];

const LiveStockDashboard = () => {
  const { user } = useAuthStore();
  const roleUpper = String(user?.role || '').trim().toUpperCase();
  const isSuperAdmin = roleUpper === 'SUPER ADMIN' || roleUpper === 'SUPER_ADMIN' || roleUpper === 'SUPERADMIN';

  const visibleTabs = useMemo(() => {
    if (isSuperAdmin) return DASHBOARD_TABS;
    const allowedTabs = user?.tab_access?.['live-stock-dashboard'];
    if (allowedTabs === undefined) return DASHBOARD_TABS;
    return DASHBOARD_TABS.filter(tab => allowedTabs.includes(tab.id));
  }, [user, isSuperAdmin]);

  const [activeView, setActiveView] = useState('live'); // 'live' | 'transport' | 'vendor' | 'sales'

  const currentView = visibleTabs.some(t => t.id === activeView)
    ? activeView
    : (visibleTabs[0]?.id || 'live');

  useEffect(() => {
    if (visibleTabs.length > 0 && !visibleTabs.some(t => t.id === activeView)) {
      setActiveView(visibleTabs[0].id);
    }
  }, [visibleTabs, activeView]);
  const [date, setDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [data, setData] = useState([]);
  const [summaryData, setSummaryData] = useState({ godowns: [], totals: { opening: 0, stockIn: 0, stockOut: 0, closing: 0 } });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [retryTick, setRetryTick] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE_OPTIONS[0]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchQuery.trim()), 250);
    return () => clearTimeout(t);
  }, [searchQuery]);
  const [exporting, setExporting] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [godownTypeFilter, setGodownTypeFilter] = useState('Own');
  const abortRef = useRef(null);

  // Godown Summary row click -> popup with that godown's products. Uses the
  // same full product list as Export (every product, per-godown figures),
  // fetched once per date and reused for every godown clicked.
  const [selectedGodown, setSelectedGodown] = useState(null);
  const allProductsCacheRef = useRef({});
  const loadAllProducts = useCallback((forDate) => {
    if (!allProductsCacheRef.current[forDate]) {
      allProductsCacheRef.current[forDate] = getDashboardData(forDate, null, { all: true })
        .then(res => res.data)
        .catch(err => { delete allProductsCacheRef.current[forDate]; throw err; });
    }
    return allProductsCacheRef.current[forDate];
  }, []);

  const effectivePageSize = resolvePageSize(pageSize, totalCount, PAGE_SIZE_OPTIONS);

  useEffect(() => {
    if (currentView !== 'live') return;
    if (visibleTabs.length > 0 && !visibleTabs.some(t => t.id === 'live')) {
      setLoading(false);
      return;
    }
    abortRef.current?.abort();
    // Fresh dashboard load — drop cached popup data so it isn't stale.
    allProductsCacheRef.current = {};
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setLoadError(null);
    Promise.all([
      getGodownSummary(date, controller.signal),
      getDashboardData(date, controller.signal, {
        page: currentPage,
        pageSize: effectivePageSize,
        search: debouncedSearch || undefined,
      }),
    ])
      .then(([summary, dashboard]) => {
        if (!controller.signal.aborted) {
          setSummaryData(summary);
          setData(dashboard.data);
          setTotalCount(dashboard.total);
          setLoadError(null);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (err.name === 'AbortError' || err.message?.toLowerCase().includes('abort')) return;
        console.error('Failed to load dashboard:', err);
        toast.error('Failed to load dashboard');
        if (!controller.signal.aborted) {
          setLoadError(err?.message || 'Failed to load dashboard data.');
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [date, debouncedSearch, currentPage, effectivePageSize, visibleTabs, currentView, retryTick]);

  const today = new Date().toISOString().split('T')[0];

  const handleDateChange = (e) => {
    setDate(e.target.value);
    setCurrentPage(1);
  };

  const handlePrevDay = () => {
    const d = new Date(date);
    d.setDate(d.getDate() - 1);
    setDate(d.toISOString().split('T')[0]);
    setCurrentPage(1);
  };

  const handleNextDay = () => {
    const d = new Date(date);
    d.setDate(d.getDate() + 1);
    const newDate = d.toISOString().split('T')[0];
    if (newDate > today) return;
    setDate(newDate);
    setCurrentPage(1);
  };

  const handleSearchChange = (e) => {
    setSearchQuery(e.target.value);
    setCurrentPage(1);
  };

  const handlePageSizeChange = (newSize) => {
    setPageSize(newSize);
    setCurrentPage(1);
  };

  const trimmedSearch = searchQuery.trim();
  const totalPages = Math.max(1, Math.ceil(totalCount / effectivePageSize));
  const rangeStart = totalCount > 0 ? (currentPage - 1) * effectivePageSize + 1 : 0;
  const rangeEnd = Math.min(currentPage * effectivePageSize, totalCount);

  const handlePageChange = (newPage) => {
    if (newPage < 1 || newPage > totalPages) return;
    setCurrentPage(newPage);
  };

  const handleExportExcel = async (format = 'xlsx') => {
    setExporting(true);
    const t0 = performance.now();
    try {
      const result = await getDashboardData(date, null, { all: true });
      const t1 = performance.now();
      await exportStockReport(result.data, date, format);
      const t2 = performance.now();
      console.info(`[Excel export] fetch: ${(t1 - t0).toFixed(0)}ms, build+download: ${(t2 - t1).toFixed(0)}ms, total: ${(t2 - t0).toFixed(0)}ms`);
      toast.success(`${format === 'csv' ? 'CSV' : 'Excel'} exported successfully`);
    } catch (err) {
      toast.error('Failed to export data');
    }
    setExporting(false);
  };

  const handleExportPdf = async () => {
    setExportingPdf(true);
    const t0 = performance.now();
    try {
      const result = await getDashboardData(date, null, { all: true });
      const t1 = performance.now();
      await exportStockPdf(result.data, summaryData, date);
      const t2 = performance.now();
      console.info(`[PDF export] fetch: ${(t1 - t0).toFixed(0)}ms, build+handoff to print: ${(t2 - t1).toFixed(0)}ms, total: ${(t2 - t0).toFixed(0)}ms (the browser's own print dialog opens after this, outside our control)`);
      toast.success('PDF exported successfully');
    } catch (err) {
      console.error(err);
      toast.error('Failed to export PDF');
    }
    setExportingPdf(false);
  };

  const filteredData = useMemo(() => {
    if (!trimmedSearch) return data;
    return data.filter(p =>
      p.productName.toLowerCase().includes(trimmedSearch.toLowerCase())
    );
  }, [data, trimmedSearch]);

  const filteredSummaryGodowns = useMemo(() => {
    return summaryData.godowns.filter(g => (g.godownType || 'Own') === godownTypeFilter);
  }, [summaryData.godowns, godownTypeFilter]);

  const filteredSummaryTotals = useMemo(() => {
    return filteredSummaryGodowns.reduce((acc, g) => {
      if (g.isDirect) return acc;
      return {
        opening: acc.opening + (g.opening || 0),
        stockIn: acc.stockIn + (g.stockIn || 0),
        stockOut: acc.stockOut + (g.stockOut || 0),
        closing: acc.closing + (g.closing || 0),
      };
    }, { opening: 0, stockIn: 0, stockOut: 0, closing: 0 });
  }, [filteredSummaryGodowns]);

  const showSpinner = loading && data.length === 0;
  const showEmpty = !loading && data.length === 0 && !trimmedSearch;
  const showTables = !showSpinner && !showEmpty;

  return (
    <div className="flex flex-col gap-6 pb-8">
      {/* Top View Switcher Bar */}
      {visibleTabs.length > 0 && (
        <div className="flex justify-center w-full shrink-0">
          <TabSwitcher
            activeTab={currentView}
            onTabChange={setActiveView}
            tabs={visibleTabs.map(tab => {
              const Icon = tab.icon;
              return {
                id: tab.id,
                label: (
                  <div className="flex items-center gap-2">
                    <Icon size={15} />
                    <span>{tab.label}</span>
                  </div>
                ),
              };
            })}
          />
        </div>
      )}

      {visibleTabs.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200 p-12 text-center">
          <div className="w-16 h-16 rounded-2xl bg-slate-50 flex items-center justify-center mx-auto mb-4 border border-slate-100">
            <BarChart3 size={32} className="text-slate-300" />
          </div>
          <h3 className="text-base font-semibold text-slate-600 mb-1">No Tabs Available</h3>
          <p className="text-sm text-slate-400">You don't have access to any Live Stock Dashboard tabs. Contact your administrator.</p>
        </div>
      ) : currentView === 'vendor' ? (
        <VendorDashboard />
      ) : currentView === 'sales' ? (
        <SalesDashboard />
      ) : currentView === 'transport' ? (
        <TransportGodownStock />
      ) : (
        <>
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden shrink-0">
            <div className="px-4 sm:px-5 py-3 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
              {/* Left: title + Own/Transporter segmented toggle */}
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-3">
                  <div className="bg-primary/10 p-2 rounded-lg">
                    <Warehouse size={18} className="text-primary" />
                  </div>
                  <h3 className="font-semibold text-slate-800 text-lg whitespace-nowrap">Godown Summary</h3>
                </div>

                <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200 shrink-0">
                  {['Own', 'Transporter'].map(type => (
                    <button key={type} type="button" onClick={() => setGodownTypeFilter(type)}
                      className={`px-3 h-8 text-xs font-medium rounded-md transition-all ${
                        godownTypeFilter === type ? 'bg-white text-primary shadow-xs' : 'text-slate-500 hover:text-slate-800'
                      }`}>
                      {type}
                    </button>
                  ))}
                </div>
              </div>

              {/* Right: total badge, date navigation, search — all h-9 */}
              <div className="flex flex-wrap items-center gap-2 w-full lg:w-auto">
                {data.length > 0 && (
                  <div className="flex items-center gap-2 px-3 h-9 bg-blue-50 border border-blue-200 rounded-lg shrink-0">
                    <span className="text-xs text-blue-600 font-medium whitespace-nowrap">Total Closing:</span>
                    {/* Always the combined Own + Transporter total, regardless of the type filter below */}
                    <span className="text-sm font-bold text-blue-700">{summaryData.totals.closing.toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>
                  </div>
                )}

                <div className="flex items-center gap-1 shrink-0">
                  <Button variant="outline" size="icon" onClick={handlePrevDay} title="Previous day" className="size-9 shrink-0">
                    <ChevronLeft size={16} />
                  </Button>
                  <div className="w-36">
                    <DatePicker value={date} onChange={handleDateChange} className="w-full h-9 text-sm" />
                  </div>
                  <Button variant="outline" size="icon" onClick={handleNextDay} disabled={date === today} title="Next day" className="size-9 shrink-0">
                    <ChevronRight size={16} />
                  </Button>
                </div>

                <div className="relative flex-1 min-w-[160px] lg:flex-none lg:w-52">
                  <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                  <Input
                    placeholder="Search products..."
                    value={searchQuery}
                    onChange={handleSearchChange}
                    className="pl-8 h-9 w-full"
                  />
                </div>
              </div>
            </div>

            {showSpinner ? (
              <div className="p-12 text-center">
                <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-primary mx-auto mb-3"></div>
                <p className="text-sm text-slate-400">Loading dashboard data...</p>
              </div>
            ) : loadError && data.length === 0 ? (
              <div className="p-12 text-center">
                <div className="w-16 h-16 rounded-2xl bg-red-50 flex items-center justify-center mx-auto mb-4 border border-red-100">
                  <BarChart3 size={32} className="text-red-300" />
                </div>
                <h3 className="text-base font-semibold text-slate-700 mb-1">Failed to load dashboard</h3>
                <p className="text-sm text-slate-400 mb-4">{loadError}</p>
                <Button variant="outline" size="sm" onClick={() => setRetryTick(t => t + 1)}>
                  Retry
                </Button>
              </div>
            ) : showEmpty ? (
              <div className="p-12 text-center">
                <div className="w-16 h-16 rounded-2xl bg-slate-50 flex items-center justify-center mx-auto mb-4 border border-slate-100">
                  <BarChart3 size={32} className="text-slate-300" />
                </div>
                <h3 className="text-base font-semibold text-slate-600 mb-1">No Data Available</h3>
                <p className="text-sm text-slate-400">Add products and transactions to see stock data here.</p>
              </div>
            ) : (
              <GodownSummaryTable godowns={filteredSummaryGodowns} totals={filteredSummaryTotals} onGodownClick={setSelectedGodown} />
            )}
          </div>

          {showTables && (
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-4 sm:px-5 py-3 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-3">
                    <div className="bg-primary/10 p-2 rounded-lg">
                      <Package size={18} className="text-primary" />
                    </div>
                    <h3 className="font-semibold text-slate-800 text-lg whitespace-nowrap">Product-wise Breakdown</h3>
                  </div>
                  <div
                    className="flex items-center gap-2 px-3 h-9 bg-blue-50 border border-blue-200 rounded-lg shrink-0 whitespace-nowrap"
                    title="Sum across every product and godown — not just the rows on this page. Matches the Godown Summary total above."
                  >
                    <span className="text-xs text-blue-600 font-medium">Total Closing (All Products):</span>
                    <span className="text-sm font-bold text-blue-700">{summaryData.totals.closing.toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 w-full lg:w-auto">
                  <FormatMenu onSelect={handleExportExcel} disabled={exporting || exportingPdf}>
                  <button
                    type="button"
                    disabled={exporting || exportingPdf}
                    title="Export all products to Excel or CSV"
                    className="flex items-center gap-1.5 px-3 h-9 text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg hover:bg-emerald-100 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                  >
                    {exporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
                    Export Excel / CSV
                  </button>
                  </FormatMenu>
                  <button
                    type="button"
                    onClick={handleExportPdf}
                    disabled={exporting || exportingPdf}
                    title="Export all products to PDF (Landscape)"
                    className="flex items-center gap-1.5 px-3 h-9 text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-lg hover:bg-rose-100 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                  >
                    {exportingPdf ? <Loader2 size={14} className="animate-spin" /> : <FileText size={14} />}
                    Export PDF
                  </button>
                  <div className="relative flex-1 min-w-[160px] lg:flex-none lg:w-52">
                    <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                    <Input
                      placeholder="Search products..."
                      value={searchQuery}
                      onChange={handleSearchChange}
                      className="pl-8 h-9 w-full"
                    />
                  </div>
                </div>
              </div>
              <div className="flex flex-col">
                <DataTable
                  headers={[
                    { label: 'Product Name', className: 'text-center' },
                    { label: 'Unit', className: 'text-center' },
                    { label: 'Opening', className: 'text-center' },
                    { label: 'Stock In', className: 'text-center !text-green-600' },
                    { label: 'Stock Out', className: 'text-center !text-red-500' },
                    { label: 'Closing', className: 'text-center !text-primary' },
                    { label: 'Current Stock', className: 'text-center !text-slate-900' }
                  ]}
                  data={filteredData}
                  renderRow={(product) => <ProductStockCard key={product.productId} product={product} />}
                  renderCard={(product) => (
                    <div key={product.productId} className="bg-white p-3 rounded-xl border border-slate-200 shadow-sm">
                      <div className="font-semibold text-slate-800">{product.productName}</div>
                      <div className="text-sm text-slate-500 mt-1 flex justify-between">
                        <span>Closing: {product.totals?.closing || 0}</span>
                        <span className="text-primary font-medium">{product.unit}</span>
                      </div>
                    </div>
                  )}
                  currentPage={currentPage}
                  totalPages={totalPages}
                  itemsPerPage={pageSize}
                  onPageChange={handlePageChange}
                  onItemsPerPageChange={handlePageSizeChange}
                  totalResults={totalCount}
                  itemsPerPageOptions={PAGE_SIZE_OPTIONS}
                  minWidth="800px"
                />
              </div>
            </div>
          )}
        </>
      )}

      <GodownProductsModal
        godown={selectedGodown}
        date={date}
        loadAllProducts={loadAllProducts}
        onClose={() => setSelectedGodown(null)}
      />
    </div>
  );
};

export default LiveStockDashboard;
