import test from 'node:test';import assert from 'node:assert/strict';import express from 'express';import cookieParser from 'cookie-parser';import {siteMicrosoftRouter} from './microsoftAdminRoutes';
test('identity management checks current database privileges for existing local administrators',async()=>{
 for(const [role,active,expected]of [['SUPER_ADMIN',true,200],['SUPER_ADMIN',false,403],['EMPLOYEE',true,403]]as const){
  const db={user:{findUnique:async()=>({id:'actor',role,active}),findMany:async()=>[]},$queryRawUnsafe:async()=>[]};
  const app=express();app.use(cookieParser());app.use('/api/auth/microsoft',siteMicrosoftRouter(db,'payroll',(_req,_res,next)=>next(),()=> 'actor'));
  const server=await new Promise<ReturnType<typeof app.listen>>(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  try{const response=await fetch(`http://127.0.0.1:${(server.address()as any).port}/api/auth/microsoft/identities`);assert.equal(response.status,expected);}finally{server.close();}
 }
});
