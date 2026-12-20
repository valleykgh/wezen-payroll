import type {Binding,MicrosoftStore} from './microsoftAdmin.js';
let currentStore:MicrosoftStore|null=null;
export function registerMicrosoftStore(store:MicrosoftStore){currentStore=store;}
export async function checkMicrosoftSession(identityId:string,version:string,userId:string):Promise<Binding|null>{
 if(!currentStore||!identityId||!version||!userId)return null;
 return currentStore.checkBinding(identityId,version,userId);
}
