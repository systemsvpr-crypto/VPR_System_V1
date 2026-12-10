import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Search, Package, Warehouse, Users, Building2, Truck, FolderTree, Plus, FileSpreadsheet, Award, PackagePlus, X, Download, Receipt, Trash2 } from 'lucide-react';
import { format } from 'date-fns';
import toast from 'react-hot-toast';
import useAuthStore from '../../store/authStore';
import { getAllGodowns, getAllProducts, getProductsPage, getGodownsPage, toggleGodownStatus, deleteGodown, deleteProduct, deleteProductsBulk } from '../../services/masterService';
import { getCustomersPage, bulkImportCustomers } from '../../services/customerService';
import { getVendorsPage, bulkImportVendors } from '../../services/vendorService';
import { getTransportersPage, bulkImportTransporters, getFreightRatesPage, deleteFreightRate } from '../../services/transporterService';
import { getGroupDropdownOptions, getGroupsPage, deleteGroup } from '../../services/productGroupingService';
import { getAllRanks, getRanksPage, deleteRank } from '../../services/rankService';
import { resolvePageSize } from '@/lib/pagination';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/Select';

import ProductModal from './components/ProductModal';
import ProductTable from './components/ProductTable';
import GodownModal from './components/GodownModal';
import GodownTable from './components/GodownTable';
import BulkImportModal from './components/BulkImportModal';
import BulkImportOpeningStockModal from './components/BulkImportOpeningStockModal';
import CustomerTable from './components/CustomerTable';
import CustomerModal from './components/CustomerModal';
import VendorTable from './components/VendorTable';
import VendorModal from './components/VendorModal';
import TransporterTable from './components/TransporterTable';
import TransporterModal from './components/TransporterModal';
import GroupTable from './components/ProductGrouping/GroupTable';
import { TabSwitcher } from '@/components/StandardButtons';
import GroupModal from './components/ProductGrouping/GroupModal';
import BulkImportEntityModal, { CUSTOMER_CONFIG, VENDOR_CONFIG, TRANSPORTER_CONFIG } from './components/BulkImportEntityModal';
import RankTable from './components/RankTable';
import RankModal from './components/RankModal';
import FreightRateTable from './components/FreightSheet/FreightRateTable';
import FreightRateModal from './components/FreightSheet/FreightRateModal';
import { canEditOrDelete } from '@/lib/permissions';
import { useConfirm } from '@/hooks/useConfirm';

const TABS = [
  { id: 'products', label: 'Products', icon: Package },
  { id: 'godowns', label: 'Godowns', icon: Warehouse },
  { id: 'customers', label: 'Customers', icon: Users },
  { id: 'vendors', label: 'Vendors', icon: Building2 },
  { id: 'transporters', label: 'Transporters', icon: Truck },
  { id: 'product-grouping', label: 'Product Grouping', icon: FolderTree },
  { id: 'freight-sheet', label: 'Freight Sheet', icon: Receipt },
  { id: 'ranks', label: 'Ranks', icon: Award },
];

