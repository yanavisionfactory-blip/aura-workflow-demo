import crypto from 'node:crypto';

const b64=x=>Buffer.from(x).toString('base64url');
export const randomToken=()=>b64(crypto.randomBytes(32));
export const challenge=verifier=>b64(crypto.createHash('sha256').update(verifier).digest());
export const hashValue=x=>crypto.createHash('sha256').update(x).digest('hex');
export const same=(a,b)=>{if(typeof a!=='string'||typeof b!=='string')return false;const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&crypto.timingSafeEqual(x,y)};
let jwksCache=null;
export function authorizationUrl(clientId,redirectUri,state,nonce,verifier){
 const q=new URLSearchParams({client_id:clientId,redirect_uri:redirectUri,response_type:'code',scope:'openid email profile',state,nonce,code_challenge:challenge(verifier),code_challenge_method:'S256',prompt:'select_account',access_type:'online'});
 return 'https://accounts.google.com/o/oauth2/v2/auth?'+q.toString();
}
async function getKeys(force=false){
 if(!force&&jwksCache&&jwksCache.until>Date.now())return jwksCache.keys;
 const response=await fetch('https://www.googleapis.com/oauth2/v3/certs',{signal:AbortSignal.timeout(10000)});
 if(!response.ok)throw Error('Google identity keys unavailable.');
 const json=await response.json();if(!Array.isArray(json.keys))throw Error('Invalid Google identity keys.');
 const maxAge=Number(response.headers.get('cache-control')?.match(/max-age=(\d+)/)?.[1]||300);
 jwksCache={keys:json.keys,until:Date.now()+Math.min(Math.max(60,maxAge),3600)*1000};return json.keys;
}
export async function verifyGoogleIdToken(token,clientId,nonce){
 if(typeof token!=='string'||token.length>16000)throw Error('Google sign-in did not return an identity token.');
 const parts=token.split('.');if(parts.length!==3)throw Error('Invalid Google identity token.');
 let h,p;try{h=JSON.parse(Buffer.from(parts[0],'base64url').toString());p=JSON.parse(Buffer.from(parts[1],'base64url').toString())}catch{throw Error('Invalid Google identity token.')}
 if(h.alg!=='RS256'||typeof h.kid!=='string')throw Error('Unexpected identity token algorithm.');
 let keys=await getKeys(),jwk=keys.find(k=>k.kid===h.kid&&k.kty==='RSA');if(!jwk){keys=await getKeys(true);jwk=keys.find(k=>k.kid===h.kid&&k.kty==='RSA')}
 if(!jwk||!crypto.verify('RSA-SHA256',Buffer.from(parts[0]+'.'+parts[1]),crypto.createPublicKey({key:jwk,format:'jwk'}),Buffer.from(parts[2],'base64url')))throw Error('Google identity signature is invalid.');
 const n=Math.floor(Date.now()/1000);const aud=Array.isArray(p.aud)?p.aud:[p.aud];
 if(!['https://accounts.google.com','accounts.google.com'].includes(p.iss)||!aud.includes(clientId)||(aud.length>1&&p.azp!==clientId)||(p.azp&&p.azp!==clientId)||!Number.isFinite(p.exp)||p.exp<=n||!Number.isFinite(p.iat)||p.iat>n+60||!same(p.nonce,nonce)||p.email_verified!==true||typeof p.sub!=='string'||!p.sub||typeof p.email!=='string'||!p.email.includes('@'))throw Error('Google identity claims are invalid or email is unverified.');
 return {sub:p.sub,email:p.email.toLowerCase(),name:typeof p.name==='string'?p.name.slice(0,120):p.email};
}
export async function exchangeGoogleCode({code,clientId,clientSecret,redirectUri,verifier,nonce}){
 const r=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({code,client_id:clientId,client_secret:clientSecret,redirect_uri:redirectUri,grant_type:'authorization_code',code_verifier:verifier}),signal:AbortSignal.timeout(20000)});
 if(!r.ok)throw Error('Google token exchange failed. Check the client and authorized redirect URI.');
 const d=await r.json();return verifyGoogleIdToken(d.id_token,clientId,nonce);
}
