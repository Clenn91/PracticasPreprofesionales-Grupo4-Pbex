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
  let failEdit = false;
  const uiErrors: string[] = [];
  page.on('pageerror', (error: Error) => uiErrors.push(error.message));
  page.on('request', (request: any) => {
    const url = new URL(request.url());
    if (failEdit && request.method() === 'PATCH' && url.pathname.includes('/quality/production-records/')) {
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
  await click('Editar'); await page.waitForSelector('dialog[open]');
  await fill('#qualityregister-field-13', 300);
  await click('Cancelar', 'dialog button');
  await click('Editar'); await page.waitForSelector('dialog[open]');
  check(await page.$eval('#qualityregister-field-13', (e: HTMLInputElement) => e.value) === '100' && (await ProductionRecord.findByPk(uiProduction.id))!.totalProduced === 100,
    'canceling the production dialog discards its draft in UI and database');
  for (const [id, value] of [[13, 200], [14, 180], [15, 20]]) await fill(`#qualityregister-field-${id}`, value);
  failEdit = true;
  await click('Guardar Cambios', 'dialog button');
  await page.waitForSelector('dialog [role="alert"]');
  check(await page.$eval('#qualityregister-field-13', (e: HTMLInputElement) => e.value) === '200' && (await ProductionRecord.findByPk(uiProduction.id))!.totalProduced === 100,
    'failed edit keeps the dialog and draft open without changing production');
  failEdit = false;
  await click('Guardar Cambios', 'dialog button');
  await page.waitForFunction(() => !document.querySelector('dialog[open]'));
  check((await ProductionRecord.findByPk(uiProduction.id))!.totalProduced === 200, 'saving from the UI persists edited quantities');
  await click('Agregar Defecto'); await page.select('#defect-type-0', 'mancha'); await fill('#defect-quantity-0', 201);
  await click('Revisar y Confirmar');
  check(!await page.$('dialog[open]'), 'UI prevents a summary with waste above 100%');
  await fill('#defect-quantity-0', 20); await click('Revisar y Confirmar'); await page.waitForSelector('dialog[open]');
  const submittedResponse = page.waitForResponse((r: any) => new URL(r.url()).pathname === '/api/quality/quality-controls' && r.request().method() === 'POST');
  await click('Confirmar y Registrar', 'dialog button');
  const submitted = await submittedResponse;
  assert.equal(submitted.status(), 201);
  check(Number((await submitted.json()).data.wastePercentage) === 10, 'complete UI flow calculates waste from the persisted edited production');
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
