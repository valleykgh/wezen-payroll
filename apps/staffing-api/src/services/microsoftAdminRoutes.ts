import {type RequestHandler,type Request} from 'express';
import {PrismaMicrosoftStore,createMicrosoftAdminRouter,microsoftSettings,type Binding} from './microsoftAdmin.js';
import {registerMicrosoftStore} from './microsoftRuntime.js';
import {generateTotpSecret,encryptTotpSecret,createOtpAuthUri,createQrDataUrl,signMfaChallenge} from '../mfa.js';
export function siteMicrosoftRouter(db:any,site:'payroll'|'staffing',guard:RequestHandler,actor:(req:Request)=>string){
 const adminRoles=site==='payroll'?['SUPER_ADMIN','PAYROLL_ADMIN','HR_ADMIN']:['INTERNAL_ADMIN'];
 const settings=microsoftSettings(site);
 if(process.env.NODE_ENV==='production'&&!settings.enabled)throw new Error(`Microsoft ${site} administrator sign-in is required but not configured`);
 const store=new PrismaMicrosoftStore(db,site==='payroll'?'active':'isActive',adminRoles);registerMicrosoftStore(store);
 const currentManager:RequestHandler=(req,res,next)=>{guard(req,res,async()=>{try{const user=await db.user.findUnique({where:{id:actor(req)}});if(!user||!user[site==='payroll'?'active':'isActive']||user.role!==(site==='payroll'?'SUPER_ADMIN':'INTERNAL_ADMIN'))return res.status(403).json({error:'Permission denied. Contact your administrator.'});next();}catch{res.status(503).json({error:'Administrator identity configuration is unavailable.'});}});};
 return createMicrosoftAdminRouter({settings,store,adminRoles,manageGuard:currentManager,actor,
  async beginMfa(binding:Binding,returnTo,res){
   const user=await db.user.findUnique({where:{id:binding.userId}});
   if(!user||!user[site==='payroll'?'active':'isActive']||!adminRoles.includes(user.role))throw Object.assign(new Error('Permission denied. Contact your administrator.'),{status:403});
   const setupRequired=!user.totpEnabledAt||!user.totpSecretEncrypted;let setup;
   if(setupRequired){const secret=generateTotpSecret();await db.user.update({where:{id:user.id},data:{totpSecretEncrypted:encryptTotpSecret(secret),totpEnabledAt:null,totpRecoveryCodesHash:[]}});setup={qrDataUrl:await createQrDataUrl(createOtpAuthUri(user.email,secret)),manualKey:secret};}
   res.json({mfaRequired:true,setupRequired,challengeToken:signMfaChallenge({userId:user.id,role:user.role,setup:setupRequired,microsoftIdentityId:binding.id,microsoftIdentityVersion:binding.version,returnTo}),setup});
  }
 });
}
