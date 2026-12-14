import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Search, ShoppingCart, Plus, FileText, Users, CheckCircle, BadgeCheck, Truck, Zap, Download, Upload, Timer, MapPin, ChevronLeft, ChevronRight, X, Calendar } from 'lucide-react';
import toast from 'react-hot-toast';
import useAuthStore from '../../store/authStore';
import { getAllIndents, deleteIndent, deleteIndentItem } from '../../services/purchaseService';
import { getAllProducts, getAllGodowns } from '../../services/masterService';
import { getAllVendors } from '../../services/vendorService';
import { getAllTransporters } from '../../services/transporterService';
import { getAllGroups } from '../../services/productGroupingService';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import IndentPendingHistoryTable from './components/IndentPendingHistoryTable';
import IndentModal from './components/IndentModal';
import BulkIndentProductsModal from './components/BulkIndentProductsModal';
import VendorSelectionTable from './components/VendorSelectionTable';
import VendorApprovalTable from './components/VendorApprovalTable';
import DeliveryTable from './components/DeliveryTable';
import AawakDetailsTable from './components/AawakDetailsTable';
import PurchaseCompleteTable from './components/PurchaseCompleteTable';
import { canEditOrDelete } from '../../lib/permissions';
import { useConfirm } from '@/hooks/useConfirm';
import FormatMenu from '@/components/FormatMenu';
import { downloadTable } from '@/lib/spreadsheetIO';
import { prefetchTab } from '../../lib/prefetch';

// "Vendor Approval" (VendorSelectionTable) is planning — picking vendor,
// rate, qty, expected delivery date. "Approval" (VendorApprovalTable) is the
// separate, final sign-off that actually flips approval_status — only items
// approved there reach Delivery (getApprovedItemsForDelivery gates on it).
const TABS = [
  { id: 'indent', label: 'Indent', icon: FileText },
  { id: 'vendor-selection', label: 'Vendor Approval', icon: Users },
  { id: 'approval', label: 'Approval', icon: CheckCircle },
  { id: 'in-transit', label: 'Delivery', icon: Timer },
  { id: 'aawak-details', label: 'Aawak Details', icon: Zap },
  { id: 'purchase-complete', label: 'Purchase Dashboard', icon: BadgeCheck },
];

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100];

