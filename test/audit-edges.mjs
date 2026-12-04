import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import puppeteer from '../server/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js';
const output=path.resolve('test/results/audit-20261204');
const context=JSON.parse(await fs.readFile(path.join(output,'ui-context.json'),'utf8'));
const results=[]; const tokens={};
async function api(route,method='GET',body,role='admin'){
 const r=await fetch('http://127.0.0.1:3000/api'+route,{method,headers:{'Content-Type':'application/json',...(tokens[role]&&{Authorization:`Bearer ${tokens[role]}`})},...(body&&{body:JSON.stringify(body)})});
 return {status:r.status,...await r.json()};
}
function note(name,value){const safe=JSON.parse(JSON.stringify(value,(k,v)=>k==='password'?undefined:v));results.push({name,value:safe});console.log(name,JSON.stringify(safe));}
for(const [role,password] of [['admin','admin123'],['supervisor','super123'],['asistente','asist123'],['gerencia','geren123']]){const r=await api('/auth/login','POST',{username:role,password},'');assert.equal(r.status,200);tokens[role]=r.data.token;}
const user=await api('/users','POST',{username:'audit_crud_user',email:'audit_crud_user@example.test',fullName:'Audit CRUD',password:'AuditPassword1',role:'asistente_calidad'});assert.equal(user.status,201);note('admin-create-user',user.status);
note('admin-update-user',await api(`/users/${user.data.id}`,'PUT',{fullName:'Audit CRUD Updated'}));
note('admin-password-user',await api(`/users/${user.data.id}/password`,'PATCH',{newPassword:'AuditPassword2'}));
note('new-password-login-status',(await api('/auth/login','POST',{username:'audit_crud_user',password:'AuditPassword2'},'')).status);
note('admin-deactivate-user',await api(`/users/${user.data.id}`,'DELETE'));
note('inactive-login-status',(await api('/auth/login','POST',{username:'audit_crud_user',password:'AuditPassword2'},'')).status);
const product=await api('/products','POST',{name:'AUDIT CRUD PRODUCT',category:'BOTELLAS',material:'PET',active:true,alertThreshold:5});assert.equal(product.status,201);note('admin-create-product',product.status);
note('admin-update-product',await api(`/products/${product.data.id}`,'PUT',{name:'AUDIT CRUD PRODUCT UPDATED',category:'BOTELLAS',material:'PET',active:true,alertThreshold:3}));
note('admin-deactivate-product',await api(`/products/${product.data.id}`,'DELETE'));
const publicProducts=await api('/products?active=true&search=AUDIT%20CRUD%20PRODUCT','GET',undefined,'');note('public-active-excludes-deactivated',{status:publicProducts.status,count:publicProducts.data.length});
for(const role of ['supervisor','asistente']){
 const p=await api('/quality/production-records','POST',{productId:context.productId,lotNumber:`AUDIT-${role}`,productionDate:'2026-12-02',shift:'tarde',totalProduced:100,totalApproved:100,totalRejected:0},role);
 const q=await api('/quality/quality-controls','POST',{productionRecordId:p.data.id,approved:true,defects:[]},role);
 const c=await api('/certificates','POST',{productId:context.productId,productionRecordId:p.data.id,qualityControlId:q.data.id},role);
 note(`${role}-positive-quality-certificate`,{production:p.status,control:q.status,certificate:c.status});
 if(role==='supervisor') note('supervisor-reject-certificate',await api(`/certificates/${c.data.id}/reject`,'PATCH',{rejectionReason:'Audit rejection'},role));
}
note('public-certificate-file-status',(await fetch('http://127.0.0.1:3000/uploads/certificates/'+context.certificateCode+'.pdf')).status);
for(const role of ['admin','supervisor','asistente','gerencia']) note(`${role}-approved-download-status`,(await fetch(`http://127.0.0.1:3000/api/certificates/${context.certificateId}/download`,{headers:{Authorization:`Bearer ${tokens[role]}`}})).status);
const browser=await puppeteer.launch({headless:'new'});const page=await browser.newPage();await page.setViewport({width:1440,height:1000});
await page.setRequestInterception(true);page.on('request',r=>{const u=new URL(r.url());['127.0.0.1','localhost'].includes(u.hostname)||u.protocol==='data:'||u.protocol==='blob:'?r.continue():r.abort();});
async function visit(route){await page.goto('http://127.0.0.1:5173'+route,{waitUntil:'networkidle2'});}
async function click(text,selector='main button'){await page.waitForFunction((t,s)=>[...document.querySelectorAll(s)].some(b=>b.textContent.includes(t)),{},text,selector);const h=await page.evaluateHandle((t,s)=>[...document.querySelectorAll(s)].find(b=>b.textContent.includes(t)),text,selector);await h.asElement().click();}
async function fill(selector,value){await page.click(selector,{clickCount:3});await page.keyboard.down('Control');await page.keyboard.press('A');await page.keyboard.up('Control');await page.type(selector,String(value));}
async function waitAPI(route,action){const waiting=page.waitForResponse(r=>new URL(r.url()).pathname==='/api'+route&&r.request().method()==='POST');await action();const r=await waiting;assert(r.ok());return (await r.json()).data;}
try {
 await visit('/');await page.evaluate(t=>localStorage.setItem('token',t),tokens.admin);await visit('/dashboard/quality/register');await page.waitForSelector('#qualityregister-field-1');
 await page.select('#qualityregister-field-1',String(context.productId));await fill('#qualityregister-field-2','AUDIT-EDIT-PRODUCTION');for(const[id,v]of[[6,100],[7,90],[8,10]])await fill(`#qualityregister-field-${id}`,v);
 const record=await waitAPI('/quality/production-records',()=>click('Continuar a control'));await click('Editar');await page.waitForSelector('dialog[open]');for(const[id,v]of[[13,200],[14,180],[15,20]])await fill(`#qualityregister-field-${id}`,v);await click('Guardar Cambios','dialog button');await click('Agregar Defecto');await page.select('#defect-type-0','mancha');await fill('#defect-quantity-0',20);await click('Revisar y Confirmar');await page.waitForSelector('dialog[open]');const qc=await waitAPI('/quality/quality-controls',()=>click('Confirmar y Registrar','dialog button'));
 const persisted=await api(`/quality/production-records?lotNumber=AUDIT-EDIT-PRODUCTION`);note('production-edit-not-persisted',{ui:{totalProduced:200,totalApproved:180,totalRejected:20,defects:20,expectedWaste:10},persisted:persisted.data[0],actualWaste:qc.wastePercentage});
 for(const role of ['asistente','gerencia']){await page.evaluate(t=>localStorage.setItem('token',t),tokens[role]);await visit('/dashboard');await page.waitForSelector('main h1');note(`${role}-dashboard-direct`,await page.$eval('main',e=>e.innerText.slice(0,600)));}
 await page.screenshot({path:path.join(output,'role-dashboard.png'),fullPage:true});
}catch(error){note('edge-browser-error',error.stack);process.exitCode=1;}
finally{await browser.close();await fs.writeFile(path.join(output,'edge-evidence.json'),JSON.stringify(results,null,2));}
