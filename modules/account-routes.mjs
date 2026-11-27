import { AccountError } from "./account-security.mjs";
import { COIN_POLICY, quoteArtistTrade } from "./coin-rules.mjs";

const cookieName = (scope,split) => `${split?'__Host-':''}${scope === 'operator' ? 'arhc_operator_session' : 'arhc_session'}`;
const operatorRoot = '/api/account/coins/operator';
export const isOperatorRoute = path => path === operatorRoot || path.startsWith(`${operatorRoot}/`);

export function sessionToken(request, scope, split) {
  const key = `${cookieName(scope,split)}=`;
  const cookie = (request.headers.cookie || "").split(";").map(part => part.trim()).find(part => part.startsWith(key));
  return cookie ? cookie.slice(key.length) : "";
}

function cookie(request, result, scope, split) {
  const secure = split || request.socket.encrypted || request.headers["x-forwarded-proto"] === "https" || process.env.NODE_ENV === "production";
  return `${cookieName(scope,split)}=${result?.token || ""}; Path=/; HttpOnly; SameSite=${scope==='operator'?'Strict':'Lax'}; Max-Age=${result ? Math.max(0, Math.floor((new Date(result.expiresAt)-Date.now())/1000)) : 0}${secure ? "; Secure" : ""}`;
}

async function readBody(request) {
  if (!String(request.headers["content-type"] || "").startsWith("application/json")) throw new AccountError(415,"JSON_REQUIRED","Send account requests as JSON.");
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16384) throw new AccountError(413,"REQUEST_TOO_LARGE","The account request is too large.");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch { throw new AccountError(400,"INVALID_JSON","Enter valid account details."); }
}

