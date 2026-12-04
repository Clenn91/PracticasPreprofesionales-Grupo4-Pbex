import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../../', import.meta.url));
const requireServer = createRequire(path.join(root, 'server/package.json'));
requireServer('dotenv').config({ path: path.join(root, 'server/.env') });
const { Client } = requireServer('pg');
const database = `pbex_test_integrity_${process.pid}_${Date.now()}`;
const output = path.join(root, 'test/results/quality-integrity', database);
const host = process.env.DB_HOST_LOCAL || process.env.DB_HOST || 'localhost';
assert.ok(['localhost', '127.0.0.1', '::1'].includes(host), 'Only local PostgreSQL is allowed');
assert.match(database, /^pbex_test_integrity_\d+_\d+$/);
Object.assign(process.env, { NODE_ENV: 'test', DEPLOYMENT_MODE: 'local', DB_NAME_LOCAL: database,
  MAIL_ENABLED: 'false', API_PREFIX: '/api', TZ: 'America/Lima', VITE_API_URL: '/api' });
const connection = { host, port: Number(process.env.DB_PORT_LOCAL || process.env.DB_PORT || 5432),
  user: process.env.DB_USER_LOCAL || process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD_LOCAL || process.env.DB_PASSWORD || '' };
const maintenance = new Client({ ...connection, database: 'postgres' });
const checks: string[] = [];
const ports: number[] = [];
const pdfFiles: string[] = [];
const browserPids: number[] = [];
let databaseCreated = false;
let sequelize: any, server: http.Server | undefined, vite: any, browser: any;
let failure: string | undefined;
const cleanup: Record<string, unknown> = {};
await fs.mkdir(output, { recursive: true });
function check(condition: unknown, label: string) { assert.ok(condition, label); checks.push(label); }
function initDatabase(logName: string) {
  const result = spawnSync(process.execPath, [path.join(root, 'server/node_modules/tsx/dist/cli.mjs'), 'scripts/initDatabase.ts'],
    { cwd: path.join(root, 'server'), env: process.env, encoding: 'utf8', timeout: 60000 });
  return fs.writeFile(path.join(output, logName), result.stdout + result.stderr).then(() => {
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
}
async function isListening(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
  });
}

