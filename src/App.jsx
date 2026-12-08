import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';
import { ConfirmDialogProvider } from './hooks/useConfirm';
import Layout from './components/Layout copy';
import Login from './pages/Login';
import MyProfile from './pages/MyProfile/MyProfile';
import ProtectedRoute from './components/ProtectedRoute';
import Settings from './pages/Settings/Settings';
import Sales from './pages/Sales/Sales';
import Purchase from './pages/Purchase/Purchase';
import Master from './pages/Master/Master';
import Pricing from './pages/Pricing/Pricing';
import StockManagement from './pages/StockManagement/StockManagement';
import TransporterTransactions from './pages/TransporterTransactions/TransporterTransactions';
import LiveStockDashboard from './pages/LiveStockDashboard/LiveStockDashboard';
import UltimateIMS from './pages/UltimateIMS/UltimateIMS';
import ChecklistApp from './checklist/ChecklistApp';
import DocsApp from './docs/DocsApp';
import WhatsAppApp from './whatsapp/WhatsAppApp';
import TransactionHistory from './pages/TransactionHistory/TransactionHistory';
import SessionManager from './components/SessionManager';
import { PAGES } from './constants';

function App() {
  return (
    <div className="gradient-bg min-h-screen">
      <ConfirmDialogProvider>
      <Router>
        <SessionManager />
        <Toaster position="top-right" containerStyle={{ zIndex: 99999 }} />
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
      </Router>
      </ConfirmDialogProvider>
    </div >
  );
}

export default App;