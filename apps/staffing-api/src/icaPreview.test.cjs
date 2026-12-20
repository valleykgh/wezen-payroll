const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const ts=require('typescript');
const path=require('node:path');
const index=fs.readFileSync(path.join(__dirname,'index.ts'),'utf8');
const start=index.indexOf("app.get('/api/worker/agreements/:agreementId/preview'");
const end=index.indexOf("app.get('/api/worker/agreements/:agreementId/download'",start);
const source=index.slice(start,end);
const guardStart=index.indexOf('    if ((parsed.data.agreementId');
const guardEnd=index.indexOf('    const signerName = parsed.data.signerName;',guardStart);
const signatureGuard=index.slice(guardStart,guardEnd);
const code=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None}}).outputText;
async function scenario(options={}){
 let handler,status=200,body,snapshot,query;const headers={};
 const agreement={id:'issued-1',sentAt:new Date('2026-10-26T12:00:00Z'),roleSnapshot:'LVN',unsignedDocumentHash:'a'.repeat(64),regularPayRateCents:3000,overtimePayRateCents:4500,doublePayRateCents:6000};
 if(options.incomplete)agreement.regularPayRateCents=null;
 const prisma={professionalAgreement:{findFirst:async q=>{query=q;return options.foreign?null:agreement;}},professionalProfile:{findUnique:async()=>({user:{firstName:'Demo',lastName:'Worker',email:'worker@example.invalid'},addressLine1:'Example address',city:'Example City'})}};
 new Function('app','requireRole','getProfessionalProfileIdForUser','prisma','createUnsignedIca','sha256','console',code)(
  {get:(path,guard,fn)=>{assert.equal(path,'/api/worker/agreements/:agreementId/preview');assert.equal(guard,'professional-only');handler=fn;}},
  role=>{assert.equal(role,'PROFESSIONAL');return'professional-only';},async()=>options.noProfile?null:'owner-profile',prisma,
  async value=>{snapshot=value;return Buffer.from('synthetic-pdf');},()=>options.hashChanged?'b'.repeat(64):'a'.repeat(64),{error:()=>{}});
 const res={status:n=>{status=n;return res;},json:value=>{body=value;return res;},setHeader:(k,v)=>{headers[k]=v;},send:value=>{body=value;return res;}};
 await handler({authUser:{userId:'owner-user'},params:{agreementId:'issued-1'},query:{version:options.stale?'c'.repeat(64):'a'.repeat(64)}},res);
 return{status,body,headers,snapshot,query};
}
test('authenticated owner reviews the exact issued role, rates and PDF with private caching',async()=>{
 const r=await scenario();assert.equal(r.status,200);assert.equal(r.body.toString(),'synthetic-pdf');assert.deepEqual(r.query.where,{id:'issued-1',professionalId:'owner-profile',status:'SENT'});
 assert.equal(r.snapshot.regularPayRateCents,3000);assert.equal(r.snapshot.role,'LVN');assert.equal(r.headers['Content-Type'],'application/pdf');assert.equal(r.headers['Cache-Control'],'private, no-store');
});
test('missing professional profile cannot look up or generate an agreement',async()=>{const r=await scenario({noProfile:true});assert.equal(r.status,404);assert.equal(r.query,undefined);assert.equal(r.snapshot,undefined);});
test('another worker agreement is unavailable and never rendered',async()=>{const r=await scenario({foreign:true});assert.equal(r.status,404);assert.equal(r.snapshot,undefined);});
test('unissued or incomplete agreement cannot be reviewed for signing',async()=>{const r=await scenario({incomplete:true});assert.equal(r.status,404);assert.equal(r.snapshot,undefined);});
test('reissued agreement forces a refresh before PDF generation',async()=>{const r=await scenario({stale:true});assert.equal(r.status,409);assert.equal(r.snapshot,undefined);});
test('changed personal details or PDF content cannot silently replace issued terms',async()=>{const r=await scenario({hashChanged:true});assert.equal(r.status,409);assert.equal(r.headers['Content-Type'],undefined);});

test('signing version guard rejects a different agreement or issuance before signature processing',()=>{
 const guard=signatureGuard;
 const run=new Function('parsed','agreement','res',guard+'return "continue";');
 const agreement={id:'issued-1',unsignedDocumentHash:'a'.repeat(64)};
 const check=data=>{let status;const res={status:n=>{status=n;return res;},json:()=> 'rejected'};const result=run({data},agreement,res);return{result,status};};
 assert.equal(check({agreementId:'other',expectedDocumentHash:agreement.unsignedDocumentHash}).status,409);
 assert.equal(check({agreementId:agreement.id,expectedDocumentHash:'b'.repeat(64)}).status,409);
 assert.equal(check({agreementId:agreement.id,expectedDocumentHash:agreement.unsignedDocumentHash}).result,'continue');
 assert.equal(check({}).result,'continue'); // Existing website request remains compatible.
});
