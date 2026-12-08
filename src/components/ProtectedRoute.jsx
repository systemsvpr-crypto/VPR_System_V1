import React, { useEffect } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import toast from 'react-hot-toast';
import useAuthStore from '../store/authStore';

const ProtectedRoute = ({ children }) => {
  const { pathname } = useLocation();
  const { user, isAuthenticated, expiresAt, logout } = useAuthStore();
  const isSessionExpired =
    !isAuthenticated ||
    !user ||
    typeof expiresAt !== 'number' ||
    Date.now() >= expiresAt;

  useEffect(() => {
    if (isSessionExpired && (user || isAuthenticated)) {
      logout();
      toast.error('Session expired due to 15 minutes of inactivity. Please sign in again.', {
        id: 'session-expired',
      });
    }
  }, [isSessionExpired, user, isAuthenticated, logout]);

  if (isSessionExpired) {
    return <Navigate to="/login" replace />;
  }

  if (user.role === 'SUPER ADMIN' || user.role?.toUpperCase().includes('ADMIN')) {
    return <>{children}</>;
  }

  const allowedPages = user.page_access || [];

  // Normalize location to match page IDs (remove leading slash)
  let currentPath = pathname.substring(1);

  // Handle root path explicitly
  if (pathname === '/') currentPath = '/';

  // Check if the current path is allowed
  const isAllowed =
    allowedPages.includes(currentPath) ||
    (currentPath === '/' && allowedPages.includes('/')) ||
    allowedPages.some(page =>
      page !== '/' && (currentPath === page || currentPath.startsWith(`${page}/`))
    );

  if (!isAllowed) {
    const fallback = allowedPages.length > 0 ? allowedPages[0] : null;

    if (!fallback) {
      return <Navigate to="/login" replace />;
    }

    const redirectPath = fallback === '/' ? '/' : `/${fallback}`;

    if (pathname !== redirectPath) {
      return <Navigate to={redirectPath} replace />;
    }
  }

  return <>{children}</>;
};

export default ProtectedRoute;
