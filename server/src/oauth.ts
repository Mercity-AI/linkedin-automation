/**
 * Connected apps: how Claude (or any MCP client) gets into Pulse.
 *
 * - OAuth 2.1 with dynamic client registration, for Claude's custom connectors (claude.ai, Claude Desktop,
 *   Claude Code's /mcp login). The SDK's router handles the protocol (metadata, /register, /authorize,
 *   /token, /revoke, PKCE); this file stores clients, codes and tokens, and sends /authorize to a consent
 *   page in the web app, where the teammate signs in and approves.
 * - Personal tokens, made on the Connections page, for clients that take a header (Claude Code with --header,
 *   scripts calling the REST API).
 *
 * Either way a token belongs to a "connection": one teammate plus one app. Its name is what Pulse shows on
 * replies logged through it ("via Claude").
 */
import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { z } from 'zod';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { db, nowIso, parseJson } from './db.ts';
import { sha256, userForToken } from './auth.ts';

const ACCESS_TTL_S = 60 * 60; // 1 hour
const REFRESH_TTL_S = 90 * 24 * 60 * 60; // 90 days, renewed on every refresh
const CODE_TTL_MS = 10 * 60_000;
const REQUEST_TTL_MS = 15 * 60_000;
export const SCOPE = 'pulse';

/** The public origin Pulse is served on (https://pulse.mercity.ai). OAuth needs it to name itself. */
export function publicUrl(): URL {
  const configured = process.env.PUBLIC_URL?.trim();
  if (configured) return new URL(configured.replace(/\/+$/, '') + '/');
  return new URL(`http://localhost:${process.env.NODE_ENV === 'production' ? (process.env.API_PORT ?? 4848) : 5180}/`);
}
export const mcpUrl = () => new URL('mcp', publicUrl());

const randomToken = (prefix: string) => `${prefix}_${crypto.randomBytes(32).toString('base64url')}`;
const iso = (secondsFromNow: number) => new Date(Date.now() + secondsFromNow * 1000).toISOString();

/** How replies made through an app are labelled: "via Claude". */
export function appName(clientName: string | null | undefined): string {
  const n = (clientName ?? '').trim();
  if (/claude[\s-]*code/i.test(n)) return 'Claude Code';
  if (/claude/i.test(n)) return 'Claude';
  return n.slice(0, 40) || 'Connected app';
}

// ---------------------------------------------------------------------------
// Clients

const clientsStore: OAuthRegisteredClientsStore = {
  getClient(clientId) {
    const row = db.prepare('SELECT info FROM oauth_clients WHERE client_id = ?').get(clientId) as { info: string } | undefined;
    return row ? parseJson<OAuthClientInformationFull | undefined>(row.info, undefined) : undefined;
  },
  registerClient(client) {
    const full = client as OAuthClientInformationFull;
    db.prepare('INSERT INTO oauth_clients (client_id, info) VALUES (?, ?)').run(full.client_id, JSON.stringify(full));
    return full;
  },
};

// ---------------------------------------------------------------------------
// Authorization requests waiting for a teammate to approve them on the consent page.

interface PendingRequest {
  clientId: string;
  params: AuthorizationParams;
  expires: number;
}
const pending = new Map<string, PendingRequest>();

function takePending(id: string, remove = false) {
  for (const [k, v] of pending) if (v.expires < Date.now()) pending.delete(k);
  const p = pending.get(id);
  if (p && remove) pending.delete(id);
  return p;
}

