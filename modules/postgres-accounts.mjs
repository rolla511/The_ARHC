import { randomUUID, randomBytes } from "node:crypto";
import { AccountError, accountView, hashPassword, verifyPassword, normalizeUsername, tokenHash, membershipEnd } from "./account-security.mjs";

const DAY = 86400000;

export const ACCOUNT_SCHEMA = `
CREATE TABLE IF NOT EXISTS arhc_accounts (
  id UUID PRIMARY KEY, username TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL, password_hash TEXT NOT NULL, display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('fan','artist')),
  status TEXT NOT NULL DEFAULT 'good_standing' CHECK (status IN ('good_standing','suspended')),
  membership_tier TEXT NOT NULL DEFAULT 'free' CHECK (membership_tier IN ('free','paid')),
  requested_tier TEXT NOT NULL CHECK (requested_tier IN ('free','paid')),
  membership_period TEXT CHECK (membership_period IN ('week','month')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  free_expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '7 days'),
  paid_until TIMESTAMPTZ, profile JSONB NOT NULL DEFAULT '{}',
  terms_version TEXT NOT NULL, terms_accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (username = LOWER(username) AND username ~ '^[a-z0-9][a-z0-9_-]{2,31}$')
);
CREATE INDEX IF NOT EXISTS arhc_accounts_free_expiry_idx ON arhc_accounts (free_expires_at) WHERE membership_tier = 'free';
CREATE TABLE IF NOT EXISTS arhc_account_sessions (
  token_hash TEXT PRIMARY KEY, account_id UUID NOT NULL REFERENCES arhc_accounts(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS arhc_account_events (
  id UUID PRIMARY KEY, account_id UUID NOT NULL REFERENCES arhc_accounts(id) ON DELETE CASCADE,
  type TEXT NOT NULL, detail JSONB NOT NULL DEFAULT '{}', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS arhc_membership_plans (
  role TEXT NOT NULL CHECK (role IN ('fan','artist')), period TEXT NOT NULL CHECK (period IN ('week','month')),
  amount NUMERIC(12,2) CHECK (amount > 0), currency TEXT NOT NULL DEFAULT 'USD', PRIMARY KEY(role, period)
);
INSERT INTO arhc_membership_plans (role,period) VALUES ('fan','week'),('fan','month'),('artist','week'),('artist','month') ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS arhc_membership_orders (
  order_id TEXT PRIMARY KEY, account_id UUID NOT NULL REFERENCES arhc_accounts(id) ON DELETE CASCADE,
  period TEXT NOT NULL CHECK (period IN ('week','month')), amount NUMERIC(12,2) NOT NULL CHECK(amount > 0),
  currency TEXT NOT NULL, capture_id TEXT UNIQUE, paid_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS arhc_auth_limits (
  key_hash TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires_at TIMESTAMPTZ NOT NULL
);
`;

