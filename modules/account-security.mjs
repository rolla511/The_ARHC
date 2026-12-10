import { randomBytes, scrypt as scryptCallback, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);
export const FREE_ACCOUNT_DAYS = 7;
export const ACCOUNT_EVENTS = [
  "account.created", "account.signed_in", "account.signed_out", "fan.profile.updated",
  "membership.checkout.created", "membership.payment.verified", "membership.status.updated",
  "account.free.expired"
];

export class AccountError extends Error {
  constructor(status, code, message, field) {
    super(message);
    Object.assign(this, { status, code, field });
  }
}

export function normalizeUsername(value) {
  const username = String(value ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{2,31}$/.test(username)) {
    throw new AccountError(400, "INVALID_USERNAME", "Choose a username of 3–32 letters, numbers, underscores, or hyphens, starting with a letter or number.", "username");
  }
  return username;
}

export async function hashPassword(password) {
  if (typeof password !== "string" || password.length < 12 || password.length > 128) {
    throw new AccountError(400, "INVALID_PASSWORD", "Use a password between 12 and 128 characters.", "password");
  }
  const salt = randomBytes(16).toString("hex");
  const key = await scrypt(password, salt, 64);
  return `scrypt:${salt}:${key.toString("hex")}`;
}

export async function verifyPassword(password, encoded) {
  if (typeof password !== "string" || password.length > 128) return false;
  const [algorithm, salt, hex] = String(encoded).split(":");
  if (algorithm !== "scrypt" || !/^[a-f0-9]{128}$/.test(hex || "")) return false;
  const key = await scrypt(password, salt, 64);
  return timingSafeEqual(key, Buffer.from(hex, "hex"));
}

export function tokenHash(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}

export function accountSessionHash(token, scope) {
  // Retain legacy member hashes while keeping bearer and operator sessions separate.
  return tokenHash(scope === "direct" || scope === "operator" ? `${scope}:${token}` : token);
}

export function accountView(row, now = new Date()) {
  const paid = row.membership_tier === "paid";
  const standing = row.status === "good_standing";
  const memberActive = paid && standing && new Date(row.paid_until) > now;
  return {
    id: row.id, username: row.username, email: row.email, role: row.role,
    displayName: row.display_name, profile: row.profile || {}, status: row.status,
    membership: {
      tier: row.membership_tier, requestedTier: row.requested_tier,
      period: row.membership_period, active: memberActive,
      paidUntil: row.paid_until, freeExpiresAt: paid ? null : row.free_expires_at,
      profileRetention: paid ? "long_term" : "seven_days"
    },
    permissions: { viewFreeContent: true, coinTrade: memberActive, manageArtistPage: memberActive && row.role === "artist" },
    createdAt: row.created_at
  };
}

export function membershipEnd(start, period) {
  const date = new Date(start);
  if (period === "week") date.setUTCDate(date.getUTCDate() + 7);
  else if (period === "month") {
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + 1);
    const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(day, last));
  } else throw new AccountError(400, "INVALID_PERIOD", "Choose weekly or monthly membership.");
  return date;
}