const Purchase = () => {
  const confirm = useConfirm();
  const { user } = useAuthStore();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get('tab') || 'indent';
  const setActiveTab = (tab) => setSearchParams({ tab });

  const [indents, setIndents] = useState([]);
  const [products, setProducts] = useState([]);
  const [godowns, setGodowns] = useState([]);
  const [vendors, setVendors] = useState([]);
  const [transporters, setTransporters] = useState([]);
  const [groups, setGroups] = useState([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [bulkModalOpen, setBulkModalOpen] = useState(false);
  const [editingIndent, setEditingIndent] = useState(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(100);
  const [godownFilter, setGodownFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  // Bumped every time loadData() finishes — tells IndentPendingHistoryTable
  // (which owns its own item-level fetch) to reload after any indent is
  // created/edited/bulk-uploaded, without touching those popup forms.
  const [dataVersion, setDataVersion] = useState(0);
  const refsLoadedRef = useRef(false);
  const transportersLoadedRef = useRef(false);

  const visibleTabs = useMemo(() => {
    const allowedTabs = user?.tab_access?.purchase;
    if (!allowedTabs || allowedTabs.length === 0) return TABS;
    return TABS.filter(tab =>
      allowedTabs.includes(tab.id) ||
      (allowedTabs.includes('delivery') && tab.id === 'in-transit') ||
      (allowedTabs.includes('aawak-details') && tab.id === 'purchase-complete') ||
      tab.id === 'purchase-complete'
    );
  }, [user]);

  // Indents are only ever placed against a real "own" godown, not a
  // transporter's auto-created stock-tracking godown — so keep those out of
  // the filter dropdown.
  const ownGodowns = useMemo(() =>
    godowns.filter(g => (g.godown_type || 'Own') === 'Own'),
    [godowns],
  );

  const filteredIndents = useMemo(() => {
    const term = searchTerm.toLowerCase();
    return indents.filter(o => {
      const matchSearch =
        o.indent_number?.toLowerCase().includes(term) ||
        o.vendors?.name?.toLowerCase().includes(term);
      const matchGodown = !godownFilter || String(o.godown_id) === godownFilter;
      const matchType = !typeFilter || o.process_type === typeFilter;
      return matchSearch && matchGodown && matchType;
    });
  }, [indents, searchTerm, godownFilter, typeFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredIndents.length / pageSize));

  const currentIndents = useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return filteredIndents.slice(start, start + pageSize);
  }, [filteredIndents, currentPage, pageSize]);

  useEffect(() => {
    if (visibleTabs.length > 0 && !visibleTabs.some(t => t.id === activeTab)) {
      setActiveTab(visibleTabs[0].id);
    }
  }, [visibleTabs, activeTab]);

  const loadData = useCallback(async (forceRefs = false) => {
    setLoading(true);
    try {
      const needsTransporters = ['in-transit', 'delivery', 'aawak-details'].includes(activeTab);
      if (!refsLoadedRef.current || forceRefs) {
        refsLoadedRef.current = true;
        const [p, g, v, grps] = await Promise.all([
          getAllProducts(), getAllGodowns(), getAllVendors(), getAllGroups(),
        ]);
        setProducts(p); setGodowns(g); setVendors(v); setGroups(grps || []);
      }
      if (needsTransporters && (!transportersLoadedRef.current || forceRefs)) {
        transportersLoadedRef.current = true;
        const t = await getAllTransporters();
        setTransporters(t);
      }
    } catch (err) { toast.error('Failed to load reference data'); }
    setLoading(false);
    setDataVersion(v => v + 1);
  }, [activeTab]);

  useEffect(() => { loadData(); }, [loadData]);
  useEffect(() => { setCurrentPage(1); }, [searchTerm, activeTab, godownFilter, typeFilter, pageSize]);

  const handleEditIndent = (indent) => {
    if (!canEditOrDelete(user)) {
      toast.error('You do not have permission to edit indents');
      return;
    }
    setEditingIndent(indent);
    setModalOpen(true);
  };

  const handleDeleteIndent = async (indent) => {
    if (!canEditOrDelete(user)) {
      toast.error('You do not have permission to delete indents');
      return;
    }
    if (!(await confirm(`Permanently delete indent "${indent.indent_number}"? This cannot be undone.`))) return;
    try {
      await deleteIndent(indent.indent_id);
      toast.success('Indent deleted');
      loadData();
    } catch (err) {
      toast.error(err.message);
    }
  };

  // Deletes every checked row's own item — on a multi-product indent the
  // other rows/items stay intact. Only when a given item was the last one
  // remaining under its indent does deleteIndentItem also clean up the
  // now-empty indent header (see purchaseService.js). The confirm dialog for
  // this lives in IndentPendingHistoryTable itself (one prompt for the whole
  // batch); this just does the deletion + reload.
  const handleDeleteSelectedItems = async (itemsToDelete) => {
    if (!canEditOrDelete(user)) {
      toast.error('You do not have permission to delete indent items');
      return;
    }
    if (!itemsToDelete || itemsToDelete.length === 0) return;
    try {
      for (const item of itemsToDelete) {
        await deleteIndentItem(item.item_id);
      }
      toast.success(`${itemsToDelete.length} item${itemsToDelete.length !== 1 ? 's' : ''} deleted`);
      loadData();
    } catch (err) {
      toast.error(err.message);
    }
  };

  const handleCloseModal = () => {
    setModalOpen(false);
    setEditingIndent(null);
  };

  const exportIndentsCSV = async (fileFormat = 'xlsx') => {
    const toastId = toast.loading('Exporting indents...');
    try {
      const ind = await getAllIndents();
      const term = searchTerm.toLowerCase();
      const data = ind.filter(o => {
        const matchSearch =
          o.indent_number?.toLowerCase().includes(term) ||
          o.vendors?.name?.toLowerCase().includes(term);
        const matchGodown = !godownFilter || String(o.godown_id) === godownFilter;
        const matchType = !typeFilter || o.process_type === typeFilter;
        return matchSearch && matchGodown && matchType;
      });
      if (data.length === 0) {
        toast.error('No indents to export.', { id: toastId });
        return;
      }
      const rows = [
        ['Indent Date', 'Indent No.', 'Vendor', 'Godown', 'Type', 'Items', 'Total Amount', 'Created'],
      ];
      data.forEach(o => {
        const items = o.purchase_indent_items || [];
        rows.push([
          new Date(o.indent_date).toLocaleDateString('en-IN'),
          o.indent_number || '',
          o.vendors?.name || '',
          o.godowns?.name || '',
          o.process_type === 'direct' ? 'Direct' : 'Process',
          items.length,
          Number(o.total_amount).toFixed(2),
          new Date(o.created_at).toLocaleDateString('en-IN'),
        ]);
      });
      downloadTable({
        rows,
        filename: `indents_export_${new Date().toISOString().slice(0, 10)}`,
        format: fileFormat,
        sheetName: 'Indents',
      });
      toast.success('Indents exported', { id: toastId });
    } catch {
      toast.error('Failed to export indents', { id: toastId });
    }
  };

  return (
    <div className="flex flex-col gap-6 shrink-0 pb-2">


      <div className="flex items-center gap-6 border-b border-slate-200 shrink-0 overflow-x-auto custom-scrollbar">
        {visibleTabs.map((tab) => (
          <button key={tab.id} onClick={() => setActiveTab(tab.id)}
            onMouseEnter={() => prefetchTab('purchase', tab.id)} onTouchStart={() => prefetchTab('purchase', tab.id)}
            className={`pb-3 text-sm font-medium transition-all flex items-center gap-2 whitespace-nowrap ${activeTab === tab.id
              ? 'text-primary border-b-2 border-primary translate-y-[1px]'
              : 'text-slate-500 hover:text-slate-700'
              }`}>
            <tab.icon size={18} />{tab.label}
          </button>
        ))}
      </div>

      {visibleTabs.length === 0 ? (
        <div className="p-12 text-center">
          <div className="w-16 h-16 rounded-2xl bg-slate-50 flex items-center justify-center mx-auto mb-4 border border-slate-100">
            <ShoppingCart size={32} className="text-slate-300" />
          </div>
          <h3 className="text-base font-semibold text-slate-600 mb-1">No Tabs Available</h3>
          <p className="text-sm text-slate-400">You don't have access to any Purchase tabs. Contact your administrator.</p>
        </div>
      ) : (
        <div className="flex flex-col gap-4 flex-1">
          {activeTab === 'indent' && (
            <div className="flex flex-col gap-4 flex-1">
              <IndentPendingHistoryTable
                vendors={vendors}
                user={user}
                refreshToken={dataVersion}
                searchTerm={searchTerm}
                onSearchChange={setSearchTerm}
                onDelete={handleDeleteSelectedItems}
                groups={groups}
                products={products}
                godowns={godowns}
                toolbarExtra={
                  <>
                    <select
                      value={godownFilter}
                      onChange={e => setGodownFilter(e.target.value)}
                      className="h-9 px-2.5 rounded-md border border-slate-200 bg-white text-xs text-slate-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30 shrink-0 min-w-[120px] max-w-[160px]"
                    >
                      <option value="">All Godowns</option>
                      {ownGodowns.map(g => (
                        <option key={g.godown_id} value={String(g.godown_id)}>{g.name}</option>
                      ))}
                    </select>
                    <select
                      value={typeFilter}
                      onChange={e => setTypeFilter(e.target.value)}
                      className="h-9 px-2.5 rounded-md border border-slate-200 bg-white text-xs text-slate-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30 shrink-0 min-w-[100px] max-w-[140px]"
                    >
                      <option value="">All Types</option>
                      <option value="direct">Direct</option>
                      <option value="process">Process</option>
                    </select>
                    {(godownFilter || typeFilter) && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => { setGodownFilter(''); setTypeFilter(''); }}
                        className="h-9 px-2.5 text-xs border-slate-200 hover:bg-slate-50 text-slate-600 shadow-sm shrink-0 gap-1"
                        title="Clear filters"
                      >
                        <X size={13} />
                        Clear
                      </Button>
                    )}
                    <FormatMenu onSelect={exportIndentsCSV}>
                      <Button variant="outline" className="gap-2 px-4 font-medium text-xs h-9 text-slate-600 border-slate-200 hover:bg-slate-50 shrink-0">
                        <Download size={16} /><span>Export</span>
                      </Button>
                    </FormatMenu>
                    <Button variant="outline" onClick={() => setBulkModalOpen(true)} className="gap-2 px-4 font-medium text-xs h-9 text-slate-700 border-slate-200 hover:bg-slate-50 shrink-0">
                      <Upload size={16} /><span>Bulk Upload</span>
                    </Button>
                    <Button onClick={() => { setEditingIndent(null); setModalOpen(true); }} className="gap-2 px-4 font-medium text-xs h-9 shrink-0">
                      <Plus size={16} /><span>Add Indent</span>
                    </Button>
                  </>
                }
              />

              <IndentModal isOpen={modalOpen} onClose={handleCloseModal}
                user={user} onSuccess={loadData} editingIndent={editingIndent}
                products={products} godowns={godowns} vendors={vendors} groups={groups}
                onImportProducts={(product) => setProducts(prev => [...prev, product])}
                onImportVendors={(vendor) => setVendors(prev => [...prev, vendor])} />

              <BulkIndentProductsModal
                isOpen={bulkModalOpen}
                onClose={() => setBulkModalOpen(false)}
                user={user}
                products={products}
                godowns={godowns}
                vendors={vendors}
                onImportProducts={(product) => setProducts(prev => [...prev, product])}
                onImportVendors={(vendor) => setVendors(prev => [...prev, vendor])}
                onSuccess={loadData}
              />
            </div>
          )}

          {activeTab === 'vendor-selection' && (
            <VendorSelectionTable vendors={vendors} godowns={godowns} user={user} groups={groups} products={products} />
          )}

          {activeTab === 'approval' && (
            <VendorApprovalTable vendors={vendors} godowns={godowns} user={user} groups={groups} products={products} />
          )}

          {(activeTab === 'in-transit' || activeTab === 'delivery') && (
            <DeliveryTable tabMode="in-transit" transporters={transporters} user={user} godowns={godowns} groups={groups} products={products} vendors={vendors} />
          )}

          {activeTab === 'aawak-details' && (
            <AawakDetailsTable transporters={transporters} user={user} godowns={godowns} products={products} vendors={vendors} groups={groups} />
          )}

          {activeTab === 'purchase-complete' && (
            <PurchaseCompleteTable user={user} godowns={godowns} products={products} vendors={vendors} groups={groups} />
          )}
        </div>
      )}
    </div>
  );
};

export default Purchase;