export function createPostgresAccounts({ getPool, clock = () => new Date() }) {
  let ready;
  // Keep existing member sessions valid. Operator sessions use a separate hash namespace.
  const sessionHash = (token, scope) => tokenHash(scope === 'operator' ? `operator:${token}` : token);
  async function pool() {
    const db = await getPool();
    if (!db) throw new AccountError(503, "ACCOUNT_DATABASE_UNAVAILABLE", "Account service is temporarily unavailable. Please try again.");
    if (!ready) ready = (async()=>{
      const client=await db.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(608413902)");
        await client.query(ACCOUNT_SCHEMA);
        await client.query("COMMIT");
      } catch(error) { await client.query("ROLLBACK");throw error; }
      finally { client.release(); }
    })().catch(error => { ready = null; throw error; });
    await ready;
    return db;
  }
  async function transaction(fn) {
    const db = await pool();
    const client = await db.connect();
    try { await client.query("BEGIN"); const result = await fn(client); await client.query("COMMIT"); return result; }
    catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
  async function event(client, id, type, detail = {}) {
    await client.query("INSERT INTO arhc_account_events (id,account_id,type,detail) VALUES ($1,$2,$3,$4)", [randomUUID(), id, type, JSON.stringify(detail)]);
  }
  async function purgeExpiredFreeAccounts() {
    const db = await pool();
    // Cascades remove profile events, credentials, sessions, and pending orders too.
    const result = await db.query("DELETE FROM arhc_accounts WHERE membership_tier='free' AND free_expires_at <= $1", [clock()]);
    await db.query("DELETE FROM arhc_account_sessions WHERE expires_at <= $1", [clock()]);
    await db.query("DELETE FROM arhc_auth_limits WHERE expires_at <= $1", [clock()]);
    return { type: "account.free.expired", deleted: result.rowCount };
  }
  async function throttle(key) {
    const db = await pool();
    const now = clock();
    const { rows } = await db.query(`INSERT INTO arhc_auth_limits (key_hash,attempts,expires_at) VALUES ($1,1,$2)
      ON CONFLICT (key_hash) DO UPDATE SET attempts=CASE WHEN arhc_auth_limits.expires_at <= $3 THEN 1 ELSE arhc_auth_limits.attempts+1 END,
      expires_at=CASE WHEN arhc_auth_limits.expires_at <= $3 THEN $2 ELSE arhc_auth_limits.expires_at END RETURNING attempts`, [tokenHash(key), new Date(now.getTime() + 15 * 60000), now]);
    if (rows[0].attempts > 12) throw new AccountError(429, "TOO_MANY_ATTEMPTS", "Too many attempts. Please try again in 15 minutes.");
  }
  async function session(client, row, scope) {
    const now = clock();
    const token = randomBytes(32).toString("hex");
    const expiry = new Date(Math.min(now.getTime() + 30 * DAY, row.membership_tier === "free" ? new Date(row.free_expires_at).getTime() : Infinity));
    await client.query("INSERT INTO arhc_account_sessions (token_hash,account_id,expires_at) VALUES ($1,$2,$3)", [sessionHash(token,scope), row.id, expiry]);
    return { account: accountView(row, now), token, expiresAt: expiry };
  }
  async function signup(body) {
    const username = normalizeUsername(body.username);
    const email = String(body.email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new AccountError(400, "INVALID_EMAIL", "Enter a valid email address.", "email");
    if (body.password !== body.passwordConfirm) throw new AccountError(400, "PASSWORD_MISMATCH", "Your passwords must match.", "passwordConfirm");
    if (body.termsAccepted !== true) throw new AccountError(400, "TERMS_REQUIRED", "Accept the account terms to continue.");
    if (!["fan", "artist"].includes(body.role) || !["free", "paid"].includes(body.tier)) throw new AccountError(400, "INVALID_ACCOUNT_TYPE", "Choose a fan or artist account and an available membership.");
    if (body.role === "artist" && body.tier !== "paid") throw new AccountError(400, "ARTIST_MEMBERSHIP_REQUIRED", "Artists require paid membership. Choose weekly or monthly.");
    if (body.tier === "paid" && !["week", "month"].includes(body.period)) throw new AccountError(400, "INVALID_PERIOD", "Choose weekly or monthly membership.");
    const passwordHash = await hashPassword(body.password);
    await purgeExpiredFreeAccounts();
    const createdAt = clock();
    try {
      return await transaction(async client => {
        const { rows } = await client.query(`INSERT INTO arhc_accounts
          (id,username,email,password_hash,display_name,role,requested_tier,membership_period,created_at,free_expires_at,terms_version,terms_accepted_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$9) RETURNING *`,
          [randomUUID(), username, email, passwordHash, String(body.displayName || username).trim().slice(0,80) || username, body.role, body.tier, body.tier === "paid" ? body.period : null, createdAt, new Date(createdAt.getTime()+7*DAY), "2026-11-18"]);
        await event(client, rows[0].id, "account.created", { role: body.role, requestedTier: body.tier });
        // Selecting a paid plan never grants membership before verified payment.
        return session(client, rows[0]);
      });
    } catch (error) {
      if (error.code === "23505") throw new AccountError(409, "USERNAME_TAKEN", "That username already exists. Please choose a different username.", "username");
      throw error;
    }
  }
  async function signin(body, scope) {
    const username = normalizeUsername(body.username);
    await throttle(`signin:${username}`);
    await purgeExpiredFreeAccounts();
    const db = await pool();
    const { rows } = await db.query("SELECT * FROM arhc_accounts WHERE username=$1", [username]);
    const row = rows[0];
    // Keep a comparable password-work cost for unknown usernames.
    const dummy = "scrypt:00000000000000000000000000000000:" + "0".repeat(128);
    const matches = await verifyPassword(body.password, row?.password_hash || dummy);
    if (!row || !matches) throw new AccountError(401, "INVALID_CREDENTIALS", "Username or password was not accepted. Free accounts expire after seven days.");
    if (row.status !== "good_standing") throw new AccountError(403, "ACCOUNT_NOT_IN_GOOD_STANDING", "This account is not in good standing. Contact platform support.");
    return transaction(async client => {
      const { rows: current } = await client.query("SELECT * FROM arhc_accounts WHERE id=$1 FOR UPDATE", [row.id]);
      if (!current[0] || (current[0].membership_tier === "free" && new Date(current[0].free_expires_at) <= clock())) throw new AccountError(401, "ACCOUNT_EXPIRED", "This free account has expired. Create a new account to continue.");
      if (current[0].status !== "good_standing") throw new AccountError(403, "ACCOUNT_NOT_IN_GOOD_STANDING", "This account is not in good standing.");
      await client.query("DELETE FROM arhc_auth_limits WHERE key_hash=$1", [tokenHash(`signin:${username}`)]);
      await event(client, row.id, "account.signed_in");
      return session(client, current[0], scope);
    });
  }
  async function authenticate(token, scope) {
    if (!/^[a-f0-9]{64}$/.test(token || "")) return null;
    await purgeExpiredFreeAccounts();
    const db = await pool();
    const { rows } = await db.query(`SELECT a.* FROM arhc_accounts a JOIN arhc_account_sessions s ON s.account_id=a.id
      WHERE s.token_hash=$1 AND s.expires_at > $2`, [sessionHash(token,scope), clock()]);
    const row = rows[0];
    if (!row || row.status !== "good_standing") return null;
    // A paid profile survives membership lapses; member features remain gated.
    const expiry = new Date(Math.min(clock().getTime()+30*DAY, row.membership_tier === "free" ? new Date(row.free_expires_at).getTime() : Infinity));
    await db.query("UPDATE arhc_account_sessions SET expires_at=$2 WHERE token_hash=$1", [sessionHash(token,scope), expiry]);
    return { account: accountView(row, clock()), token, expiresAt: expiry };
  }
  async function signout(token, scope) {
    await transaction(async client => {
      const { rows } = await client.query("DELETE FROM arhc_account_sessions WHERE token_hash=$1 RETURNING account_id", [sessionHash(token,scope)]);
      if (rows[0]) await event(client, rows[0].account_id, "account.signed_out");
    });
  }
  async function updateProfile(id, body) {
    const displayName = String(body.displayName || "").trim().slice(0,80);
    if (!displayName) throw new AccountError(400, "DISPLAY_NAME_REQUIRED", "Enter a display name.");
    const profile = { bio: String(body.bio || "").slice(0,1000), favoriteGenres: String(body.favoriteGenres || "").slice(0,200) };
    return transaction(async client => {
      const { rows } = await client.query(`UPDATE arhc_accounts SET display_name=$2,profile=$3 WHERE id=$1 AND status='good_standing'
        AND (membership_tier='paid' OR free_expires_at > $4) RETURNING *`, [id,displayName,JSON.stringify(profile),clock()]);
      if (!rows[0]) throw new AccountError(401,"ACCOUNT_EXPIRED","Sign in again to continue.");
      await event(client,id,"fan.profile.updated");
      return accountView(rows[0],clock());
    });
  }
  async function plans(role) {
    const db = await pool();
    const { rows } = await db.query("SELECT period,amount,currency FROM arhc_membership_plans WHERE role=$1 ORDER BY period", [role]);
    return rows.map(row => ({ ...row, amount: row.amount === null ? null : Number(row.amount) }));
  }
  async function createCheckout(account, period, provider) {
    const plan = (await plans(account.role)).find(plan => plan.period === period);
    if (!plan?.amount) throw new AccountError(503,"MEMBERSHIP_PRICE_NOT_SET","This membership price has not been published yet. Your account has not been charged.");
    const order = await provider.createOrder({ amount: plan.amount, currency: plan.currency, period, account });
    await transaction(async client => {
      await client.query("INSERT INTO arhc_membership_orders (order_id,account_id,period,amount,currency) VALUES ($1,$2,$3,$4,$5)", [order.id,account.id,period,plan.amount,plan.currency]);
      await event(client,account.id,"membership.checkout.created",{ orderId: order.id, period });
    });
    return order;
  }
  async function applyMembershipCapture(orderId, capture) {
    if (capture.status !== "COMPLETED" || !capture.id) throw new AccountError(409,"PAYMENT_NOT_COMPLETE","Payment has not completed.");
    return transaction(async client => {
      const { rows } = await client.query("SELECT * FROM arhc_membership_orders WHERE order_id=$1 FOR UPDATE", [orderId]);
      const order = rows[0];
      if (!order) return null;
      if (Number(capture.amount?.value) !== Number(order.amount) || capture.amount?.currency_code !== order.currency) throw new AccountError(409,"PAYMENT_AMOUNT_MISMATCH","The payment amount does not match the membership order.");
      const { rows: accounts } = await client.query("SELECT * FROM arhc_accounts WHERE id=$1 FOR UPDATE", [order.account_id]);
      const row = accounts[0];
      if (order.paid_at) return accountView(row,clock());
      if (row.membership_tier === "free" && new Date(row.free_expires_at) <= clock()) throw new AccountError(410,"ACCOUNT_EXPIRED","This free account has expired. Contact support about the payment.");
      if (row.status !== "good_standing") throw new AccountError(403,"ACCOUNT_NOT_IN_GOOD_STANDING","Membership cannot be activated while the account is suspended.");
      const start = row.paid_until && new Date(row.paid_until) > clock() ? new Date(row.paid_until) : clock();
      const until = membershipEnd(start,order.period);
      const { rows: updated } = await client.query(`UPDATE arhc_accounts SET membership_tier='paid', requested_tier='paid', membership_period=$2, paid_until=$3 WHERE id=$1 RETURNING *`, [row.id,order.period,until]);
      await client.query("UPDATE arhc_membership_orders SET capture_id=$2,paid_at=$3 WHERE order_id=$1", [orderId,capture.id,clock()]);
      await event(client,row.id,"membership.payment.verified",{orderId,captureId:capture.id});
      await event(client,row.id,"membership.status.updated",{tier:"paid",period:order.period,paidUntil:until.toISOString()});
      return accountView(updated[0],clock());
    });
  }
  async function captureCheckout(accountId, orderId, provider) {
    const db = await pool();
    const { rows } = await db.query("SELECT * FROM arhc_membership_orders WHERE order_id=$1 AND account_id=$2", [orderId,accountId]);
    if (!rows[0]) throw new AccountError(404,"ORDER_NOT_FOUND","This membership order does not belong to your account.");
    if (rows[0].paid_at) {
      const account=await db.query("SELECT * FROM arhc_accounts WHERE id=$1",[accountId]);
      return accountView(account.rows[0],clock());
    }
    const payment = await provider.captureOrder(orderId);
    return applyMembershipCapture(orderId,payment);
  }
  async function setStanding(username, status) {
    if (!["good_standing","suspended"].includes(status)) throw new AccountError(400,"INVALID_STATUS","Choose good_standing or suspended.");
    return transaction(async client => {
      const { rows } = await client.query("UPDATE arhc_accounts SET status=$2 WHERE username=$1 RETURNING *",[normalizeUsername(username),status]);
      if (!rows[0]) throw new AccountError(404,"ACCOUNT_NOT_FOUND","Account not found.");
      if (status === "suspended") await client.query("DELETE FROM arhc_account_sessions WHERE account_id=$1",[rows[0].id]);
      await event(client,rows[0].id,"membership.status.updated",{status});
      return {username:rows[0].username,status};
    });
  }
  return { initialize: pool, purgeExpiredFreeAccounts, throttle, signup, signin, authenticate, signout, updateProfile, plans, createCheckout, captureCheckout, applyMembershipCapture, setStanding };
}
