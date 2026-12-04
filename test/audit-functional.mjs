// Ad hoc functional audit. Use only against the isolated seeded audit database.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import puppeteer from '../server/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js';

const output = path.resolve('test/results/audit-20261204');
await fs.mkdir(output, { recursive: true });
const base = 'http://127.0.0.1:5173';
const apiBase = process.env.PBEX_AUDIT_API || 'http://127.0.0.1:3000/api';
const evidence = { database: 'pbex_audit_20261204', observations: [], errors: [] };
const tokens = {};
async function api(route, role = 'admin', method = 'GET', body) {
  const response = await fetch(apiBase + route, {method, headers: {'Content-Type':'application/json', ...(tokens[role] && {Authorization: `Bearer ${tokens[role]}`})}, ...(body && {body:JSON.stringify(body)})});
  const data = await response.json();
  return {status: response.status, ...data};
}
for (const [role, password] of [['admin','admin123'],['supervisor','super123'],['asistente','asist123'],['gerencia','geren123']]) {
  const result = await api('/auth/login', '', 'POST', {username:role,password});
  assert.equal(result.status,200, `${role} login`);
  tokens[role] = result.data.token;
}
function observe(name, value) { const safe=JSON.parse(JSON.stringify(value,(key,v)=>key==='password'?undefined:v)); evidence.observations.push({name,value:safe}); console.log(name,JSON.stringify(safe)); }

if (process.argv.includes('--api') || process.argv.includes('--permissions')) {
  const context = JSON.parse(await fs.readFile(path.join(output,'ui-context.json'),'utf8'));
  const {productId, productionId, controlId, certificateId, alertId, ncId} = context;
  for (const role of (process.argv.includes('--permissions') ? ['admin','supervisor','asistente','gerencia'] : [])) {
    const row={};
    for (const route of ['/users','/products','/dashboard/metrics','/quality/production-records','/quality/quality-controls','/certificates','/alerts','/non-conformities']) {
      row[`GET ${route}`]=(await api(route,role)).status;
    }
    // Invalid IDs exercise authorization without changing another audit artifact.
    for (const [method,route,body] of [['POST','/quality/production-records',{}],['POST','/quality/quality-controls',{}],['POST','/products',{}],['DELETE','/products/999999'],['POST','/users',{}],['DELETE','/users/999999'],['PATCH','/users/999999/password',{newPassword:'AuditPassword1'}],['POST','/certificates',{}],['PATCH','/certificates/999999/approve'],['PATCH','/certificates/999999/reject'],['PATCH','/alerts/999999/resolve'],['POST','/non-conformities',{}],['PATCH','/non-conformities/999999/resolve']]) {
      row[`${method} ${route}`]=(await api(route,role,method,body)).status;
    }
    observe(`permissions-${role}`,row);
  }
  if (process.argv.includes('--permissions')) { await fs.writeFile(path.join(output,'permissions-evidence.json'),JSON.stringify(evidence,null,2)); process.exit(0); }
  observe('quality-filter-product',await api(`/quality/quality-controls?productId=${productId}`));
  observe('quality-filter-shift',await api('/quality/quality-controls?shift=mañana'));
  observe('quality-pagination-two-defects',await api(`/quality/quality-controls?productionRecordId=${productionId}`));
  observe('dashboard-empty-period',await api(`/dashboard/metrics?startDate=2099-01-01&endDate=2099-01-02&productId=${productId}`));
  observe('anonymous-admin-registration',await api('/auth/register','','POST',{username:'audit_public_admin',email:'audit_public_admin@example.test',password:'AuditPassword1',fullName:'Audit Public Admin',role:'administrador'}));
  const target=await api('/users','admin','POST',{username:'audit_target_admin',email:'audit_target_admin@example.test',password:'AuditPassword1',fullName:'Audit Target Admin',role:'administrador'});
  observe('supervisor-updates-admin-without-role',await api(`/users/${target.data.id}`,'supervisor','PUT',{fullName:'Changed by supervisor',password:'AuditChangedPassword1'}));
  for (const role of ['supervisor','asistente']) {
    const result=await api('/products',role,'POST',{name:`AUDIT Product ${role}`,category:'BOTELLAS',material:'PET',active:true,alertThreshold:5});
    observe(`${role}-creates-product`,result);
  }
  const p=await api('/quality/production-records','admin','POST',{productId,lotNumber:'AUDIT-OVERFLOW',productionDate:'2026-12-04',shift:'mañana',productionLine:'AUDIT',totalProduced:10,totalApproved:10,totalRejected:0});
  observe('quality-defects-over-total',await api('/quality/quality-controls','admin','POST',{productionRecordId:p.data.id,approved:true,defects:[{defectType:'mancha',quantity:20}]}));
  const p2=await api('/quality/production-records','admin','POST',{productId,lotNumber:'AUDIT-PARTIAL',productionDate:'2026-12-04',shift:'mañana',productionLine:'AUDIT',totalProduced:100,totalApproved:100,totalRejected:0});
  observe('invalid-defect-response',await api('/quality/quality-controls','admin','POST',{productionRecordId:p2.data.id,defects:[{defectType:'invalid_type',quantity:1}]}));
  observe('control-after-failed-write',await api(`/quality/quality-controls?productionRecordId=${p2.data.id}`));
  observe('retry-after-failed-write',await api('/quality/quality-controls','admin','POST',{productionRecordId:p2.data.id,defects:[]}));
  observe('resolve-non-conformity',await api(`/non-conformities/${ncId}/resolve`,'admin','PATCH',{correctiveAction:'Ajuste de molde y verificación del lote AUDIT'}));
  observe('resolve-alert',await api(`/alerts/${alertId}/resolve`,'admin','PATCH',{resolutionNotes:'Lote segregado; no conformidad resuelta'}));
  const cert=await api('/certificates','admin','POST',{productId,productionRecordId:productionId,qualityControlId:null});
  observe('certificate-without-selected-control',cert);
  observe('approve-certificate-without-selected-control',await api(`/certificates/${cert.data.id}/approve`,'admin','PATCH'));
  const res=await fetch(`${apiBase}/certificates/${cert.data.id}/download`,{headers:{Authorization:`Bearer ${tokens.admin}`}});
  if(res.ok) await fs.writeFile(path.join(output,'certificate-no-control.pdf'),Buffer.from(await res.arrayBuffer()));
  await fs.writeFile(path.join(output,'api-evidence.json'),JSON.stringify(evidence,(k,v)=>k==='password'?undefined:v,2));
  process.exit(0);
}

