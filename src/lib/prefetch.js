// Starts loading a page before it is clicked: when the pointer rests on (or a
// finger touches, or the keyboard focuses) a sidebar link, the page's code and
// the reference data it reads on mount are requested right away. By the time
// the click lands and the page mounts, its own identical calls are answered
// from the request de-duplication / short read cache in src/supabase.js.
//
// Nothing here changes what a page shows: the page still makes the same calls
// with the same arguments, and the data was fetched moments earlier (the read
// cache never keeps it longer than its TTL and drops it on any write).
import { getAllProducts, getAllGodowns, getAllProductStock } from '../services/masterService';
import { getAllVendors } from '../services/vendorService';
import { getAllGroups } from '../services/productGroupingService';
import { getAllCustomers } from '../services/customerService';
import { getAllRanks } from '../services/rankService';
import { getAllTransporters } from '../services/transporterService';
import {
  getAllIndentItems, getAllIndentItemsForVendorSelection, getIndentsForApproval,
  getApprovedItemsForDelivery, getAawakDeliveries, getDeliveryDeletions, getPurchaseDashboardItems,
} from '../services/purchaseService';
import { getAllOrderItemsForDispatch, getSkipDeliveredItems } from '../services/salesService';

// Must match the lazy() imports in App.jsx so the same code chunk is reused.
const PAGE_CODE = {
  'live-stock-dashboard': () => import('../pages/LiveStockDashboard/LiveStockDashboard'),
  'ultimate-ims': () => import('../pages/UltimateIMS/UltimateIMS'),
  'stock-management': () => import('../pages/StockManagement/StockManagement'),
  'transporter-transactions': () => import('../pages/TransporterTransactions/TransporterTransactions'),
  master: () => import('../pages/Master/Master'),
  pricing: () => import('../pages/Pricing/Pricing'),
  sales: () => import('../pages/Sales/Sales'),
  purchase: () => import('../pages/Purchase/Purchase'),
  checklist: () => import('../checklist/ChecklistApp'),
  docs: () => import('../docs/DocsApp'),
  whatsapp: () => import('../whatsapp/WhatsAppApp'),
  'transaction-history': () => import('../pages/TransactionHistory/TransactionHistory'),
  settings: () => import('../pages/Settings/Settings'),
  'my-profile': () => import('../pages/MyProfile/MyProfile'),
};

// The reference reads each page makes as soon as it mounts (same functions,
// same arguments — see each page's first load effect).
const PAGE_DATA = {
  purchase: () => [getAllProducts(), getAllGodowns(), getAllVendors(), getAllGroups()],
  sales: () => [getAllGodowns(), getAllProducts(), getAllCustomers(), getAllRanks()],
  'stock-management': () => [getAllProducts(), getAllGodowns(), getAllProductStock()],
  master: () => [getAllGodowns(), getAllRanks()],
  pricing: () => [getAllRanks()],
  'transporter-transactions': () => [getAllTransporters()],
};

const REPEAT_AFTER_MS = 10_000;
const lastRun = new Map();

export const prefetchPage = (path) => {
  const id = String(path || '').split('/').filter(Boolean)[0];
  if (!id) return;
  const now = Date.now();
  if (now - (lastRun.get(id) || 0) < REPEAT_AFTER_MS) return;
  lastRun.set(id, now);
  try { PAGE_CODE[id]?.().catch(() => {}); } catch { /* ignore */ }
  try { (PAGE_DATA[id]?.() || []).forEach(p => p?.catch?.(() => {})); } catch { /* ignore */ }
};

// In-page tabs (Purchase / Sales): the list each tab's table loads on mount,
// with the same arguments the table itself uses.
const TAB_DATA = {
  purchase: {
    indent: () => [getAllIndentItems()],
    'vendor-selection': () => [getAllIndentItemsForVendorSelection()],
    approval: () => [getIndentsForApproval()],
    'in-transit': () => [getApprovedItemsForDelivery(), getAawakDeliveries(), getDeliveryDeletions()],
    delivery: () => [getApprovedItemsForDelivery(), getAawakDeliveries(), getDeliveryDeletions()],
    'aawak-details': () => [getAawakDeliveries()],
    'purchase-complete': () => [getPurchaseDashboardItems()],
  },
  sales: {
    'dispatch-planning': () => [getAllOrderItemsForDispatch(), getAllProductStock()],
    'production-planning': () => [getAllOrderItemsForDispatch(), getAllProductStock()],
    'skip-delivered': () => [getSkipDeliveredItems()],
  },
};

export const prefetchTab = (page, tab) => {
  const key = `${page}/${tab}`;
  const now = Date.now();
  if (now - (lastRun.get(key) || 0) < REPEAT_AFTER_MS) return;
  lastRun.set(key, now);
  try { (TAB_DATA[page]?.[tab]?.() || []).forEach(p => p?.catch?.(() => {})); } catch { /* ignore */ }
};
