import { useState, useEffect, useMemo } from 'react';
import {
  Users,
  Search,
  Download,
  FileText,
  RotateCw,
  Package,
  Clock,
  CheckCircle2,
  Truck,
  TrendingUp,
  ChevronDown,
  Layers,
} from 'lucide-react';
import toast from 'react-hot-toast';
import ExcelJS from 'exceljs';
import FormatMenu from '@/components/FormatMenu';
import { downloadExcelJsWorkbook } from '@/lib/spreadsheetIO';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { getCustomerDashboardData, getProductCurrentStockAndTransit } from '../../../services/salesService';
import { getAllCustomers } from '../../../services/customerService';
import { getAllRanks } from '../../../services/rankService';
import { getAllPricingGroups } from '../../../services/pricingService';
import { resolveCustomerTier } from '../../../lib/pricingCategoryHelper';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Dropdown } from '@/components/ui/dropdown';
import TableScrollSync from '@/components/TableScrollSync';

/**
 * Format date in DD-MMM-YY (e.g. "20-Aug-26") matching user's Excel screenshot
 */
const formatDisplayDate = (dateStr) => {
  if (!dateStr || dateStr === '—') return '—';
  try {
    let s = String(dateStr).trim();
    if (/^\d{2}[\/-]\d{2}[\/-]\d{4}$/.test(s)) {
      const [d, m, y] = s.split(/[\/-]/);
      s = `${y}-${m}-${d}`;
    }
    const d = new Date(s);
    if (isNaN(d.getTime())) return dateStr;
    const day = String(d.getDate()).padStart(2, '0');
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const month = months[d.getMonth()];
    const year = String(d.getFullYear()).slice(-2);
    return `${day}-${month}-${year}`;
  } catch {
    return dateStr;
  }
};

/**
 * Format rate number: 1.68 -> "1.68", 174 -> "174", 1.7 -> "1.70"
 */