const browser=await puppeteer.launch({headless:'new'});
const page=await browser.newPage();
await page.setRequestInterception(true);
page.on('request',request=>{const url=new URL(request.url());if(['127.0.0.1','localhost'].includes(url.hostname)||url.protocol==='data:'||url.protocol==='blob:') request.continue();else request.abort();});
await page.setViewport({width:1440,height:1000});
page.on('pageerror',error=>evidence.errors.push(error.message));
const client=await page.target().createCDPSession();
await client.send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:output});
async function visit(route){await page.goto(base+route,{waitUntil:'networkidle2'});}
async function fill(selector,value){await page.click(selector,{clickCount:3});await page.keyboard.down('Control');await page.keyboard.press('A');await page.keyboard.up('Control');await page.type(selector,String(value));}
async function click(text,selector='main button'){await page.waitForFunction((text,selector)=>[...document.querySelectorAll(selector)].some(b=>b.textContent.includes(text)),{},text,selector);const button=await page.evaluateHandle((text,selector)=>[...document.querySelectorAll(selector)].find(b=>b.textContent.includes(text)),text,selector);await button.asElement().click();}
async function waitAPI(route,method,action){const waiting=page.waitForResponse(r=>new URL(r.url()).pathname===`/api${route}`&&r.request().method()===method);await action();const response=await waiting;const data=await response.json();assert(response.ok(),`${route}: ${JSON.stringify(data)}`);return data.data;}
async function shot(name){await page.screenshot({path:path.join(output,name+'.png'),fullPage:true});}
try {
  await visit('/login');
  const inputs=await page.$$('input');
  await inputs[0].type('admin');await inputs[1].type('admin123');
  await page.click('button[type=submit]');await page.waitForNavigation({waitUntil:'networkidle2'});
  observe('ui-login',new URL(page.url()).pathname);
  let productId,production,control,cert,alert,nc;
  if(process.argv.includes('--exports')) {const saved=JSON.parse(await fs.readFile(path.join(output,'ui-context.json'),'utf8'));productId=saved.productId;production={id:saved.productionId};control={id:saved.controlId};cert={id:saved.certificateId,code:saved.certificateCode};alert={id:saved.alertId};nc={id:saved.ncId};}
  else {
  if(process.argv.includes('--resume')) { const saved=JSON.parse(await fs.readFile(path.join(output,'quality-context.json'),'utf8')); productId=saved.productId; production={id:saved.productionId}; control={id:saved.controlId}; }
  else {
  const product=await api('/products','admin','POST',{name:'AUDIT BOTELLA PET',category:'BOTELLAS',material:'PET',active:true,alertThreshold:5});
  assert.equal(product.status,201);productId=product.data.id;
  await visit('/public-products?category=botellas');
  observe('public-catalog',await page.$eval('main',x=>x.innerText));await shot('catalog');
  await visit('/dashboard/quality/register');
  await page.select('#qualityregister-field-1',String(productId));
  await fill('#qualityregister-field-2','AUDIT-20261204-UI');
  await fill('#qualityregister-field-5','AUDIT-L1');
  for(const [id,value] of [[6,1000],[7,920],[8,80]]) await fill(`#qualityregister-field-${id}`,value);
  production=await waitAPI('/quality/production-records','POST',()=>click('Continuar a control'));
  await page.waitForSelector('#qualityregister-field-9');
  await fill('#qualityregister-field-9',25.5);await fill('#qualityregister-field-10',65);await fill('#qualityregister-field-11',180);
  for(const [i,type,quantity] of [[0,'mancha',50],[1,'rebaba',30]]){await click('Agregar Defecto');await page.select(`#defect-type-${i}`,type);await fill(`#defect-quantity-${i}`,quantity);await fill(`#defect-description-${i}`,`AUDIT ${type}`);}
  await click('Revisar y Confirmar');await page.waitForSelector('dialog[open]');await shot('quality-summary');
  control=await waitAPI('/quality/quality-controls','POST',()=>click('Confirmar y Registrar','dialog button'));
  assert.equal(Number(control.wastePercentage),8);observe('ui-production-quality',{productionId:production.id,controlId:control.id,wastePercentage:control.wastePercentage,defects:control.defects.map(d=>({type:d.defectType,quantity:d.quantity}))});
  await fs.writeFile(path.join(output,'quality-context.json'),JSON.stringify({productId,productionId:production.id,controlId:control.id},null,2));
  }
  await visit('/dashboard/alerts');
  const alerts=await api(`/alerts?productId=${productId}`);alert=alerts.data.find(a=>a.productionRecordId===production.id);assert(alert);observe('automatic-alert',{id:alert.id,threshold:alert.threshold,actualValue:alert.actualValue,status:alert.status});
  const alertRow=await page.evaluateHandle(lot=>[...document.querySelectorAll('main .card')].find(r=>r.textContent.includes(lot)),'AUDIT-20261204-UI');
  const ncButton=await alertRow.asElement().evaluateHandle(r=>[...r.querySelectorAll('button')].find(b=>b.textContent.includes('No Conformidad')));
  assert(ncButton.asElement());await ncButton.asElement().click();
  await page.waitForFunction(()=>location.pathname.endsWith('/non-conformities'));
  await click('Reportar','main button');await page.waitForSelector('dialog[open]');
  observe('nc-prefill',await page.$eval('dialog',d=>({text:d.innerText,fields:[...d.querySelectorAll('input,select,textarea')].map(f=>({id:f.id,value:f.value}))})));
  nc=await waitAPI('/non-conformities','POST',()=>click('Reportar','dialog button'));observe('ui-created-non-conformity',{id:nc.id,productionRecordId:nc.productionRecordId,productId:nc.productId});
  await visit('/dashboard/certificates');await click('Nuevo Certificado');await page.waitForSelector('dialog[open]');
  await page.select('#certificates-field-2',String(productId));
  await page.waitForFunction(id=>[...document.querySelector('#certificates-field-3').options].some(o=>o.value===String(id)),{},production.id);
  await page.select('#certificates-field-3',String(production.id));
  await page.waitForFunction(id=>[...document.querySelector('#certificates-field-4').options].some(o=>o.value===String(id)),{},control.id);
  await page.select('#certificates-field-4',String(control.id));
  cert=await waitAPI('/certificates','POST',()=>click('Crear Certificado','dialog button'));
  await page.waitForFunction(code=>document.querySelector('tbody')?.textContent.includes(code),{},cert.code);
  const certRow=await page.evaluateHandle(code=>[...document.querySelectorAll('tbody tr')].find(r=>r.textContent.includes(code)),cert.code);
  const approve=await certRow.asElement().evaluateHandle(r=>[...r.querySelectorAll('button')].find(b=>b.textContent.includes('Aprobar')));
  const approved=await waitAPI(`/certificates/${cert.id}/approve`,'PATCH',()=>approve.asElement().click());observe('ui-approved-certificate',{id:approved.id,status:approved.status,code:approved.code});
  await page.waitForFunction(code=>[...document.querySelectorAll('tbody tr')].find(r=>r.textContent.includes(code))?.textContent.includes('aprobado'),{},cert.code);
  const downloadRow=await page.evaluateHandle(code=>[...document.querySelectorAll('tbody tr')].find(r=>r.textContent.includes(code)),cert.code);
  const download=await downloadRow.asElement().evaluateHandle(r=>[...r.querySelectorAll('button')].find(b=>b.textContent.includes('PDF')));
  await download.asElement().click();await shot('certificates');
  await fs.writeFile(path.join(output,'ui-context.json'),JSON.stringify({productId,productionId:production.id,controlId:control.id,certificateId:cert.id,certificateCode:cert.code,alertId:alert.id,ncId:nc.id},null,2));
  }
  await visit('/dashboard');
  await page.waitForSelector('#dashboard-product');
  await page.waitForFunction(id=>[...document.querySelector('#dashboard-product').options].some(o=>o.value===String(id)),{},productId);
  await page.select('#dashboard-product',String(productId));
  await page.waitForNetworkIdle({timeout:10000});
  await page.$eval('#dashboard-start',input=>{const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;setter.call(input,'2026-12-04');input.dispatchEvent(new Event('input',{bubbles:true}));});
  await page.waitForSelector('#dashboard-end');
  await page.waitForNetworkIdle({timeout:10000});
  await page.$eval('#dashboard-end',input=>{const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;setter.call(input,'2026-12-04');input.dispatchEvent(new Event('input',{bubbles:true}));});
  await page.waitForNetworkIdle();
  const expected=await api(`/dashboard/metrics?productId=${productId}&startDate=2026-12-04&endDate=2026-12-04`);observe('dashboard-filtered',expected.data);
  await shot('dashboard-filtered');await click('Exportar Reporte');
  await fs.writeFile(path.join(output,'ui-context.json'),JSON.stringify({productId,productionId:production.id,controlId:control.id,certificateId:cert.id,certificateCode:cert.code,alertId:alert.id,ncId:nc.id,expectedDashboard:expected.data},null,2));
  for(const role of ['supervisor','asistente','gerencia']){
    await page.evaluate(token=>localStorage.setItem('token',token),tokens[role]);await visit('/dashboard/products');
    observe(`ui-${role}-products-buttons`,await page.$$eval('main button',buttons=>buttons.map(b=>b.innerText)));
    await visit('/dashboard/users');observe(`ui-${role}-users-page`,await page.$eval('main',x=>x.innerText.slice(0,900)));
  }
  // Wait for completed downloads and read CSV bytes from disk.
  await page.waitForNetworkIdle();
  const files=await fs.readdir(output);observe('downloaded-files',files.filter(f=>/\.(csv|pdf)$/.test(f)));
  const csv=files.find(f=>f.endsWith('.csv'));assert(csv,'CSV download exists');observe('downloaded-csv',await fs.readFile(path.join(output,csv),'utf8'));
  assert(files.includes(cert.code+'.pdf'),'Certificate downloaded through the UI');
} catch(error){evidence.errors.push(error.stack);console.error(error);process.exitCode=1;await shot('failure').catch(()=>{});}
finally {await fs.writeFile(path.join(output,'ui-evidence.json'),JSON.stringify(evidence,null,2));await browser.close();}
