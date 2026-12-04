import { User } from '../models/index.js';
import { Op } from 'sequelize';
import { USER_ROLES } from '../config/constants.js';
import { accessError, assertUserManagement, validateAssignableRole } from '../config/permissions.js';
import type {
  UserInstance,
  PublicUserData,
  UserRole,
  PaginationResult,
} from '../types/index.js';

interface UserFilters {
  role?: UserRole;
  active?: boolean;
  search?: string;
  page?: number;
  limit?: number;
}

export interface UserData {
  username: string;
  email: string;
  password: string;
  fullName: string;
  role?: UserRole;
  active?: boolean;
}

interface UpdateUserData {
  username?: string;
  email?: string;
  password?: string;
  fullName?: string;
  role?: UserRole;
  active?: boolean;
}

export const getUsers = async (
  filters: UserFilters = {}
): Promise<PaginationResult<PublicUserData>> => {
  const { role, active, search, page = 1, limit = 20 } = filters;

  const where: any = {};
  if (role) where.role = role;
  if (active !== undefined) where.active = active;
  if (search) {
    where[Op.or] = [
      { username: { [Op.iLike]: `%${search}%` } },
      { email: { [Op.iLike]: `%${search}%` } },
      { fullName: { [Op.iLike]: `%${search}%` } },
    ];
  }

  const offset = (page - 1) * limit;

  const { count, rows } = await User.findAndCountAll({
    where,
    attributes: { exclude: ['password'] },
    limit,
    offset,
    order: [['fullName', 'ASC']],
  });

  return {
    data: rows.map((user) => user.toPublicJSON()),
    pagination: {
      total: count,
      page,
      limit,
      totalPages: Math.ceil(count / limit),
    },
  };
};

export const getUserById = async (userId: number): Promise<PublicUserData> => {
  const user = await User.findByPk(userId, {
    attributes: { exclude: ['password'] },
  }) as UserInstance | null;
  if (!user) {
    throw new Error('Usuario no encontrado');
  }
  return user.toPublicJSON();
};

export const createUser = async (userData: UserData, actor: UserInstance | undefined): Promise<PublicUserData> => {
  assertUserManagement(actor);
  if (userData.role !== undefined) validateAssignableRole(userData.role);
  if (userData.active !== undefined && typeof userData.active !== 'boolean') {
    throw accessError('El estado activo debe ser verdadero o falso', 400);
  }
  const { username, email, password, fullName, role, active } = userData;

  // Verificar si el usuario ya existe
  const existingUser = await User.findOne({
    where: {
      [Op.or]: [{ username }, { email }],
    },
  });

  if (existingUser) {
    throw new Error('El usuario o email ya existe');
  }

  const user = await User.create({
    username,
    email,
    password,
    fullName,
    role: role || USER_ROLES.ASSISTANT,
    active: active ?? true,
  });

  return user.toPublicJSON();
};

export const updateUser = async (
  userId: number,
  userData: UpdateUserData,
  actor: UserInstance | undefined
): Promise<PublicUserData> => {
  assertUserManagement(actor);
  const user = await User.findByPk(userId) as UserInstance | null;
  if (!user) {
    throw accessError('Usuario no encontrado', 404);
  }
  assertUserManagement(actor, user.role);
  if (userData.role !== undefined) validateAssignableRole(userData.role);

  // Si se actualiza username o email, verificar que no exista otro usuario con esos valores
  if (userData.username || userData.email) {
    const existingUser = await User.findOne({
      where: {
        id: { [Op.ne]: userId },
        [Op.or]: [
          ...(userData.username ? [{ username: userData.username }] : []),
          ...(userData.email ? [{ email: userData.email }] : []),
        ],
      },
    });

    if (existingUser) {
      throw new Error('El usuario o email ya está en uso');
    }
  }

  // Only explicit user-editable fields may be persisted (never id or audit fields).
  const allowedFields = ['username', 'email', 'password', 'fullName', 'role', 'active'] as const;
  const changes = Object.fromEntries(allowedFields.filter(field => userData[field] !== undefined)
    .map(field => [field, userData[field]]));
  await user.update(changes);
  return user.toPublicJSON();
};

export const deleteUser = async (userId: number, actor: UserInstance | undefined): Promise<PublicUserData> => {
  assertUserManagement(actor);
  const user = await User.findByPk(userId) as UserInstance | null;
  if (!user) {
    throw accessError('Usuario no encontrado', 404);
  }
  assertUserManagement(actor, user.role);
  await user.update({ active: false });
  return user.toPublicJSON();
};

export const updateUserPassword = async (
  userId: number,
  newPassword: string,
  actor: UserInstance | undefined
): Promise<{ success: boolean }> => {
  assertUserManagement(actor);
  const user = await User.findByPk(userId) as UserInstance | null;
  if (!user) {
    throw accessError('Usuario no encontrado', 404);
  }
  assertUserManagement(actor, user.role);
  if (typeof newPassword !== 'string' || newPassword.length < 6) {
    throw accessError('La contraseña debe tener al menos 6 caracteres', 400);
  }
  await user.update({ password: newPassword });
  return { success: true };
};