export function createAccountRoutes({ accounts, membershipProvider, coins, live, artistPages, guide, split }) {
  return async function handleAccountRequest(request, response, url) {
    if (!url.pathname.startsWith("/api/auth/") && !url.pathname.startsWith("/api/account")) return false;
    const scope = split && isOperatorRoute(url.pathname) ? 'operator' : 'member';
    const send = (status, body, session) => {
      response.writeHead(status, {
        "Content-Type":"application/json; charset=utf-8", "Cache-Control":"no-store",
        "X-Content-Type-Options":"nosniff", ...(session !== undefined ? {"Set-Cookie":cookie(request,session,scope,split)} : {})
      });
      response.end(JSON.stringify(body));
    };
    try {
      if (request.method === "POST") {
        const origin = request.headers.origin;
        let acceptedOrigin = true;
        if (split) acceptedOrigin = origin === (scope === 'operator' ? split.operatorOrigin : split.memberOrigin);
        else if (origin) {
          try { acceptedOrigin = new URL(origin).host === request.headers.host; }
          catch { acceptedOrigin = false; }
        }
        if (!acceptedOrigin || request.headers["sec-fetch-site"] === "cross-site") throw new AccountError(403,"ORIGIN_REJECTED","Use the ARC site to submit this request.");
      }
      const route = `${request.method} ${url.pathname}`;
      if (scope === 'operator' && route === `POST ${operatorRoot}/session`) {
        await accounts.throttle(`operator:signin:${request.socket.remoteAddress || 'unknown'}`);
        const result = await accounts.signin(await readBody(request),scope);
        if (!await coins.canOperate(result.account.id)) {
          await accounts.signout(result.token,scope);
          throw new AccountError(403,'COIN_OPERATOR_REQUIRED','Coin operations access is required.');
        }
        send(200,{access:true},result);
        return true;
      }
      if (scope === 'operator' && route === `POST ${operatorRoot}/signout`) {
        await accounts.signout(sessionToken(request,scope,split),scope);
        send(200,{signedOut:true},null);
        return true;
      }
      if (["POST /api/auth/signup","POST /api/auth/signin"].includes(route)) {
        // On Render the forwarding header is set by its proxy. Hash keys, never log passwords.
        const ip = String(request.headers["x-forwarded-for"] || request.socket.remoteAddress || "unknown").split(",")[0].trim();
        await accounts.throttle(`${route}:${ip}`);
        const body = await readBody(request);
        const result = route.endsWith("signup") ? await accounts.signup(body) : await accounts.signin(body);
        send(route.endsWith("signup") ? 201 : 200,{ account:result.account, event:route.endsWith("signup") ? "account.created" : "account.signed_in" },result);
        return true;
      }
      if (route === "POST /api/auth/signout") {
        await accounts.signout(sessionToken(request,scope,split),scope);
        send(200,{event:"account.signed_out"},null);
        return true;
      }
      const session = await accounts.authenticate(sessionToken(request,scope,split),scope);
      if (!session) {
        send(401,scope === 'operator' ? {code:'OPERATOR_SIGN_IN_REQUIRED',error:'Sign in to coin operations.'} :
          {code:'SIGN_IN_REQUIRED',error:'Sign in to continue. Free accounts expire seven days after signup.'},null);
        return true;
      }
      if (url.pathname === '/api/account/coins/operator' || url.pathname.startsWith('/api/account/coins/operator/')) {
        if (request.method !== 'GET' || request.headers['sec-fetch-site'] === 'cross-site') {
          throw new AccountError(403,'ORIGIN_REJECTED','Open the coin operations page in ARC.');
        }
        if (!await coins.canOperate(session.account.id)) throw new AccountError(403,'COIN_OPERATOR_REQUIRED','Coin operations access is required.');
        if (route === 'GET /api/account/coins/operator') send(200,{access:true,...(scope==='operator'?{mode:'operator'}:{})},session);
        else if (route === 'GET /api/account/coins/operator/location') {
          const serial=url.searchParams.get('serial');
          const checkedAt=new Date().toISOString();
          if (/^E/i.test(serial || '')) {
            const eventCoin=await coins.artistEvents.locate(serial.slice(1));
            send(200,{eventCoin,checkedAt},session);
          } else {
            send(200,{coin:await coins.locate(serial),checkedAt},session);
          }
        } else if (route === 'GET /api/account/coins/operator/reconcile') {
          send(200,await coins.reconcile(),session);
        } else send(404,{code:'NOT_FOUND',error:'Coin operations route not found.'});
      } else if (route === 'GET /api/account/guide') {
        send(200,await guide.dashboard(session.account),session);
      } else if (route === 'POST /api/account/guide/ask') {
        send(200,await guide.ask(session.account,await readBody(request)),session);
      } else if (route === 'POST /api/account/guide/plan') {
        send(200,await guide.savePlan(session.account,await readBody(request)),session);
      } else if (route === 'POST /api/account/guide/task') {
        send(200,await guide.setTask(session.account,await readBody(request)),session);
      } else if (route === 'GET /api/account/guide/feedback') {
        send(200,await guide.feedback(session.account,url.searchParams.get('artist')),session);
      } else if (route === 'POST /api/account/guide/feedback') {
        const body=await readBody(request);
        send(200,await guide.feedback(session.account,body.artist,body),session);
      } else if (route==='GET /api/account/artist-page') {
        send(200,await artistPages.editor(session.account),session);
      } else if (route==='POST /api/account/artist-page') {
        send(200,await artistPages.save(session.account,await readBody(request)),session);
      } else if (url.pathname.startsWith('/api/account/live/')) {
        const {account,token}=session;
        let result;
        if (route==='GET /api/account/live/status') {
          const username=url.searchParams.get('artist');
          result=username===null?await live.studioStatus(account,token):await live.viewerStatus(account,username);
        } else if (request.method==='POST') {
          const body=await readBody(request);
          if (route==='POST /api/account/live/camera') result=await live.connectCamera(account,token);
          else if (route==='POST /api/account/live/heartbeat') result=await live.renewCamera(account,token,body.broadcastId);
          else if (route==='POST /api/account/live/release') result=await live.releaseCamera(account,token,body.broadcastId);
          else if (route==='POST /api/account/live/layout') result=await live.saveLayout(account,body);
          else if (route==='POST /api/account/live/end') result=await live.endBroadcast(account,body.broadcastId);
          else if (route==='POST /api/account/live/join') result=await live.join(account,body);
        }
        if (result) send(200,result,session);
        else send(404,{code:'NOT_FOUND',error:'Live room route not found.'});
      } else if (route === "GET /api/auth/me" || route === "GET /api/account/profile") {
        send(200,{account:session.account,plans:await accounts.plans(session.account.role)},session);
      } else if (route === "POST /api/account/profile") {
        send(200,{account:await accounts.updateProfile(session.account.id,await readBody(request)),event:"fan.profile.updated"},session);
      } else if (route === "POST /api/account/membership/checkout") {
        const { period } = await readBody(request);
        const order = await accounts.createCheckout(session.account,period,membershipProvider);
        send(201,{orderId:order.id,approvalUrl:order.approvalUrl,event:"membership.checkout.created"},session);
      } else if (route === "POST /api/account/membership/capture") {
        const { orderId } = await readBody(request);
        const account = await accounts.captureCheckout(session.account.id,String(orderId || ""),membershipProvider);
        const refreshed = await accounts.authenticate(sessionToken(request,scope,split),scope);
        send(200,{account,event:"membership.payment.verified"},refreshed || session);
      } else if (url.pathname === '/api/account/coins/events' || url.pathname.startsWith('/api/account/coins/events/')) {
        const {account}=session;
        if (!account.permissions.coinTrade) throw new AccountError(403,'ACTIVE_MEMBERSHIP_REQUIRED','The event market requires an active paid membership.');
        if (route==='GET /api/account/coins/events') {
          send(200,await coins.artistEvents.market(account),session);
        } else {
          const operation={
            'POST /api/account/coins/events/create':'create','POST /api/account/coins/events/rule':'setRule',
            'POST /api/account/coins/events/split':'split','POST /api/account/coins/events/buy':'buy',
            'POST /api/account/coins/events/list':'list','POST /api/account/coins/events/unlist':'unlist','POST /api/account/coins/events/claim':'claim'
          }[route];
          if (!operation) throw new AccountError(404,'NOT_FOUND','Event coin route not found.');
          send(201,await coins.artistEvents[operation](account.id,await readBody(request)),session);
        }
      } else if (route === "POST /api/account/coins/quote") {
        if (!session.account.permissions.coinTrade) throw new AccountError(403,"ACTIVE_MEMBERSHIP_REQUIRED","Coin participation requires an active paid membership.");
        const body = await readBody(request);
        send(200,{policy:COIN_POLICY,quote:quoteArtistTrade(body.lionCrownMarketValueMinor)},session);
      } else if (route === "GET /api/account/coins/wallet") {
        send(200,{wallet:await coins.wallet(session.account.id),market:await coins.market(),policy:COIN_POLICY},session);
      } else if (route === "POST /api/account/coins/capture") {
        const body=await readBody(request);
        send(200,await coins.capturePurchase(session.account.id,String(body.orderId || ""),membershipProvider),session);
      } else if (request.method === "POST" && url.pathname.startsWith("/api/account/coins/")) {
        if (!session.account.permissions.coinTrade) throw new AccountError(403,"ACTIVE_MEMBERSHIP_REQUIRED","Coin transactions require active paid membership.");
        const body=await readBody(request);
        let result;
        if (route === "POST /api/account/coins/checkout") result=await coins.createPurchase(session.account,body,membershipProvider);
        else if (route === "POST /api/account/coins/offers") result=await coins.offer(session.account.id,body);
        else if (route === "POST /api/account/coins/trade") result=await coins.trade(session.account.id,body);
        else if (route === "POST /api/account/coins/gifts") result=await coins.buyGift(session.account.id,body);
        else if (route === "POST /api/account/coins/gifts/contribute") result=await coins.buyGift(session.account.id,body);
        else if (route === "POST /api/account/coins/gifts/goals") result=await coins.createGiftGoal(session.account.id,body);
        else if (route === "POST /api/account/coins/redemptions") result=await coins.requestRedemption(session.account.id,body);
        else if (route === "POST /api/account/coins/benefits/fulfill") result=await coins.fulfillBenefit(session.account.id,body);
        else throw new AccountError(404,"NOT_FOUND","Coin route not found.");
        send(201,result,session);
      } else send(404,{code:"NOT_FOUND",error:"Account route not found."});
    } catch (error) {
      if (!(error instanceof AccountError)) console.error("Account request failed:",error.code || error.name);
      send(error instanceof AccountError ? error.status : 503, {
        code: error instanceof AccountError ? error.code : "ACCOUNT_SERVICE_UNAVAILABLE",
        error: error instanceof AccountError ? error.message : "Account service is temporarily unavailable. Please try again.",
        ...(error.field ? {field:error.field} : {})
      });
    }
    return true;
  };
}
