import {
  ProductionRecord,
  QualityControl,
  Defect,
  Product,
  Alert,
  User,
  sequelize,
} from '../models/index.js';
import { Op } from 'sequelize';
import { sendAlertEmail, isEmailEnabled } from '../config/email.js';
import { DEFAULT_ALERT_THRESHOLD, DEFECT_TYPES, SHIFTS } from '../config/constants.js';
import type {
  PaginationResult,
  ProductionRecordInstance,
  QualityControlInstance,
} from '../types/index.js';

import type { Shift } from '../types/index.js';

interface ProductionRecordData {
  productId: number;
  userId: number;
  lotNumber: string;
  productionDate: Date;
  shift: Shift;
  productionLine: string;
  totalProduced: number;
  totalApproved: number;
  totalRejected: number;
  notes?: string | null;
}

interface ProductionTotals {
  totalProduced: number;
  totalApproved: number;
  totalRejected: number;
}

interface ProductionDetails {
  productId: number;
  lotNumber: string;
  productionDate: string;
  shift: Shift;
  productionLine: string;
}

const qualityError = (message: string, statusCode = 400): Error & { statusCode: number } =>
  Object.assign(new Error(message), { statusCode });

const validateProductionTotals = ({ totalProduced, totalApproved, totalRejected }: ProductionTotals): void => {
  if (![totalProduced, totalApproved, totalRejected].every(Number.isSafeInteger)) {
    throw qualityError('Las cantidades deben ser números enteros');
  }
  if (totalProduced <= 0) throw qualityError('El total producido debe ser mayor a 0');
  if (totalApproved < 0 || totalRejected < 0) {
    throw qualityError('Los valores de aprobados y rechazados no pueden ser negativos');
  }
  if (totalApproved + totalRejected > totalProduced) {
    throw qualityError('La suma de aprobados y rechazados no puede ser mayor que el total producido');
  }
};

interface QualityControlData {
  productionRecordId: number;
  userId: number;
  weight?: number | null;
  diameter?: number | null;
  height?: number | null;
  width?: number | null;
  otherMeasurements?: Record<string, any> | null;
  approved?: boolean;
  notes?: string | null;
  defects?: Array<{
    defectType: string;
    quantity: number;
    description?: string | null;
  }>;
}

interface QualityControlFilters {
  productId?: number;
  productionRecordId?: number;
  startDate?: string;
  endDate?: string;
  shift?: string;
  page?: number;
  limit?: number;
}

interface ProductionRecordFilters {
  productId?: number;
  userId?: number;
  startDate?: string;
  endDate?: string;
  shift?: string;
  lotNumber?: string;
  hasQualityControl?: boolean;
  page?: number;
  limit?: number;
}

export const createProductionRecord = async (
  recordData: ProductionRecordData
): Promise<ProductionRecordInstance> => {
  const {
    productId,
    userId,
    lotNumber,
    productionDate,
    shift,
    productionLine,
    totalProduced,
    totalApproved,
    totalRejected,
    notes,
  } = recordData;

  validateProductionTotals({ totalProduced, totalApproved, totalRejected });

  const record = await ProductionRecord.create({
    productId,
    userId,
    lotNumber,
    productionDate,
    shift,
    productionLine,
    totalProduced,
    totalApproved,
    totalRejected,
    notes,
  });

  return await ProductionRecord.findByPk(record.id, {
    include: [
      { model: Product, as: 'product' },
      { model: User, as: 'user' },
    ],
  }) as ProductionRecordInstance;
};

