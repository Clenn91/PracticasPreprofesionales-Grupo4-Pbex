import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Never run security fixtures against the application's configured database.
assert.equal(process.env.NODE_ENV, 'test', 'Use NODE_ENV=test');
assert.match(process.env.DB_NAME_LOCAL || '', /^pbex_test_/, 'Use an isolated DB_NAME_LOCAL=pbex_test_* database');
assert.notEqual(process.env.DEPLOYMENT_MODE, 'cloud', 'Only a local test database is allowed');
process.env.DEPLOYMENT_MODE = 'local';
process.env.MAIL_ENABLED = 'false';

const { default: app } = await import('../../server/app.js');
const { sequelize, User, Product, Alert, Certificate } = await import('../../server/models/index.js');
const { apiLimiter } = await import('../../server/middleware/security.js');
const { updateUser, updateUserPassword } = await import('../../server/services/userService.js');
const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../results/access');
await fs.mkdir(directory, { recursive: true });
const prefix = `access_${Date.now()}`;
const password = 'AccessTest123!';
const roles = ['administrador', 'supervisor', 'asistente_calidad', 'gerencia'] as const;
const users: Record<string, any> = {};
const tokens: Record<string, string> = {};
const checks: string[] = [];
const flows: Record<string, any> = {};
let failure: string | undefined;
const server = http.createServer(app);

function check(condition: unknown, label: string): void {
  assert.ok(condition, label);
  checks.push(label);
}

function noPasswords(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  assert.ok(!Object.prototype.hasOwnProperty.call(value, 'password'), 'Response must not contain a password field');
  assert.ok(!Object.prototype.hasOwnProperty.call(value, 'passwordHash'), 'Response must not contain a password hash');
  for (const child of Object.values(value)) noPasswords(child);
}

