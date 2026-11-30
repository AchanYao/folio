import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(9).toString("base64url")}`;
}

export function hashSecret(secret: string): string {
  const salt = randomBytes(16).toString("base64url");
  const key = scryptSync(secret, salt, 32).toString("base64url");
  return `scrypt$${salt}$${key}`;
}

export function verifySecret(secret: string, stored: string): boolean {
  const [kind, salt, key] = stored.split("$");
  if (kind !== "scrypt" || !salt || !key) return false;
  const actual = scryptSync(secret, salt, 32);
  const expected = Buffer.from(key, "base64url");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

export function newToken(): string {
  return `desk_${randomBytes(32).toString("base64url")}`;
}

export function newPassphrase(): string {
  return randomBytes(18).toString("base64url");
}
