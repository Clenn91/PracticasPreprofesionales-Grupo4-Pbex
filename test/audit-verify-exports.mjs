import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
const dir=path.resolve('test/results/audit-20261204');
const context=JSON.parse(await fs.readFile(path.join(dir,'ui-context.json'),'utf8'));
const metrics=context.expectedDashboard;
const csv=await fs.readFile(path.join(dir,'reporte-dashboard-2026-12-04.csv'),'utf8');
const expected=['Métrica,Valor',`Total Producido,${metrics.production.totalProduced}`,`Tasa de Aprobación,${metrics.production.approvalRate}%`,`Merma Promedio,${metrics.quality.avgWastePercentage}%`,`Alertas Activas,${metrics.alerts.active}`].join('\n');
assert.equal(csv,expected,'Downloaded CSV must match the requested metrics snapshot');
function readPdf(file){return execFileSync('C:/Program Files/Git/mingw64/bin/pdftotext.exe',['-enc','UTF-8','-layout',path.join(dir,file),'-'],{encoding:'utf8'});}
const pdf=readPdf(context.certificateCode+'.pdf');
const bytes=await fs.readFile(path.join(dir,context.certificateCode+'.pdf'));assert.equal(bytes.subarray(0,5).toString(),'%PDF-');
for(const text of [context.certificateCode,'AUDIT BOTELLA PET','AUDIT-20261204-UI','1000 unidades','920 unidades','80 unidades','25.500 g','65.00 mm','180.00 mm','8.00%'])assert(pdf.includes(text),text);
const noControl=readPdf('certificate-no-control.pdf');
const report=execFileSync('C:/Program Files/Git/mingw64/bin/pdftotext.exe',['-enc','UTF-8','-layout','test/INFORME_PRUEBAS_AUTO.pdf','-'],{encoding:'utf8'});
const performance=JSON.parse(await fs.readFile('test/results/performance-health.json','utf8'));
const evidence={csv:{matchesRequestedSnapshot:true,requestedFilters:{startDate:'2026-12-04',endDate:'2026-12-04',productId:context.productId},content:csv},certificate:{validPdf:true,productLotQuantitiesMeasurementsWasteMatch:true,expectedProductionDate:'4/12/2026',actualProductionDate:pdf.match(/Fecha de Producción:\s*(\S+)/)?.[1],expectedDefects:[{type:'mancha',quantity:50},{type:'rebaba',quantity:30}],defectsPrinted:pdf.includes('Defectos Registrados'),text:pdf},certificateWithoutSelectedControl:{qualitySectionPrinted:noControl.includes('Control de Calidad'),text:noControl},testReport:{containsCurrentPerformanceTimestamp:report.includes(performance.timestamp),actualReportPerformanceDate:report.match(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/)?.[0],currentPerformance:performance}};
await fs.writeFile(path.join(dir,'export-verification.json'),JSON.stringify(evidence,null,2));console.log(JSON.stringify(evidence,null,2));
