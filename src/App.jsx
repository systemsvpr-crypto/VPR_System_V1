import React, { lazy, Suspense } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';
import { ConfirmDialogProvider } from './hooks/useConfirm';
import Layout from './components/Layout copy';
import Login from './pages/Login';
import ProtectedRoute from './components/ProtectedRoute';
import SessionManager from './components/SessionManager';
import { PAGES } from './constants';

// Each page loads its own code only when it is opened (smaller first download).
const MyProfile = lazy(() => import('./pages/MyProfile/MyProfile'));
const Settings = lazy(() => import('./pages/Settings/Settings'));
const Sales = lazy(() => import('./pages/Sales/Sales'));
const Purchase = lazy(() => import('./pages/Purchase/Purchase'));
const Master = lazy(() => import('./pages/Master/Master'));
const Pricing = lazy(() => import('./pages/Pricing/Pricing'));
const StockManagement = lazy(() => import('./pages/StockManagement/StockManagement'));
const TransporterTransactions = lazy(() => import('./pages/TransporterTransactions/TransporterTransactions'));
const LiveStockDashboard = lazy(() => import('./pages/LiveStockDashboard/LiveStockDashboard'));
const UltimateIMS = lazy(() => import('./pages/UltimateIMS/UltimateIMS'));
const ChecklistApp = lazy(() => import('./checklist/ChecklistApp'));
const DocsApp = lazy(() => import('./docs/DocsApp'));
const WhatsAppApp = lazy(() => import('./whatsapp/WhatsAppApp'));
const TransactionHistory = lazy(() => import('./pages/TransactionHistory/TransactionHistory'));

function App() {
  return (
    <div className="gradient-bg min-h-screen">
      <ConfirmDialogProvider>
      <Router>
        <SessionManager />
        <Toaster position="top-right" containerStyle={{ zIndex: 99999 }} />
        <Suspense fallback={null}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/" element={
            <ProtectedRoute>
              <Layout />
            </ProtectedRoute>
          }>
            <Route index element={<Navigate to={`/${PAGES.find(p => p.id === 'live-stock-dashboard').id}`} replace />} />
            <Route path="live-stock-dashboard" element={<LiveStockDashboard />} />
            <Route path="stock-management" element={<StockManagement />} />
            <Route path="transporter-transactions" element={<TransporterTransactions />} />
            <Route path="master" element={<Master />} />
            <Route path="pricing" element={<Pricing />} />
            <Route path="settings" element={<Settings />} />
            <Route path="sales" element={<Sales />} />
            <Route path="purchase" element={<Purchase />} />
            <Route path="ultimate-ims" element={<UltimateIMS />} />
            <Route path="checklist/*" element={<ChecklistApp />} />
            <Route path="docs/*" element={<DocsApp />} />
            <Route path="whatsapp/*" element={<WhatsAppApp />} />
            <Route path="transaction-history" element={<TransactionHistory />} />
            <Route path="my-profile" element={<MyProfile />} />
          </Route>

          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        </Suspense>
      </Router>
      </ConfirmDialogProvider>
    </div >
  );
}

export default App;