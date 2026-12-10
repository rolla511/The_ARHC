import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from '../arhc-server.mjs';

test('backend starts without a shared key and authenticates individual API sessions',async t=>{
  const previous=process.env.ARHC_DEPLOYMENT_MODE;
  process.env.ARHC_DEPLOYMENT_MODE='split';
  t.after(()=>{if(previous===undefined)delete process.env.ARHC_DEPLOYMENT_MODE;else process.env.ARHC_DEPLOYMENT_MODE=previous;});
  const token='c'.repeat(64),operatorToken='d'.repeat(64);
  const sessions=new Map();
  const account={id:'backend-release-member',role:'fan',permissions:{coinTrade:false}};
  const accountService={
    throttle:async()=>{},plans:async()=>[],
    signin:async(_body,scope)=>{
      const presented=scope==='operator'?operatorToken:token;
      const session={account,token:presented,expiresAt:new Date(Date.now()+60000)};
      sessions.set(`${scope}:${presented}`,session);return session;
    },
    authenticate:async(presented,scope)=>sessions.get(`${scope}:${presented}`),
    signout:async(presented,scope)=>sessions.delete(`${scope}:${presented}`)
  };
  const server=createServer({accountService,coinService:{canOperate:async()=>false}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const base=`http://127.0.0.1:${server.address().port}`;
  const health=await fetch(base+'/api/health');assert.equal(health.status,200);
  const info=await health.json();assert.equal(info.ok,true);
  const page=await fetch(base+'/');assert.equal(page.status,200);assert.match(page.headers.get('content-type'),/^text\/html/);
  const styles=await fetch(base+'/arhc-styles.css');assert.equal(styles.status,200);assert.match(styles.headers.get('content-type'),/^text\/css/);
  const headers={Origin:'https://members.example.test','Content-Type':'application/json'};
  const preflight=await fetch(base+'/api/auth/signin',{method:'OPTIONS',headers:{...headers,'Access-Control-Request-Method':'POST'}});
  assert.equal(preflight.status,204);
  const login=await fetch(base+'/api/auth/signin',{method:'POST',headers,body:'{}'});assert.equal(login.status,200);
  assert.equal(login.headers.get('set-cookie'),null);assert.equal((await login.json()).sessionToken,token);
  assert.equal((await fetch(base+'/api/auth/me')).status,401);
  const signedIn={Authorization:`Bearer ${token}`};
  const me=await fetch(base+'/api/auth/me',{headers:signedIn});assert.equal(me.status,200);assert.equal((await me.json()).account.id,account.id);
  assert.equal((await fetch(base+'/api/account/coins/operator',{headers:signedIn})).status,401);
  const staff=await fetch(base+'/api/account/coins/operator/session',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:'{}'});
  assert.equal(staff.status,403);
  assert.equal((await fetch(base+'/api/auth/me',{headers:{Authorization:`Bearer ${operatorToken}`}})).status,401);
  assert.equal((await fetch(base+'/payment-return.html')).status,200);
  for(const path of ['/.env','/package.json','/modules/api-contract.mjs','/modules/postgres-accounts.mjs'])assert.equal((await fetch(base+path)).status,404,path);
  assert.equal((await fetch(base+'/api/auth/signout',{method:'POST',headers:{...headers,...signedIn},body:'{}'})).status,200);
  assert.equal((await fetch(base+'/api/auth/me',{headers:signedIn})).status,401);
});