function redirectWith(uri: string, params: Record<string, string | undefined>) {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

// ---------------------------------------------------------------------------
// Tokens

function connectionFor(userId: number, client: OAuthClientInformationFull) {
  const existing = db.prepare("SELECT id FROM connections WHERE user_id = ? AND client_id = ? AND kind = 'oauth'").get(userId, client.client_id) as
    | { id: number }
    | undefined;
  if (existing) return existing.id;
  return (
    db
      .prepare("INSERT INTO connections (user_id, kind, client_id, name, last_used_at) VALUES (?, 'oauth', ?, ?, ?) RETURNING id")
      .get(userId, client.client_id, appName(client.client_name), nowIso()) as { id: number }
  ).id;
}

function issueTokens(connectionId: number, scopes: string[], resource: string | null): OAuthTokens {
  const access = randomToken('pulse_at');
  const refresh = randomToken('pulse_rt');
  const insert = db.prepare('INSERT INTO api_tokens (token_hash, connection_id, kind, scopes, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?)');
  const scope = scopes.join(' ') || SCOPE;
  insert.run(sha256(access), connectionId, 'access', scope, resource, iso(ACCESS_TTL_S));
  insert.run(sha256(refresh), connectionId, 'refresh', scope, resource, iso(REFRESH_TTL_S));
  // Expired tokens of this connection are no use to anyone.
  db.prepare('DELETE FROM api_tokens WHERE connection_id = ? AND expires_at IS NOT NULL AND expires_at < ?').run(connectionId, nowIso());
  return { access_token: access, token_type: 'bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope };
}

export const oauthProvider: OAuthServerProvider = {
  get clientsStore() {
    return clientsStore;
  },

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response) {
    const id = crypto.randomBytes(18).toString('base64url');
    pending.set(id, { clientId: client.client_id, params, expires: Date.now() + REQUEST_TTL_MS });
    res.redirect(302, new URL(`oauth/consent?request=${id}`, publicUrl()).toString());
  },

  async challengeForAuthorizationCode(client, code) {
    const row = db.prepare('SELECT challenge FROM oauth_codes WHERE code_hash = ? AND client_id = ?').get(sha256(code), client.client_id) as
      | { challenge: string }
      | undefined;
    if (!row) throw new InvalidGrantError('Unknown or expired authorization code');
    return row.challenge;
  },

  async exchangeAuthorizationCode(client, code, _verifier, redirectUri, resource) {
    const row = db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ? AND client_id = ?').get(sha256(code), client.client_id) as any;
    // Codes work once.
    db.prepare('DELETE FROM oauth_codes WHERE code_hash = ? OR expires_at < ?').run(sha256(code), nowIso());
    if (!row || row.expires_at < nowIso()) throw new InvalidGrantError('Unknown or expired authorization code');
    if (redirectUri && redirectUri !== row.redirect_uri) throw new InvalidGrantError('redirect_uri does not match the authorization request');
    const connectionId = connectionFor(row.user_id, client);
    const scopes = row.scopes ? String(row.scopes).split(' ') : [SCOPE];
    return issueTokens(connectionId, scopes, resource?.toString() ?? row.resource ?? null);
  },

  async exchangeRefreshToken(client, refreshToken, scopes, resource) {
    const row = db
      .prepare(
        `SELECT t.connection_id, t.scopes, t.resource FROM api_tokens t JOIN connections c ON c.id = t.connection_id
         JOIN users u ON u.id = c.user_id
         WHERE t.token_hash = ? AND t.kind = 'refresh' AND c.client_id = ? AND t.expires_at > ? AND u.active = 1`,
      )
      .get(sha256(refreshToken), client.client_id, nowIso()) as { connection_id: number; scopes: string | null; resource: string | null } | undefined;
    if (!row) throw new InvalidGrantError('Unknown or expired refresh token');
    // Rotate: a refresh token works once.
    db.prepare('DELETE FROM api_tokens WHERE token_hash = ?').run(sha256(refreshToken));
    const granted = row.scopes ? row.scopes.split(' ') : [SCOPE];
    return issueTokens(row.connection_id, scopes?.length ? scopes.filter((s) => granted.includes(s)) : granted, resource?.toString() ?? row.resource);
  },

  async verifyAccessToken(token): Promise<AuthInfo> {
    const found = userForToken(token);
    if (!found) throw new InvalidTokenError('Invalid or expired token');
    return {
      token,
      clientId: String(found.via.connectionId),
      scopes: found.scopes.length ? found.scopes : [SCOPE],
      // Personal tokens don't expire; say a year so clients that insist on an expiry are happy.
      expiresAt: Math.floor((found.expiresAt ? Date.parse(found.expiresAt) : Date.now() + 365 * 864e5) / 1000),
      resource: found.resource ? new URL(found.resource) : undefined,
      extra: { userId: found.user.id, via: found.via.name },
    };
  },

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest) {
    db.prepare(
      `DELETE FROM api_tokens WHERE token_hash = ? AND connection_id IN (SELECT id FROM connections WHERE client_id = ?)`,
    ).run(sha256(request.token), client.client_id);
  },
};

// ---------------------------------------------------------------------------
// /api/oauth: the consent page's API (needs a signed-in session)

export const oauthConsentRouter = Router();