// Select dropdown with a search box pinned above the options — for filters with long lists.
const FilterSelect = ({ value, onValueChange, options, placeholder, label, allLabel }) => {
  const [search, setSearch] = useState('');
  const searchInputRef = useRef(null);

  const filteredOptions = useMemo(() => (
    options.filter(o => o.name?.toLowerCase().includes(search.toLowerCase()))
  ), [options, search]);

  return (
    <Select value={value} onValueChange={onValueChange}
      onOpenChange={(open) => { if (!open) setSearch(''); }}>
      <SelectTrigger className="w-full h-8 text-sm">
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent onOpenAutoFocus={(e) => { e.preventDefault(); searchInputRef.current?.focus(); }}>
        <div className="sticky top-0 z-10 bg-popover p-1.5 border-b border-slate-100"
          onKeyDown={(e) => { if (e.key !== 'Escape') e.stopPropagation(); }}>
          <div className="relative">
            <Search className="absolute left-2 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" size={12} />
            <input ref={searchInputRef} type="text" value={search} onChange={(e) => setSearch(e.target.value)}
              placeholder="Search..."
              className="w-full h-7 pl-6 pr-2 text-xs rounded-md border border-slate-200 outline-none focus:ring-1 focus:ring-primary/50 focus:border-primary" />
          </div>
        </div>
        <SelectGroup>
          <SelectLabel>{label}</SelectLabel>
          <SelectItem value="all">{allLabel}</SelectItem>
          {filteredOptions.map(o => (
            <SelectItem key={o.id} value={o.id}>{o.name}</SelectItem>
          ))}
          {filteredOptions.length === 0 && (
            <div className="px-2 py-3 text-center text-xs text-slate-400">No matches found</div>
          )}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
};


const Master = () => {
  const { user } = useAuthStore();
  const confirm = useConfirm();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get('tab') || 'products';
  const setActiveTab = (tab) => {
    setSearchTerm('');
    setDebouncedSearch('');
    setCurrentPage(1);
    setTotalItems(0);
    setSearchParams({ tab });
  };
  const [products, setProducts] = useState([]);
  const [godowns, setGodowns] = useState([]);
  const [filterGodowns, setFilterGodowns] = useState([]);
  const [allStock, setAllStock] = useState([]);
  const [productCountByGodown, setProductCountByGodown] = useState({});
  const [customers, setCustomers] = useState([]);
  const [vendors, setVendors] = useState([]);
  const [transporters, setTransporters] = useState([]);
  const [groups, setGroups] = useState([]);
  const [filterGroups, setFilterGroups] = useState([]);
  const [ranks, setRanks] = useState([]);
  const [filterRanks, setFilterRanks] = useState([]);
  const [freightRates, setFreightRates] = useState([]);
  const [totalItems, setTotalItems] = useState(0);
  const [importAllProducts, setImportAllProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [productModalOpen, setProductModalOpen] = useState(false);
  const [godownModalOpen, setGodownModalOpen] = useState(false);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [openingStockImportOpen, setOpeningStockImportOpen] = useState(false);
  const [entityImportType, setEntityImportType] = useState(null);
  const [customerModalOpen, setCustomerModalOpen] = useState(false);
  const [vendorModalOpen, setVendorModalOpen] = useState(false);
  const [transporterModalOpen, setTransporterModalOpen] = useState(false);
  const [rankModalOpen, setRankModalOpen] = useState(false);
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [freightRateModalOpen, setFreightRateModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState(null);
  const [editingCustomer, setEditingCustomer] = useState(null);
  const [editingVendor, setEditingVendor] = useState(null);
  const [editingTransporter, setEditingTransporter] = useState(null);
  const [editingGroup, setEditingGroup] = useState(null);
  const [editingRank, setEditingRank] = useState(null);
  const [editingGodown, setEditingGodown] = useState(null);
  const [editingFreightRate, setEditingFreightRate] = useState(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [godownFilter, setGodownFilter] = useState('all');
  const [transporterFilter, setTransporterFilter] = useState('all');
  const [groupingFilter, setGroupingFilter] = useState('all');
  const [godownTypeFilter, setGodownTypeFilter] = useState('Own');
  const [customerRankFilter, setCustomerRankFilter] = useState('all');
  const [currentPage, setCurrentPage] = useState(1);
  const [itemsPerPage, setItemsPerPage] = useState(50);
  const [selectedProductIds, setSelectedProductIds] = useState(new Set());
  const [deletingProductId, setDeletingProductId] = useState(null);
  const [deletingSelectedProducts, setDeletingSelectedProducts] = useState(false);
  const fetchSeqRef = useRef(0);
  const filterGodownsRef = useRef([]);
  const filterGroupsRef = useRef([]);
  const filterRanksRef = useRef([]);

  const isAdminUser = user?.role === 'SUPER ADMIN' || user?.role?.toUpperCase().includes('ADMIN') || user?.Admin === 'Yes';

  const visibleTabs = useMemo(() => {
    if (isAdminUser) return TABS;
    const allowedTabs = user?.tab_access?.master;
    if (!allowedTabs || allowedTabs.length === 0) return TABS;
    return TABS.filter(tab => allowedTabs.includes(tab.id) || (allowedTabs.includes('transporters') && tab.id === 'freight-sheet'));
  }, [user, isAdminUser]);

  const ownGodowns = useMemo(() => (
    filterGodowns.filter(g => (g.godown_type || 'Own') === 'Own')
  ), [filterGodowns]);

  const transporterGodowns = useMemo(() => (
    filterGodowns.filter(g => g.godown_type === 'Transporter')
  ), [filterGodowns]);

  const groupNameMap = useMemo(() => {
    const map = {};
    filterGroups.forEach(g => { map[g.group_id] = g.group_name; });
    return map;
  }, [filterGroups]);

  const productGroupings = useMemo(() => (
    filterGroups
      .map((g) => ({ id: g.group_id, name: g.group_name }))
      .filter((g) => g.id && g.name)
      .sort((a, b) => a.name.localeCompare(b.name))
  ), [filterGroups]);

  const stockMap = useMemo(() => {
    const map = {};
    for (const s of allStock) {
      if (!map[s.product_id]) map[s.product_id] = [];
      const godown = filterGodowns.find(g => g.godown_id === s.godown_id);
      if (godown) {
        map[s.product_id].push({ godown_name: godown.name, godown_id: s.godown_id, current_stock: s.current_stock ?? 0 });
      }
    }
    return map;
  }, [allStock, filterGodowns]);

  const effectiveItemsPerPage = resolvePageSize(itemsPerPage, totalItems, [50, 100, 150, 200]);
  const totalPages = Math.max(1, Math.ceil(totalItems / effectiveItemsPerPage));

  useEffect(() => {
    if (visibleTabs.length > 0 && !visibleTabs.some(t => t.id === activeTab)) {
      setActiveTab(visibleTabs[0].id);
    }
  }, [visibleTabs, activeTab]);

  // Debounce search input so server queries fire once the user pauses typing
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

  const handleItemsPerPageChange = (val) => {
    setItemsPerPage(val);
    setCurrentPage(1);
  };

  // Lazily load all products only when BulkImportOpeningStockModal opens
  useEffect(() => {
    if (openingStockImportOpen && importAllProducts.length === 0) {
      getAllProducts().then(setImportAllProducts).catch(() => {});
    }
  }, [openingStockImportOpen, importAllProducts.length]);

  const loadData = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    try {
      if (activeTab === 'products') {
        const [godownList, groupList] = await Promise.all([
          filterGodownsRef.current.length > 0 ? Promise.resolve(filterGodownsRef.current) : getAllGodowns(),
          filterGroupsRef.current.length > 0 ? Promise.resolve(filterGroupsRef.current) : getGroupDropdownOptions(),
        ]);
        if (seq !== fetchSeqRef.current) return;
        if (filterGodownsRef.current.length === 0) {
          filterGodownsRef.current = godownList;
          setFilterGodowns(godownList);
        }
        if (filterGroupsRef.current.length === 0) {
          filterGroupsRef.current = groupList;
          setFilterGroups(groupList);
        }

        const termLower = debouncedSearch.toLowerCase();
        const matchingGroupIds = termLower
          ? groupList.filter(g => g.group_name?.toLowerCase().includes(termLower)).map(g => g.group_id)
          : [];

        const res = await getProductsPage({
          page: currentPage,
          pageSize: itemsPerPage,
          search: debouncedSearch,
          godownFilter,
          transporterFilter,
          groupingFilter,
          matchingGroupIds,
        });
        if (seq !== fetchSeqRef.current) return;
        setProducts(res.data);
        setAllStock(res.stockRows);
        setTotalItems(res.total);
      } else if (activeTab === 'godowns') {
        const res = await getGodownsPage({
          page: currentPage,
          pageSize: itemsPerPage,
          search: debouncedSearch,
          typeFilter: godownTypeFilter,
        });
        if (seq !== fetchSeqRef.current) return;
        setGodowns(res.data);
        setProductCountByGodown(res.productCounts);
        setTotalItems(res.total);
      } else if (activeTab === 'customers') {
        const rankList = filterRanksRef.current.length > 0
          ? filterRanksRef.current
          : await getAllRanks().catch(() => []);
        if (seq !== fetchSeqRef.current) return;
        if (filterRanksRef.current.length === 0) {
          filterRanksRef.current = rankList;
          setFilterRanks(rankList);
        }

        const termLower = debouncedSearch.toLowerCase();
        const matchingRankIds = termLower
          ? rankList.filter(r => r.rank_name?.toLowerCase().includes(termLower)).map(r => r.rank_id)
          : [];

        const res = await getCustomersPage({
          page: currentPage,
          pageSize: itemsPerPage,
          search: debouncedSearch,
          rankFilter: customerRankFilter,
          matchingRankIds,
        });
        if (seq !== fetchSeqRef.current) return;
        setCustomers(res.data);
        setTotalItems(res.total);
      } else if (activeTab === 'vendors') {
        const res = await getVendorsPage({
          page: currentPage,
          pageSize: itemsPerPage,
          search: debouncedSearch,
        });
        if (seq !== fetchSeqRef.current) return;
        setVendors(res.data);
        setTotalItems(res.total);
      } else if (activeTab === 'transporters') {
        const [godownList, res] = await Promise.all([
          filterGodownsRef.current.length > 0 ? Promise.resolve(filterGodownsRef.current) : getAllGodowns(),
          getTransportersPage({
            page: currentPage,
            pageSize: itemsPerPage,
            search: debouncedSearch,
          }),
        ]);
        if (seq !== fetchSeqRef.current) return;
        if (filterGodownsRef.current.length === 0) {
          filterGodownsRef.current = godownList;
          setFilterGodowns(godownList);
        }
        setTransporters(res.data);
        setTotalItems(res.total);
      } else if (activeTab === 'product-grouping') {
        const res = await getGroupsPage({
          page: currentPage,
          pageSize: itemsPerPage,
          search: debouncedSearch,
        });
        if (seq !== fetchSeqRef.current) return;
        setGroups(res.data);
        setTotalItems(res.total);
      } else if (activeTab === 'ranks') {
        const res = await getRanksPage({
          page: currentPage,
          pageSize: itemsPerPage,
          search: debouncedSearch,
        });
        if (seq !== fetchSeqRef.current) return;
        setRanks(res.data);
        setTotalItems(res.total);
      } else if (activeTab === 'freight-sheet') {
        const res = await getFreightRatesPage({
          page: currentPage,
          pageSize: itemsPerPage,
          search: debouncedSearch,
        });
        if (seq !== fetchSeqRef.current) return;
        setFreightRates(res.data);
        setTotalItems(res.total);
      }
    } catch (err) {
      if (seq === fetchSeqRef.current) {
        console.error('Failed to load master data:', err);
        toast.error('Failed to load data');
      }
    }
    if (seq === fetchSeqRef.current) setLoading(false);
  }, [
    activeTab, currentPage, itemsPerPage, debouncedSearch,
    godownFilter, transporterFilter, groupingFilter, godownTypeFilter, customerRankFilter,
  ]);

  useEffect(() => { loadData(); }, [loadData]);

  useEffect(() => {
    setSelectedProductIds(new Set());
  }, [activeTab, debouncedSearch, godownFilter, transporterFilter, groupingFilter, currentPage, itemsPerPage]);

  const clearMutationCaches = () => {
    filterGodownsRef.current = [];
    filterGroupsRef.current = [];
    filterRanksRef.current = [];
    setImportAllProducts([]);
  };

  // Refreshes active tab AND clears cached filter dropdowns if master entities mutated
  const refreshAfterMutation = () => {
    clearMutationCaches();
    setSelectedProductIds(new Set());
    loadData();
  };

  const refreshAfterProductDelete = (deletedCount) => {
    setSelectedProductIds(new Set());
    if (deletedCount >= products.length && currentPage > 1) {
      clearMutationCaches();
      setCurrentPage(p => Math.max(1, p - 1));
    } else {
      refreshAfterMutation();
    }
  };

  // Exports every product matching current search + filters (all pages) as CSV.
  const exportProductsCSV = async () => {
    const toastId = toast.loading('Exporting products...');
    try {
      const termLower = debouncedSearch.toLowerCase();
      const matchingGroupIds = termLower
        ? filterGroups.filter(g => g.group_name?.toLowerCase().includes(termLower)).map(g => g.group_id)
        : [];
      const res = await getProductsPage({
        all: true,
        search: debouncedSearch,
        godownFilter,
        transporterFilter,
        groupingFilter,
        matchingGroupIds,
      });
      const exportStockMap = {};
      for (const s of res.stockRows || []) {
        if (!exportStockMap[s.product_id]) exportStockMap[s.product_id] = [];
        const godown = filterGodowns.find(g => g.godown_id === s.godown_id);
        if (godown) {
          exportStockMap[s.product_id].push({ godown_name: godown.name, current_stock: s.current_stock ?? 0 });
        }
      }
      const rows = [[
        'Product Name', 'Unit', 'Product Type', 'Brand Name', 'Category', 'Mux', 'Grouping',
        'Lead Time (Days)', 'Safety Factor', 'Godown Stock', 'Total Stock', 'Created',
      ]];
      (res.data || []).forEach(p => {
        const stocks = exportStockMap[p.product_id] || [];
        const totalStock = stocks.reduce((sum, s) => sum + (Number(s.current_stock) || 0), 0);
        let created = '';
        try { created = p.created_at ? format(new Date(p.created_at), 'dd/MM/yyyy') : ''; } catch { created = ''; }
        rows.push([
          p.name || '',
          p.unit || '',
          p.product_type || '',
          p.brand_name || '',
          p.category || '',
          p.mux || '',
          (p.group_id && groupNameMap[p.group_id]) || '',
          p.lead_time ?? '',
          p.safety_factor ?? '',
          stocks.map(s => `${s.godown_name}: ${s.current_stock}`).join('; '),
          totalStock,
          created,
        ]);
      });
      const csv = rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
      const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `products_export_${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success('Products exported', { id: toastId });
    } catch (err) {
      toast.error('Failed to export products', { id: toastId });
    }
  };

  const handleEditProduct = (product) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can edit products.');
      return;
    }
    setEditingProduct(product);
    setProductModalOpen(true);
  };

  const handleCloseProductModal = () => {
    setProductModalOpen(false);
    setEditingProduct(null);
  };

  const handleDeleteProduct = async (product) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can delete products.');
      return;
    }
    const ok = await confirm({
      title: 'Delete Product',
      message: `Delete product "${product.name}"? It will be removed from active products and unlinked from godown/group assignments, while all its stock transactions and purchase/sales history will remain preserved.`,
      variant: 'danger',
      confirmText: 'Delete',
      cancelText: 'Cancel',
    });
    if (!ok) return;
    setDeletingProductId(product.product_id);
    try {
      await deleteProduct(product.product_id);
      toast.success('Product deleted successfully');
      refreshAfterProductDelete(1);
    } catch (err) {
      toast.error(err.message || 'Failed to delete product');
    }
    setDeletingProductId(null);
  };

  const handleToggleSelectProduct = (productId) => {
    setSelectedProductIds(prev => {
      const next = new Set(prev);
      if (next.has(productId)) next.delete(productId);
      else next.add(productId);
      return next;
    });
  };

  const handleToggleSelectAllProducts = () => {
    setSelectedProductIds(prev => {
      const allSelected = products.length > 0 && products.every(p => prev.has(p.product_id));
      if (allSelected) return new Set();
      return new Set(products.map(p => p.product_id));
    });
  };

  const handleDeleteSelectedProducts = async () => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can delete products.');
      return;
    }
    if (selectedProductIds.size === 0) {
      toast.error('No products selected.');
      return;
    }
    const count = selectedProductIds.size;
    const ok = await confirm({
      title: 'Delete Selected Products',
      message: `Delete ${count} selected product${count !== 1 ? 's' : ''}? They will be removed from active products and unlinked from godown/group assignments, while all their stock transactions and purchase/sales history will remain preserved.`,
      variant: 'danger',
      confirmText: `Delete (${count})`,
      cancelText: 'Cancel',
    });
    if (!ok) return;
    setDeletingSelectedProducts(true);
    try {
      const { deletedCount, blockedProducts } = await deleteProductsBulk([...selectedProductIds]);
      if (blockedProducts.length === 0) {
        toast.success(`Deleted ${deletedCount} product${deletedCount !== 1 ? 's' : ''}`);
      } else {
        const skippedNames = blockedProducts.slice(0, 3).map(b => b.name).join(', ');
        const more = blockedProducts.length > 3 ? ` and ${blockedProducts.length - 3} more` : '';
        toast.success(
          `Deleted ${deletedCount} product${deletedCount !== 1 ? 's' : ''}. Skipped ${blockedProducts.length} in use (${skippedNames}${more}).`,
          { duration: 6000 }
        );
      }
      refreshAfterProductDelete(deletedCount);
    } catch (err) {
      toast.error(err.message || 'Failed to delete selected products');
    }
    setDeletingSelectedProducts(false);
  };

  const handleEditGodown = (godown) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can edit godowns.');
      return;
    }
    setEditingGodown(godown);
    setGodownModalOpen(true);
  };

  const handleCloseGodownModal = () => {
    setGodownModalOpen(false);
    setEditingGodown(null);
  };

  const handleToggleGodown = async (godown) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can modify godowns.');
      return;
    }
    try {
      await toggleGodownStatus(godown.godown_id, !godown.is_active);
      toast.success(`Godown ${godown.is_active ? 'deactivated' : 'activated'}`);
      loadData();
    } catch (err) { toast.error(err.message); }
  };

  const handleEditCustomer = (customer) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can edit customers.');
      return;
    }
    setEditingCustomer(customer);
    setCustomerModalOpen(true);
  };

  const handleCloseCustomerModal = () => {
    setCustomerModalOpen(false);
    setEditingCustomer(null);
  };

  const handleEditVendor = (vendor) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can edit vendors.');
      return;
    }
    setEditingVendor(vendor);
    setVendorModalOpen(true);
  };

  const handleCloseVendorModal = () => {
    setVendorModalOpen(false);
    setEditingVendor(null);
  };

  const handleEditTransporter = (transporter) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can edit transporters.');
      return;
    }
    setEditingTransporter(transporter);
    setTransporterModalOpen(true);
  };

  const handleCloseTransporterModal = () => {
    setTransporterModalOpen(false);
    setEditingTransporter(null);
  };

  const handleEditGroup = (group) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can edit groups.');
      return;
    }
    setEditingGroup(group);
    setGroupModalOpen(true);
  };

  const handleCloseGroupModal = () => {
    setGroupModalOpen(false);
    setEditingGroup(null);
  };

  const handleDeleteGroup = async (group) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can delete groups.');
      return;
    }
    if (!(await confirm(`Delete group "${group.group_name}"? This action cannot be undone.`))) return;
    try {
      await deleteGroup(group.group_id);
      toast.success('Group deleted');
      loadData();
    } catch (err) { toast.error(err.message); }
  };

  const handleEditRank = (rank) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can edit ranks.');
      return;
    }
    setEditingRank(rank);
    setRankModalOpen(true);
  };

  const handleCloseRankModal = () => {
    setRankModalOpen(false);
    setEditingRank(null);
  };

  const handleDeleteRank = async (rank) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can delete ranks.');
      return;
    }
    if (!(await confirm(`Delete rank "${rank.rank_name}"? This action cannot be undone.`))) return;
    try {
      await deleteRank(rank.rank_id);
      toast.success('Rank deleted');
      loadData();
    } catch (err) { toast.error(err.message); }
  };

  const handleDeleteGodown = async (godown) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can delete godowns.');
      return;
    }
    if (!(await confirm(`Delete godown "${godown.name}"? This action cannot be undone.`))) return;
    try {
      await deleteGodown(godown.godown_id);
      toast.success('Godown deleted');
      loadData();
    } catch (err) { toast.error(err.message); }
  };

  const handleDeleteFreightRate = async (rate) => {
    if (!canEditOrDelete(user)) {
      toast.error('Permission denied. Only Admins can delete freight rates.');
      return;
    }
    const ok = await confirm({
      title: 'Delete Freight Rate',
      message: `Delete freight rate for "${rate.transporters?.name || 'Unknown'}" → ${rate.city}? This action cannot be undone.`,
      variant: 'danger',
      confirmText: 'Delete',
      cancelText: 'Cancel',
    });
    if (!ok) return;
    try {
      await deleteFreightRate(rate.rate_id);
      toast.success('Freight rate deleted');
      loadData();
    } catch (err) { toast.error(err.message || 'Failed to delete freight rate'); }
  };

  return (
    <div className="flex flex-col gap-4 sm:gap-6 shrink-0 pb-2 min-w-0">

      {/* Tabs (Outer from table div) */}
      <div className="flex justify-center w-full shrink-0">
        <TabSwitcher
          activeTab={activeTab}
          onTabChange={setActiveTab}
          tabs={visibleTabs.map(tab => ({
            id: tab.id,
            label: <div className="flex items-center gap-2"><tab.icon size={15} /><span>{tab.label}</span></div>
          }))}
        />
      </div>

      <div className="flex flex-col bg-white rounded-xl border border-slate-200 shadow-sm flex-1">

        {visibleTabs.length === 0 ? (
          <div className="p-12 text-center">
            <div className="w-16 h-16 rounded-2xl bg-slate-50 flex items-center justify-center mx-auto mb-4 border border-slate-100">
              <Package size={32} className="text-slate-300" />
            </div>
            <h3 className="text-base font-semibold text-slate-600 mb-1">No Tabs Available</h3>
            <p className="text-sm text-slate-400">You don't have access to any Master tabs. Contact your administrator.</p>
          </div>
        ) : (
          <div className="flex flex-col flex-1">
            {/* Table UI Header matching Live Stock pages */}
            <div className="px-3 sm:px-5 py-3 sm:py-3.5 border-b border-slate-100 flex flex-col lg:flex-row items-start lg:items-center justify-between gap-3 bg-white shrink-0">

              <div className="flex items-center gap-3 shrink-0">
                <div className="bg-blue-50 p-2 rounded-lg text-blue-600">
                  {(() => {
                    const ActiveIcon = visibleTabs.find(t => t.id === activeTab)?.icon || Package;
                    return <ActiveIcon size={18} />;
                  })()}
                </div>
                <h3 className="font-semibold text-slate-800 text-lg whitespace-nowrap">
                  {visibleTabs.find(t => t.id === activeTab)?.label || 'Master'}
                </h3>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 w-full lg:w-auto lg:justify-end">
                <div className="relative w-full sm:w-60 md:w-64 lg:w-72 shrink-0">
                  <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 z-10 pointer-events-none" size={14} />
                  <Input
                    type="text"
                    placeholder={`Search ${visibleTabs.find(t => t.id === activeTab)?.label?.toLowerCase() || 'anything'}...`}
                    className="pl-8 pr-8 h-8 w-full text-sm"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                  />
                  {searchTerm && (
                    <button
                      type="button"
                      onClick={() => setSearchTerm('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-0.5 rounded-full hover:bg-slate-100 transition-colors"
                      title="Clear search"
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>
                {activeTab === 'products' && ownGodowns.length > 0 && (
                  <div className="w-[calc(50%-0.3125rem)] sm:w-36 shrink-0">
                    <FilterSelect
                      value={godownFilter}
                      onValueChange={(v) => { setGodownFilter(v); setCurrentPage(1); }}
                      options={ownGodowns.map(g => ({ id: g.godown_id, name: g.name }))}
                      placeholder="All Godowns"
                      label="Filter by Godown"
                      allLabel="All Godowns"
                    />
                  </div>
                )}
                {activeTab === 'products' && transporterGodowns.length > 0 && (
                  <div className="w-[calc(50%-0.3125rem)] sm:w-36 shrink-0">
                    <FilterSelect
                      value={transporterFilter}
                      onValueChange={(v) => { setTransporterFilter(v); setCurrentPage(1); }}
                      options={transporterGodowns.map(g => ({ id: g.godown_id, name: g.name }))}
                      placeholder="All Transporters"
                      label="Filter by Transporter"
                      allLabel="All Transporters"
                    />
                  </div>
                )}
                {activeTab === 'products' && productGroupings.length > 0 && (
                  <div className="w-[calc(50%-0.3125rem)] sm:w-36 shrink-0">
                    <FilterSelect
                      value={groupingFilter}
                      onValueChange={(v) => { setGroupingFilter(v); setCurrentPage(1); }}
                      options={productGroupings}
                      placeholder="All Groupings"
                      label="Filter by Grouping"
                      allLabel="All Groupings"
                    />
                  </div>
                )}
                {activeTab === 'customers' && filterRanks.length > 0 && (
                  <div className="w-[calc(50%-0.3125rem)] sm:w-36 shrink-0">
                    <FilterSelect
                      value={customerRankFilter}
                      onValueChange={(v) => { setCustomerRankFilter(v); setCurrentPage(1); }}
                      options={filterRanks.map(r => ({ id: r.rank_id, name: r.rank_name }))}
                      placeholder="All Ranks"
                      label="Filter by Rank"
                      allLabel="All Ranks"
                    />
                  </div>
                )}
                {activeTab === 'godowns' && (
                  <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg border border-slate-200 w-fit shrink-0">
                    <button type="button" onClick={() => { setGodownTypeFilter('Own'); setCurrentPage(1); }}
                      className={`px-3 py-1 text-xs font-semibold rounded-md transition-all h-6 flex items-center ${godownTypeFilter === 'Own' ? 'bg-white text-primary shadow-sm' : 'text-slate-500 hover:text-slate-700'
                        }`}>
                      Own
                    </button>
                    <button type="button" onClick={() => { setGodownTypeFilter('Transporter'); setCurrentPage(1); }}
                      className={`px-3 py-1 text-xs font-semibold rounded-md transition-all h-6 flex items-center ${godownTypeFilter === 'Transporter' ? 'bg-white text-primary shadow-sm' : 'text-slate-500 hover:text-slate-700'
                        }`}>
                      Transporter
                    </button>
                  </div>
                )}
                {!loading && (
                  <div className="flex flex-wrap items-center gap-2 sm:gap-3 w-full sm:w-auto sm:ml-2">
                    {['products', 'customers', 'vendors', 'transporters'].includes(activeTab) && (
                      <Button onClick={() => {
                        if (activeTab === 'products') setImportModalOpen(true);
                        else setEntityImportType(activeTab);
                      }} variant="outline" className="gap-2 px-3 h-8 text-sm font-medium shrink-0">
                        <FileSpreadsheet size={15} /><span>Import</span>
                      </Button>
                    )}
                    {activeTab === 'products' && (
                      <Button onClick={() => setOpeningStockImportOpen(true)} variant="outline" className="gap-2 px-3 h-8 text-sm font-medium shrink-0">
                        <PackagePlus size={15} /><span>Opening Stock</span>
                      </Button>
                    )}
                    {activeTab === 'products' && (
                      <Button onClick={exportProductsCSV} disabled={totalItems === 0} variant="outline" className="gap-2 px-3 h-8 text-sm font-medium shrink-0">
                        <Download size={15} /><span>Export CSV</span>
                      </Button>
                    )}
                    {activeTab !== 'product-grouping' && !(activeTab === 'godowns' && godownTypeFilter === 'Transporter') && (
                      <Button onClick={() => {
                        if (activeTab === 'products') { setEditingProduct(null); setProductModalOpen(true); }
                        else if (activeTab === 'godowns') { setEditingGodown(null); setGodownModalOpen(true); }
                        else if (activeTab === 'customers') { setEditingCustomer(null); setCustomerModalOpen(true); }
                        else if (activeTab === 'vendors') { setEditingVendor(null); setVendorModalOpen(true); }
                        else if (activeTab === 'transporters') { setEditingTransporter(null); setTransporterModalOpen(true); }
                        else if (activeTab === 'ranks') { setEditingRank(null); setRankModalOpen(true); }
                        else if (activeTab === 'freight-sheet') { setEditingFreightRate(null); setFreightRateModalOpen(true); }
                      }} className="gap-2 px-3 h-8 text-sm font-medium shrink-0">
                        <Plus size={15} />
                        <span>Add {
                          activeTab === 'products' ? 'Product' :
                            activeTab === 'godowns' ? 'Godown' :
                              activeTab === 'customers' ? 'Customer' :
                                activeTab === 'vendors' ? 'Vendor' :
                                  activeTab === 'transporters' ? 'Transporter' :
                                    activeTab === 'freight-sheet' ? 'Rate' :
                                      'Rank'
                        }</span>
                      </Button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {activeTab === 'products' && !loading && canEditOrDelete(user) && selectedProductIds.size > 0 && (
              <div className="px-3 sm:px-5 py-2.5 bg-red-50/70 border-b border-red-100 flex flex-wrap items-center justify-between gap-3 shrink-0">
                <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-slate-700">
                  <span className="inline-flex items-center justify-center px-2 py-0.5 rounded-full bg-red-600 text-white font-semibold">
                    {selectedProductIds.size}
                  </span>
                  <span>product{selectedProductIds.size === 1 ? '' : 's'} selected</span>
                  {selectedProductIds.size < products.length && (
                    <button
                      type="button"
                      onClick={handleToggleSelectAllProducts}
                      className="text-primary hover:underline ml-1 cursor-pointer"
                    >
                      Select all {products.length} on page
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setSelectedProductIds(new Set())}
                    className="text-slate-500 hover:text-slate-800 underline ml-1 cursor-pointer"
                  >
                    Clear
                  </button>
                </div>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={deletingSelectedProducts}
                  onClick={handleDeleteSelectedProducts}
                  className="h-8 text-xs gap-1.5"
                >
                  <Trash2 size={14} />
                  <span>{deletingSelectedProducts ? 'Deleting...' : `Delete Selected (${selectedProductIds.size})`}</span>
                </Button>
              </div>
            )}

            <div className="flex flex-col flex-1">
              {activeTab === 'products' && (
                <div className="flex flex-col flex-1">
                  <ProductTable products={products} totalItems={totalItems} loading={loading} onEdit={handleEditProduct} onDelete={handleDeleteProduct} deletingId={deletingProductId}
                    searchTerm={searchTerm} stockMap={stockMap} groupNameMap={groupNameMap}
                    currentPage={currentPage} totalPages={totalPages} itemsPerPage={itemsPerPage}
                    onPageChange={setCurrentPage} onItemsPerPageChange={handleItemsPerPageChange}
                    selectedIds={selectedProductIds} onToggleSelect={handleToggleSelectProduct} onToggleSelectAll={handleToggleSelectAllProducts} />
                </div>
              )}
              {activeTab === 'godowns' && (
                <div className="flex flex-col flex-1">
                  <GodownTable godowns={godowns} totalItems={totalItems} loading={loading} onToggle={handleToggleGodown} onEdit={handleEditGodown} searchTerm={searchTerm} user={user} onDelete={handleDeleteGodown} typeFilter={godownTypeFilter}
                    currentPage={currentPage} totalPages={totalPages} itemsPerPage={itemsPerPage}
                    onPageChange={setCurrentPage} onItemsPerPageChange={handleItemsPerPageChange}
                    productCounts={productCountByGodown} />
                </div>
              )}
              {activeTab === 'customers' && (
                <div className="flex flex-col flex-1">
                  <CustomerTable customers={customers} totalItems={totalItems} loading={loading} onEdit={handleEditCustomer} searchTerm={searchTerm}
                    currentPage={currentPage} totalPages={totalPages} itemsPerPage={itemsPerPage}
                    onPageChange={setCurrentPage} onItemsPerPageChange={handleItemsPerPageChange}
                    ranks={filterRanks} />
                </div>
              )}
              {activeTab === 'vendors' && (
                <div className="flex flex-col flex-1">
                  <VendorTable vendors={vendors} totalItems={totalItems} loading={loading} onEdit={handleEditVendor} searchTerm={searchTerm}
                    currentPage={currentPage} totalPages={totalPages} itemsPerPage={itemsPerPage}
                    onPageChange={setCurrentPage} onItemsPerPageChange={handleItemsPerPageChange} />
                </div>
              )}
              {activeTab === 'transporters' && (
                <div className="flex flex-col flex-1">
                  <TransporterTable transporters={transporters} totalItems={totalItems} loading={loading} onEdit={handleEditTransporter} searchTerm={searchTerm}
                    currentPage={currentPage} totalPages={totalPages} itemsPerPage={itemsPerPage}
                    onPageChange={setCurrentPage} onItemsPerPageChange={handleItemsPerPageChange} />
                </div>
              )}
              {activeTab === 'product-grouping' && (
                <div className="flex flex-col flex-1">
                  <GroupTable groups={groups} totalItems={totalItems} loading={loading} onEdit={handleEditGroup} onDelete={handleDeleteGroup} searchTerm={searchTerm}
                    currentPage={currentPage} totalPages={totalPages} itemsPerPage={itemsPerPage}
                    onPageChange={setCurrentPage} onItemsPerPageChange={handleItemsPerPageChange} />
                </div>
              )}
              {activeTab === 'ranks' && (
                <div className="flex flex-col flex-1">
                  <RankTable ranks={ranks} totalItems={totalItems} loading={loading} onEdit={handleEditRank} onDelete={handleDeleteRank} searchTerm={searchTerm}
                    currentPage={currentPage} totalPages={totalPages} itemsPerPage={itemsPerPage}
                    onPageChange={setCurrentPage} onItemsPerPageChange={handleItemsPerPageChange} />
                </div>
              )}
              {activeTab === 'freight-sheet' && (
                <div className="flex flex-col flex-1">
                  <FreightRateTable
                    rates={freightRates}
                    totalItems={totalItems}
                    loading={loading}
                    onEdit={(rate) => { setEditingFreightRate(rate); setFreightRateModalOpen(true); }}
                    onDelete={handleDeleteFreightRate}
                    onRefresh={refreshAfterMutation}
                    user={user}
                    searchTerm={searchTerm}
                    currentPage={currentPage}
                    totalPages={totalPages}
                    itemsPerPage={itemsPerPage}
                    onPageChange={setCurrentPage}
                    onItemsPerPageChange={handleItemsPerPageChange}
                  />
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <ProductModal isOpen={productModalOpen} onClose={handleCloseProductModal}
        godowns={filterGodowns} groups={filterGroups} products={[]} user={user} onSuccess={refreshAfterMutation} editingProduct={editingProduct} currentStock={editingProduct ? (stockMap[editingProduct.product_id] || []) : []} />
      <GodownModal isOpen={godownModalOpen} onClose={handleCloseGodownModal}
        onSuccess={refreshAfterMutation} editingGodown={editingGodown} products={[]} allGodowns={filterGodowns} user={user} />
      <BulkImportModal isOpen={importModalOpen} onClose={() => setImportModalOpen(false)}
        godowns={filterGodowns} products={[]} user={user} onSuccess={refreshAfterMutation} />
      <BulkImportOpeningStockModal isOpen={openingStockImportOpen} onClose={() => setOpeningStockImportOpen(false)}
        godowns={filterGodowns} products={importAllProducts} user={user} onSuccess={refreshAfterMutation} />
      <CustomerModal isOpen={customerModalOpen} onClose={handleCloseCustomerModal}
        onSuccess={refreshAfterMutation} editingCustomer={editingCustomer} user={user} ranks={filterRanks} />
      <VendorModal isOpen={vendorModalOpen} onClose={handleCloseVendorModal}
        onSuccess={refreshAfterMutation} editingVendor={editingVendor} user={user} />
      <TransporterModal isOpen={transporterModalOpen} onClose={handleCloseTransporterModal}
        onSuccess={refreshAfterMutation} editingTransporter={editingTransporter} user={user} godowns={filterGodowns} />
      <GroupModal isOpen={groupModalOpen} onClose={handleCloseGroupModal}
        user={user} onSuccess={refreshAfterMutation} editingGroup={editingGroup} />
      <RankModal isOpen={rankModalOpen} onClose={handleCloseRankModal}
        onSuccess={refreshAfterMutation} editingRank={editingRank} />
      <FreightRateModal
        isOpen={freightRateModalOpen}
        onClose={() => { setFreightRateModalOpen(false); setEditingFreightRate(null); }}
        onSuccess={refreshAfterMutation}
        transporters={transporters}
        editingRate={editingFreightRate}
      />
      {entityImportType && (
        <BulkImportEntityModal
          isOpen={!!entityImportType}
          onClose={() => setEntityImportType(null)}
          onSuccess={refreshAfterMutation}
          config={
            entityImportType === 'customers' ? CUSTOMER_CONFIG :
              entityImportType === 'vendors' ? VENDOR_CONFIG :
                TRANSPORTER_CONFIG
          }
          importFn={
            entityImportType === 'customers' ? bulkImportCustomers :
              entityImportType === 'vendors' ? bulkImportVendors :
                bulkImportTransporters
          }
        />
      )}
    </div>
  );
};

export default Master;
