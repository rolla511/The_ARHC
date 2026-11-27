import { createHash, timingSafeEqual } from 'node:crypto';

const MEMBER_ROUTES = new Set([
  'POST /api/auth/signup', 'POST /api/auth/signin', 'POST /api/auth/signout', 'GET /api/auth/me',
  'GET /api/account/profile', 'POST /api/account/profile',
  'GET /api/account/artist-page', 'POST /api/account/artist-page',
  'GET /api/account/guide', 'POST /api/account/guide/ask', 'POST /api/account/guide/plan',
  'POST /api/account/guide/task', 'GET /api/account/guide/feedback', 'POST /api/account/guide/feedback',
  'POST /api/account/membership/checkout', 'POST /api/account/membership/capture',
  'GET /api/account/coins/wallet', 'POST /api/account/coins/quote', 'POST /api/account/coins/checkout',
  'POST /api/account/coins/capture', 'POST /api/account/coins/offers', 'POST /api/account/coins/trade',
  'POST /api/account/coins/gifts', 'POST /api/account/coins/gifts/contribute', 'POST /api/account/coins/gifts/goals',
  'POST /api/account/coins/redemptions', 'POST /api/account/coins/benefits/fulfill',
  'GET /api/account/coins/events', 'POST /api/account/coins/events/create', 'POST /api/account/coins/events/rule',
  'POST /api/account/coins/events/split', 'POST /api/account/coins/events/buy', 'POST /api/account/coins/events/list',
  'POST /api/account/coins/events/unlist', 'POST /api/account/coins/events/claim',
  'GET /api/account/live/status', 'POST /api/account/live/join', 'POST /api/account/live/camera',
  'POST /api/account/live/heartbeat', 'POST /api/account/live/release', 'POST /api/account/live/layout', 'POST /api/account/live/end',
  'GET /api/public/artists', 'GET /api/public/artist-page', 'GET /api/featured-artists/robbie-rolla', 'POST /api/public/analytics',
  'POST /api/payments/paypal/create-order', 'POST /api/payments/paypal/capture-order'
]);

export const MEMBER_GATEWAY_HEADER = 'x-arhc-member-gateway';
export const isMemberRoute = (method, path) => MEMBER_ROUTES.has(`${method} ${path}`);

export function parseHttpsOrigin(value, setting) {
  let url;
  try { url = new URL(String(value || '')); } catch { /* Handled by the validation below. */ }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.href !== `${url.origin}/`) {
    throw new Error(`${setting} must be an HTTPS origin without a path.`);
  }
  return url.origin;
}

const digest = value => createHash('sha256').update(value).digest();

export function getSplitDeployment(env = process.env) {
  if (env.ARHC_DEPLOYMENT_MODE !== 'split' && !env.ARHC_MEMBER_ORIGIN && !env.ARHC_MEMBER_GATEWAY_KEY && !env.ARHC_OPERATOR_ORIGIN) return null;
  const memberOrigin = parseHttpsOrigin(env.ARHC_MEMBER_ORIGIN, 'ARHC_MEMBER_ORIGIN');
  const key = env.ARHC_MEMBER_GATEWAY_KEY;
  if (!/^[0-9a-f]{64}$/i.test(key || '')) throw new Error('ARHC_MEMBER_GATEWAY_KEY requires a randomly generated 256-bit hex value.');
  const expectedKey = digest(key);
  const operatorOrigin = env.ARHC_OPERATOR_ORIGIN ? parseHttpsOrigin(env.ARHC_OPERATOR_ORIGIN, 'ARHC_OPERATOR_ORIGIN') : null;
  if (memberOrigin === operatorOrigin) throw new Error('The member and operator origins must be different.');
  const operatorHost = operatorOrigin ? new URL(operatorOrigin).host : null;
  function isGateway(request) {
    const supplied = request.headers[MEMBER_GATEWAY_HEADER];
    return typeof supplied === 'string' && /^[0-9a-f]{64}$/i.test(supplied) && timingSafeEqual(expectedKey, digest(supplied));
  }
  return {
    memberOrigin,
    operatorOrigin,
    isGateway,
    isOperatorHost(request) {
      return operatorHost !== null && request.headers.host === operatorHost && !isGateway(request);
    }
  };
}
