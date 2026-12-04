import jwt, { SignOptions } from 'jsonwebtoken';
import { User } from '../models/index.js';
import { accessError } from '../config/permissions.js';
import { createUser } from './userService.js';
import type { UserData } from './userService.js';
import type { LoginResult, PublicUserData, UserInstance } from '../types/index.js';

export const login = async (username: string, password: string): Promise<LoginResult> => {
  const user = await User.scope('withPassword').findOne({
    where: { username, active: true },
  });

  if (!user) {
    throw accessError('Credenciales inválidas', 401);
  }

  const isValidPassword = await user.comparePassword(password);
  if (!isValidPassword) {
    throw accessError('Credenciales inválidas', 401);
  }

  // Actualizar último login
  await user.update({ lastLogin: new Date() });

  // Generar token
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    throw new Error('JWT_SECRET no está configurado');
  }
  const expiresIn = process.env.JWT_EXPIRES_IN || '24h';
  const token = jwt.sign(
    {
      userId: user.id,
      username: user.username,
      role: user.role,
    },
    jwtSecret,
    {
      expiresIn,
    } as SignOptions
  );

  return {
    token,
    user: user.toPublicJSON(),
  };
};

// Legacy registration endpoint uses exactly the same authorization as user management.
export const register = (userData: UserData, actor: UserInstance | undefined): Promise<PublicUserData> =>
  createUser(userData, actor);

export const getCurrentUser = async (userId: number): Promise<PublicUserData> => {
  const user = await User.findByPk(userId);
  if (!user) {
    throw new Error('Usuario no encontrado');
  }
  return user.toPublicJSON();
};

