// Run after test:access, with the local frontend/API using the same isolated database.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import puppeteer from '../../server/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js';
import { createServer } from '../../client/node_modules/vite/dist/node/index.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const output = path.join(root, 'test/results/access/ui');
const runId = String(Date.now());
const fixture = JSON.parse(await fs.readFile(path.join(root, 'test/results/access/context.json'), 'utf8'));
assert.match(fixture.database, /^pbex_test_/);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.DB_NAME_LOCAL, fixture.database, 'UI and API fixtures must share the isolated test database');
process.env.DEPLOYMENT_MODE = 'local';
process.env.MAIL_ENABLED = 'false';
const { default: app } = await import('../../server/app.ts');
const { sequelize } = await import('../../server/models/index.ts');
const { apiLimiter } = await import('../../server/middleware/security.ts');
await sequelize.authenticate();
const apiServer = http.createServer(app);
await new Promise(resolve => apiServer.listen(0, '127.0.0.1', resolve));
const apiOrigin = `http://127.0.0.1:${apiServer.address().port}`;
const apiBase = apiOrigin + '/api';
// Match normal frontend startup so Tailwind resolves its local configuration.
process.chdir(path.join(root, 'client'));
const vite = await createServer({ root: path.join(root, 'client'), configFile: path.join(root, 'client/vite.config.ts'),
  cacheDir: path.join(root, 'client/node_modules/.vite-access-test'),
  server: { host: '127.0.0.1', port: 5175, strictPort: false, proxy: {
    '/api': { target: apiOrigin, changeOrigin: true }, '/images': { target: apiOrigin, changeOrigin: true },
  } } });
await vite.listen();
const base = `http://127.0.0.1:${vite.httpServer.address().port}`;
const roles = ['administrador', 'supervisor', 'asistente_calidad', 'gerencia'];
const checks = [];
const errors = [];
const exports = [];
const tokens = {};
const browser = await puppeteer.launch({ headless: 'new' });
let failure;
let activePage;
function check(value, label) { assert(value, label); checks.push(label); }
async function api(route, role) {
  const response = await fetch(apiBase + route, { headers: { Authorization: `Bearer ${tokens[role]}` } });
  assert.equal(response.status, 200, route);
  return response.headers.get('content-type')?.includes('application/pdf')
    ? Buffer.from(await response.arrayBuffer()) : (await response.json()).data;
}
async function fileReady(directory, extension) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const file = (await fs.readdir(directory)).find(name => name.endsWith(extension));
    if (file) return path.join(directory, file);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`Download missing: ${extension}`);
}
async function prepare(role) {
  const context = await browser.createIncognitoBrowserContext();
  const page = await context.newPage();
  activePage = page;
  await page.setViewport({ width: 1440, height: 1000 });
  await page.setRequestInterception(true);
  page.on('request', request => {
    const url = new URL(request.url());
    if (['localhost', '127.0.0.1'].includes(url.hostname) || ['blob:', 'data:'].includes(url.protocol)) request.continue();
    else request.abort();
  });
  page.on('pageerror', error => errors.push(error.message));
  const directory = path.join(output, runId, role);
  await fs.mkdir(directory, { recursive: true });
  const cdp = await page.target().createCDPSession();
  await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: directory });
  return { context, page, directory };
}
async function ready(page) {
  await page.waitForSelector('main');
  await page.waitForFunction(() => !document.querySelector('main').innerText.trim().startsWith('Cargando'));
}
async function visit(page, route) { await page.goto(base + route, { waitUntil: 'domcontentloaded' }); await ready(page); }
async function click(page, text, selector = 'main button') {
  await page.waitForFunction((text, selector) => [...document.querySelectorAll(selector)].some(b => b.textContent.includes(text)), {}, text, selector);
  const handle = await page.evaluateHandle((text, selector) => [...document.querySelectorAll(selector)].find(b => b.textContent.includes(text)), text, selector);
  await handle.asElement().click();
}
async function fill(page, selector, value) {
  await page.click(selector, { clickCount: 3 }); await page.keyboard.down('Control');
  await page.keyboard.press('A'); await page.keyboard.up('Control'); await page.type(selector, String(value));
}
async function postFromUI(page, route, action, method = 'POST') {
  const pending = page.waitForResponse(r => new URL(r.url()).pathname === '/api' + route && r.request().method() === method);
  await action(); const response = await pending; const body = await response.json();
  assert(response.ok(), `${route}: ${JSON.stringify(body)}`); return body.data;
}
async function rowButton(page, code, label) {
  await page.waitForFunction(code => [...document.querySelectorAll('tbody tr')].some(r => r.textContent.includes(code)), {}, code);
  const handle = await page.evaluateHandle((code, label) => [...document.querySelectorAll('tbody tr')]
    .find(r => r.textContent.includes(code))?.querySelectorAll('button') && [...[...document.querySelectorAll('tbody tr')]
    .find(r => r.textContent.includes(code)).querySelectorAll('button')].find(b => b.textContent.includes(label)), code, label);
  assert(handle.asElement(), `${code}: ${label}`); return handle.asElement();
}

