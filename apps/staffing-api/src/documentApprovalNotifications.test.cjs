const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const path = require('node:path');
const index = fs.readFileSync(path.join(__dirname, 'index.ts'), 'utf8');
const helperStart = index.indexOf('async function createWorkerNotification(');
const helperEnd = index.indexOf('async function createFacilityNotification(', helperStart);
const routeStart = index.indexOf("app.post('/api/admin/documents/:documentId/approve'");
const routeEnd = index.indexOf("app.post('/api/admin/documents/:documentId/reject'", routeStart);
const source = index.slice(helperStart, helperEnd) + index.slice(routeStart, routeEnd);
const code = ts.transpileModule(source, {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None}}).outputText;

async function scenario(options={}) {
  const records=[],pushes=[],audits=[],errors=[],emails=[];
  let handler, writes=0, status=200, result;
  const document={id:'doc-1',professionalId:'owner-profile',name:'Private document name',category:'LICENSE',status:'APPROVED',
    professional:{user:{email:'test@example.invalid',firstName:'Test',lastName:'Worker'}}};
  const profile={documents:(options.complete?['LICENSE','CPR','PHYSICAL','TB_REPORT','ID']:['LICENSE']).map(category=>({category,status:'APPROVED'})),
    agreements:options.signed?[{agreementType:'ICA',status:'SIGNED'}]:[]};
  const prisma={professionalDocument:{update:async()=>{writes++;if(options.updateFails)throw new Error('DB failure');return document;}},
    professionalProfile:{findUnique:async query=>query.select?{userId:'owner-user'}:profile},
    workerNotification:{create:async({data})=>{if(options.notificationFails)throw new Error('Notification storage failed');records.push(data);return{id:'alert'};},
      findFirst:async()=>options.agreementAlertExists?{id:'existing'}:null}};
  const app={post:(path,auth,fn)=>{assert.equal(path,'/api/admin/documents/:documentId/approve');assert.equal(auth,'admin-only');handler=fn;}};
  const requireRole=role=>{assert.equal(role,'INTERNAL_ADMIN');return 'admin-only';};
  new Function('prisma','sendPushToUser','app','requireRole','sendEmail','createAdminAuditLog','console',code)(prisma,
    async(...args)=>pushes.push(args),app,requireRole,async msg=>{if(options.emailFails)throw new Error('Email unavailable');emails.push(msg);},
    async data=>audits.push(data),{error:(...args)=>errors.push(args)});
  const res={status:value=>{status=value;return res;},json:value=>{result=value;return res;}};
  await handler({params:{documentId:options.missingId?'':'doc-1'},authUser:{userId:'admin-user'}},res);
  return {records,pushes,audits,errors,emails,writes,status,result};
}

test('first approved document creates an unread worker alert and requests push for the owning worker',async()=>{
 const r=await scenario();assert.equal(r.status,200);assert.equal(r.records.length,1);
 assert.equal(r.records[0].professionalId,'owner-profile');assert.equal(r.records[0].title,'Document approved');
 assert.equal(r.records[0].type,'GENERAL');assert.notEqual(r.records[0].isRead,true);
 assert.equal(r.pushes.length,1);assert.equal(r.pushes[0][0],'owner-user');
 assert.equal(r.pushes[0][1],'Document approved');assert.ok(!r.pushes[0][2].includes('Private document name'));
 assert.equal(r.audits[0].action,'DOCUMENT_APPROVED');
});
test('approval still notifies workers who already signed the agreement',async()=>{
 const r=await scenario({signed:true,complete:true});assert.equal(r.records.length,1);assert.equal(r.pushes.length,1);
});
test('final required document preserves the separate agreement-ready alert',async()=>{
 const r=await scenario({complete:true});assert.deepEqual(r.records.map(n=>n.title),['Document approved','Agreement ready to sign']);
 assert.equal(r.pushes.length,2);
});
test('existing agreement-ready alert does not suppress document approval',async()=>{
 const r=await scenario({complete:true,agreementAlertExists:true});assert.deepEqual(r.records.map(n=>n.title),['Document approved']);
});
test('email failure does not prevent the app alert or a successful approval response',async()=>{
 const r=await scenario({emailFails:true});assert.equal(r.status,200);assert.equal(r.pushes.length,1);assert.equal(r.records.length,1);
});
test('notification storage failure is logged without falsely reporting the saved approval as failed',async()=>{
 const r=await scenario({notificationFails:true});assert.equal(r.status,200);assert.equal(r.writes,1);assert.equal(r.pushes.length,0);
 assert.equal(r.errors[0][0],'Worker document approved notification failed:');assert.equal(r.audits.length,1);
});
test('missing document ID causes no write or notification',async()=>{
 const r=await scenario({missingId:true});assert.equal(r.status,400);assert.equal(r.writes,0);assert.equal(r.records.length,0);
});
test('failed approval never sends a success alert',async()=>{
 const r=await scenario({updateFails:true});assert.equal(r.status,500);assert.equal(r.records.length,0);assert.equal(r.pushes.length,0);
});