export const updateProductionRecord = async (
  recordId: number,
  updates: Partial<ProductionTotals>,
  details?: ProductionDetails
): Promise<ProductionRecordInstance> => {
  if (!Number.isSafeInteger(recordId) || recordId <= 0) throw qualityError('Registro de producción inválido');
  return sequelize.transaction(async (transaction) => {
    // Use the same lock as control creation so quantities cannot change under a control.
    const record = await ProductionRecord.findByPk(recordId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!record) throw qualityError('Registro de producción no encontrado', 404);
    if (await QualityControl.findOne({ where: { productionRecordId: recordId }, transaction })) {
      throw qualityError('No se puede editar una producción que ya tiene control de calidad', 409);
    }
    const totals = {
      totalProduced: updates.totalProduced === undefined ? record.totalProduced : updates.totalProduced,
      totalApproved: updates.totalApproved === undefined ? record.totalApproved : updates.totalApproved,
      totalRejected: updates.totalRejected === undefined ? record.totalRejected : updates.totalRejected,
    };
    validateProductionTotals(totals);
    if (details) {
      if (!Number.isSafeInteger(details.productId) || details.productId <= 0 ||
          !await Product.findByPk(details.productId, { transaction })) {
        throw qualityError('Producto inválido');
      }
      if (typeof details.lotNumber !== 'string' || !details.lotNumber.trim() || details.lotNumber.length > 100) {
        throw qualityError('El número de lote es obligatorio y no puede superar 100 caracteres');
      }
      if (typeof details.productionDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(details.productionDate) ||
          !Number.isFinite(Date.parse(details.productionDate)) ||
          new Date(details.productionDate).toISOString().slice(0, 10) !== details.productionDate) {
        throw qualityError('Fecha de producción inválida');
      }
      if (!Object.values(SHIFTS).includes(details.shift)) throw qualityError('Turno inválido');
      if (typeof details.productionLine !== 'string' || details.productionLine.length > 50) {
        throw qualityError('La línea de producción no puede superar 50 caracteres');
      }
      await record.update({ ...totals, productId: details.productId, lotNumber: details.lotNumber,
        productionDate: details.productionDate, shift: details.shift,
        productionLine: details.productionLine }, { transaction });
    } else {
      await record.update(totals, { transaction });
    }
    return record;
  });
};

export const createQualityControl = async (
  controlData: QualityControlData
): Promise<QualityControlInstance> => {
  const {
    productionRecordId,
    userId,
    weight,
    diameter,
    height,
    width,
    otherMeasurements,
    approved,
    notes,
    defects,
  } = controlData;

  if (!Array.isArray(defects ?? [])) throw qualityError('Los defectos deben ser una lista');
  const defectRows = defects ?? [];
  for (const defect of defectRows) {
    if (!defect || !Object.values(DEFECT_TYPES).includes(defect.defectType as any)) {
      throw qualityError('Tipo de defecto inválido');
    }
    if (!Number.isSafeInteger(defect.quantity) || defect.quantity < 0) {
      throw qualityError('La cantidad de cada defecto debe ser un entero no negativo');
    }
  }

  const { qualityControl, productionRecord, product, alert, threshold, wastePercentage } = await sequelize.transaction(async (transaction) => {
    const productionRecord = await ProductionRecord.findByPk(productionRecordId, {
      transaction, lock: transaction.LOCK.UPDATE,
    });
    if (!productionRecord) throw qualityError('Registro de producción no encontrado', 404);
    if (await QualityControl.findOne({ where: { productionRecordId }, transaction })) {
      throw qualityError('Ya existe un control de calidad para este registro de producción. Cada registro solo puede tener un control de calidad.', 409);
    }
    const totalDefects = defectRows.reduce((sum, defect) => sum + defect.quantity, 0);
    if (productionRecord.totalProduced <= 0 || totalDefects > productionRecord.totalProduced) {
      throw qualityError('Los defectos no pueden superar el total producido (merma máxima: 100 %)');
    }
    const wastePercentage = Number(((totalDefects / productionRecord.totalProduced) * 100).toFixed(2));
    const qualityControl = await QualityControl.create({
      productionRecordId, userId, weight, diameter, height, width, otherMeasurements,
      wastePercentage, approved: approved ?? true, notes,
    }, { transaction });
    // Keep writes sequential: any database error rolls back the entire control.
    for (const defect of defectRows) {
      await Defect.create({
        qualityControlId: qualityControl.id, defectType: defect.defectType as any,
        quantity: defect.quantity, description: defect.description,
      }, { transaction });
    }
    const product = await Product.findByPk(productionRecord.productId, { transaction });
    const threshold = Number(product?.alertThreshold ?? DEFAULT_ALERT_THRESHOLD);
    const alert = wastePercentage > threshold ? await Alert.create({
      productId: productionRecord.productId, productionRecordId, qualityControlId: qualityControl.id,
      alertType: 'waste_threshold', threshold, actualValue: wastePercentage, status: 'activa',
    }, { transaction }) : null;
    return { qualityControl, productionRecord, product, alert, threshold, wastePercentage };
  });

  // Notifications happen after commit; a mail failure must not turn a saved control into an HTTP error.
  if (alert && isEmailEnabled) {
    try {
      const supervisors = await User.findAll({
        where: {
          role: { [Op.in]: ['supervisor', 'administrador'] },
          active: true,
        },
      });

      let emailSent = supervisors.length > 0;
      for (const supervisor of supervisors) {
        const result = await sendAlertEmail(supervisor.email, {
          productName: product!.name,
          lotNumber: productionRecord!.lotNumber,
          wastePercentage,
          threshold,
          date: new Date(),
        });
        emailSent = result.success && emailSent;
      }

      await alert.update({ emailSent });
    } catch (error) {
      console.error('No se pudo enviar la notificación de calidad:', error);
    }
  }

  return await QualityControl.findByPk(qualityControl.id, {
    include: [
      { model: ProductionRecord, as: 'productionRecord' },
      { model: User, as: 'user' },
      { model: Defect, as: 'defects' },
    ],
  }) as QualityControlInstance;
};