try {
  const anonymous = await prepare('anonymous');
  await visit(anonymous.page, '/public-products');
  check(await anonymous.page.$('.catalog-card'), 'Anonymous catalog stays available');
  check(await anonymous.page.$$eval('main img', images => images.some(img => img.complete && img.naturalWidth > 0)), 'Anonymous product images load');
  await visit(anonymous.page, '/dashboard/users');
  check(new URL(anonymous.page.url()).pathname === '/login', 'Anonymous protected route redirects to login');
  await anonymous.context.close();

  let approvedId;
  for (const role of roles) {
    apiLimiter.resetKey('127.0.0.1'); // Exercise role permissions independently of rate-limit volume.
    const { context, page, directory } = await prepare(role);
    const operator = role !== 'gerencia';
    const approver = ['administrador', 'supervisor'].includes(role);
    const home = role === 'asistente_calidad' ? '/dashboard/quality/register' : '/dashboard';
    await visit(page, '/login'); await fill(page, '#username', fixture.accounts[role]);
    await fill(page, '#password', 'AccessTest123!'); await page.click('button[type=submit]');
    await page.waitForFunction(home => location.pathname === home, {}, home);
    await ready(page);
    check(new URL(page.url()).pathname === home, `${role}: login lands on permitted home`);
    tokens[role] = await page.evaluate(() => localStorage.getItem('token'));
    const nav = await page.$$eval('nav[aria-label="Navegación del sistema"] a', links => links.map(a => new URL(a.href).pathname).sort());
    const expected = ['/dashboard/products', '/dashboard/certificates'];
    if (role !== 'asistente_calidad') expected.push('/dashboard', '/dashboard/alerts');
    if (operator) expected.push('/dashboard/quality/register', '/dashboard/non-conformities');
    if (approver) expected.push('/dashboard/users');
    assert.deepEqual(nav, expected.sort()); checks.push(`${role}: exact role menu`);

    await visit(page, '/dashboard/products');
    const productButtons = await page.$$eval('main button', buttons => buttons.map(b => b.textContent));
    check(productButtons.some(t => t.includes('Crear Producto')) === (role === 'administrador'), `${role}: product creation button`);
    check(productButtons.some(t => t.trim() === 'Editar') === (role === 'administrador'), `${role}: product editing buttons`);
    await visit(page, '/dashboard/users');
    if (approver) {
      const buttons = await page.$$eval('main button', buttons => buttons.map(b => b.textContent));
      check(buttons.some(t => t.includes('Crear Usuario')) === (role === 'administrador'), `${role}: user creation button`);
      check(buttons.some(t => t.includes('Desactivar')) === (role === 'administrador'), `${role}: user deactivation button`);
      check(buttons.some(t => t.trim() === 'Editar') === (role === 'administrador'), `${role}: user editing buttons`);
      if (role === 'administrador') {
        await click(page, 'Crear Usuario'); await page.waitForSelector('dialog[open]');
        const options = await page.$$eval('dialog select option', options => options.map(option => option.value).filter(Boolean).sort());
        assert.deepEqual(options, [...roles].sort()); checks.push('Administrator role picker contains exactly four internal roles');
        await page.click('button[aria-label="Cerrar ventana"]');
      }
    } else check(new URL(page.url()).pathname === home, `${role}: direct users route denied`);
    if (role === 'gerencia') {
      for (const route of ['/dashboard/quality/register', '/dashboard/non-conformities']) {
        await visit(page, route); check(new URL(page.url()).pathname === home, `gerencia: ${route} denied`);
      }
    }
    if (role === 'asistente_calidad') {
      for (const route of ['/dashboard', '/dashboard/alerts']) {
        await visit(page, route); check(new URL(page.url()).pathname === home, `assistant: ${route} denied`);
        check(!(await page.$('main #dashboard-product')), 'Assistant never mounts dashboard filters/export');
      }
    }
    if (role !== 'asistente_calidad') {
      await visit(page, '/dashboard/alerts');
      const alertButtons = await page.$$eval('main button', buttons => buttons.map(b => b.textContent.trim()));
      for (const label of ['Resolver', 'Descartar', 'Crear No Conformidad']) {
        check(alertButtons.includes(label) === approver, `${role}: alert action ${label}`);
      }
    }
    await visit(page, '/dashboard/certificates');
    let buttons = await page.$$eval('main button', buttons => buttons.map(b => b.textContent));
    check(buttons.some(t => t.includes('Nuevo Certificado')) === operator, `${role}: certificate request button`);
    check(buttons.some(t => t.trim() === 'Aprobar') === approver, `${role}: certificate approval button`);
    check(buttons.some(t => t.trim() === 'Rechazar') === approver, `${role}: certificate rejection button`);

    if (role === 'administrador') {
      await visit(page, '/dashboard/quality/register');
      await page.select('#qualityregister-field-1', String(fixture.productId));
      const lot = `UIACCESS-${Date.now()}`;
      await fill(page, '#qualityregister-field-2', lot);
      await page.$eval('#qualityregister-field-3', input => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '2026-12-04');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      for (const [id, value] of [[6, 1000], [7, 920], [8, 80]]) await fill(page, `#qualityregister-field-${id}`, value);
      const production = await postFromUI(page, '/quality/production-records', () => click(page, 'Continuar a control'));
      await page.waitForSelector('#qualityregister-field-9'); await fill(page, '#qualityregister-field-9', 25.5);
      for (const [index, type, quantity] of [[0, 'mancha', 50], [1, 'rebaba', 30]]) {
        await click(page, 'Agregar Defecto'); await page.select(`#defect-type-${index}`, type); await fill(page, `#defect-quantity-${index}`, quantity);
      }
      await click(page, 'Revisar y Confirmar'); await page.waitForSelector('dialog[open]');
      const control = await postFromUI(page, '/quality/quality-controls', () => click(page, 'Confirmar y Registrar', 'dialog button'));
      check(Number(control.wastePercentage) === 8, 'Real UI control calculates 8% waste');
      await visit(page, '/dashboard/alerts');
      const alert = (await api(`/alerts?productId=${fixture.productId}`, role)).find(a => a.productionRecordId === production.id);
      check(alert && Number(alert.actualValue) === 8, 'Real UI flow generates linked threshold alert');
      const action = await page.evaluateHandle(lot => [...document.querySelectorAll('main .card')].find(c => c.textContent.includes(lot))
        ?.querySelector('button.btn-warning'), lot); assert(action.asElement()); await action.asElement().click();
      await page.waitForFunction(() => location.pathname.endsWith('/non-conformities'));
      await click(page, 'Reportar'); await page.waitForSelector('dialog[open]');
      check(await page.$eval('#nonconformities-field-2', input => input.value) === String(production.id), 'NC keeps the alert lot');
      const nc = await postFromUI(page, '/non-conformities', () => click(page, 'Reportar', 'dialog button'));
      check(nc.productionRecordId === production.id, 'Real UI creates linked NC');
      await visit(page, '/dashboard/certificates'); await click(page, 'Nuevo Certificado'); await page.waitForSelector('dialog[open]');
      await page.select('#certificates-field-2', String(fixture.productId));
      await page.waitForFunction(id => [...document.querySelector('#certificates-field-3').options].some(o => o.value === String(id)), {}, production.id);
      await page.select('#certificates-field-3', String(production.id));
      await page.waitForFunction(id => [...document.querySelector('#certificates-field-4').options].some(o => o.value === String(id)), {}, control.id);
      await page.select('#certificates-field-4', String(control.id));
      const cert = await postFromUI(page, '/certificates', () => click(page, 'Crear Certificado', 'dialog button'));
      const approve = await rowButton(page, cert.code, 'Aprobar');
      await postFromUI(page, `/certificates/${cert.id}/approve`, () => approve.click(), 'PATCH');
      approvedId = cert.id;
      checks.push('Real UI creates and approves certificate');
      await fs.writeFile(path.join(output, 'workflow.json'), JSON.stringify({ productionId: production.id, controlId: control.id,
        alertId: alert.id, ncId: nc.id, certificateId: cert.id, certificateCode: cert.code, lot }, null, 2));
    }

    const approved = await api(`/certificates/${approvedId}`, role);
    await visit(page, '/dashboard/certificates');
    const download = await rowButton(page, approved.code, 'PDF'); await download.click();
    const pdfPath = await fileReady(directory, '.pdf'); const pdf = await fs.readFile(pdfPath);
    check(pdf.subarray(0, 5).toString() === '%PDF-', `${role}: browser downloads PDF`);
    check(pdf.equals(await api(`/certificates/${approvedId}/download`, role)), `${role}: browser PDF matches authorized API bytes`);

    if (role !== 'asistente_calidad') {
      await visit(page, '/dashboard'); await page.waitForSelector('#dashboard-product');
      await page.waitForFunction(id => [...document.querySelector('#dashboard-product').options].some(o => o.value === String(id)), {}, fixture.productId);
      await page.select('#dashboard-product', String(fixture.productId)); await ready(page);
      for (const selector of ['#dashboard-start', '#dashboard-end']) {
        await page.waitForSelector(selector);
        await page.$eval(selector, input => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '2026-12-04'); input.dispatchEvent(new Event('input', { bubbles: true })); });
        await ready(page);
      }
      const metrics = await api(`/dashboard/metrics?productId=${fixture.productId}&startDate=2026-12-04&endDate=2026-12-04`, role);
      await click(page, 'Exportar Reporte'); const csvPath = await fileReady(directory, '.csv'); const csv = await fs.readFile(csvPath, 'utf8');
      const expected = ['Métrica,Valor', `Total Producido,${metrics.production.totalProduced}`, `Tasa de Aprobación,${metrics.production.approvalRate}%`,
        `Merma Promedio,${metrics.quality.avgWastePercentage}%`, `Alertas Activas,${metrics.alerts.active}`].join('\n');
      assert.equal(csv, expected); checks.push(`${role}: downloaded CSV matches product/date metrics`);
      exports.push({ role, directory: path.relative(root, directory), productId: fixture.productId, startDate: '2026-12-04', endDate: '2026-12-04', csv });
      if (role === 'gerencia') check(!(await page.$('main a[href="/dashboard/quality/register"]')), 'Gerencia has no operational production shortcut');
    }
    await page.screenshot({ path: path.join(directory, 'screen.png'), fullPage: true });
    await context.close(); console.log(`✓ Browser: ${role}`);
  }
  assert.deepEqual(errors, []); checks.push('No browser runtime errors');
} catch (error) { failure = error.stack; console.error(error); process.exitCode = 1;
  await activePage?.screenshot({ path: path.join(output, 'failure.png'), fullPage: true }).catch(() => {});
}
finally {
  await browser.close(); await vite.close(); apiServer.closeAllConnections();
  await new Promise(resolve => apiServer.close(resolve)); await sequelize.close();
  await fs.mkdir(output, { recursive: true });
  await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ passed: !failure, checks: checks.length, details: checks, errors, exports, failure }, null, 2));
  console.log(`${failure ? '✗' : '✓'} Browser access regression: ${checks.length} checks`);
}
