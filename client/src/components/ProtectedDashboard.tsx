import { ReactNode } from 'react';
import { ProtectedRoute } from './ProtectedRoute';
import { DASHBOARD_ROLES } from '../utils/permissions';

interface ProtectedDashboardProps {
  children: ReactNode;
}

export const ProtectedDashboard = ({ children }: ProtectedDashboardProps) => {
  return <ProtectedRoute allowedRoles={DASHBOARD_ROLES}>{children}</ProtectedRoute>;
};

