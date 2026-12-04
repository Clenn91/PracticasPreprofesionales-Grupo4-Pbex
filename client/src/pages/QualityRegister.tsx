import Dialog from '../components/Dialog';
import { useState, useRef, FormEvent, ChangeEvent } from 'react';
import { useQuery, useMutation, useQueryClient } from 'react-query';
import { qualityAPI, productAPI } from '../services/api';
import type { ProductionRecordInput } from '../services/api';
import toast from 'react-hot-toast';
import { SHIFTS, DEFECT_TYPES } from '../utils/constants';
import type { Product } from '../types';

interface DefectForm {
  defectType: string;
  quantity: number;
  description: string;
}

interface QualityFormData {
  productId: string;
  lotNumber: string;
  productionDate: string;
  shift: string;
  productionLine: string;
  totalProduced: number | string;
  totalApproved: number | string;
  totalRejected: number | string;
  weight: string;
  diameter: string;
  height: string;
  width: string;
  defects: DefectForm[];
  productionRecordId?: number;
}

type ProductionDraft = Pick<QualityFormData, 'totalProduced' | 'totalApproved' | 'totalRejected'>;

const QualityRegister = () => {
  const [step, setStep] = useState<number>(1);
  const [showSummary, setShowSummary] = useState<boolean>(false);
  const [showEditProduction, setShowEditProduction] = useState<boolean>(false);
  const [productionDraft, setProductionDraft] = useState<ProductionDraft>({ totalProduced: 0, totalApproved: 0, totalRejected: 0 });
  const [editError, setEditError] = useState('');
  const [formData, setFormData] = useState<QualityFormData>({
    productId: '',
    lotNumber: '',
    productionDate: new Date().toISOString().split('T')[0],
    shift: SHIFTS.MORNING,
    productionLine: '',
    totalProduced: 0,
    totalApproved: 0,
    totalRejected: 0,
    weight: '',
    diameter: '',
    height: '',
    width: '',
    defects: [],
  });

  const queryClient = useQueryClient();
  const productionSubmitPending = useRef(false);

  const { data: products } = useQuery<Product[]>('products', () =>
    productAPI.getAll({ active: true }).then((res) => res.data.data)
  );

  // Obtener historial de controles para el mismo lote
  const { data: historyData } = useQuery(
    ['quality-controls-history', formData.lotNumber],
    () =>
      qualityAPI
        .getQualityControls({
          productionRecordId: formData.productionRecordId,
        })
        .then((res) => res.data),
    { enabled: !!formData.productionRecordId && step === 2 }
  );

  const saveProductionRecordMutation = useMutation(
    (data: ProductionRecordInput) => formData.productionRecordId
      ? qualityAPI.saveProductionRecord(formData.productionRecordId, data)
      : qualityAPI.createProductionRecord(data),
    {
      onSuccess: (response: any) => {
        const record = response.data.data;
        toast.success(formData.productionRecordId ? 'Registro de producción actualizado' : 'Registro de producción creado');
        setFormData((prev) => ({
          ...prev,
          productId: String(record.productId), lotNumber: record.lotNumber,
          productionDate: record.productionDate, shift: record.shift, productionLine: record.productionLine || '',
          totalProduced: record.totalProduced, totalApproved: record.totalApproved, totalRejected: record.totalRejected,
          productionRecordId: record.id,
        }));
        setStep(2);
        queryClient.invalidateQueries('dashboard-metrics');
      },
      onError: (error: any) => {
        toast.error(error.response?.data?.message || 'Error al guardar el registro de producción');
      },
      onSettled: () => { productionSubmitPending.current = false; },
    }
  );

  const updateProductionMutation = useMutation(
    (totals: { totalProduced: number; totalApproved: number; totalRejected: number }) =>
      qualityAPI.updateProductionRecord(formData.productionRecordId!, totals),
    {
      onSuccess: (response) => {
        const record = response.data.data;
        setFormData((previous) => ({ ...previous, totalProduced: record.totalProduced,
          totalApproved: record.totalApproved, totalRejected: record.totalRejected }));
        setShowEditProduction(false);
        queryClient.invalidateQueries('dashboard-metrics');
        toast.success('Registro de producción actualizado');
      },
      onError: (error: any) => setEditError(error.response?.data?.message || 'No se pudieron guardar los cambios'),
    }
  );

  const handleEditProductionSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (updateProductionMutation.isLoading) return;
    const totals = { totalProduced: Number(productionDraft.totalProduced),
      totalApproved: Number(productionDraft.totalApproved), totalRejected: Number(productionDraft.totalRejected) };
    if (!Object.values(totals).every(Number.isSafeInteger) || totals.totalProduced <= 0 ||
        totals.totalApproved < 0 || totals.totalRejected < 0 ||
        totals.totalApproved + totals.totalRejected > totals.totalProduced) {
      setEditError('Introduce cantidades enteras válidas. Los aprobados y rechazados no pueden superar el total producido.');
      return;
    }
    setEditError('');
    updateProductionMutation.mutate(totals);
  };

  const createQualityControlMutation = useMutation(
    (data: any) => qualityAPI.createQualityControl(data),
    {
      onSuccess: () => {
        toast.success('Control de calidad registrado');
        queryClient.invalidateQueries('dashboard-metrics');
        setFormData({
          productId: '',
          lotNumber: '',
          productionDate: new Date().toISOString().split('T')[0],
          shift: SHIFTS.MORNING,
          productionLine: '',
          totalProduced: 0,
          totalApproved: 0,
          totalRejected: 0,
          weight: '',
          diameter: '',
          height: '',
          width: '',
          defects: [],
        });
        setStep(1);
      },
      onError: (error: any) => {
        toast.error(error.response?.data?.message || 'Error al registrar control');
      },
    }
  );

  const handleProductionSubmit = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    if (productionSubmitPending.current) return;
    
    const totalProduced = Number(formData.totalProduced);
    const totalApproved = Number(formData.totalApproved);
    const totalRejected = Number(formData.totalRejected);

    // Validaciones
    if (![totalProduced, totalApproved, totalRejected].every(Number.isSafeInteger)) {
      toast.error('Las cantidades deben ser números enteros');
      return;
    }
    if (totalProduced <= 0) {
      toast.error('El total producido debe ser mayor a 0');
      return;
    }

    if (totalApproved < 0 || totalRejected < 0) {
      toast.error('Los valores de aprobados y rechazados no pueden ser negativos');
      return;
    }

    if (totalApproved + totalRejected > totalProduced) {
      toast.error(
        `La suma de aprobados (${totalApproved}) y rechazados (${totalRejected}) no puede ser mayor que el total producido (${totalProduced})`
      );
      return;
    }

    productionSubmitPending.current = true;
    saveProductionRecordMutation.mutate({
      productId: parseInt(formData.productId),
      lotNumber: formData.lotNumber,
      productionDate: formData.productionDate,
      shift: formData.shift,
      productionLine: formData.productionLine,
      totalProduced,
      totalApproved,
      totalRejected,
    });
  };

  const handleQualitySubmit = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();

    if (formData.defects.some(defect => !defect.defectType || !Number.isSafeInteger(defect.quantity) || defect.quantity < 0)) {
      toast.error('Selecciona el tipo de cada defecto e introduce cantidades enteras no negativas');
      return;
    }
    if (formData.defects.reduce((sum, defect) => sum + defect.quantity, 0) > Number(formData.totalProduced)) {
      toast.error('Los defectos no pueden superar el total producido (merma máxima: 100 %)');
      return;
    }
    
    // Validar que hay al menos un defecto si se rechazaron productos
    const totalRejected = parseInt(formData.totalRejected.toString());
    if (totalRejected > 0 && formData.defects.length === 0) {
      toast.error('Debe registrar al menos un defecto si hay productos rechazados');
      return;
    }

    // Mostrar resumen antes de enviar
    setShowSummary(true);
  };

  const confirmQualitySubmit = (): void => {
    createQualityControlMutation.mutate({
      productionRecordId: formData.productionRecordId,
      weight: formData.weight ? parseFloat(formData.weight) : null,
      diameter: formData.diameter ? parseFloat(formData.diameter) : null,
      height: formData.height ? parseFloat(formData.height) : null,
      width: formData.width ? parseFloat(formData.width) : null,
      approved: Number(formData.totalApproved) > Number(formData.totalRejected),
      defects: formData.defects,
    });
    setShowSummary(false);
  };

  const addDefect = (): void => {
    setFormData((prev) => ({
      ...prev,
      defects: [...prev.defects, { defectType: '', quantity: 0, description: '' }],
    }));
  };

  const updateDefect = (index: number, field: keyof DefectForm, value: string | number): void => {
    setFormData((prev) => {
      const newDefects = [...prev.defects];
      newDefects[index] = { ...newDefects[index], [field]: value };
      return { ...prev, defects: newDefects };
    });
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold text-gray-900">Registro de Calidad</h1>
        <p className="mt-1 text-sm text-gray-500">
          Registre los datos de producción y control de calidad
        </p>
      </div>

      <div className="card">
        <ol aria-label="Pasos del registro" className="mb-6 grid grid-cols-2 gap-4 border-b border-gray-200 pb-5 text-sm">
          <li aria-current={step === 1 ? 'step' : undefined} className={step === 1 ? 'font-bold text-primary-700' : 'text-gray-500'}>1. Registro de producción</li>
          <li aria-current={step === 2 ? 'step' : undefined} className={step === 2 ? 'font-bold text-primary-700' : 'text-gray-500'}>2. Control de calidad</li>
        </ol>
        <p className="mb-6 text-sm text-gray-600">{step === 1 ? 'Selecciona el producto y registra el lote y las cantidades para continuar.' : 'Revisa la producción, añade las mediciones y registra los defectos si corresponde.'} Los campos con * son obligatorios.</p>

        {step === 1 ? (
          <form onSubmit={handleProductionSubmit} className="space-y-4">
            <fieldset disabled={saveProductionRecordMutation.isLoading} className="contents">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label htmlFor="qualityregister-field-1" className="block text-sm font-medium text-gray-700 mb-1">
                  Producto *
                </label>
                <select id="qualityregister-field-1"
                  className="input"
                  value={formData.productId}
                  onChange={(e: ChangeEvent<HTMLSelectElement>) => setFormData({ ...formData, productId: e.target.value })}
                  required
                >
                  <option value="">Seleccione un producto</option>
                  {products?.map((product) => (
                    <option key={product.id} value={product.id}>
                      {product.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="qualityregister-field-2" className="block text-sm font-medium text-gray-700 mb-1">
                  Número de Lote *
                </label>
                <input id="qualityregister-field-2"
                  type="text"
                  className="input"
                  value={formData.lotNumber}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setFormData({ ...formData, lotNumber: e.target.value })}
                  required
                />
              </div>

              <div>
                <label htmlFor="qualityregister-field-3" className="block text-sm font-medium text-gray-700 mb-1">
                  Fecha de Producción *
                </label>
                <input id="qualityregister-field-3"
                  type="date"
                  className="input"
                  value={formData.productionDate}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setFormData({ ...formData, productionDate: e.target.value })}
                  required
                />
              </div>

              <div>
                <label htmlFor="qualityregister-field-4" className="block text-sm font-medium text-gray-700 mb-1">
                  Turno *
                </label>
                <select id="qualityregister-field-4"
                  className="input"
                  value={formData.shift}
                  onChange={(e: ChangeEvent<HTMLSelectElement>) => setFormData({ ...formData, shift: e.target.value })}
                  required
                >
                  <option value={SHIFTS.MORNING}>Mañana</option>
                  <option value={SHIFTS.AFTERNOON}>Tarde</option>
                  <option value={SHIFTS.NIGHT}>Noche</option>
                </select>
              </div>

              <div>
                <label htmlFor="qualityregister-field-5" className="block text-sm font-medium text-gray-700 mb-1">
                  Línea de Producción
                </label>
                <input id="qualityregister-field-5"
                  type="text"
                  className="input"
                  value={formData.productionLine}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setFormData({ ...formData, productionLine: e.target.value })}
                />
              </div>

              <div>
                <label htmlFor="qualityregister-field-6" className="block text-sm font-medium text-gray-700 mb-1">
                  Total Producido *
                </label>
                <input id="qualityregister-field-6"
                  type="number"
                  className="input"
                  value={formData.totalProduced}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setFormData({ ...formData, totalProduced: e.target.value })}
                  required
                  min="0"
                />
              </div>

              <div>
                <label htmlFor="qualityregister-field-7" className="block text-sm font-medium text-gray-700 mb-1">
                  Total Aprobado *
                </label>
                <input id="qualityregister-field-7"
                  type="number"
                  className="input"
                  value={formData.totalApproved}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setFormData({ ...formData, totalApproved: e.target.value })}
                  required
                  min="0"
                />
              </div>

              <div>
                <label htmlFor="qualityregister-field-8" className="block text-sm font-medium text-gray-700 mb-1">
                  Total Rechazado *
                </label>
                <input id="qualityregister-field-8"
                  type="number"
                  className="input"
                  value={formData.totalRejected}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setFormData({ ...formData, totalRejected: e.target.value })}
                  required
                  min="0"
                />
              </div>
            </div>

            <div className="form-actions">
              <button type="submit" className="btn btn-primary" disabled={saveProductionRecordMutation.isLoading}>
                {saveProductionRecordMutation.isLoading ? 'Guardando producción...' : 'Continuar a control de calidad'}
              </button>
            </div>
            </fieldset>
          </form>
        ) : (
          <>
            {/* Resumen del registro de producción */}
            <div className="mb-6 p-4 bg-gray-50 rounded-lg">
              <div className="flex flex-wrap justify-between items-start gap-3 mb-4">
                <h3 className="font-semibold text-lg">Resumen del Registro de Producción</h3>
                <button
                  type="button"
                  onClick={() => {
                    setProductionDraft({ totalProduced: formData.totalProduced,
                      totalApproved: formData.totalApproved, totalRejected: formData.totalRejected });
                    setEditError('');
                    setShowEditProduction(true);
                  }}
                  className="btn btn-secondary text-xs"
                >
                  Editar
                </button>
              </div>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
                <div>
                  <span className="text-gray-600">Producto:</span>
                  <p className="font-medium">
                    {products?.find((p) => p.id.toString() === formData.productId)?.name || 'N/A'}
                  </p>
                </div>
                <div>
                  <span className="text-gray-600">Lote:</span>
                  <p className="font-medium">{formData.lotNumber}</p>
                </div>
                <div>
                  <span className="text-gray-600">Total Producido:</span>
                  <p className="font-medium">{formData.totalProduced}</p>
                </div>
                <div>
                  <span className="text-gray-600">Aprobados/Rechazados:</span>
                  <p className="font-medium">
                    {formData.totalApproved} / {formData.totalRejected}
                  </p>
                </div>
              </div>
            </div>

            {/* Historial de controles para el mismo lote */}
            {historyData?.data && historyData.data.length > 0 && (
              <div className="mb-6 p-4 bg-yellow-50 border border-yellow-200 rounded-lg">
                <h4 className="font-semibold text-sm mb-2 text-yellow-800">
                  ⚠️ Ya existe un control de calidad para este registro
                </h4>
                <p className="text-xs text-yellow-700">
                  Cada registro de producción solo puede tener un control de calidad.
                </p>
              </div>
            )}

            <form onSubmit={handleQualitySubmit} className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label htmlFor="qualityregister-field-9" className="block text-sm font-medium text-gray-700 mb-1">
                  Peso (g)
                </label>
                <input id="qualityregister-field-9"
                  type="number"
                  step="0.001"
                  className="input"
                  value={formData.weight}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setFormData({ ...formData, weight: e.target.value })}
                />
              </div>

              <div>
                <label htmlFor="qualityregister-field-10" className="block text-sm font-medium text-gray-700 mb-1">
                  Diámetro (mm)
                </label>
                <input id="qualityregister-field-10"
                  type="number"
                  step="0.01"
                  className="input"
                  value={formData.diameter}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setFormData({ ...formData, diameter: e.target.value })}
                />
              </div>

              <div>
                <label htmlFor="qualityregister-field-11" className="block text-sm font-medium text-gray-700 mb-1">
                  Altura (mm)
                </label>
                <input id="qualityregister-field-11"
                  type="number"
                  step="0.01"
                  className="input"
                  value={formData.height}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setFormData({ ...formData, height: e.target.value })}
                />
              </div>

              <div>
                <label htmlFor="qualityregister-field-12" className="block text-sm font-medium text-gray-700 mb-1">
                  Ancho (mm)
                </label>
                <input id="qualityregister-field-12"
                  type="number"
                  step="0.01"
                  className="input"
                  value={formData.width}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setFormData({ ...formData, width: e.target.value })}
                />
              </div>
            </div>

            <div>
              <div className="flex justify-between items-center mb-2">
                <label htmlFor="qualityregister-field-13" className="block text-sm font-medium text-gray-700">
                  Defectos
                </label>
                <button
                  type="button"
                  onClick={addDefect}
                  className="btn btn-secondary text-sm"
                >
                  + Agregar Defecto
                </button>
              </div>

              {formData.defects.map((defect, index) => (
                <fieldset key={index} className="mb-4 grid grid-cols-1 gap-4 rounded-md border border-gray-200 p-4 md:grid-cols-3">
                  <legend className="px-1 text-sm font-semibold text-primary-700">Defecto {index + 1}</legend>
                  <div>
                  <label htmlFor={`defect-type-${index}`} className="mb-1 block text-sm font-medium text-gray-700">Tipo de defecto</label>
                  <select
                    id={`defect-type-${index}`}
                    className="input"
                    value={defect.defectType}
                    onChange={(e: ChangeEvent<HTMLSelectElement>) => updateDefect(index, 'defectType', e.target.value)}
                  >
                    <option value="">Tipo de defecto</option>
                    {Object.values(DEFECT_TYPES).map((type) => (
                      <option key={type} value={type}>
                        {type.charAt(0).toUpperCase() + type.slice(1)}
                      </option>
                    ))}
                  </select>
                  </div>
                  <div>
                  <label htmlFor={`defect-quantity-${index}`} className="mb-1 block text-sm font-medium text-gray-700">Cantidad</label>
                  <input
                    id={`defect-quantity-${index}`}
                    type="number"
                    className="input"
                    placeholder="Cantidad"
                    value={defect.quantity}
                    onChange={(e: ChangeEvent<HTMLInputElement>) => updateDefect(index, 'quantity', parseInt(e.target.value) || 0)}
                    min="0"
                  />
                  </div>
                  <div>
                  <label htmlFor={`defect-description-${index}`} className="mb-1 block text-sm font-medium text-gray-700">Descripción</label>
                  <input
                    id={`defect-description-${index}`}
                    type="text"
                    className="input"
                    placeholder="Descripción"
                    value={defect.description}
                    onChange={(e: ChangeEvent<HTMLInputElement>) => updateDefect(index, 'description', e.target.value)}
                  />
                  </div>
                </fieldset>
              ))}
            </div>

            <div className="form-actions !justify-between">
              <button
                type="button"
                onClick={() => setStep(1)}
                className="btn btn-secondary"
              >
                Volver
              </button>
              <button type="submit" className="btn btn-primary">
                Revisar y Confirmar
              </button>
            </div>
          </form>

          {/* Modal de resumen */}
          {showSummary && (
            <Dialog title={"Revisar control de calidad"} onClose={() => setShowSummary(false)} busy={createQualityControlMutation.isLoading} wide
          description="Comprueba las mediciones y los defectos. Puedes volver a editar antes de registrar.">
            <div className="space-y-4">
                  <div>
                    <h3 className="font-semibold mb-2">Mediciones</h3>
                    <div className="grid grid-cols-2 gap-2 text-sm">
                      {formData.weight && <p>Peso: {formData.weight} g</p>}
                      {formData.diameter && <p>Diámetro: {formData.diameter} mm</p>}
                      {formData.height && <p>Altura: {formData.height} mm</p>}
                      {formData.width && <p>Ancho: {formData.width} mm</p>}
                    </div>
                  </div>
                  {formData.defects.length > 0 && (
                    <div>
                      <h3 className="font-semibold mb-2">Defectos</h3>
                      <ul className="list-disc list-inside space-y-1 text-sm">
                        {formData.defects.map((defect, index) => (
                          <li key={index}>
                            {defect.defectType}: {defect.quantity} unidades
                            {defect.description && ` - ${defect.description}`}
                          </li>
                        ))}
                      </ul>
                      <p className="mt-2 text-sm font-medium">
                        Total de defectos: {formData.defects.reduce((sum, d) => sum + d.quantity, 0)}
                      </p>
                    </div>
                  )}
                </div>
                <div className="flex justify-end space-x-3 mt-6">
                  <button
                    type="button"
                    onClick={() => setShowSummary(false)}
                    className="btn btn-secondary"
                  >
                    Volver a Editar
                  </button>
                  <button
                    type="button"
                    onClick={confirmQualitySubmit}
                    className="btn btn-primary"
                    disabled={createQualityControlMutation.isLoading}
                  >
                    {createQualityControlMutation.isLoading ? 'Registrando...' : 'Confirmar y Registrar'}
                  </button>
                </div>
        </Dialog>
          )}

          {/* Modal de edición de producción */}
          {showEditProduction && (
            <Dialog title={"Editar registro de producción"} onClose={() => setShowEditProduction(false)} busy={updateProductionMutation.isLoading} wide
          description="Revisa las cantidades y guarda los cambios para continuar.">
            <form
                  onSubmit={handleEditProductionSubmit}
                  className="space-y-4"
                >
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label htmlFor="qualityregister-field-13" className="block text-sm font-medium text-gray-700 mb-1">
                        Total Producido *
                      </label>
                      <input id="qualityregister-field-13"
                        type="number"
                        className="input"
                        value={productionDraft.totalProduced}
                        onChange={(e) => setProductionDraft({ ...productionDraft, totalProduced: e.target.value })}
                        disabled={updateProductionMutation.isLoading}
                        required
                        min="1"
                      />
                    </div>
                    <div>
                      <label htmlFor="qualityregister-field-14" className="block text-sm font-medium text-gray-700 mb-1">
                        Total Aprobado *
                      </label>
                      <input id="qualityregister-field-14"
                        type="number"
                        className="input"
                        value={productionDraft.totalApproved}
                        onChange={(e) => setProductionDraft({ ...productionDraft, totalApproved: e.target.value })}
                        disabled={updateProductionMutation.isLoading}
                        required
                        min="0"
                      />
                    </div>
                    <div>
                      <label htmlFor="qualityregister-field-15" className="block text-sm font-medium text-gray-700 mb-1">
                        Total Rechazado *
                      </label>
                      <input id="qualityregister-field-15"
                        type="number"
                        className="input"
                        value={productionDraft.totalRejected}
                        onChange={(e) => setProductionDraft({ ...productionDraft, totalRejected: e.target.value })}
                        disabled={updateProductionMutation.isLoading}
                        required
                        min="0"
                      />
                    </div>
                  </div>
                  {editError && <p role="alert" className="text-sm text-red-700">{editError}</p>}
                  <div className="flex justify-end space-x-3 mt-6">
                    <button
                      type="button"
                      onClick={() => setShowEditProduction(false)}
                      disabled={updateProductionMutation.isLoading}
                      className="btn btn-secondary"
                    >
                      Cancelar
                    </button>
                    <button type="submit" className="btn btn-primary" disabled={updateProductionMutation.isLoading}>
                      {updateProductionMutation.isLoading ? 'Guardando...' : 'Guardar Cambios'}
                    </button>
                  </div>
                </form>
        </Dialog>
          )}
        </>
        )}
      </div>
    </div>
  );
};

export default QualityRegister;

