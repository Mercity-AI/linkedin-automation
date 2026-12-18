import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { db, nowIso } from './db.ts';

export const SESSION_COOKIE = 'pulse_session';
const SESSION_DAYS = 30;

export type Role = 'admin' | 'member';
export interface User {
  id: number;
  email: string;
  name: string;
  title: string | null;
  role: Role;
  active: number;
  created_at: string;
  password_set_at: string;
  last_login_at: string | null;
}

/** The connected app a request came from (an MCP client or a script), when it used a token instead of a session. */
export interface Via {
  connectionId: number;
  /** How Pulse shows it: "Claude", "Claude Code"… */
  name: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: User;
      via?: Via;
    }
  }
}

const USER_COLUMNS = 'id, email, name, title, role, active, created_at, password_set_at, last_login_at';

export const hashPassword = (plain: string) => bcrypt.hashSync(plain, 11);

// Unambiguous characters only (no 0/O, 1/l/I), grouped so it's easy to read out loud.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function generatePassword() {
  const bytes = crypto.randomBytes(15);
  const chars = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]);
  return [chars.slice(0, 5), chars.slice(5, 10), chars.slice(10, 15)].map((g) => g.join('')).join('-');
}

export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export function findUserByEmail(email: string) {
  return db.prepare(`SELECT ${USER_COLUMNS}, password_hash FROM users WHERE email = ?`).get(email) as
    | (User & { password_hash: string })
    | undefined;
}

export function getUser(id: number) {
  return db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).get(id) as User | undefined;
}

export function verifyPassword(plain: string, hash: string) {
  return bcrypt.compareSync(plain, hash);
}

export function createSession(res: Response, userId: number) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5);
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(
    sha256(token),
    userId,
    expires.toISOString(),
  );
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso(), userId);
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production' && process.env.COOKIE_SECURE !== 'false',
    expires,
    path: '/',
  });
}

export function destroySession(req: Request, res: Response) {
  const token = req.cookies?.[SESSION_COOKIE];
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  res.clearCookie(SESSION_COOKIE, { path: '/' });
}

export function revokeSessions(userId: number) {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

/**
 * A bearer token from a connected app: an OAuth access token (from the Claude connector flow) or a personal
 * token made on the Connections page. Returns the user and the app, or null if the token isn't valid.
 */
export function userForToken(token: string): { user: User; via: Via; scopes: string[]; expiresAt: string | null; resource: string | null } | null {
  const row = db
    .prepare(
      `SELECT u.${USER_COLUMNS.split(', ').join(', u.')}, t.scopes AS t_scopes, t.expires_at AS t_expires, t.resource AS t_resource,
              c.id AS c_id, c.name AS c_name, c.last_used_at AS c_used
       FROM api_tokens t JOIN connections c ON c.id = t.connection_id JOIN users u ON u.id = c.user_id
       WHERE t.token_hash = ? AND t.kind IN ('access','personal') AND (t.expires_at IS NULL OR t.expires_at > ?) AND u.active = 1`,
    )
    .get(sha256(token), nowIso()) as (User & { t_scopes: string | null; t_expires: string | null; t_resource: string | null; c_id: number; c_name: string; c_used: string | null }) | undefined;
  if (!row) return null;
  // Note use at most once a minute, so busy clients don't write on every call.
  if (!row.c_used || Date.now() - Date.parse(row.c_used) > 60_000) {
    db.prepare('UPDATE connections SET last_used_at = ? WHERE id = ?').run(nowIso(), row.c_id);
  }
  const { t_scopes, t_expires, t_resource, c_id, c_name, c_used: _used, ...user } = row;
  return {
    user: user as User,
    via: { connectionId: c_id, name: c_name },
    scopes: t_scopes ? t_scopes.split(' ').filter(Boolean) : [],
    expiresAt: t_expires,
    resource: t_resource,
  };
}

export const bearerToken = (req: Request) => {
  const m = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i);
  return m ? m[1] : null;
};

export function attachUser(req: Request, _res: Response, next: NextFunction) {
  const bearer = bearerToken(req);
  if (bearer) {
    const found = userForToken(bearer);
    if (found) {
      req.user = found.user;
      req.via = found.via;
    }
    return next();
  }
  const token = req.cookies?.[SESSION_COOKIE];
  if (token) {
    const row = db
      .prepare(
        `SELECT u.${USER_COLUMNS.split(', ').join(', u.')}
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`,
      )
      .get(sha256(token), nowIso()) as User | undefined;
    if (row) req.user = row;
  }
  next();
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.user) return res.status(401).json({ error: 'Not signed in' });
  next();
}

/** Account-level changes (teammates, passwords) need a teammate signed in to Pulse, not a connected app's token. */
export function requireSession(req: Request, res: Response, next: NextFunction) {
  if (req.via) return res.status(403).json({ error: 'Do this from Pulse itself, not through a connected app.' });
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.user) return res.status(401).json({ error: 'Not signed in' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  next();
}

export function publicUser(u: User) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    title: u.title,
    role: u.role,
    active: !!u.active,
    createdAt: u.created_at,
    passwordSetAt: u.password_set_at,
    lastLoginAt: u.last_login_at,
  };
}

/** First boot: create the owner account from ADMIN_EMAIL / ADMIN_PASSWORD. */
export function ensureAdmin() {
  const count = (db.prepare('SELECT COUNT(*) n FROM users').get() as { n: number }).n;
  if (count > 0) return;
  const email = process.env.ADMIN_EMAIL ?? 'pranav@mercity.io';
  const password = process.env.ADMIN_PASSWORD;
  if (!password) {
    console.warn('[auth] No users and no ADMIN_PASSWORD set — cannot create the owner account.');
    return;
  }
  db.prepare("INSERT INTO users (email, name, role, title, password_hash) VALUES (?, ?, 'admin', ?, ?)").run(
    email,
    process.env.ADMIN_NAME ?? 'Pranav',
    'Owner',
    hashPassword(password),
  );
  console.log(`[auth] Created owner account ${email}`);
}
