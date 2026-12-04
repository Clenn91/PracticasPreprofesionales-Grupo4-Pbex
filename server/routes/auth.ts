import express, { Router } from 'express';
import {
  loginController,
  registerController,
  getCurrentUserController,
} from '../controllers/authController.js';
import { authenticate, authorize } from '../middleware/auth.js';
import { USER_ROLES } from '../config/constants.js';
import { authLimiter } from '../middleware/security.js';

const router: Router = express.Router();

router.post('/login', authLimiter, loginController);
router.post('/register', authenticate, authorize(USER_ROLES.ADMIN), authLimiter, registerController);
router.get('/me', authenticate, getCurrentUserController);

export default router;

