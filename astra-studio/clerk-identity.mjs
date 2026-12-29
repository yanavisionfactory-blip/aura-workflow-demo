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

// Accept Clerk's documented same-origin session cookie as well as a Bearer
// token. A malformed explicit credential must never fall back to a cookie.
export function clerkRequestToken(headers,origin,method){
 const reject=()=>{throw Object.assign(Error('Your session could not be verified. Please sign in again.'),{status:401})};
 const bearer=headers.authorization;
 if(bearer!==undefined){if(typeof bearer!=='string'||!/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(bearer)||bearer.length>16000)reject();return bearer}
 const tokens=String(headers.cookie||'').split(';').map(v=>v.trim()).filter(v=>v.startsWith('__session=')).map(v=>v.slice(10));
 if(!tokens.length)return null;
 // Only the canonical Studio origin can use the browser cookie. For every
 // mutation require a same-origin browser Origin header to protect against CSRF.
 if((headers['x-forwarded-host']||headers.host)!==new URL(origin).host||method!=='GET'&&headers.origin!==origin||headers.origin&&headers.origin!==origin)reject();
 if(tokens.length!==1||tokens[0].length>15993||! /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(tokens[0]))reject();
 return 'Bearer '+tokens[0];
}