const formatRate = (val) => {
  if (val === null || val === undefined || val === '' || isNaN(Number(val))) return '—';
  const num = Number(val);
  if (Number.isInteger(num)) {
    return num.toLocaleString('en-IN');
  }
  return num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

/**
 * Format quantity number
 */
const formatQty = (val) => {
  if (val === null || val === undefined || val === '' || isNaN(Number(val))) return '0';
  return Number(val).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
};

const ALL_CUSTOMERS = '__all__';

const SalesDashboard = () => {
  const [data, setData] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [ranks, setRanks] = useState([]);
  const [productGroups, setProductGroups] = useState([]);
  const [loading, setLoading] = useState(true);
  const [stockLoading, setStockLoading] = useState(false);
  const [exportingExcel, setExportingExcel] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);

  // Selected customer & group filter
  const [selectedCustomerId, setSelectedCustomerId] = useState(ALL_CUSTOMERS);
  const [selectedGroupId, setSelectedGroupId] = useState('all');
  const [itemSearch, setItemSearch] = useState('');

  // Stock & transit maps for customer's items: { [productId]: number }
  const [stockMap, setStockMap] = useState({});
  const [transitMap, setTransitMap] = useState({});
  const [transitDateMap, setTransitDateMap] = useState({});

  useEffect(() => {
    loadAllMasterData();
  }, []);

  const loadAllMasterData = async () => {
    setLoading(true);
    try {
      const [orderRows, custList, rankList, groupList] = await Promise.all([
        getCustomerDashboardData().catch((err) => {
          console.error('Failed to load dashboard data:', err);
          return [];
        }),
        getAllCustomers().catch((err) => {
          console.error('Failed to load customers:', err);
          return [];
        }),
        getAllRanks().catch((err) => {
          console.error('Failed to load ranks:', err);
          return [];
        }),
        getAllPricingGroups().catch((err) => {
          console.error('Failed to load product groups:', err);
          return [];
        }),
      ]);

      setData(orderRows || []);
      setCustomers(custList || []);
      setRanks(rankList || []);
      setProductGroups(groupList || []);
    } catch (err) {
      console.error('Error loading master data:', err);
      toast.error('Failed to load sales dashboard data');
    } finally {
      setLoading(false);
    }
  };

  // Sort all customers alphabetically
  const sortedCustomers = useMemo(() => {
    if (!customers || customers.length === 0) return [];
    return [...customers]
      .filter((c) => c.customer_id && c.name)
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  }, [customers]);

  // Clear selection if selected customer is no longer valid
  useEffect(() => {
    if (selectedCustomerId && selectedCustomerId !== ALL_CUSTOMERS && sortedCustomers.length > 0) {
      const exists = sortedCustomers.some((c) => c.customer_id === selectedCustomerId);
      if (!exists) {
        setSelectedCustomerId(ALL_CUSTOMERS);
      }
    }
  }, [sortedCustomers, selectedCustomerId]);

  const isAllCustomers = selectedCustomerId === ALL_CUSTOMERS;

  // Resolve current active customer object
  const currentCustomer = useMemo(() => {
    if (!selectedCustomerId || selectedCustomerId === ALL_CUSTOMERS) return null;
    return (
      sortedCustomers.find(
        (c) => c.customer_id === selectedCustomerId || c.name?.toLowerCase() === selectedCustomerId.toLowerCase()
      ) || null
    );
  }, [sortedCustomers, selectedCustomerId]);

  // Customer Rank label (e.g. "A+", "A", "B", etc.)
  const customerRank = useMemo(() => {
    if (!currentCustomer) return '—';
    const rankName = currentCustomer.ranks?.rank_name || currentCustomer.rank_name;
    return rankName || '—';
  }, [currentCustomer]);

  // Customer's order rows
  const customerRows = useMemo(() => {
    if (isAllCustomers) return data;
    if (!currentCustomer) return [];
    return data.filter(
      (r) =>
        r.customerId === currentCustomer.customer_id ||
        (r.customerName && r.customerName.toLowerCase() === currentCustomer.name?.toLowerCase())
    );
  }, [data, currentCustomer, isAllCustomers]);

  // Fetch Current Stock and In Transit whenever the customer's items change
  useEffect(() => {
    const productIds = Array.from(new Set(customerRows.map((r) => r.productId).filter(Boolean)));
    if (productIds.length === 0) {
      setStockMap({});
      setTransitMap({});
      setTransitDateMap({});
      return;
    }

    let isMounted = true;
    setStockLoading(true);
    getProductCurrentStockAndTransit(productIds)
      .then((res) => {
        if (isMounted) {
          setStockMap(res.stockMap || {});
          setTransitMap(res.transitMap || {});
          setTransitDateMap(res.transitDateMap || {});
        }
      })
      .catch((err) => {
        console.error('Failed to fetch stock/transit:', err);
      })
      .finally(() => {
        if (isMounted) setStockLoading(false);
      });

    return () => {
      isMounted = false;
    };
  }, [customerRows]);

  // 1. LEFT TABLE: Ordered History (Items Purchased Details)
  // Columns: Item Name | Last Delivered | Last Rate | Category Rate | Current Stock | In Transit (with Date)
  const orderedHistoryItems = useMemo(() => {
    if (customerRows.length === 0) return [];

    const itemMap = new Map();

    for (const r of customerRows) {
      const pid = r.productId || r.productName;
      if (!itemMap.has(pid)) {
        itemMap.set(pid, {
          productId: r.productId,
          productName: r.productName,
          unit: r.unit,
          groupId: r.groupId,
          groupName: r.groupName,
          rankRates: r.rankRates,
          lastDeliveredDate: r.lastDeliveredDate || '—',
          lastRate: r.unitPrice,
          latestOrderDate: r.orderDate || '',
        });
      }

      const existing = itemMap.get(pid);

      // Track latest delivery date
      if (r.lastDeliveredDate && r.lastDeliveredDate !== '—') {
        if (
          existing.lastDeliveredDate === '—' ||
          new Date(r.lastDeliveredDate) > new Date(existing.lastDeliveredDate)
        ) {
          existing.lastDeliveredDate = r.lastDeliveredDate;
        }
      }

      // Track latest order rate
      if (r.orderDate && r.orderDate !== '—') {
        if (!existing.latestOrderDate || new Date(r.orderDate) >= new Date(existing.latestOrderDate)) {
          existing.latestOrderDate = r.orderDate;
          existing.lastRate = r.unitPrice;
        }
      }
    }

    // Resolve Category Rate, Stock, and In Transit for each distinct item
    const results = Array.from(itemMap.values()).map((it) => {
      // Find matching group to get rank rates
      const grp =
        productGroups.find(
          (g) =>
            (it.groupId && g.group_id === it.groupId) ||
            (it.groupName && g.group_name?.toLowerCase() === it.groupName?.toLowerCase())
        ) || it.product?.product_groups;

      const groupRates = grp?.rank_rates || it.rankRates || {};

      // Resolve category rate for customer's rank
      let catRate = null;
      if (groupRates && typeof groupRates === 'object') {
        // 1. Exact match (e.g. "A+", "A", "B")
        if (customerRank && groupRates[customerRank] !== undefined) {
          catRate = groupRates[customerRank];
        } else {
          // 2. Fallback to base tier (e.g. "A+" -> "A")
          const tier = resolveCustomerTier(currentCustomer);
          if (tier && groupRates[tier] !== undefined) {
            catRate = groupRates[tier];
          }
        }
      }

      const cStock = stockMap[it.productId] ?? 0;
      const inTra = transitMap[it.productId] ?? 0;
      const inTraDate = transitDateMap[it.productId] || null;

      return {
        ...it,
        categoryRate: catRate,
        currentStock: cStock,
        inTransit: inTra,
        inTransitDate: inTraDate,
      };
    });

    results.sort((a, b) => a.productName.localeCompare(b.productName));

    if (itemSearch.trim()) {
      const q = itemSearch.toLowerCase().trim();
      return results.filter((it) => it.productName.toLowerCase().includes(q));
    }

    return results;
  }, [customerRows, productGroups, customerRank, currentCustomer, stockMap, transitMap, transitDateMap, itemSearch]);

  // Product groups that the currently active customer has actually purchased
  const customerPurchasedGroups = useMemo(() => {
    if (!customerRows || customerRows.length === 0) return [];

    const groupMap = new Map();

    for (const r of customerRows) {
      const gId = r.groupId;
      const gName = r.groupName;
      if (!gId && !gName) continue;

      const key = gId || gName?.toLowerCase();
      if (!groupMap.has(key)) {
        const matched = productGroups.find(
          (g) =>
            (gId && g.group_id === gId) ||
            (gName && g.group_name?.toLowerCase() === gName?.toLowerCase())
        );

        groupMap.set(key, {
          group_id: gId || matched?.group_id || key,
          group_name: gName || matched?.group_name || 'Group',
          rank_rates: matched?.rank_rates || r.rankRates || {},
        });
      }
    }

    return Array.from(groupMap.values()).sort((a, b) =>
      (a.group_name || '').localeCompare(b.group_name || '')
    );
  }, [customerRows, productGroups]);

  // All product groups sorted alphabetically (for the dropdown)
  const sortedProductGroups = useMemo(() => {
    if (!productGroups || productGroups.length === 0) return [];
    return [...productGroups]
      .filter((g) => g.group_id && g.group_name)
      .sort((a, b) => (a.group_name || '').localeCompare(b.group_name || ''));
  }, [productGroups]);

  // Reset selectedGroupId to 'all' when customer changes
  useEffect(() => {
    setSelectedGroupId('all');
  }, [selectedCustomerId]);

  // Ensure selectedGroupId is valid
  useEffect(() => {
    if (selectedGroupId !== 'all') {
      const isValid = sortedProductGroups.some((g) => g.group_id === selectedGroupId);
      if (!isValid) {
        setSelectedGroupId('all');
      }
    }
  }, [sortedProductGroups, selectedGroupId]);

  // Groups to display in the New Item Price table:
  // Shows ONLY the customer's purchased groups by default (or the specifically selected group from dropdown),
  // NEVER displays all product groups on the page!
  const groupsToDisplay = useMemo(() => {
    if (!selectedGroupId || selectedGroupId === 'all') {
      // In "All Customers" mode nearly every group gets listed, and most have
      // no rates set — show only groups that actually have a rate.
      if (isAllCustomers) {
        return customerPurchasedGroups.filter((g) =>
          Object.values(g.rank_rates || {}).some((v) => v !== null && v !== undefined && v !== '')
        );
      }
      return customerPurchasedGroups;
    }
    return sortedProductGroups.filter((g) => g.group_id === selectedGroupId);
  }, [customerPurchasedGroups, sortedProductGroups, selectedGroupId, isAllCustomers]);

  // 2. RIGHT TABLE: Pending Orders
  // Columns: Item Name | Or Date | Qty | Rate
  const pendingOrders = useMemo(() => {
    if (customerRows.length === 0) return [];

    let filtered = customerRows.filter((r) => Number(r.pendingQty || 0) > 0);

    // Group filter from the "New Item Price" widget dropdown
    if (selectedGroupId && selectedGroupId !== 'all') {
      const selectedGrp = sortedProductGroups.find((g) => g.group_id === selectedGroupId);
      filtered = filtered.filter((r) => {
        if (r.groupId && r.groupId === selectedGroupId) return true;
        if (selectedGrp && r.groupName && selectedGrp.group_name && r.groupName.toLowerCase() === selectedGrp.group_name.toLowerCase()) return true;
        return false;
      });
    }

    // Sort by order date descending
    filtered.sort((a, b) => {
      const dateA = a.orderDate || '';
      const dateB = b.orderDate || '';
      return dateB.localeCompare(dateA);
    });

    return filtered;
  }, [customerRows, selectedGroupId, sortedProductGroups]);

  // Display ranks for New Item Price header (A, B, C, D, E...)
  const displayRanks = useMemo(() => {
    if (ranks && ranks.length > 0) return ranks;
    return [{ rank_name: 'A' }, { rank_name: 'B' }, { rank_name: 'C' }];
  }, [ranks]);

  // ─── Export to Excel ─────────────────────────────────────────────────────────
  const handleExportExcel = async (format = 'xlsx') => {
    if (!currentCustomer && !isAllCustomers) {
      toast.error('Please select a customer first');
      return;
    }
    const exportName = isAllCustomers ? 'All Customers' : currentCustomer.name;

    try {
      setExportingExcel(true);
      const workbook = new ExcelJS.Workbook();
      workbook.creator = 'VPR Systems';
      workbook.created = new Date();

      // Sheet 1: Ordered History
      const wsHistory = workbook.addWorksheet('Ordered History');
      wsHistory.addRow(isAllCustomers ? ['Customer: All Customers'] : [`Customer: ${exportName}`, `Rank: ${customerRank}`]);
      wsHistory.addRow([]);
      wsHistory.addRow([
        'Item Name', 'Last Delivered', 'Last Rate (₹)',
        ...(isAllCustomers ? [] : ['Category Rate (₹)']),
        'Current Stock', 'In Transit Qty', 'In Transit Date',
      ]);

      orderedHistoryItems.forEach((it) => {
        wsHistory.addRow([
          it.productName,
          formatDisplayDate(it.lastDeliveredDate),
          it.lastRate ? Number(it.lastRate) : '—',
          ...(isAllCustomers ? [] : [it.categoryRate ? Number(it.categoryRate) : '—']),
          Number(it.currentStock || 0),
          Number(it.inTransit || 0),
          it.inTransitDate ? formatDisplayDate(it.inTransitDate) : '—',
        ]);
      });

      // Sheet 2: Pending Orders
      const wsPending = workbook.addWorksheet('Pending Orders');
      wsPending.addRow([`Customer: ${exportName}`, `Pending Orders Count: ${pendingOrders.length}`]);
      wsPending.addRow([]);
      wsPending.addRow([...(isAllCustomers ? ['Customer'] : []), 'Item Name', 'Or Date', 'Qty', 'Rate (₹)']);

      pendingOrders.forEach((po) => {
        wsPending.addRow([
          ...(isAllCustomers ? [po.customerName || '—'] : []),
          po.productName,
          formatDisplayDate(po.orderDate),
          Number(po.pendingQty || 0),
          Number(po.unitPrice || 0),
        ]);
      });

      await downloadExcelJsWorkbook(
        workbook,
        `${exportName.replace(/[^a-z0-9]/gi, '_')}_Sales_Dashboard`,
        format,
      );
      toast.success(`Excel exported successfully`);
    } catch (err) {
      console.error('Excel export error:', err);
      toast.error('Failed to export Excel');
    } finally {
      setExportingExcel(false);
    }
  };

  // ─── Export to PDF ───────────────────────────────────────────────────────────
  const handleExportPdf = () => {
    if (!currentCustomer && !isAllCustomers) {
      toast.error('Please select a customer first');
      return;
    }
    const exportName = isAllCustomers ? 'All Customers' : currentCustomer.name;

    try {
      setExportingPdf(true);
      const doc = new jsPDF('landscape');

      doc.setFontSize(14);
      doc.setTextColor(33, 37, 41);
      doc.text(isAllCustomers ? 'Customer: All Customers' : `Customer: ${exportName} (Rank: ${customerRank})`, 14, 14);

      doc.setFontSize(10);
      doc.setTextColor(100);
      doc.text(`Generated on: ${new Date().toLocaleDateString('en-IN')}`, 14, 20);

      // Table 1: Ordered History
      doc.setFontSize(11);
      doc.setTextColor(20, 83, 45);
      doc.text('Ordered History (Purchased Items)', 14, 28);

      const historyData = orderedHistoryItems.map((it) => [
        it.productName,
        formatDisplayDate(it.lastDeliveredDate),
        it.lastRate ? `₹${formatRate(it.lastRate)}` : '—',
        ...(isAllCustomers ? [] : [it.categoryRate ? `₹${formatRate(it.categoryRate)}` : '—']),
        formatQty(it.currentStock),
        it.inTransit > 0
          ? `${formatQty(it.inTransit)}${it.inTransitDate ? ` (${formatDisplayDate(it.inTransitDate)})` : ''}`
          : '—',
      ]);

      autoTable(doc, {
        startY: 32,
        head: [['Item Name', 'Last Delivered', 'Last Rate', ...(isAllCustomers ? [] : ['Category Rate']), 'Current Stock', 'In Transit']],
        body: historyData,
        theme: 'grid',
        headStyles: { fillColor: [241, 245, 249], textColor: [30, 41, 59], fontStyle: 'bold' },
        styles: { fontSize: 8, cellPadding: 2 },
      });

      // Table 2: Pending Orders
      const nextY = doc.lastAutoTable ? doc.lastAutoTable.finalY + 10 : 100;
      doc.setFontSize(11);
      doc.setTextColor(30, 41, 59);
      doc.text('Pending Orders', 14, nextY);

      const pendingData = pendingOrders.map((po) => [
        ...(isAllCustomers ? [po.customerName || '—'] : []),
        po.productName,
        formatDisplayDate(po.orderDate),
        formatQty(po.pendingQty),
        po.unitPrice ? `₹${formatRate(po.unitPrice)}` : '—',
      ]);

      autoTable(doc, {
        startY: nextY + 4,
        head: [[...(isAllCustomers ? ['Customer'] : []), 'Item Name', 'Order Date', 'Qty', 'Rate']],
        body: pendingData,
        theme: 'grid',
        headStyles: { fillColor: [241, 245, 249], textColor: [30, 41, 59], fontStyle: 'bold' },
        styles: { fontSize: 8, cellPadding: 2 },
      });

      doc.save(`${exportName.replace(/[^a-z0-9]/gi, '_')}_Dashboard.pdf`);
      toast.success('PDF exported successfully');
    } catch (err) {
      console.error('PDF export error:', err);
      toast.error('Failed to export PDF');
    } finally {
      setExportingPdf(false);
    }
  };

  return (
    <div className="flex flex-col gap-3 font-sans pb-6 min-h-0">
      {/* ─── Top Control Bar: Customer Selector with Rank Badge ─────────────── */}
      <div className="bg-white rounded-xl border border-slate-200 p-3 shadow-xs flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3 shrink-0">
        {/* Left: Customer Dropdown with Rank Badge & Location (All customers) */}
        <div className="flex items-center gap-3 flex-wrap">
          <div className="w-64 sm:w-80">
            <Dropdown
              value={selectedCustomerId}
              onValueChange={(val) => {
                setSelectedCustomerId(val);
              }}
              options={[
                { value: ALL_CUSTOMERS, label: 'All Customers' },
                ...sortedCustomers.map((c) => ({
                  value: c.customer_id,
                  label: c.name,
                })),
              ]}
              placeholder={sortedCustomers.length === 0 ? "No customers found" : "Select Customer..."}
              searchPlaceholder="Search customer name..."
              className="h-9 bg-white text-slate-800 font-semibold text-xs sm:text-sm border-slate-200"
            />
          </div>

          {/* Clean Rank Badge */}
          {customerRank && customerRank !== '—' && (
            <div
              className="px-2.5 py-1 bg-slate-100 text-slate-700 font-semibold text-xs rounded-md border border-slate-200 flex items-center gap-1.5"
              title={`Customer Rank: ${customerRank}`}
            >
              <span className="text-[10px] uppercase tracking-wider text-slate-400 font-medium">Rank</span>
              <span className="text-slate-900 font-bold">{customerRank}</span>
            </div>
          )}

          {currentCustomer?.location && (
            <span className="text-xs text-slate-500 hidden sm:inline-block">
              Location: <strong className="text-slate-700 font-medium">{currentCustomer.location}</strong>
            </span>
          )}
        </div>

        {/* Right: Actions Bar (Search inside table, Refresh, Export) */}
        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          {/* Item filter input */}
          <div className="relative w-40 sm:w-48">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <Input
              value={itemSearch}
              onChange={(e) => setItemSearch(e.target.value)}
              placeholder="Search items..."
              className="h-8 pl-7.5 text-xs bg-slate-50 focus:bg-white"
            />
          </div>

          <Button
            variant="outline"
            size="sm"
            onClick={loadAllMasterData}
            disabled={loading}
            className="h-8 px-2.5 text-xs text-slate-600 hover:text-slate-900 cursor-pointer"
            title="Refresh Data"
          >
            <RotateCw size={13} className={`mr-1 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </Button>

          <FormatMenu onSelect={handleExportExcel} disabled={exportingExcel || (!currentCustomer && !isAllCustomers)}>
            <Button
              variant="outline"
              size="sm"
              disabled={exportingExcel || (!currentCustomer && !isAllCustomers)}
              className="h-8 px-2.5 text-xs text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border-emerald-200 cursor-pointer"
              title="Export Excel"
            >
              <Download size={13} className="mr-1" />
              Excel
            </Button>
          </FormatMenu>

          <Button
            variant="outline"
            size="sm"
            onClick={handleExportPdf}
            disabled={exportingPdf || (!currentCustomer && !isAllCustomers)}
            className="h-8 px-2.5 text-xs text-red-700 bg-red-50 hover:bg-red-100 border-red-200 cursor-pointer"
            title="Export PDF"
          >
            <FileText size={13} className="mr-1" />
            PDF
          </Button>
        </div>
      </div>

      {loading ? (
        <div className="p-16 text-center bg-white rounded-xl border border-slate-200 shadow-xs">
          <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-primary mx-auto mb-3"></div>
          <p className="text-xs text-slate-500 font-medium">Loading customer purchased details and pending orders...</p>
        </div>
      ) : !currentCustomer && !isAllCustomers ? (
        <div className="p-12 text-center bg-white rounded-xl border border-slate-200 shadow-xs">
          <Users size={40} className="mx-auto text-slate-300 mb-2" />
          <h3 className="text-sm font-semibold text-slate-700">No Customer Selected</h3>
          <p className="text-xs text-slate-400 mt-1 max-w-sm mx-auto">
            Please select a customer from the dropdown above to view their purchased item history and pending orders.
          </p>
        </div>
      ) : (
        /* ─── Main Two-Column Layout ───────── */
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 items-start">
          {/* ═══════════════════════════════════════════════════════════════ */}
          {/* LEFT PANEL (7 Cols): ORDERED HISTORY (Purchased Items)          */}
          {/* ═══════════════════════════════════════════════════════════════ */}
          <div className="lg:col-span-7 bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden flex flex-col">
            {/* Card Header */}
            <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between bg-white">
              <div className="flex items-center gap-2">
                <Package size={16} className="text-slate-500" />
                <h3 className="font-semibold text-slate-800 text-sm">Purchased Items History</h3>
              </div>
              <span className="text-xs bg-slate-100 text-slate-600 font-medium px-2 py-0.5 rounded-full">
                {orderedHistoryItems.length} {orderedHistoryItems.length === 1 ? 'item' : 'items'}
              </span>
            </div>

            {/* Table */}
            <TableScrollSync scrollClassName="max-h-[calc(100vh-300px)] min-h-[200px] overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 z-10">
                  <tr className="border-b border-slate-200 bg-slate-50 font-semibold text-slate-600">
                    <th className="px-3.5 py-2.5 text-left min-w-[170px]">Item Name</th>
                    <th className="px-3 py-2.5 text-center w-28 whitespace-nowrap">Last Delivered</th>
                    <th className="px-3 py-2.5 text-right w-20 whitespace-nowrap">Last Rate (₹)</th>
                    {!isAllCustomers && (
                      <th className="px-3 py-2.5 text-right w-24 whitespace-nowrap">Category Rate (₹)</th>
                    )}
                    <th className="px-3 py-2.5 text-center w-24 whitespace-nowrap">Current Stock</th>
                    <th className="px-3 py-2.5 text-center w-28 whitespace-nowrap">In Transit</th>
                  </tr>
                </thead>

                <tbody className="divide-y divide-slate-100 bg-white">
                  {orderedHistoryItems.length === 0 ? (
                    <tr>
                      <td colSpan={isAllCustomers ? 5 : 6} className="text-center py-10 text-slate-400 bg-slate-50/30">
                        No ordered history found{isAllCustomers ? '' : ' for this customer'}.
                      </td>
                    </tr>
                  ) : (
                    orderedHistoryItems.map((it, idx) => {
                      const hasStock = Number(it.currentStock || 0) > 0;
                      const hasTransit = Number(it.inTransit || 0) > 0;

                      return (
                        <tr
                          key={it.productId || idx}
                          className="hover:bg-slate-50/70 transition-colors text-[12px]"
                        >
                          {/* 1. Item Name */}
                          <td className="px-3.5 py-2.5 text-left font-medium text-slate-800">
                            {it.productName}
                          </td>

                          {/* 2. Last Delivered */}
                          <td className="px-3 py-2.5 text-center text-slate-500 whitespace-nowrap">
                            {formatDisplayDate(it.lastDeliveredDate)}
                          </td>

                          {/* 3. Last Rate */}
                          <td className="px-3 py-2.5 text-right text-slate-700 font-medium tabular-nums">
                            {formatRate(it.lastRate)}
                          </td>

                          {/* 4. Category Rate (only for a specific customer) */}
                          {!isAllCustomers && (
                            <td className="px-3 py-2.5 text-right text-slate-900 font-semibold tabular-nums">
                              {formatRate(it.categoryRate)}
                            </td>
                          )}

                          {/* 5. Current Stock */}
                          <td className="px-3 py-2.5 text-center tabular-nums">
                            {hasStock ? (
                              <span className="font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded text-[11px] border border-emerald-200/60">
                                {formatQty(it.currentStock)}
                              </span>
                            ) : (
                              <span className="text-slate-300 font-normal">0</span>
                            )}
                          </td>

                          {/* 6. In Transit (with Date) */}
                          <td className="px-3 py-2.5 text-center tabular-nums">
                            {hasTransit ? (
                              <div className="inline-flex flex-col items-center leading-tight">
                                <span className="font-semibold text-amber-700 bg-amber-50 px-2 py-0.5 rounded text-[11px] border border-amber-200/60">
                                  {formatQty(it.inTransit)}
                                </span>
                                {it.inTransitDate && (
                                  <span className="text-[10px] text-slate-500 font-medium mt-0.5 whitespace-nowrap">
                                    {formatDisplayDate(it.inTransitDate)}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="text-slate-300">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </TableScrollSync>

            {/* Table Footer */}
            <div className="px-3.5 py-2 border-t border-slate-100 bg-slate-50/50 flex items-center justify-between text-[11px] text-slate-500">
              <span>Total Purchased Items: <strong className="text-slate-700">{orderedHistoryItems.length}</strong></span>
              {stockLoading && <span className="text-blue-600 animate-pulse font-medium">Updating live stock...</span>}
            </div>
          </div>

          {/* ═══════════════════════════════════════════════════════════════ */}
          {/* RIGHT PANEL (5 Cols): NEW ITEM PRICE & PENDING ORDERS           */}
          {/* ═══════════════════════════════════════════════════════════════ */}
          <div className="lg:col-span-5 flex flex-col gap-3">
            {/* ─── 1. New Item Price Widget (Shows All Product Groups) ─── */}
            <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
              <div className="px-4 py-2.5 border-b border-slate-100 flex items-center justify-between gap-2 bg-white">
                <div className="flex items-center gap-2">
                  <TrendingUp size={15} className="text-slate-500" />
                  <h3 className="font-semibold text-slate-800 text-sm">New Item Price</h3>
                </div>
                <div className="w-48 sm:w-56">
                  <Dropdown
                    value={selectedGroupId}
                    onValueChange={(val) => setSelectedGroupId(val)}
                    options={[
                      ...(customerPurchasedGroups.length > 0
                        ? [{ value: 'all', label: isAllCustomers ? 'All Groups with Rates' : 'All Purchased Groups' }]
                        : []),
                      ...sortedProductGroups.map((g) => ({
                        value: g.group_id,
                        label: g.group_name,
                      })),
                    ]}
                    placeholder={sortedProductGroups.length === 0 ? "No groups" : "Select Group..."}
                    searchPlaceholder="Search product group..."
                    className="h-7.5 text-xs font-medium bg-slate-50 border-slate-200"
                  />
                </div>
              </div>

              {/* Ranks & Rates Table */}
              <TableScrollSync scrollClassName="max-h-[240px] overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 z-10">
                    <tr className="border-b border-slate-200 bg-slate-50 font-semibold text-slate-600">
                      <th className="px-3 py-2 text-left min-w-[110px]">Product Group</th>
                      {displayRanks.map((r) => {
                        const isCustomerRank = customerRank && r.rank_name?.toLowerCase() === customerRank?.toLowerCase();
                        return (
                          <th
                            key={r.rank_id || r.rank_name}
                            className={`px-3 py-2 text-center whitespace-nowrap ${isCustomerRank ? 'bg-blue-50 text-blue-800 font-bold' : ''
                              }`}
                          >
                            <span className="flex items-center justify-center gap-1">
                              Rank {r.rank_name}
                              {isCustomerRank && (
                                <span className="inline-block w-1.5 h-1.5 rounded-full bg-blue-600" title="Current Customer Tier"></span>
                              )}
                            </span>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 bg-white">
                    {groupsToDisplay.length === 0 ? (
                      <tr>
                        <td colSpan={displayRanks.length + 1} className="text-center py-4 text-slate-400">
                          {selectedGroupId && selectedGroupId !== 'all'
                            ? 'No rate information found for this product group.'
                            : isAllCustomers
                              ? 'No product group has rank rates set yet.'
                              : 'No purchased product groups found.'}
                        </td>
                      </tr>
                    ) : (
                      groupsToDisplay.map((grp) => (
                        <tr key={grp.group_id} className="hover:bg-slate-50/70 transition-colors">
                          <td className="px-3 py-2 font-medium text-slate-800 whitespace-nowrap">
                            {grp.group_name}
                          </td>
                          {displayRanks.map((r) => {
                            const rateVal = grp.rank_rates?.[r.rank_name];
                            const isCustomerRank = customerRank && r.rank_name?.toLowerCase() === customerRank?.toLowerCase();
                            return (
                              <td
                                key={r.rank_id || r.rank_name}
                                className={`px-3 py-2 text-center tabular-nums text-xs ${isCustomerRank
                                  ? 'bg-blue-50/40 text-blue-900 font-bold'
                                  : 'text-slate-800 font-semibold'
                                  }`}
                              >
                                {formatRate(rateVal)}
                              </td>
                            );
                          })}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </TableScrollSync>
            </div>

            {/* ─── 2. Pending Orders Table ─────────────────────────────────── */}
            <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden flex flex-col">
              <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between bg-white">
                <div className="flex items-center gap-2">
                  <Clock size={16} className="text-slate-500" />
                  <h3 className="font-semibold text-slate-800 text-sm">Pending Orders</h3>
                </div>
                <span className="text-xs bg-slate-100 text-slate-600 font-medium px-2 py-0.5 rounded-full">
                  {pendingOrders.length} {pendingOrders.length === 1 ? 'order' : 'orders'}
                </span>
              </div>

              <TableScrollSync scrollClassName="max-h-[calc(100vh-560px)] min-h-[200px] overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 z-10">
                    <tr className="border-b border-slate-200 bg-slate-50 font-semibold text-slate-600">
                      {isAllCustomers && (
                        <th className="px-3.5 py-2.5 text-left min-w-[130px]">Customer</th>
                      )}
                      <th className="px-3.5 py-2.5 text-left min-w-[140px]">Item Name</th>
                      <th className="px-2.5 py-2.5 text-center w-24 whitespace-nowrap">Order Date</th>
                      <th className="px-2.5 py-2.5 text-center w-20 whitespace-nowrap">Qty</th>
                      <th className="px-3 py-2.5 text-right w-20 whitespace-nowrap">Rate (₹)</th>
                    </tr>
                  </thead>

                  <tbody className="divide-y divide-slate-100 bg-white">
                    {pendingOrders.length === 0 ? (
                      <tr>
                        <td colSpan={isAllCustomers ? 5 : 4} className="text-center py-8 text-slate-400 bg-slate-50/30">
                          No pending orders{isAllCustomers ? '' : ' for this customer'}{selectedGroupId !== 'all' ? ' in this group' : ''}.
                        </td>
                      </tr>
                    ) : (
                      pendingOrders.map((po, idx) => (
                        <tr
                          key={po.id || idx}
                          className="hover:bg-slate-50/70 transition-colors text-[12px]"
                        >
                          {isAllCustomers && (
                            <td className="px-3.5 py-2.5 text-left text-slate-600">
                              {po.customerName || '—'}
                            </td>
                          )}

                          {/* 1. Item Name */}
                          <td className="px-3.5 py-2.5 text-left font-medium text-slate-800">
                            {po.productName}
                          </td>

                          {/* 2. Order Date */}
                          <td className="px-2.5 py-2.5 text-center text-slate-500 whitespace-nowrap">
                            {formatDisplayDate(po.orderDate)}
                          </td>

                          {/* 3. Quantity */}
                          <td className="px-2.5 py-2.5 text-center tabular-nums">
                            <span className="font-semibold text-blue-700 bg-blue-50 px-2 py-0.5 rounded text-[11px] border border-blue-200/60">
                              {formatQty(po.pendingQty)}
                            </span>
                          </td>

                          {/* 4. Rate */}
                          <td className="px-3 py-2.5 text-right font-medium text-slate-800 tabular-nums">
                            {formatRate(po.unitPrice)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </TableScrollSync>

              {/* Pending Orders Footer */}
              <div className="px-3.5 py-2 border-t border-slate-100 bg-slate-50/50 flex items-center justify-between text-[11px] text-slate-500">
                <span>
                  Total Pending Orders: <strong className="text-slate-700">{pendingOrders.length}</strong>
                </span>
                {selectedGroupId !== 'all' && (
                  <span className="text-[10.5px] text-blue-700 font-medium bg-blue-50 px-2 py-0.5 rounded border border-blue-200/60">
                    Filtered by group
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default SalesDashboard;