export const getQualityControls = async (
  filters: QualityControlFilters = {}
): Promise<PaginationResult<QualityControlInstance>> => {
  const {
    productId,
    productionRecordId,
    startDate,
    endDate,
    shift,
    page = 1,
    limit = 20,
  } = filters;

  const where: any = {};
  if (productId) where.productId = productId;
  if (productionRecordId) where.productionRecordId = productionRecordId;
  if (shift) where.shift = shift;

  const offset = (page - 1) * limit;

  const { count, rows } = await QualityControl.findAndCountAll({
    where,
    include: [
      {
        model: ProductionRecord,
        as: 'productionRecord',
        where: startDate || endDate
          ? {
              productionDate: {
                ...(startDate && { [Op.gte]: startDate }),
                ...(endDate && { [Op.lte]: endDate }),
              },
            }
          : {},
        include: [{ model: Product, as: 'product' }],
      },
      { model: User, as: 'user' },
      { model: Defect, as: 'defects' },
    ],
    limit,
    offset,
    order: [['createdAt', 'DESC']],
  });

  return {
    data: rows as QualityControlInstance[],
    pagination: {
      total: count,
      page,
      limit,
      totalPages: Math.ceil(count / limit),
    },
  };
};

export const getProductionRecords = async (
  filters: ProductionRecordFilters = {}
): Promise<PaginationResult<ProductionRecordInstance>> => {
  const {
    productId,
    userId,
    startDate,
    endDate,
    shift,
    lotNumber,
    hasQualityControl,
    page = 1,
    limit = 20,
  } = filters;

  const where: any = {};
  if (productId) where.productId = productId;
  if (userId) where.userId = userId;
  if (shift) where.shift = shift;
  if (lotNumber) where.lotNumber = { [Op.like]: `%${lotNumber}%` };

  if (startDate || endDate) {
    where.productionDate = {
      ...(startDate && { [Op.gte]: startDate }),
      ...(endDate && { [Op.lte]: endDate }),
    };
  }

  const offset = (page - 1) * limit;

  const includeOptions: any[] = [
    { model: Product, as: 'product' },
    { model: User, as: 'user' },
  ];

  // Si se requiere que tenga control de calidad, incluir la relación
  if (hasQualityControl) {
    includeOptions.push({
      model: QualityControl,
      as: 'qualityControls',
      required: true, // INNER JOIN - solo registros con control de calidad
    });
  }

  const { count, rows } = await ProductionRecord.findAndCountAll({
    where,
    include: includeOptions,
    distinct: true, // Importante cuando hay múltiples relaciones
    limit,
    offset,
    order: [['productionDate', 'DESC'], ['createdAt', 'DESC']],
  });

  return {
    data: rows as ProductionRecordInstance[],
    pagination: {
      total: count,
      page,
      limit,
      totalPages: Math.ceil(count / limit),
    },
  };
};

