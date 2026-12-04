import { Navigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { ReactNode } from 'react';
import type { User } from '../types';
import { hasRole, homeForRole, INTERNAL_ROLES } from '../utils/permissions';

interface ProtectedRouteProps {
  children: ReactNode;
  allowedRoles?: readonly User['role'][];
}

export const ProtectedRoute = ({ children, allowedRoles = INTERNAL_ROLES }: ProtectedRouteProps) => {
  const { user, isAuthenticated, loading } = useAuth();

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary-600"></div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  if (!hasRole(user, allowedRoles)) {
    return <Navigate to={homeForRole(user?.active ? user.role : undefined)} replace />;
  }

  return <>{children}</>;
};

