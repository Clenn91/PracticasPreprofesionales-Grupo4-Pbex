import { USER_ROLES } from './constants.js';
import type { UserRole } from '../types/index.js';

export const INTERNAL_ROLES: UserRole[] = [
  USER_ROLES.ADMIN, USER_ROLES.SUPERVISOR, USER_ROLES.ASSISTANT, USER_ROLES.MANAGEMENT,
];
export const QUALITY_ROLES: UserRole[] = [USER_ROLES.ADMIN, USER_ROLES.SUPERVISOR, USER_ROLES.ASSISTANT];
export const DASHBOARD_ROLES: UserRole[] = [USER_ROLES.ADMIN, USER_ROLES.SUPERVISOR, USER_ROLES.MANAGEMENT];
export const USER_READ_ROLES: UserRole[] = [USER_ROLES.ADMIN, USER_ROLES.SUPERVISOR];

export const accessError = (message: string, statusCode = 403): Error & { statusCode: number } =>
  Object.assign(new Error(message), { statusCode });

// Validate both the actor and the existing target; never trust a role in the request body.
export const assertUserManagement = (
  actor: { role: UserRole; active: boolean } | undefined,
  targetRole?: UserRole
): void => {
  if (!actor || !actor.active) throw accessError('Usuario no autenticado o inactivo', 401);
  if (targetRole === USER_ROLES.ADMIN && actor.role !== USER_ROLES.ADMIN) {
    throw accessError('Solo un administrador puede modificar una cuenta administrativa');
  }
  if (actor.role !== USER_ROLES.ADMIN) throw accessError('Solo un administrador puede gestionar usuarios');
};

export const validateAssignableRole = (role: unknown): void => {
  if (typeof role !== 'string' || !INTERNAL_ROLES.includes(role as UserRole)) {
    throw accessError('Rol inválido. Solo se permiten los cuatro perfiles internos.', 400);
  }
};
