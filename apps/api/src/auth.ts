import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { users } from "@harbor/db";
import { db } from "./db.js";
import { env } from "./env.js";
import { isUniqueViolation } from "./tasks.js";

const COOKIE = "harbor_user";

export function userIdFromCookie(header: string | undefined) {
  if (!header) return null;
  const pair = header
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE}=`));
  if (!pair) return null;
  return verify(decodeURIComponent(pair.slice(COOKIE.length + 1)));
}

export function userCookie(userId: string) {
  const token = `${userId}.${sign(userId)}`;
  return `${COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000`;
}

export function clearUserCookie() {
  return `${COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`;
}

export async function requireUser(cookie: string | undefined) {
  const id = userIdFromCookie(cookie);
  if (!id) throw unauthenticated();
  const rows = await db.select().from(users).where(eq(users.id, id)).limit(1);
  const user = rows[0];
  if (!user) throw unauthenticated();
  return user;
}

export async function findOrCreateUser(email: string, name?: string) {
  const normalized = email.trim().toLowerCase();
  const existing = await db.select().from(users).where(eq(users.email, normalized)).limit(1);
  if (existing[0]) return existing[0];
  const chosen = (name?.trim() || nameFromEmail(normalized)).slice(0, 80) || "user";
  try {
    const inserted = await db
      .insert(users)
      .values({ id: randomUUID(), email: normalized, name: chosen })
      .returning();
    const user = inserted[0];
    if (!user) throw new Error("user missing");
    return user;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const again = await db.select().from(users).where(eq(users.email, normalized)).limit(1);
    const user = again[0];
    if (!user) throw error;
    return user;
  }
}

function nameFromEmail(email: string) {
  const local = email.split("@")[0] ?? "";
  const cleaned = local.replace(/[^\p{L}\p{N}._ -]/gu, "").trim();
  return cleaned || "user";
}

function sign(userId: string) {
  return createHmac("sha256", env.authSecret).update(userId).digest("base64url");
}

function verify(token: string) {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const userId = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  if (!z.string().uuid().safeParse(userId).success) return null;
  const expected = sign(userId);
  const left = Buffer.from(mac);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  return userId;
}

function unauthenticated() {
  return Object.assign(new Error("unauthenticated"), { statusCode: 401 });
}