oauthConsentRouter.get('/requests/:id', (req, res) => {
  const p = takePending(req.params.id);
  if (!p) return res.status(404).json({ error: 'This sign-in link has expired. Start connecting again from the app you were using.' });
  const client = clientsStore.getClient(p.clientId) as OAuthClientInformationFull | undefined;
  if (!client) return res.status(404).json({ error: 'Unknown app' });
  let redirectHost = '';
  try {
    redirectHost = new URL(p.params.redirectUri).host;
  } catch {}
  res.json({
    app: { name: appName(client.client_name), clientName: client.client_name ?? null, uri: client.client_uri ?? null, redirectHost },
    user: { name: req.user!.name, email: req.user!.email },
  });
});

oauthConsentRouter.post('/requests/:id/:decision', (req, res) => {
  const decision = req.params.decision;
  if (decision !== 'approve' && decision !== 'deny') return res.status(404).json({ error: 'Not found' });
  // Only a teammate signed in to Pulse can let an app in, never another app's token.
  if (req.via) return res.status(403).json({ error: 'Approve connections from Pulse itself.' });
  const p = takePending(req.params.id, true);
  if (!p) return res.status(404).json({ error: 'This sign-in link has expired. Start connecting again from the app you were using.' });
  const { params } = p;
  if (decision === 'deny') {
    return res.json({ redirectTo: redirectWith(params.redirectUri, { error: 'access_denied', error_description: 'The request was declined', state: params.state }) });
  }
  const code = crypto.randomBytes(32).toString('base64url');
  db.prepare(
    'INSERT INTO oauth_codes (code_hash, client_id, user_id, challenge, redirect_uri, scopes, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    sha256(code),
    p.clientId,
    req.user!.id,
    params.codeChallenge,
    params.redirectUri,
    (params.scopes?.length ? params.scopes : [SCOPE]).join(' '),
    params.resource?.toString() ?? null,
    new Date(Date.now() + CODE_TTL_MS).toISOString(),
  );
  res.json({ redirectTo: redirectWith(params.redirectUri, { code, state: params.state }) });
});

// ---------------------------------------------------------------------------
// /api/connections: the Connections page (your connected apps and personal tokens)

export const connectionsRouter = Router();

const serializeConnection = (c: any) => ({
  id: c.id,
  kind: c.kind as 'oauth' | 'token',
  name: c.name as string,
  clientName: c.client_name ?? null,
  tokenHint: c.token_hint ?? null,
  createdAt: c.created_at,
  lastUsedAt: c.last_used_at,
  /** Touches logged through it. */
  touches: c.touches ?? 0,
});

const listConnections = (userId: number) =>
  (db
    .prepare(
      `SELECT c.*, json_extract(oc.info, '$.client_name') AS client_name,
              (SELECT COUNT(*) FROM activities a WHERE a.user_id = c.user_id AND a.via = c.name) AS touches
       FROM connections c LEFT JOIN oauth_clients oc ON oc.client_id = c.client_id
       WHERE c.user_id = ? ORDER BY COALESCE(c.last_used_at, c.created_at) DESC`,
    )
    .all(userId) as any[]).map(serializeConnection);

connectionsRouter.get('/', (req, res) => {
  res.json({ mcpUrl: mcpUrl().toString(), connections: listConnections(req.user!.id) });
});

connectionsRouter.post('/', (req, res) => {
  // A token can't mint more tokens: only a signed-in teammate can.
  if (req.via) return res.status(403).json({ error: 'Make tokens from the Connections page in Pulse.' });
  const body = z.object({ name: z.string().trim().min(1).max(40).default('Claude Code') }).safeParse(req.body ?? {});
  if (!body.success) return res.status(400).json({ error: 'Give the token a name, like “Claude Code”.' });
  const token = randomToken('pulse_pat');
  const id = db.transaction(() => {
    const { id } = db
      .prepare("INSERT INTO connections (user_id, kind, name, token_hint) VALUES (?, 'token', ?, ?) RETURNING id")
      .get(req.user!.id, body.data.name, token.slice(-4)) as { id: number };
    db.prepare("INSERT INTO api_tokens (token_hash, connection_id, kind, scopes) VALUES (?, ?, 'personal', ?)").run(sha256(token), id, SCOPE);
    return id;
  })();
  res.status(201).json({ token, connection: listConnections(req.user!.id).find((c) => c.id === id), mcpUrl: mcpUrl().toString() });
});

connectionsRouter.delete('/:id', (req, res) => {
  if (req.via) return res.status(403).json({ error: 'Disconnect apps from the Connections page in Pulse.' });
  const info = db.prepare('DELETE FROM connections WHERE id = ? AND user_id = ?').run(Number(req.params.id), req.user!.id);
  if (!info.changes) return res.status(404).json({ error: 'Not found' });
  res.json({ connections: listConnections(req.user!.id) });
});