try {
  await sequelize.sync({ force: false, alter: false });
  for (const role of [...roles, 'visitante']) {
    users[role] = await User.create({ username: `${prefix}_${role}`, email: `${prefix}_${role}@example.test`,
      fullName: `Prueba ${role}`, password, role: role as any, active: true });
  }
  const product = await Product.create({ name: `Producto ${prefix}`, code: prefix, category: 'BOTELLAS',
    material: 'PET', alertThreshold: 5, active: true, imageUrl: '/images/products/BIDON-1.png' });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const base = origin + (process.env.API_PREFIX || '/api');

  async function request(route: string, role: string | undefined, method = 'GET', body?: unknown, expected = 200) {
    const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json',
      ...(role && tokens[role] ? { Authorization: `Bearer ${tokens[role]}` } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const pdf = response.headers.get('content-type')?.includes('application/pdf');
    const result = pdf ? Buffer.from(await response.arrayBuffer()) : await response.json();
    assert.equal(response.status, expected, `${role || 'anonymous'} ${method} ${route}: ${JSON.stringify(pdf ? '<PDF>' : result)}`);
    if (!pdf) {
      noPasswords(result);
      for (const user of Object.values(users)) assert.ok(!JSON.stringify(result).includes(user.password), 'No fixture password hash may appear in a response');
    }
    checks.push(`${role || 'anonymous'} ${method} ${route} => ${expected}`);
    return { response, body: result };
  }
  for (const role of [...roles, 'visitante']) {
    const result = await request('/auth/login', undefined, 'POST', { username: users[role].username, password });
    tokens[role] = result.body.data.token;
  }
  const accountData = (suffix: string, role = 'asistente_calidad') => ({ username: `${prefix}_${suffix}`,
    email: `${prefix}_${suffix}@example.test`, fullName: `Cuenta ${suffix}`, password, role });
  const productData = { name: `Edición ${prefix}`, category: 'BOTELLAS', material: 'PET', active: true, alertThreshold: 5 };

  // Public catalog stays public. Registration and all internal modules require a session.
  await request('/products?active=true', undefined);
  await request(`/products/${product.id}`, undefined);
  const image = await fetch(origin + product.imageUrl);
  check(image.status === 200 && image.headers.get('content-type')?.includes('image/png'), 'Public catalog image still loads');
  await request('/auth/register', undefined, 'POST', accountData('public_admin', 'administrador'), 401);
  await request('/users', undefined, 'POST', accountData('public_user'), 401);
  await request('/certificates', undefined, 'GET', undefined, 401);
  await request('/certificates', 'visitante', 'GET', undefined, 403);

  for (const role of roles) {
    // This suite tests authorization, not request-volume throttling.
    apiLimiter.resetKey('127.0.0.1');
    const admin = role === 'administrador';
    const operator = role !== 'gerencia';
    const approver = admin || role === 'supervisor';
    const dashboard = role !== 'asistente_calidad';
    await request('/auth/me', role);
    await request('/users', role, 'GET', undefined, approver ? 200 : 403);
    await request(`/users/${users.administrador.id}`, role, 'GET', undefined, approver ? 200 : 403);
    await request('/dashboard/metrics', role, 'GET', undefined, dashboard ? 200 : 403);
    await request('/dashboard/trends', role, 'GET', undefined, dashboard ? 200 : 403);
    await request('/alerts', role, 'GET', undefined, dashboard ? 200 : 403);
    await request('/non-conformities', role, 'GET', undefined, operator ? 200 : 403);
    await request('/quality/production-records', role, 'GET', undefined, operator ? 200 : 403);
    await request('/quality/quality-controls', role, 'GET', undefined, operator ? 200 : 403);
    await request('/certificates', role);

    const target = await User.create(accountData(`target_${role}`, 'administrador') as any);
    const lower = await User.create(accountData(`lower_${role}`) as any);
    const temporaryProduct = await Product.create({ ...productData, code: `T${Date.now()}${roles.indexOf(role)}` });
    await request('/users', role, 'POST', accountData(`created_${role}`), admin ? 201 : 403);
    await request('/auth/register', role, 'POST', accountData(`registered_${role}`, 'administrador'), admin ? 201 : 403);
    await request(`/users/${target.id}`, role, 'PUT', { fullName: 'Cambio autorizado', password: 'ChangedTest123!' }, admin ? 200 : 403);
    await request(`/users/${target.id}/password`, role, 'PATCH', { newPassword: 'ChangedAgain123!' }, admin ? 200 : 403);
    await request(`/users/${lower.id}`, role, 'PUT', { role: 'administrador' }, admin ? 200 : 403);
    await request(`/users/${lower.id}/password`, role, 'PATCH', { newPassword: 'LowerChanged123!' }, admin ? 200 : 403);
    await request(`/users/${lower.id}`, role, 'DELETE', undefined, admin ? 200 : 403);
    if (!admin) {
      check((await User.findByPk(target.id))?.fullName === target.fullName, `${role}: denied administrator edit persists no changes`);
      check((await User.findByPk(lower.id))?.role === 'asistente_calidad', `${role}: denied promotion persists no changes`);
      const unchanged = await User.scope('withPassword').findByPk(target.id);
      check(await unchanged!.comparePassword(password), `${role}: denied password change preserves credentials`);
      check((await User.findByPk(lower.id))?.active, `${role}: denied deactivation preserves active account`);
    } else {
      check((await User.findByPk(lower.id))?.role === 'administrador', 'Administrator can assign the administrative role');
      const changed = await User.scope('withPassword').findByPk(target.id);
      check(await changed!.comparePassword('ChangedAgain123!'), 'Administrator can reset another administrator password');
    }
    await request('/products', role, 'POST', productData, admin ? 201 : 403);
    await request(`/products/${temporaryProduct.id}`, role, 'PUT', productData, admin ? 200 : 403);
    await request(`/products/${temporaryProduct.id}`, role, 'DELETE', undefined, admin ? 200 : 403);
    if (!admin) check((await Product.findByPk(temporaryProduct.id))?.active, `${role}: denied product deactivation has no effect`);

    const production = await request('/quality/production-records', role, 'POST', { productId: product.id,
      lotNumber: `${prefix}_${role}`, productionDate: '2026-12-04', shift: 'mañana', productionLine: 'Prueba',
      totalProduced: 1000, totalApproved: 920, totalRejected: 80 }, operator ? 201 : 403);
    const productionId = operator ? production.body.data.id : flows.administrador.productionId;
    const control = await request('/quality/quality-controls', role, 'POST', { productionRecordId: productionId,
      approved: true, weight: 25.5, diameter: 65, height: 180,
      defects: [{ defectType: 'mancha', quantity: 50 }, { defectType: 'rebaba', quantity: 30 }] }, operator ? 201 : 403);
    if (operator) {
      check(Number(control.body.data.wastePercentage) === 8, `${role}: waste 80/1000 = 8%`);
      await request(`/quality/quality-controls?productionRecordId=${productionId}`, role);
    }
    const alert = operator ? await Alert.findOne({ where: { productionRecordId: productionId } }) : null;
    if (operator) check(alert && Number(alert.actualValue) === 8, `${role}: automatic 8% alert above 5%`);
    const nc = await request('/non-conformities', role, 'POST', { productId: product.id, productionRecordId: productionId,
      description: 'Merma 8% supera umbral 5%', severity: 'alta' }, operator ? 201 : 403);
    const controlId = operator ? control.body.data.id : flows.administrador.controlId;
    const certificateData = { productId: product.id, productionRecordId: productionId, qualityControlId: controlId };
    const cert = await request('/certificates', role, 'POST', certificateData, operator ? 201 : 403);
    const certId = operator ? cert.body.data.id : flows.asistente_calidad.certificateId;
    await request(`/certificates/${certId}/download`, role, 'GET', undefined, 404);
    await request(`/certificates/${certId}/approve`, role, 'PATCH', undefined, approver ? 200 : 403);
    if (approver) {
      const rejected = await request('/certificates', role, 'POST', certificateData, 201);
      await request(`/certificates/${rejected.body.data.id}/reject`, role, 'PATCH', { rejectionReason: 'Rechazo de prueba' });
      await request(`/certificates/${rejected.body.data.id}/download`, role, 'GET', undefined, 404);
    } else {
      await request(`/certificates/${certId}/reject`, role, 'PATCH', { rejectionReason: 'Sin permiso' }, 403);
    }
    const ncId = operator ? nc.body.data.id : flows.administrador.ncId;
    const alertId = alert?.id || flows.administrador.alertId;
    await request(`/non-conformities/${ncId}/resolve`, role, 'PATCH', { correctiveAction: 'Ajustar molde' }, approver ? 200 : 403);
    await request(`/non-conformities/${ncId}/status`, role, 'PATCH', { status: 'cerrada' }, approver ? 200 : 403);
    await request(`/alerts/${alertId}/resolve`, role, 'PATCH', { resolutionNotes: 'Lote revisado' }, approver ? 200 : 403);
    await request(`/alerts/${alertId}/dismiss`, role, 'PATCH', undefined, approver ? 200 : 403);
    if (operator) flows[role] = { productionId, controlId, certificateId: certId, ncId, alertId };
    console.log(`✓ ${role}: acciones permitidas y denegadas`);
  }

  apiLimiter.resetKey('127.0.0.1');
  for (const invalidRole of ['visitante', 'root', '', null, ['administrador']]) {
    await request('/users', 'administrador', 'POST', { ...accountData(`invalid_${checks.length}`), role: invalidRole }, 400);
    await request(`/users/${users.supervisor.id}`, 'administrador', 'PUT', { role: invalidRole }, 400);
    await request('/auth/register', 'administrador', 'POST', { ...accountData(`invalid_register_${checks.length}`), role: invalidRole }, 400);
  }
  for (const role of roles) {
    const created = await request('/users', 'administrador', 'POST', accountData(`allowed_${role}`, role), 201);
    check(created.body.data.role === role && (await User.findByPk(created.body.data.id))?.role === role,
      `Administrator can create exactly the requested ${role} role`);
  }
  await assert.rejects(updateUser(users.administrador.id, { password: 'Bypass123!' }, users.supervisor), { statusCode: 403 });
  await assert.rejects(updateUserPassword(users.administrador.id, 'Bypass123!', users.supervisor), { statusCode: 403 });
  checks.push('Service authorization blocks supervisor target-administrator bypasses');
  const full = await User.scope('withPassword').findByPk(users.administrador.id);
  check(!!full?.password && !('password' in full.toJSON()), 'Explicit password scope never serializes the hash');
  check(!(await User.findByPk(users.administrador.id))?.password, 'Default user scope excludes password');

  const approvedId = flows.administrador.certificateId;
  let approvedBytes: Buffer | undefined;
  for (const role of roles) {
    await request(`/certificates/${approvedId}`, role);
    const pdf = await request(`/certificates/${approvedId}/download`, role);
    check(Buffer.isBuffer(pdf.body) && pdf.body.subarray(0, 5).toString() === '%PDF-', `${role}: valid approved PDF`);
    check(pdf.response.headers.get('cache-control') === 'private, no-store', `${role}: private PDF caching`);
    check(pdf.response.headers.get('content-disposition')?.startsWith('attachment;'), `${role}: PDF download disposition`);
    if (approvedBytes) check(approvedBytes.equals(pdf.body), `${role}: same approved PDF content`);
    approvedBytes = pdf.body;
    await request(`/certificates/${flows.asistente_calidad.certificateId}/download`, role, 'GET', undefined, 404);
  }
  await fs.writeFile(path.join(directory, 'approved-certificate.pdf'), approvedBytes!);
  await request(`/certificates/${approvedId}/download`, undefined, 'GET', undefined, 401);
  await request(`/certificates/${approvedId}/download`, 'visitante', 'GET', undefined, 403);
  const certificate = await request(`/certificates/${approvedId}`, 'administrador');
  // Status must be enforced even if an old PDF path remains on a non-approved record.
  const pendingCertificate = await Certificate.findByPk(flows.asistente_calidad.certificateId);
  await pendingCertificate!.update({ pdfPath: certificate.body.data.pdfPath });
  for (const role of roles) await request(`/certificates/${pendingCertificate!.id}/download`, role, 'GET', undefined, 400);
  await pendingCertificate!.update({ status: 'rechazado' });
  for (const role of roles) await request(`/certificates/${pendingCertificate!.id}/download`, role, 'GET', undefined, 400);
  await pendingCertificate!.update({ status: 'pendiente', pdfPath: null });
  for (const method of ['GET', 'HEAD']) {
    const raw = await fetch(origin + certificate.body.data.pdfPath, { method });
    check(raw.status === 404, `${method}: static certificate path inaccessible without a session`);
  }
  const revoked = await User.create(accountData('revoked', 'administrador') as any);
  const oldLogin = await request('/auth/login', undefined, 'POST', { username: revoked.username, password });
  tokens.revoked = oldLogin.body.data.token;
  await revoked.update({ role: 'gerencia' });
  await request('/users', 'revoked', 'GET', undefined, 403);
  await request(`/users/${revoked.id}`, 'administrador', 'PUT', { role: 'administrador' });
  await request('/users', 'revoked');
  await revoked.update({ active: false });
  await request('/certificates', 'revoked', 'GET', undefined, 401);
  checks.push('Existing JWT cannot retain a removed role or an inactive account');

  await fs.writeFile(path.join(directory, 'context.json'), JSON.stringify({ database: process.env.DB_NAME_LOCAL,
    productId: product.id, accounts: Object.fromEntries(roles.map(role => [role, users[role].username])), flows }, null, 2));
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
  console.error(failure);
  process.exitCode = 1;
} finally {
  server.closeAllConnections();
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  await sequelize.close();
  await fs.writeFile(path.join(directory, 'results.json'), JSON.stringify({ passed: !failure, checks: checks.length, details: checks, failure }, null, 2));
  console.log(`${failure ? '✗' : '✓'} Access regression: ${checks.length} comprobaciones`);
}