try {
  await maintenance.connect();
  assert.equal((await maintenance.query('SELECT 1 FROM pg_database WHERE datname=$1', [database])).rowCount, 0);
  await maintenance.query(`CREATE DATABASE "${database}"`);
  databaseCreated = true;
  await initDatabase('init-empty.log');
  const models = await import('../../server/models/index.js');
  ({ sequelize } = models);
  assert.equal(sequelize.getDatabaseName(), database);
  const { User, Product, ProductionRecord, QualityControl, Defect, Alert, Certificate } = models;
  const [tables]: any = await sequelize.query("SELECT tablename FROM pg_tables WHERE schemaname='public'");
  check(['users', 'products', 'production_records', 'quality_controls', 'defects', 'alerts', 'certificates', 'non_conformities']
    .every(name => tables.some((t: any) => t.tablename === name)), 'init-db creates all eight tables in an empty database');
  const password = 'IntegrityTest123!';
  const users: Record<string, any> = {};
  const tokens: Record<string, string> = {};
  for (const role of ['administrador', 'supervisor', 'asistente_calidad', 'gerencia']) {
    users[role] = await User.create({ username: `integrity_${role}`, email: `${role}@example.test`,
      fullName: `Prueba ${role}`, password, role: role as any, active: true });
  }
  const product = await Product.create({ name: 'Producto integridad', code: 'INTEGRITY', category: 'BOTELLAS', material: 'PET', active: true, alertThreshold: 5 });
  await initDatabase('init-repeat.log');
  check(await User.count() === 4 && await Product.count() === 1, 'repeating init-db preserves existing rows');
  const { default: app } = await import('../../server/app.js');
  const { apiLimiter } = await import('../../server/middleware/security.js');
  server = http.createServer(app);
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const apiPort = (server.address() as net.AddressInfo).port;
  ports.push(apiPort);
  const origin = `http://127.0.0.1:${apiPort}`;
  async function api(route: string, method = 'GET', body?: any, role = 'administrador', expected = 200) {
    apiLimiter.resetKey('127.0.0.1');
    const response = await fetch(origin + '/api' + route, { method, headers: { 'Content-Type': 'application/json',
      ...(tokens[role] ? { Authorization: `Bearer ${tokens[role]}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json();
    assert.equal(response.status, expected, `${method} ${route}: ${JSON.stringify(result)}`);
    return result;
  }
  for (const role of Object.keys(users)) tokens[role] = (await api('/auth/login', 'POST', { username: users[role].username, password }, role)).data.token;
  for (const endpoint of ['/users', '/auth/register']) {
    for (const active of [false, true, undefined]) {
      const suffix = `${endpoint === '/users' ? 'user' : 'register'}_${String(active)}`;
      const data = { username: `state_${suffix}`, email: `state_${suffix}@example.test`,
        fullName: `Estado ${suffix}`, password, role: 'asistente_calidad', ...(active === undefined ? {} : { active }) };
      const response = await api(endpoint, 'POST', data, 'administrador', 201);
      check(response.data.active === (active ?? true) && (await User.findByPk(response.data.id))!.active === (active ?? true),
        `${endpoint}: creation preserves active=${String(active)} and defaults omitted state to true`);
      await api('/auth/login', 'POST', { username: data.username, password }, 'anonymous', active === false ? 401 : 200);
      if (active === false) {
        await api(`/users/${response.data.id}`, 'PUT', { active: true });
        await api('/auth/login', 'POST', { username: data.username, password }, 'anonymous');
        checks.push(`${endpoint}: inactive account cannot log in until activated`);
      }
    }
    const beforeInvalidUsers = await User.count();
    for (const active of ['false', 0, null]) {
      await api(endpoint, 'POST', { username: `invalid_${checks.length}`, email: `invalid_${checks.length}@example.test`,
        fullName: 'Estado inválido', password, active }, 'administrador', 400);
    }
    check(await User.count() === beforeInvalidUsers, `${endpoint}: invalid active states create no accounts`);
  }
  let lot = 0;
  async function production(totalProduced = 100) {
    return (await api('/quality/production-records', 'POST', { productId: product.id, lotNumber: `INTEGRITY-${++lot}`,
      productionDate: '2026-12-04', shift: 'tarde', productionLine: 'Prueba', totalProduced, totalApproved: totalProduced, totalRejected: 0 }, 'administrador', 201)).data;
  }
  const p = await production();
  for (const role of ['administrador', 'supervisor', 'asistente_calidad']) {
    await api(`/quality/production-records/${p.id}`, 'PATCH', { totalProduced: 200, totalApproved: 180, totalRejected: 20, userId: 999, productId: 999 }, role);
  }
  await api(`/quality/production-records/${p.id}`, 'PATCH', { totalProduced: 300 }, 'gerencia', 403);
  await api(`/quality/production-records/${p.id}`, 'PATCH', { totalProduced: 300 }, 'anonymous', 401);
  const updated = await ProductionRecord.findByPk(p.id);
  check(updated!.totalProduced === 200 && updated!.totalApproved === 180 && updated!.totalRejected === 20 && updated!.productId === product.id && updated!.userId === users.administrador.id,
    'production quantities persist; role checks and protected fields are preserved');
  for (const totals of [{ totalProduced: 0 }, { totalProduced: 1.5 }, { totalApproved: -1 }, { totalApproved: 999 }, { totalProduced: '200' }, { totalProduced: null }]) {
    await api(`/quality/production-records/${p.id}`, 'PATCH', totals, 'administrador', 400);
  }
  check((await ProductionRecord.findByPk(p.id))!.totalProduced === 200, 'invalid production edits leave stored quantities unchanged');
  const otherProduct = await Product.create({ name: 'Producto alternativo', code: 'INTEGRITY-OTHER', category: 'FRASCOS', material: 'PVC', active: true });
  const fullEdit = await production();
  const fullPayload = { productId: otherProduct.id, lotNumber: 'INTEGRITY-FULL-EDIT', productionDate: '2026-12-03',
    shift: 'noche', productionLine: 'L2', totalProduced: 200, totalApproved: 180, totalRejected: 20,
    userId: users.supervisor.id, id: 999, createdAt: '2000-01-01' };
  for (const role of ['administrador', 'supervisor', 'asistente_calidad']) {
    await api(`/quality/production-records/${fullEdit.id}`, 'PUT', fullPayload, role);
  }
  await api(`/quality/production-records/${fullEdit.id}`, 'PUT', fullPayload, 'gerencia', 403);
  await api(`/quality/production-records/${fullEdit.id}`, 'PUT', fullPayload, 'anonymous', 401);
  const fullSaved = await ProductionRecord.findByPk(fullEdit.id);
  check(fullSaved!.id === fullEdit.id && fullSaved!.userId === users.administrador.id && fullSaved!.productId === otherProduct.id &&
    fullSaved!.lotNumber === fullPayload.lotNumber && fullSaved!.productionDate === fullPayload.productionDate &&
    fullSaved!.shift === 'noche' && fullSaved!.productionLine === 'L2' && fullSaved!.totalProduced === 200 &&
    fullSaved!.createdAt!.toISOString() === fullEdit.createdAt,
    'full production update preserves ID and audit fields while saving every field and enforcing roles');
  const validEditSnapshot = JSON.stringify(fullSaved!.toJSON());
  for (const invalid of [{ productId: 999999 }, { lotNumber: '' }, { productionDate: '2026-02-30' },
    { shift: 'invalid' }, { productionLine: 'x'.repeat(51) }, { totalProduced: 1 }]) {
    await api(`/quality/production-records/${fullEdit.id}`, 'PUT', { ...fullPayload, ...invalid }, 'administrador', 400);
  }
  check(JSON.stringify((await ProductionRecord.findByPk(fullEdit.id))!.toJSON()) === validEditSnapshot,
    'invalid full production updates save no partial changes');
  for (const defects of [[{ defectType: 'mancha', quantity: 201 }], [{ defectType: 'mancha', quantity: -1 }],
    [{ defectType: 'mancha', quantity: 1.5 }], [{ defectType: 'invalid_type', quantity: 1 }], { bad: true }]) {
    await api('/quality/quality-controls', 'POST', { productionRecordId: p.id, defects }, 'administrador', 400);
  }
  check(await QualityControl.count() === 0 && await Defect.count() === 0 && await Alert.count() === 0,
    'invalid defects and waste above 100% create no controls, defects or alerts');
  // A real database error after the first insert verifies rollback beyond request validation.
  await sequelize.query(`CREATE FUNCTION integrity_fail_defect() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.description = 'FAIL_INTEGRITY_TEST' THEN RAISE EXCEPTION 'injected defect failure'; END IF; RETURN NEW; END $$`);
  await sequelize.query('CREATE TRIGGER integrity_fail_defect BEFORE INSERT ON defects FOR EACH ROW EXECUTE FUNCTION integrity_fail_defect()');
  await api('/quality/quality-controls', 'POST', { productionRecordId: p.id,
    defects: [{ defectType: 'mancha', quantity: 10 }, { defectType: 'rebaba', quantity: 10, description: 'FAIL_INTEGRITY_TEST' }] }, 'administrador', 500);
  check(await QualityControl.count() === 0 && await Defect.count() === 0 && await Alert.count() === 0,
    'database failure on the second defect rolls back the control and first defect');
  await sequelize.query('DROP TRIGGER integrity_fail_defect ON defects');
  await sequelize.query('DROP FUNCTION integrity_fail_defect()');
  const q = (await api('/quality/quality-controls', 'POST', { productionRecordId: p.id, weight: 25.5, diameter: 65, height: 180,
    defects: [{ defectType: 'mancha', quantity: 10 }, { defectType: 'rebaba', quantity: 10 }] }, 'administrador', 201)).data;
  check(Number(q.wastePercentage) === 10 && q.defects.length === 2 && await Alert.count() === 1,
    'a valid retry saves the complete control, defects and alert using edited production');
  await api(`/quality/production-records/${p.id}`, 'PATCH', { totalProduced: 100 }, 'administrador', 409);
  const boundary = await production(10);
  const full = (await api('/quality/quality-controls', 'POST', { productionRecordId: boundary.id, defects: [{ defectType: 'mancha', quantity: 10 }] }, 'administrador', 201)).data;
  check(Number(full.wastePercentage) === 100, 'exactly 100% waste is accepted');
  const zero = await production();
  const empty = (await api('/quality/quality-controls', 'POST', { productionRecordId: zero.id, defects: [] }, 'administrador', 201)).data;
  check(Number(empty.wastePercentage) === 0, 'a control with no defects has zero waste');
  await api('/quality/quality-controls', 'POST', { productionRecordId: fullEdit.id, defects: [] }, 'administrador', 201);
  await api(`/quality/production-records/${fullEdit.id}`, 'PUT', fullPayload, 'administrador', 409);
  check(JSON.stringify((await ProductionRecord.findByPk(fullEdit.id))!.toJSON()) === validEditSnapshot,
    'full production editing is blocked after its control exists');
  const parallel = await production();
  await Promise.all([0, 1].map(() => fetch(origin + '/api/quality/quality-controls', { method: 'POST', headers: {
    'Content-Type': 'application/json', Authorization: `Bearer ${tokens.administrador}` }, body: JSON.stringify({ productionRecordId: parallel.id, defects: [] }) })))
    .then(async responses => { assert.deepEqual(responses.map(r => r.status).sort(), [201, 409]); await Promise.all(responses.map(r => r.json())); });
  check(await QualityControl.count({ where: { productionRecordId: parallel.id } }) === 1, 'concurrent requests cannot create duplicate controls');
  const race = await production();
  const raceResponses = await Promise.all([
    fetch(origin + `/api/quality/production-records/${race.id}`, { method: 'PATCH', headers: {
      'Content-Type': 'application/json', Authorization: `Bearer ${tokens.administrador}` }, body: JSON.stringify({ totalProduced: 200, totalApproved: 200 }) }),
    fetch(origin + '/api/quality/quality-controls', { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: `Bearer ${tokens.administrador}` }, body: JSON.stringify({ productionRecordId: race.id, defects: [{ defectType: 'mancha', quantity: 10 }] }) }),
  ]);
  assert.ok([200, 409].includes(raceResponses[0].status));
  assert.equal(raceResponses[1].status, 201);
  await Promise.all(raceResponses.map(response => response.json()));
  const raceProduction = await ProductionRecord.findByPk(race.id);
  const raceControl = await QualityControl.findOne({ where: { productionRecordId: race.id } });
  check(Number(raceControl!.wastePercentage) === 1000 / raceProduction!.totalProduced,
    'editing and control creation in parallel leave a consistent waste percentage');

  const pdfToTextCandidates = [process.env.PDFTOTEXT_PATH, 'pdftotext', 'C:/Program Files/Git/mingw64/bin/pdftotext.exe'].filter(Boolean) as string[];
  const pdfToText = pdfToTextCandidates.find(command => !spawnSync(command, ['-v'], { encoding: 'utf8' }).error);
  assert.ok(pdfToText, 'Install pdftotext or set PDFTOTEXT_PATH to validate generated PDF text');
  const expectedDefects = /mancha\s+10[\s\S]*rebaba\s+10/;
  for (const timezone of ['America/Lima', 'UTC']) {
    process.env.TZ = timezone;
    const cert = (await api('/certificates', 'POST', { productId: product.id, productionRecordId: p.id, qualityControlId: q.id }, 'administrador', 201)).data;
    const sourcePdf = path.join(root, 'uploads/certificates', cert.code + '.pdf');
    pdfFiles.push(sourcePdf);
    await api(`/certificates/${cert.id}/approve`, 'PATCH');
    const response = await fetch(origin + `/api/certificates/${cert.id}/download`, { headers: { Authorization: `Bearer ${tokens.administrador}` } });
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    const savedPdf = path.join(output, timezone === 'UTC' ? 'certificate-utc.pdf' : 'certificate-lima.pdf');
    await fs.writeFile(savedPdf, bytes);
    const extracted = spawnSync(pdfToText!, ['-enc', 'UTF-8', '-layout', savedPdf, '-'], { encoding: 'utf8' });
    assert.equal(extracted.status, 0, extracted.stderr);
    await fs.writeFile(savedPdf + '.txt', extracted.stdout);
    check(/Fecha de Producción:\s*4\/12\/2026/.test(extracted.stdout) && expectedDefects.test(extracted.stdout),
      `downloaded PDF preserves the date and both defects in ${timezone}`);
  }
  process.env.TZ = 'America/Lima';

  const { createServer } = await import('../../client/node_modules/vite/dist/node/index.js');
  const { default: puppeteer } = await import('../../server/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js');
  const reservation = net.createServer();
  await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const uiPort = (reservation.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  process.chdir(path.join(root, 'client'));
  vite = await createServer({ root: path.join(root, 'client'), configFile: path.join(root, 'client/vite.config.ts'),
    cacheDir: path.join(root, 'client/node_modules/.vite-integrity-test'), server: { host: '127.0.0.1', port: uiPort,
      strictPort: true, proxy: { '/api': { target: origin, changeOrigin: true } } } });
  await vite.listen();
  ports.push(uiPort);
  browser = await puppeteer.launch({ headless: 'new', ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}) });
  browserPids.push(browser.process().pid);
  const page = await browser.newPage();
  await page.emulateTimezone('America/Lima');
  await page.setViewport({ width: 1440, height: 1000 });
  await page.setRequestInterception(true);
  let failEdit = false, failBackSave = false;
  const productionWrites: Array<{ method: string; path: string }> = [];
  const uiErrors: string[] = [];
  page.on('pageerror', (error: Error) => uiErrors.push(error.message));
  page.on('request', (request: any) => {
    const url = new URL(request.url());
    if (['POST', 'PUT', 'PATCH'].includes(request.method()) && url.pathname.includes('/quality/production-records')) {
      productionWrites.push({ method: request.method(), path: url.pathname });
    }
    if ((failEdit && request.method() === 'PATCH' || failBackSave && request.method() === 'PUT') && url.pathname.includes('/quality/production-records/')) {
      void request.respond({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: 'Error de prueba al guardar' }) });
    } else if (['127.0.0.1', 'localhost'].includes(url.hostname) || ['data:', 'blob:'].includes(url.protocol)) void request.continue();
    else void request.abort();
  });
  const uiOrigin = `http://127.0.0.1:${uiPort}`;
  async function click(text: string, selector = 'main button') {
    const handle = await page.evaluateHandle((t: string, s: string) => [...document.querySelectorAll(s)].find(e => e.textContent?.includes(t)), text, selector);
    assert.ok(handle.asElement(), `Button ${text} exists`);
    await handle.asElement().click();
  }
  async function fill(selector: string, value: number | string) {
    await page.click(selector, { clickCount: 3 });
    await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control');
    await page.type(selector, String(value));
  }
  await page.goto(uiOrigin, { waitUntil: 'networkidle2' });
  await page.evaluate((token: string) => localStorage.setItem('token', token), tokens.administrador);
  await page.goto(uiOrigin + '/dashboard/quality/register', { waitUntil: 'networkidle2' });
  await page.waitForSelector('#qualityregister-field-1');
  await page.select('#qualityregister-field-1', String(product.id));
  await fill('#qualityregister-field-2', 'INTEGRITY-UI');
  for (const [id, value] of [[6, 100], [7, 90], [8, 10]]) await fill(`#qualityregister-field-${id}`, value);
  const createdResponse = page.waitForResponse((r: any) => new URL(r.url()).pathname === '/api/quality/production-records' && r.request().method() === 'POST');
  await click('Continuar a control');
  const uiProduction = (await (await createdResponse).json()).data;
  await page.waitForNetworkIdle();
  const productionRowsBeforeBack = await ProductionRecord.count();
  await fill('#qualityregister-field-9', 25.5);
  await click('Agregar Defecto'); await page.select('#defect-type-0', 'mancha'); await fill('#defect-quantity-0', 20);
  await click('Volver'); await page.waitForSelector('#qualityregister-field-1');
  await page.select('#qualityregister-field-1', String(otherProduct.id)); await fill('#qualityregister-field-2', 'INTEGRITY-UI-UPDATED');
  await page.$eval('#qualityregister-field-3', (e: HTMLInputElement) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(e, '2026-12-03'); e.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.select('#qualityregister-field-4', 'noche'); await fill('#qualityregister-field-5', 'L3');
  await fill('#qualityregister-field-6', 150);
  failBackSave = true;
  const failedBackResponse = page.waitForResponse((r: any) => new URL(r.url()).pathname === `/api/quality/production-records/${uiProduction.id}` && r.request().method() === 'PUT');
  await click('Continuar a control'); assert.equal((await failedBackResponse).status(), 503);
  await page.waitForFunction(() => !(document.querySelector('main button[type=submit]') as HTMLButtonElement)?.disabled);
  check(!!await page.$('#qualityregister-field-6') && await page.$eval('#qualityregister-field-6', (e: HTMLInputElement) => e.value) === '150' &&
    await ProductionRecord.count() === productionRowsBeforeBack && (await ProductionRecord.findByPk(uiProduction.id))!.totalProduced === 100,
    'failed save after Back preserves the draft, original ID and persisted production without creating another row');
  failBackSave = false;
  const savedBackResponse = page.waitForResponse((r: any) => new URL(r.url()).pathname === `/api/quality/production-records/${uiProduction.id}` && r.request().method() === 'PUT');
  await click('Continuar a control'); assert.equal((await savedBackResponse).status(), 200); await page.waitForSelector('#qualityregister-field-9');
  const afterBack = await ProductionRecord.findByPk(uiProduction.id);
  check(await ProductionRecord.count() === productionRowsBeforeBack && afterBack!.productId === otherProduct.id && afterBack!.lotNumber === 'INTEGRITY-UI-UPDATED' &&
    afterBack!.productionDate === '2026-12-03' && afterBack!.shift === 'noche' && afterBack!.productionLine === 'L3' && afterBack!.totalProduced === 150 &&
    await page.$eval('#qualityregister-field-9', (e: HTMLInputElement) => e.value) === '25.5' && await page.$eval('#defect-quantity-0', (e: HTMLInputElement) => e.value) === '20',
    'Back saves all production fields on the same row and preserves quality measurements and defects');
  // Repeat Back without changes and send two synchronous submit events.
  await click('Volver'); await page.waitForSelector('#qualityregister-field-6');
  const putsBeforeDouble = productionWrites.filter(r => r.method === 'PUT').length;
  const doubleResponse = page.waitForResponse((r: any) => new URL(r.url()).pathname === `/api/quality/production-records/${uiProduction.id}` && r.request().method() === 'PUT');
  await page.$eval('main form', (e: HTMLFormElement) => { e.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); e.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  assert.equal((await doubleResponse).status(), 200); await page.waitForSelector('#qualityregister-field-9');
  check(productionWrites.filter(r => r.method === 'PUT').length === putsBeforeDouble + 1 && await ProductionRecord.count() === productionRowsBeforeBack &&
    productionWrites.filter(r => r.method === 'POST').length === 1, 'repeated Back and double submit reuse the original row with only one request per save');
  await click('Editar'); await page.waitForSelector('dialog[open]');
  await fill('#qualityregister-field-13', 300);
  await click('Cancelar', 'dialog button');
  await click('Editar'); await page.waitForSelector('dialog[open]');
  check(await page.$eval('#qualityregister-field-13', (e: HTMLInputElement) => e.value) === '150' && (await ProductionRecord.findByPk(uiProduction.id))!.totalProduced === 150,
    'canceling the production dialog discards its draft in UI and database');
  for (const [id, value] of [[13, 200], [14, 180], [15, 20]]) await fill(`#qualityregister-field-${id}`, value);
  failEdit = true;
  await click('Guardar Cambios', 'dialog button');
  await page.waitForSelector('dialog [role="alert"]');
  check(await page.$eval('#qualityregister-field-13', (e: HTMLInputElement) => e.value) === '200' && (await ProductionRecord.findByPk(uiProduction.id))!.totalProduced === 150,
    'failed edit keeps the dialog and draft open without changing production');
  failEdit = false;
  await click('Guardar Cambios', 'dialog button');
  await page.waitForFunction(() => !document.querySelector('dialog[open]'));
  check((await ProductionRecord.findByPk(uiProduction.id))!.totalProduced === 200, 'saving from the UI persists edited quantities');
  await fill('#defect-quantity-0', 201);
  await click('Revisar y Confirmar');
  check(!await page.$('dialog[open]'), 'UI prevents a summary with waste above 100%');
  await fill('#defect-quantity-0', 20); await click('Revisar y Confirmar'); await page.waitForSelector('dialog[open]');
  const submittedResponse = page.waitForResponse((r: any) => new URL(r.url()).pathname === '/api/quality/quality-controls' && r.request().method() === 'POST');
  await click('Confirmar y Registrar', 'dialog button');
  const submitted = await submittedResponse;
  assert.equal(submitted.status(), 201);
  check(Number((await submitted.json()).data.wastePercentage) === 10, 'complete UI flow calculates waste from the persisted edited production');
  await page.waitForSelector('#qualityregister-field-1');
  await page.select('#qualityregister-field-1', String(product.id)); await fill('#qualityregister-field-2', 'INTEGRITY-UI-NEW');
  for (const [id, value] of [[6, 50], [7, 50], [8, 0]]) await fill(`#qualityregister-field-${id}`, value);
  const freshResponse = page.waitForResponse((r: any) => new URL(r.url()).pathname === '/api/quality/production-records' && r.request().method() === 'POST');
  await page.$eval('main form', (e: HTMLFormElement) => { e.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); e.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  const fresh = (await (await freshResponse).json()).data; await page.waitForSelector('#qualityregister-field-9');
  check(fresh.id !== uiProduction.id && await ProductionRecord.count() === productionRowsBeforeBack + 1 && productionWrites.filter(r => r.method === 'POST').length === 2,
    'completing a control clears its production ID and double submit creates only one new production');

  await page.goto(uiOrigin + '/dashboard/users', { waitUntil: 'networkidle2' });
  await click('Crear Usuario'); await page.waitForSelector('dialog[open]');
  await fill('#users-field-1', 'ui_inactive'); await fill('#users-field-2', '000 Inactive UI'); await fill('#users-field-3', 'ui_inactive@example.test'); await fill('#users-field-4', password);
  await page.click('dialog #active');
  const inactiveResponse = page.waitForResponse((r: any) => new URL(r.url()).pathname === '/api/users' && r.request().method() === 'POST');
  await click('Crear', 'dialog button'); const inactiveResult = await inactiveResponse; assert.equal(inactiveResult.status(), 201); const inactiveUser = (await inactiveResult.json()).data;
  await page.waitForFunction(() => !document.querySelector('dialog[open]'));
  await page.waitForFunction(() => [...document.querySelectorAll('tbody tr')].some(row => row.textContent?.includes('000 Inactive UI') && row.textContent.includes('Inactivo')));
  check(inactiveUser.active === false && (await User.findByPk(inactiveUser.id))!.active === false, 'user created with the UI checkbox unchecked is persisted and displayed as inactive');
  // Test a real login screen with the newly created account in a separate context.
  const loginContext = await browser.createIncognitoBrowserContext();
  try {
    const loginPage = await loginContext.newPage(); await loginPage.goto(uiOrigin + '/login', { waitUntil: 'networkidle2' });
    await loginPage.type('#username', 'ui_inactive'); await loginPage.type('#password', password);
    const deniedLogin = loginPage.waitForResponse((r: any) => new URL(r.url()).pathname === '/api/auth/login');
    await loginPage.click('button[type=submit]'); assert.equal((await deniedLogin).status(), 401);
    await loginPage.waitForNetworkIdle({ idleTime: 700 });
    await loginPage.waitForSelector('#username');
    check(new URL(loginPage.url()).pathname === '/login' && !await loginPage.evaluate(() => localStorage.getItem('token')), 'inactive account cannot start a browser session');
  } finally { await loginContext.close(); }
  await api(`/users/${inactiveUser.id}`, 'PUT', { active: true });
  await api('/auth/login', 'POST', { username: 'ui_inactive', password }, 'anonymous');
  checks.push('account created inactive can log in after an administrator activates it');
  check(uiErrors.length === 0, 'the browser reported no uncaught application errors');
  await page.screenshot({ path: path.join(output, 'quality-success.png'), fullPage: true });
  // Retain only review artifacts; database-backed generated files are removed in finally.
  for (const cert of await Certificate.findAll()) {
    const generated = path.join(root, 'uploads/certificates', cert.code + '.pdf');
    if (!pdfFiles.includes(generated)) pdfFiles.push(generated);
  }
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
  console.error(failure);
  process.exitCode = 1;
} finally {
  async function clean(name: string, action: () => Promise<unknown>) {
    try { await action(); cleanup[name] = true; } catch (error) { cleanup[name] = String(error); process.exitCode = 1; }
  }
  if (browser) await clean('browserClosed', () => browser.close());
  if (vite) await clean('frontendClosed', () => vite.close());
  if (server) await clean('apiClosed', async () => { server!.closeAllConnections(); if (server!.listening) await new Promise<void>(resolve => server!.close(() => resolve())); });
  if (sequelize) await clean('databaseConnectionsClosed', () => sequelize.close());
  await clean('generatedFilesRemoved', async () => {
    for (const pdf of pdfFiles) {
      assert.equal(path.dirname(pdf), path.resolve(root, 'uploads/certificates'));
      await fs.rm(pdf, { force: true });
    }
  });
  if (databaseCreated) await clean('testDatabaseDropped', async () => {
    assert.match(database, /^pbex_test_integrity_\d+_\d+$/);
    await maintenance.query(`DROP DATABASE "${database}"`);
    assert.equal((await maintenance.query('SELECT 1 FROM pg_database WHERE datname=$1', [database])).rowCount, 0);
  });
  await clean('maintenanceConnectionClosed', () => maintenance.end());
  for (const port of ports) {
    const closed = !await isListening(port);
    cleanup[`port${port}Closed`] = closed;
    if (!closed) process.exitCode = 1;
  }
  await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ passed: !failure && !process.exitCode, database,
    checks, failure, ports, browserPids, cleanup }, null, 2));
  console.log(JSON.stringify({ passed: !failure && !process.exitCode, checks: checks.length, ports, cleanup, output }, null, 2));
}
