import type { User } from '../types';
import { USER_ROLES } from './constants';

type Role = User['role'];
export const INTERNAL_ROLES: Role[] = [USER_ROLES.ADMIN, USER_ROLES.SUPERVISOR, USER_ROLES.ASSISTANT, USER_ROLES.MANAGEMENT];
export const QUALITY_ROLES: Role[] = [USER_ROLES.ADMIN, USER_ROLES.SUPERVISOR, USER_ROLES.ASSISTANT];
export const DASHBOARD_ROLES: Role[] = [USER_ROLES.ADMIN, USER_ROLES.SUPERVISOR, USER_ROLES.MANAGEMENT];
export const USER_READ_ROLES: Role[] = [USER_ROLES.ADMIN, USER_ROLES.SUPERVISOR];
export const ADMIN_ROLES: Role[] = [USER_ROLES.ADMIN];
export const hasRole = (user: User | null, roles: readonly Role[]): boolean =>
  !!user?.active && roles.includes(user.role);
export const homeForRole = (role?: Role): string =>
  role === USER_ROLES.ASSISTANT ? '/dashboard/quality/register'
    : role && DASHBOARD_ROLES.includes(role) ? '/dashboard' : '/public-products';
