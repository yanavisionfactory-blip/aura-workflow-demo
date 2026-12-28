// Clerk sessions are authenticated by Clerk's official backend SDK. AURA
// never trusts an email or external provider identifier supplied by a browser.
import {hashValue} from './auth.mjs';
export function clerkIdentity(user){
 if(!user||typeof user.id!=='string'||!/^user_[a-zA-Z0-9]+$/.test(user.id)||user.banned||user.locked)return null;
 const primary=(user.emailAddresses||[]).find(x=>x.id===user.primaryEmailAddressId&&x.verification?.status==='verified'&&typeof x.emailAddress==='string'&&x.emailAddress.includes('@'));
 if(!primary)return null;
 const google=(user.externalAccounts||[]).filter(x=>['google','oauth_google'].includes(x.provider)&&x.verification?.status==='verified'&&typeof x.providerUserId==='string'&&x.providerUserId.length>0&&x.providerUserId.length<=255);
 return {clerkId:user.id,email:primary.emailAddress.toLowerCase(),name:[user.firstName,user.lastName].filter(Boolean).join(' ').slice(0,120)||primary.emailAddress,googleSub:google.length===1?google[0].providerUserId:null};
}
export function chooseWorkspace(identity,secret,lookup){
 const fresh='u-'+hashValue('clerk:'+identity.clerkId+':'+secret);
 const existing=lookup(fresh);
 if(existing)return fresh;
 if(identity.googleSub){
  const old='u-'+hashValue('google:'+identity.googleSub+':'+secret),previous=lookup(old);
  if(previous?.user?.sub===identity.googleSub&&(!previous.user.clerkId||previous.user.clerkId===identity.clerkId))return old;
 }
 return fresh;
}
export function clerkFrontendDomain(key){
 if(typeof key!=='string'||!/^pk_live_[a-zA-Z0-9+/=]+$/.test(key))return null;
 try{const decoded=Buffer.from(key.slice(8),'base64').toString('utf8');
 if(!/^[a-zA-Z0-9.-]+\$$/.test(decoded))return null;
 const host=decoded.slice(0,-1).toLowerCase();
 if(!host.includes('.')||host.includes('..'))return null;
 return host;
 }catch{return null}
}
