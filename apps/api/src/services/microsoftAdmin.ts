import crypto from 'crypto';
import jwt, {type JwtPayload} from 'jsonwebtoken';
import {Router,type Request,type Response,type RequestHandler} from 'express';
import rateLimit from 'express-rate-limit';

export const ADMIN_APP_ROLE='Wezen.WebAdmin';
const GUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha=(value:string)=>crypto.createHash('sha256').update(value).digest('hex');
const deny=()=>Object.assign(new Error('Permission denied. Contact your administrator.'),{status:403});
const fail=(message:string,status=401)=>Object.assign(new Error(message),{status});
export type Binding={id:string;version:string;userId:string;tenantId:string;objectId:string;role:string;email:string;active:boolean};
export type MicrosoftClaims=JwtPayload&{tid:string;oid:string;nonce:string;roles:string[]};
export type Challenge={id:string;nonceHash:string;returnTo:string;expiresAt:Date};
export interface MicrosoftStore{
 startChallenge(challenge:Challenge):Promise<void>;
 consumeChallenge(id:string,nonceHash:string):Promise<boolean>;
 findIdentity(tenant:string,oid:string):Promise<Binding|null>;
 checkBinding(id:string,version:string,userId:string):Promise<Binding|null>;
 listBindings():Promise<any[]>;
 listAdministrators():Promise<any[]>;
 bind(userId:string,tenantId:string,objectId:string,actor:string):Promise<any>;
 revoke(id:string,actor:string):Promise<void>;
}
export type Settings={enabled:boolean;tenantId:string;clientId:string;origin:string;redirectUri:string;site:string;secret:string};
export function microsoftSettings(site:'payroll'|'staffing'):Settings{
 const origin=site==='payroll'?'https://payroll.wezenstaffing.com':'https://wezenstaffing.com';
 const tenantId=String(process.env.ENTRA_WEB_TENANT_ID||'').toLowerCase(),clientId=String(process.env.ENTRA_WEB_CLIENT_ID||'').toLowerCase();
 return {enabled:process.env.ENTRA_WEB_SSO_ENABLED==='true'&&GUID.test(tenantId)&&GUID.test(clientId),tenantId,clientId,origin,redirectUri:origin+(site==='payroll'?'/admin/login':'/microsoft-admin'),site,secret:process.env.JWT_SECRET||''};
}
export function safeAdminPath(value:unknown){const s=String(value||'');return /^\/admin(?:\/|\?|$)/.test(s)&&!/[\\\r\n]/.test(s)?s:'/admin';}
export class MicrosoftTokenVerifier{
 private keys=new Map<string,crypto.KeyObject>();private refreshAt=0;private pending:Promise<void>|null=null;private lastUnknownRefresh=0;
 constructor(private settings:Settings,private fetcher:typeof fetch=fetch){}
 private async refresh(){
  if(this.pending)return this.pending;
  this.pending=(async()=>{const response=await this.fetcher(`https://login.microsoftonline.com/${this.settings.tenantId}/discovery/v2.0/keys`,{signal:AbortSignal.timeout(10000)});if(!response.ok)throw fail('Microsoft sign-in verification is temporarily unavailable.',503);const body:any=await response.json();const next=new Map<string,crypto.KeyObject>();for(const key of body.keys||[]){if(key.kty==='RSA'&&key.use==='sig'&&typeof key.kid==='string'){try{next.set(key.kid,crypto.createPublicKey({key,format:'jwk'}));}catch{}}}if(!next.size)throw fail('Microsoft sign-in verification is temporarily unavailable.',503);this.keys=next;this.refreshAt=Date.now()+3600000;})().finally(()=>{this.pending=null;});return this.pending;
 }
 async verify(token:string):Promise<MicrosoftClaims>{
  if(typeof token!=='string'||token.length>16000)throw fail('Invalid Microsoft sign-in response.');
  const decoded=jwt.decode(token,{complete:true});if(!decoded||decoded.header.alg!=='RS256'||typeof decoded.header.kid!=='string')throw fail('Invalid Microsoft sign-in response.');
  if(Date.now()>=this.refreshAt)await this.refresh();
  // One refresh for a legitimate signing-key rotation; unknown keys cannot trigger repeated fetches.
  let key=this.keys.get(decoded.header.kid);if(!key&&Date.now()-this.lastUnknownRefresh>60000){this.lastUnknownRefresh=Date.now();await this.refresh();key=this.keys.get(decoded.header.kid);}if(!key)throw fail('Invalid Microsoft signing key.');
  let claims:MicrosoftClaims;try{claims=jwt.verify(token,key,{algorithms:['RS256'],issuer:`https://login.microsoftonline.com/${this.settings.tenantId}/v2.0`,audience:this.settings.clientId,clockTolerance:30})as MicrosoftClaims;}catch{throw fail('Microsoft sign-in expired or could not be verified.');}
  if(claims.tid?.toLowerCase()!==this.settings.tenantId||!GUID.test(claims.oid||'')||typeof claims.nonce!=='string'||!claims.nonce||typeof claims.exp!=='number'||typeof claims.iat!=='number'||claims.iat>Math.floor(Date.now()/1000)+30||(claims as any).idtyp==='app')throw fail('Invalid Microsoft user identity.');
  if(!Array.isArray(claims.roles)||!claims.roles.includes(ADMIN_APP_ROLE))throw deny();return claims;
 }
}
const COOKIE='wezen_microsoft_transaction';
export function createMicrosoftAdminRouter(options:{settings:Settings;store:MicrosoftStore;adminRoles:string[];beginMfa:(binding:Binding,returnTo:string,res:Response)=>Promise<void>;manageGuard:RequestHandler;actor:(req:Request)=>string;verifier?:MicrosoftTokenVerifier}){
 const {settings,store}=options,router=Router(),verifier=options.verifier||new MicrosoftTokenVerifier(settings);
 const limits=rateLimit({windowMs:15*60*1000,limit:25,standardHeaders:true,legacyHeaders:false,message:{error:'Too many sign-in attempts. Please try again later.'}});
 const origin=(req:Request)=>req.headers.origin===settings.origin;
 const cookieOptions={httpOnly:true,secure:true,sameSite:'lax' as const,path:'/api/auth/microsoft',maxAge:10*60*1000};
 router.use((_req,res,next)=>{res.setHeader('Cache-Control','no-store, private');next();});
 router.get('/config',(_req,res)=>res.json(settings.enabled?{enabled:true,tenantId:settings.tenantId,clientId:settings.clientId,redirectUri:settings.redirectUri}:{enabled:false}));
 router.post('/start',limits,async(req,res)=>{
  try{if(!settings.enabled)throw fail('Microsoft administrator sign-in is not configured yet.',503);if(!origin(req))throw fail('Invalid sign-in origin.',403);if(!settings.secret)throw fail('Sign-in configuration is unavailable.',503);
   const nonce=crypto.randomBytes(32).toString('base64url'),id=crypto.randomUUID(),returnTo=safeAdminPath(req.body?.returnTo);
   await store.startChallenge({id,nonceHash:sha(nonce),returnTo,expiresAt:new Date(Date.now()+600000)});
   const ticket=jwt.sign({purpose:'microsoft-login',nonceHash:sha(nonce),returnTo},settings.secret,{algorithm:'HS256',audience:'microsoft-login',issuer:settings.site,jwtid:id,expiresIn:'10m'});
   res.cookie(COOKIE,ticket,cookieOptions);res.json({nonce});
  }catch(e:any){res.status(e.status||503).json({error:e.status?e.message:'Microsoft sign-in is temporarily unavailable.'});}
 });
 router.post('/complete',limits,async(req,res)=>{
  try{if(!settings.enabled)throw fail('Microsoft administrator sign-in is not configured yet.',503);if(!origin(req))throw fail('Invalid sign-in origin.',403);
   res.clearCookie(COOKIE,{...cookieOptions,maxAge:undefined});
   let ticket:JwtPayload;try{ticket=jwt.verify(req.cookies?.[COOKIE]||'',settings.secret,{algorithms:['HS256'],audience:'microsoft-login',issuer:settings.site})as JwtPayload;}catch{throw fail('Sign-in session expired. Please try again.');}
   if(ticket.purpose!=='microsoft-login'||!GUID.test(ticket.jti||''))throw fail('Invalid sign-in session.');
   const claims=await verifier.verify(req.body?.idToken);if(sha(claims.nonce)!==ticket.nonceHash)throw fail('Microsoft sign-in did not match this browser session.');
   if(!await store.consumeChallenge(ticket.jti!,ticket.nonceHash))throw fail('This sign-in response was already used or expired.');
   const binding=await store.findIdentity(claims.tid.toLowerCase(),claims.oid.toLowerCase());
   if(!binding||!binding.active||!options.adminRoles.includes(binding.role))throw deny();
   await options.beginMfa(binding,safeAdminPath(ticket.returnTo),res);
  }catch(e:any){console.warn('Microsoft administrator sign-in rejected',{site:settings.site,status:e.status||503});res.status(e.status||503).json({error:e.status?e.message:'Microsoft sign-in is temporarily unavailable.'});}
 });
 router.get('/identities',options.manageGuard,async(_req,res)=>{try{res.json({identities:await store.listBindings(),administrators:await store.listAdministrators()});}catch{res.status(503).json({error:'Administrator identity configuration is unavailable.'});}});
 router.post('/identities',options.manageGuard,async(req,res)=>{
  try{if(!origin(req))throw fail('Invalid administrator request origin.',403);const {userId,objectId}=req.body||{};if(typeof userId!=='string'||userId.length>100||!GUID.test(objectId||'')||!GUID.test(settings.tenantId))throw fail('Select an existing administrator and enter a valid Microsoft user object ID.',400);res.json({identity:await store.bind(userId,settings.tenantId,objectId.toLowerCase(),options.actor(req))});}catch(e:any){res.status(e.status||409).json({error:e.status?e.message:'That Microsoft identity is already assigned, or the administrator is unavailable.'});}
 });
 router.post('/identities/:id/revoke',options.manageGuard,async(req,res)=>{try{if(!origin(req))throw fail('Invalid administrator request origin.',403);if(!GUID.test(String(req.params.id)))throw fail('Invalid administrator identity.',400);await store.revoke(String(req.params.id),options.actor(req));res.json({ok:true});}catch(e:any){res.status(e.status||503).json({error:e.status?e.message:'Could not revoke the administrator identity.'});}});
 return router;
}
export class PrismaMicrosoftStore implements MicrosoftStore{
 constructor(private db:any,private activeColumn:'active'|'isActive',private roles:string[]){}
 private query(sql:string,...args:any[]):Promise<any[]>{return this.db.$queryRawUnsafe(sql,...args);}
 private select=`SELECT i."id",i."version",i."tenantId",i."objectId",i."userId",u."email",u."role"::text AS role`;
 async startChallenge(c:Challenge){await this.db.$executeRawUnsafe('INSERT INTO "MicrosoftLoginChallenge" ("id","nonceHash","returnTo","expiresAt") VALUES ($1,$2,$3,$4)',c.id,c.nonceHash,c.returnTo,c.expiresAt);await this.db.$executeRawUnsafe('DELETE FROM "MicrosoftLoginChallenge" WHERE "expiresAt" < NOW() - INTERVAL \'1 hour\'');}
 async consumeChallenge(id:string,nonce:string){const rows=await this.query('UPDATE "MicrosoftLoginChallenge" SET "consumedAt"=NOW() WHERE "id"=$1 AND "nonceHash"=$2 AND "consumedAt" IS NULL AND "expiresAt">NOW() RETURNING "id"',id,nonce);return rows.length===1;}
 private async lookup(where:string,args:string[]){const rows=await this.query(this.select+`,u."${this.activeColumn}" AS active FROM "MicrosoftAdminIdentity" i JOIN "User" u ON u."id"=i."userId" WHERE i."enabled"=TRUE AND `+where,...args);return rows[0]||null;}
 async findIdentity(tenant:string,oid:string){return this.lookup('i."tenantId"=$1 AND i."objectId"=$2',[tenant,oid]);}
 async checkBinding(id:string,version:string,userId:string){const b=await this.lookup('i."id"=$1 AND i."version"=$2 AND i."userId"=$3',[id,version,userId]);return b?.active&&this.roles.includes(b.role)?b:null;}
 async listBindings(){return this.query(this.select+`,i."enabled",i."updatedAt",u."${this.activeColumn}" AS active FROM "MicrosoftAdminIdentity" i JOIN "User" u ON u."id"=i."userId" ORDER BY u."email"`);}
 async listAdministrators(){const users=await this.db.user.findMany({where:{role:{in:this.roles}},select:{id:true,email:true,role:true,[this.activeColumn]:true}});return users.map((u:any)=>({id:u.id,email:u.email,role:u.role,active:u[this.activeColumn]}));}
 async bind(userId:string,tenant:string,oid:string,actor:string){
  const user=await this.db.user.findUnique({where:{id:userId}});if(!user||!user[this.activeColumn]||!this.roles.includes(user.role))throw deny();
  const rows=await this.query('INSERT INTO "MicrosoftAdminIdentity" ("id","version","tenantId","objectId","userId","enabled","updatedBy") VALUES ($1,$2,$3,$4,$5,TRUE,$6) ON CONFLICT ("userId") DO UPDATE SET "version"=EXCLUDED."version","tenantId"=EXCLUDED."tenantId","objectId"=EXCLUDED."objectId","enabled"=TRUE,"updatedBy"=EXCLUDED."updatedBy","updatedAt"=NOW() RETURNING "id","version","tenantId","objectId","userId","enabled"',crypto.randomUUID(),crypto.randomUUID(),tenant,oid,userId,actor);return rows[0];
 }
 async revoke(id:string,actor:string){await this.db.$executeRawUnsafe('UPDATE "MicrosoftAdminIdentity" SET "enabled"=FALSE,"version"=$2,"updatedAt"=NOW(),"updatedBy"=$3 WHERE "id"=$1',id,crypto.randomUUID(),actor);}
}
