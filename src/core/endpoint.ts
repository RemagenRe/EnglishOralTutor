import type {Profile} from './contracts.js';
export function chatEndpoint(p:Pick<Profile,'baseUrl'|'endpointMode'>):string {
 const u=new URL(p.baseUrl.trim());
 if(u.protocol!=='https:' && !(u.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname))) throw Error('Use HTTPS or explicit local HTTP');
 if(u.username||u.password||u.search||u.hash) throw Error('URL cannot contain credentials, query or fragment');
 u.pathname=u.pathname.replace(/\/+$/,'');
 if(p.endpointMode==='base') {
  if(u.pathname.endsWith('/chat/completions')) throw Error('Choose full endpoint mode');
  u.pathname += '/chat/completions';
 } else if(!u.pathname || u.pathname==='/') throw Error('Full endpoint path required');
 return u.toString();
}
