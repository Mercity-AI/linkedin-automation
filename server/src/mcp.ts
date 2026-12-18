/**
 * Pulse's MCP server, at /mcp (Streamable HTTP, stateless, JSON responses).
 *
 * Every tool calls Pulse's own REST API over loopback with the caller's token, so a tool does exactly what
 * the web app does: same validation, same admin checks, same pull rules, same Notion sync. Writes are
 * attributed to the connected app (req.via), so a reply logged from Claude shows "via Claude" in Pulse.
 */
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { bearerToken } from './auth.ts';
import { mcpUrl, publicUrl } from './oauth.ts';
import { getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';

// ---------------------------------------------------------------------------
// Loopback calls into the REST API

function apiBase() {
  const host = process.env.HOST;
  const h = !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return `http://${h.includes(':') ? `[${h}]` : h}:${process.env.API_PORT ?? 4848}/api`;
}

class PulseApi {
  constructor(private token: string) {}
  async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${apiBase()}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `Pulse returned ${res.status}`);
    return data as T;
  }
  get = <T = any>(path: string) => this.call<T>('GET', path);
  post = <T = any>(path: string, body: unknown = {}) => this.call<T>('POST', path, body);
  patch = <T = any>(path: string, body: unknown) => this.call<T>('PATCH', path, body);
  put = <T = any>(path: string, body: unknown) => this.call<T>('PUT', path, body);
  del = <T = any>(path: string) => this.call<T>('DELETE', path);
}

const qs = (params: Record<string, unknown>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') s.set(k, String(v));
  const out = s.toString();
  return out ? `?${out}` : '';
};

// ---------------------------------------------------------------------------
// Shapes: what the tools return. Compact, with the fields someone acting on Pulse needs.

const clip = (s: string | null | undefined, n: number) => (!s ? s ?? null : s.length > n ? `${s.slice(0, n).trimEnd()}… [${s.length - n} more characters; get_post for all of it]` : s);

function postOut(p: any, full = false) {
  const m = p.media ?? {};
  const media = [
    m.images?.length ? `${m.images.length} image${m.images.length > 1 ? 's' : ''}` : null,
    m.videos?.length || m.videoThumb ? 'video' : null,
    m.document ? `document${m.document.pages ? ` (${m.document.pages} pages)` : ''}` : null,
  ].filter(Boolean);
  return {
    id: p.id,
    url: p.url,
    kind: p.kind, // post | quote (their repost with their own words) | repost (someone else's post)
    status: p.status, // open = needs a reply
    postedAt: p.postedAt,
    person: {
      id: p.contact.id,
      name: p.contact.name ?? p.contact.slug,
      role: p.contact.role ?? p.contact.headline,
      company: p.contact.company,
      owner: p.contact.owner?.name ?? null,
    },
    ...(p.kind === 'repost' ? { author: { name: p.author.name ?? p.author.slug, title: p.author.title, url: p.author.url } } : {}),
    text: full ? p.text : clip(p.text, 600),
    ...(p.original ? { quoted: { author: p.original.authorName ?? p.original.authorSlug, text: full ? p.original.text : clip(p.original.text, 300), url: p.original.url } } : {}),
    ...(p.article ? { article: p.article.title } : {}),
    ...(m.link?.url ? { link: { title: m.link.title, url: m.link.url } } : {}),
    ...(media.length ? { media: media.join(', ') } : {}),
    likes: p.likes,
    comments: p.comments,
    ...(full && p.topComments?.length ? { topComments: p.topComments.map((c: any) => ({ name: c.name, text: c.text, date: c.date })) } : {}),
    inMyReplyList: p.inList,
    ...(p.draft ? { myDraft: { body: p.draft.body, type: p.draft.touchType, ...(p.draft.via ? { via: p.draft.via } : {}) } } : {}),
    ...(p.lastTouch
      ? { lastReply: { touchId: p.lastTouch.id, type: p.lastTouch.type, notes: p.lastTouch.notes, by: p.lastTouch.by, at: p.lastTouch.at, ...(p.lastTouch.via ? { via: p.lastTouch.via } : {}) } }
      : {}),
    ...(p.status !== 'open' && p.handledBy ? { handledBy: p.handledBy, handledAt: p.handledAt } : {}),
  };
}

function personOut(c: any, full = false) {
  return {
    id: c.id,
    name: c.name ?? c.slug,
    linkedin: c.url,
    role: c.role ?? c.headline,
    ...(full ? { headline: c.headline, location: c.location, followers: c.followers } : {}),
    company: c.account ? { id: c.account.id, name: c.account.name, tier: c.account.tier, stage: c.account.stage } : c.company,
    owner: c.owner ? `${c.owner.name}${c.owner.viaCompany ? ' (company owner)' : ''}` : null,
    connection: c.connection,
    persona: c.persona,
    qualification: c.qualification,
    ...(full ? { region: c.region, campaign: c.campaign, notes: c.notes, notionUrl: c.notionUrl } : {}),
    pulled: c.pull?.eligible ?? null,
    ...(c.pull && !c.pull.eligible ? { notPulledBecause: c.pull.reason } : {}),
    posts: { total: c.stats.total, last30Days: c.stats.recent, needReply: c.stats.open, lastPostAt: c.stats.lastPostAt },
    ...(full ? { postsPulledAt: c.postsSyncedAt, profileRefreshedAt: c.profileSyncedAt } : {}),
  };
}

const touchOut = (a: any) => ({
  id: a.id,
  type: a.touchType,
  outcome: a.outcome,
  notes: a.notes,
  at: a.occurredAt,
  by: a.by,
  ...(a.via ? { via: a.via } : {}),
  ...(a.postId ? { postId: a.postId, postUrl: a.postUrl } : {}),
  ...(a.person ? { person: a.person } : {}),
  source: a.source,
  inNotion: !!a.notionUrl,
});

const runOut = (r: any) => ({
  id: r.id,
  kind: r.kind,
  status: r.status,
  at: r.createdAt,
  finishedAt: r.finishedAt,
  by: r.requestedBy ?? 'automatic',
  people: r.contactCount,
  ...(r.kind === 'posts' && r.status === 'ready' ? { found: r.records, new: r.newPosts } : {}),
  ...(r.error ? { error: r.error } : {}),
  ...(r.contacts?.some((c: any) => c.note) ? { notes: r.contacts.filter((c: any) => c.note).map((c: any) => `${c.name ?? c.slug}: ${c.note}`) } : {}),
});

// ---------------------------------------------------------------------------

const ok = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: 'text' as const, text: (e as Error).message ?? String(e) }] });

type Out = ReturnType<typeof ok> | ReturnType<typeof fail>;
const run = (fn: () => Promise<unknown>): Promise<Out> => fn().then(ok, fail);

const TOUCH_TYPES = ['Comment', 'Post', 'DM', 'Connect Request', 'Profile View'] as const;
const OWNER_HELP = "'me' (default), 'all', 'unassigned', or a teammate's name or id";

const INSTRUCTIONS = `Pulse is the team's LinkedIn tracker for its ABM outreach. It pulls the LinkedIn posts and reposts of the people in the Notion ABM CRM (through Bright Data), assigns each person (or their company) to a teammate, and logs every touch (comments, messages, connection requests) back to Notion.

How to work with it:
- Start with get_status when asked what's going on: pulls, problems, what needs a reply.
- "Needs a reply" means open posts from people assigned to the signed-in teammate. list_posts defaults to those people's posts in their own words (posts, and reposts they commented on); pass kind:'all' to include plain reposts.
- Pulse cannot post on LinkedIn. To reply: draft the text (read get_brain first for the team's positioning and tone), let the teammate post it on LinkedIn, then record it with log_reply. save_draft puts a draft in Pulse for them to copy instead.
- Everything you log or draft is labelled in Pulse as coming from this app, and touches go to Notion within about 20 seconds.
- start_pull and add_people make Bright Data requests that cost money. Ask before using them.`;

export function buildMcpServer(token: string) {
  const api = new PulseApi(token);
  const server = new McpServer({ name: 'pulse', title: 'Pulse', version: '1.0.0' }, { instructions: INSTRUCTIONS });

  let team: { id: number; name: string; email: string }[] | null = null;
  async function ownerParam(owner: string | number | undefined, fallback = 'me'): Promise<string | undefined> {
    const v = owner === undefined || owner === '' ? fallback : String(owner).trim();
    if (v === 'all') return undefined;
    if (v === 'me' || v === 'unassigned' || /^\d+$/.test(v)) return v;
    team ??= (await api.get('/users')).users;
    const lower = v.toLowerCase();
    const hit = team!.find((u) => u.name.toLowerCase() === lower || u.email.toLowerCase() === lower) ?? team!.find((u) => u.name.toLowerCase().startsWith(lower));
    if (!hit) throw new Error(`No teammate called "${v}". The team: ${team!.map((u) => u.name).join(', ')}.`);
    return String(hit.id);
  }
  async function ownerId(owner: string | number | null): Promise<number | null> {
    if (owner === null || owner === 'none' || owner === 'unassigned') return null;
    const id = await ownerParam(owner);
    if (id === 'me') return (await api.get('/auth/me')).user.id;
    if (!id || !/^\d+$/.test(id)) throw new Error('Pick a teammate by name or id, or null to unassign.');
    return Number(id);
  }

  // --- Status ---------------------------------------------------------------

  server.registerTool(
    'get_status',
    {
      title: 'Pulse status',
      description:
        'What is happening in Pulse right now: whether pulls are working (and why not), the automatic pull schedule, running and recent pulls, the Notion sync, who the pull rules cover, Bright Data credit (admins), and what needs a reply from you. Start here.',
      annotations: { readOnlyHint: true },
    },
    () =>
      run(async () => {
        const [me, overview, settings, health, syncs, active, coverage] = await Promise.all([
          api.get('/auth/me'),
          api.get('/overview'),
          api.get('/settings'),
          api.get('/syncs/health'),
          api.get('/syncs?limit=4'),
          api.get('/syncs/active'),
          api.get('/contacts/pull-summary'),
        ]);
        const admin = me.user.role === 'admin';
        const [notion, brightdata] = admin
          ? await Promise.all([api.get('/notion').catch((e) => ({ error: e.message })), api.get('/settings/brightdata').catch((e) => ({ error: e.message }))])
          : [null, null];

        const problems: string[] = [];
        if (health.failing) problems.push(`Pulls are failing (${health.failuresSinceSuccess} in a row): ${health.error}`);
        else if (health.stale) problems.push(`No successful pull since ${health.lastSuccessAt}, although automatic pulls are on.`);
        if (notion?.status?.last && !notion.status.last.ok) problems.push(`The last Notion sync failed: ${notion.status.last.error}`);
        if (notion?.connection?.configured && notion.connection.ok === false) problems.push(`Notion connection problem: ${notion.connection.error}`);
        if (brightdata && brightdata.ok === true && brightdata.balance <= 0) problems.push('Bright Data balance is at or below zero.');

        const k = overview.kpis;
        return {
          you: { name: me.user.name, email: me.user.email, role: me.user.role },
          problems,
          pulls: {
            working: health.ok,
            lastSuccessfulPull: health.lastSuccessAt,
            ...(health.failing ? { failingSince: health.lastFailureAt, error: health.error } : {}),
            automatic: settings.autoPull.hours
              ? { every: `${settings.autoPull.hours}h`, aligned: `${settings.autoPull.at} IST`, lastRun: settings.autoPull.lastAt, nextRun: settings.autoPull.nextAt }
              : 'off',
            running: active.active.map((a: any) => ({ id: a.id, kind: a.kind, since: a.createdAt, people: a.contactIds.length })),
            recent: syncs.runs.map((r: any) => {
              const { notes: _notes, ...rest } = runOut(r);
              return rest;
            }),
            coverage: { people: coverage.total, pulled: coverage.eligible, neverPulled: coverage.new, excluded: coverage.excluded, rules: coverage.rules },
          },
          ...(notion
            ? {
                notion: notion.error
                  ? { error: notion.error }
                  : {
                      connected: notion.connection?.ok ?? false,
                      everyHours: notion.status.hours,
                      lastSync: notion.status.last ? { at: notion.status.last.finishedAt, ok: notion.status.last.ok, error: notion.status.last.error } : null,
                      nextSync: notion.status.nextAt,
                      touchesWaitingToSync: notion.status.pendingActivities,
                    },
              }
            : {}),
          ...(brightdata
            ? {
                brightData: brightdata.ok
                  ? { balanceUsd: brightdata.balance, pendingCostsUsd: brightdata.pendingCosts, recordsThisMonth: brightdata.usage?.recordsThisMonth }
                  : { unavailable: brightdata.error ?? brightdata.reason, recordsThisMonth: brightdata.usage?.recordsThisMonth },
              }
            : {}),
          you_need_to_reply: {
            openPostsFromYourPeople: k.openMine,
            ofThemThisWeek: k.openMineWeek,
            onYourReplyList: k.listTodo,
            newest: overview.queue.map((p: any) => ({ id: p.id, person: p.contact.name, postedAt: p.postedAt, text: clip(p.text, 160) })),
          },
          team: { peopleTracked: k.people, assignedToYou: k.mine, unassigned: k.unassigned, postsThisWeek: k.week, postsLastWeek: k.prevWeek, repliesLoggedThisWeek: k.handledWeek },
        };
      }),
  );

  // --- Posts ----------------------------------------------------------------

  server.registerTool(
    'list_posts',
    {
      title: 'List posts',
      description:
        "Posts and reposts from tracked people, newest first. Defaults to posts in their own words (including reposts they commented on) from people assigned to you; kind:'all' adds plain reposts. Filter by status ('open' = needs a reply), person, date or text.",
      inputSchema: {
        owner: z.union([z.string(), z.number()]).optional().describe(`Whose people: ${OWNER_HELP}`),
        kind: z.enum(['post', 'repost', 'all']).default('post').describe("'post': their own posts and reposts with their comment (quotes). 'repost': plain reposts of someone else's post. 'all': both."),
        status: z.enum(['open', 'replied', 'skipped', 'any']).default('any'),
        personId: z.number().int().optional(),
        since: z.string().optional().describe('Only posts on or after this date (YYYY-MM-DD).'),
        query: z.string().optional().describe('Search post text, names and titles.'),
        limit: z.number().int().min(1).max(50).default(15),
        offset: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true },
    },
    (a) =>
      run(async () => {
        const owner = a.personId ? undefined : await ownerParam(a.owner);
        const r = await api.get(
          `/posts${qs({ owner, kind: a.kind === 'all' ? undefined : a.kind, status: a.status === 'any' ? undefined : a.status, contact: a.personId, since: a.since, q: a.query, limit: a.limit, offset: a.offset })}`,
        );
        return { total: r.total, offset: r.offset, returned: r.posts.length, posts: r.posts.map((p: any) => postOut(p)) };
      }),
  );

  server.registerTool(
    'get_post',
    {
      title: 'Get a post',
      description: 'One post in full: the whole text, what it quotes, top comments, your draft and every touch logged on it.',
      inputSchema: { postId: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    ({ postId }) =>
      run(async () => {
        const r = await api.get(`/posts/${postId}`);
        return { ...postOut(r.post, true), touches: r.touches.map(touchOut) };
      }),
  );

  server.registerTool(
    'get_reply_list',
    {
      title: 'Your reply list',
      description: "Posts you saved to reply to ('todo'), or ones you've handled ('done').",
      inputSchema: { view: z.enum(['todo', 'done']).default('todo') },
      annotations: { readOnlyHint: true },
    },
    ({ view }) =>
      run(async () => {
        const r = await api.get(`/list${view === 'done' ? '?view=done' : ''}`);
        return { counts: r.counts, posts: r.posts.slice(0, 50).map((p: any) => postOut(p)) };
      }),
  );

  server.registerTool(
    'log_reply',
    {
      title: 'Log a reply',
      description:
        "Record a reply on a post (usually the comment the teammate posted on LinkedIn). It goes on the person's timeline, marks the post replied, clears your draft and syncs to Notion. Pulse shows it as logged via this app. This does not post anything to LinkedIn.",
      inputSchema: {
        postId: z.number().int(),
        text: z.string().max(5000).describe('What was said: the comment or message text.'),
        type: z.enum(['Comment', 'Post', 'DM']).default('Comment').describe("'Comment', 'Post' (a repost with thoughts) or 'DM'."),
      },
    },
    ({ postId, text, type }) =>
      run(async () => {
        const r = await api.post(`/posts/${postId}/log`, { touchType: type, notes: text.trim() || null });
        return { logged: true, touchId: r.activityId, post: postOut(r.post) };
      }),
  );

  server.registerTool(
    'save_draft',
    {
      title: 'Save a reply draft',
      description:
        "Save a draft reply on a post for you to review in Pulse (it shows on the post, marked as drafted via this app; Pulse copies it and opens LinkedIn when you reply). An empty text discards the draft.",
      inputSchema: { postId: z.number().int(), text: z.string().max(5000), type: z.enum(['Comment', 'Post', 'DM']).default('Comment') },
    },
    ({ postId, text, type }) =>
      run(async () => {
        const r = await api.put(`/posts/${postId}/draft`, { body: text, touchType: type });
        return { saved: !!text.trim(), post: postOut(r.post) };
      }),
  );

  server.registerTool(
    'set_post_status',
    {
      title: 'Skip, reopen or mark a post',
      description: "Set a post to 'skipped' (no reply needed), 'open' (needs a reply again) or 'replied' (handled without logging a touch; prefer log_reply).",
      inputSchema: { postId: z.number().int(), status: z.enum(['open', 'replied', 'skipped']) },
      annotations: { idempotentHint: true },
    },
    ({ postId, status }) => run(async () => postOut((await api.patch(`/posts/${postId}`, { status })).post)),
  );

  server.registerTool(
    'set_reply_list',
    {
      title: 'Add to or remove from your reply list',
      description: 'Save a post to your reply list to come back to, or take it off.',
      inputSchema: { postId: z.number().int(), saved: z.boolean() },
      annotations: { idempotentHint: true },
    },
    ({ postId, saved }) => run(async () => postOut((saved ? await api.post(`/list/${postId}`) : await api.del(`/list/${postId}`)).post)),
  );

  // --- People ---------------------------------------------------------------

  server.registerTool(
    'list_people',
    {
      title: 'List people',
      description: 'Tracked people (from the Notion ABM CRM), most recently active first, with owner, company, tier, connection status and post counts.',
      inputSchema: {
        owner: z.union([z.string(), z.number()]).optional().describe(`Whose people: ${OWNER_HELP}. Defaults to 'all'.`),
        query: z.string().optional().describe('Search name, title, headline and company.'),
        companyId: z.number().int().optional(),
        tier: z.enum(['A', 'B', 'C', 'none']).optional(),
        persona: z.string().optional().describe('Champion, Economic Buyer, Influencer…'),
        connection: z.string().optional().describe("'Connected', 'Request Sent' or 'none'."),
        qualification: z.string().optional().describe("'Qualified', 'Disqualified' or 'none'."),
        pulled: z.enum(['yes', 'no']).optional().describe('Only people the pull rules do (or do not) cover.'),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true },
    },
    (a) =>
      run(async () => {
        const owner = await ownerParam(a.owner, 'all');
        const r = await api.get(
          `/contacts${qs({ owner, q: a.query, account: a.companyId, tier: a.tier, persona: a.persona, connection: a.connection, qualification: a.qualification, pulled: a.pulled })}`,
        );
        const page = r.contacts.slice(a.offset, a.offset + a.limit);
        return { total: r.contacts.length, offset: a.offset, returned: page.length, people: page.map((c: any) => personOut(c)) };
      }),
  );

  server.registerTool(
    'get_person',
    {
      title: 'Get a person',
      description: "Everything Pulse knows about one person: profile and CRM fields, company and colleagues, their latest posts, every touch on their timeline, and their pull history.",
      inputSchema: { personId: z.number().int(), posts: z.number().int().min(0).max(20).default(5).describe('How many recent posts to include.') },
      annotations: { readOnlyHint: true },
    },
    ({ personId, posts }) =>
      run(async () => {
        const [r, p] = await Promise.all([api.get(`/contacts/${personId}`), posts ? api.get(`/posts?contact=${personId}&limit=${posts}`) : Promise.resolve({ posts: [] })]);
        return {
          ...personOut(r.contact, true),
          ...(r.contact.account ? { companyDetails: { ...r.contact.account, owner: r.contact.account.owner?.name ?? null } } : {}),
          colleagues: r.colleagues.map((c: any) => ({ id: c.id, name: c.name ?? c.slug, role: c.role, owner: c.owner })),
          recentPosts: p.posts.map((x: any) => postOut(x)),
          touches: r.activities.map(touchOut),
          pullHistory: r.history.slice(0, 5).map((h: any) => ({ at: h.createdAt, kind: h.kind, status: h.status, found: h.records, new: h.newPosts, ...(h.note ? { note: h.note } : {}), ...(h.error ? { error: h.error } : {}) })),
        };
      }),
  );

  server.registerTool(
    'update_person',
    {
      title: 'Update a person',
      description: "Assign a person to a teammate (null to unassign; then they follow their company's owner), or set your private notes on them. Owner changes go to Notion.",
      inputSchema: {
        personId: z.number().int(),
        owner: z.union([z.string(), z.number(), z.null()]).optional().describe("A teammate's name or id, 'me', or null."),
        notes: z.string().max(5000).nullable().optional(),
      },
      annotations: { idempotentHint: true },
    },
    ({ personId, owner, notes }) =>
      run(async () => {
        const body: Record<string, unknown> = {};
        if (owner !== undefined) body.ownerId = await ownerId(owner);
        if (notes !== undefined) body.notes = notes;
        await api.patch(`/contacts/${personId}`, body);
        return personOut((await api.get(`/contacts/${personId}`)).contact);
      }),
  );

  server.registerTool(
    'assign_people',
    {
      title: 'Assign several people',
      description: 'Assign many people to one teammate at once (null to unassign). Goes to Notion.',
      inputSchema: { personIds: z.array(z.number().int()).min(1).max(500), owner: z.union([z.string(), z.number(), z.null()]) },
      annotations: { idempotentHint: true },
    },
    ({ personIds, owner }) =>
      run(async () => {
        await api.patch('/contacts', { ids: personIds, ownerId: await ownerId(owner) });
        return { updated: personIds.length };
      }),
  );

  server.registerTool(
    'add_people',
    {
      title: 'Track new people',
      description:
        'Start tracking LinkedIn profiles by URL. Pulse refreshes their profile and (by default) pulls their posts, which are Bright Data requests that cost money. Ask first. People usually come from the Notion CRM instead.',
      inputSchema: {
        profileUrls: z.array(z.string()).min(1).max(50),
        owner: z.union([z.string(), z.number(), z.null()]).optional(),
        pullPosts: z.boolean().default(true),
      },
      annotations: { openWorldHint: true },
    },
    ({ profileUrls, owner, pullPosts }) =>
      run(async () => api.post('/contacts', { urls: profileUrls, ownerId: owner === undefined ? null : await ownerId(owner), pullPosts })),
  );

  server.registerTool(
    'remove_person',
    {
      title: 'Stop tracking a person',
      description: 'Delete a person from Pulse with their posts and timeline. It does not change Notion, and a Notion sync can bring them back. Confirm with the user first.',
      inputSchema: { personId: z.number().int() },
      annotations: { destructiveHint: true },
    },
    ({ personId }) => run(async () => api.del(`/contacts/${personId}`)),
  );

  // --- Touches --------------------------------------------------------------

  server.registerTool(
    'log_touch',
    {
      title: 'Log a touch',
      description:
        "Record a touch with a person that isn't a reply to a pulled post: a connection request (and whether it was accepted), a DM, a comment on a post Pulse didn't pull, a profile view. Goes on their timeline and to Notion, labelled via this app.",
      inputSchema: {
        personId: z.number().int(),
        type: z.enum(TOUCH_TYPES),
        outcome: z.enum(['Sent', 'Replied', 'Connected']).default('Sent').describe("'Replied' if they answered; 'Connected' if a connection request was accepted."),
        notes: z.string().max(5000).optional(),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD; defaults to today.'),
      },
    },
    ({ personId, type, outcome, notes, date }) =>
      run(async () => touchOut((await api.post(`/contacts/${personId}/activities`, { touchType: type, outcome, notes: notes?.trim() || null, occurredAt: date })).activity)),
  );

  server.registerTool(
    'list_touches',
    {
      title: 'List touches',
      description: "The team's touches (replies, messages, connection requests), newest first, across everyone or for one person or teammate.",
      inputSchema: {
        personId: z.number().int().optional(),
        by: z.union([z.string(), z.number()]).optional().describe("A teammate's name or id, or 'me'. Defaults to everyone."),
        since: z.string().optional().describe('YYYY-MM-DD'),
        limit: z.number().int().min(1).max(200).default(30),
      },
      annotations: { readOnlyHint: true },
    },
    (a) =>
      run(async () => {
        const by = a.by === undefined ? undefined : await ownerParam(a.by);
        const r = await api.get(`/activities${qs({ contact: a.personId, user: by, since: a.since, limit: a.limit })}`);
        return { returned: r.activities.length, touches: r.activities.map(touchOut) };
      }),
  );

  server.registerTool(
    'update_touch',
    {
      title: 'Edit a touch',
      description: 'Change the notes, type or outcome of a logged touch. The Notion activity is updated too.',
      inputSchema: {
        touchId: z.number().int(),
        notes: z.string().max(5000).nullable().optional(),
        type: z.enum(TOUCH_TYPES).optional(),
        outcome: z.enum(['Sent', 'Replied', 'Connected']).optional(),
      },
      annotations: { idempotentHint: true },
    },
    ({ touchId, notes, type, outcome }) => run(async () => touchOut((await api.patch(`/activities/${touchId}`, { notes, touchType: type, outcome })).activity)),
  );

  server.registerTool(
    'delete_touch',
    {
      title: 'Delete a touch',
      description: "Delete a logged touch here and move its Notion activity to the trash. If it was a post's only reply, the post needs a reply again.",
      inputSchema: { touchId: z.number().int() },
      annotations: { destructiveHint: true },
    },
    ({ touchId }) => run(async () => api.del(`/activities/${touchId}`)),
  );

  // --- Companies ------------------------------------------------------------

  server.registerTool(
    'list_companies',
    {
      title: 'List companies',
      description: 'ABM companies with tier, stage, owner, pull setting and how many of their people Pulse pulls.',
      inputSchema: {
        query: z.string().optional(),
        tier: z.enum(['A', 'B', 'C', 'none']).optional(),
        owner: z.union([z.string(), z.number()]).optional().describe(`${OWNER_HELP}. Defaults to 'all'.`),
      },
      annotations: { readOnlyHint: true },
    },
    (a) =>
      run(async () => {
        const owner = await ownerParam(a.owner, 'all');
        let list = (await api.get('/accounts')).accounts as any[];
        if (a.query) list = list.filter((c) => c.name.toLowerCase().includes(a.query!.toLowerCase()));
        if (a.tier) list = list.filter((c) => (c.tier ?? 'none') === a.tier);
        if (owner === 'unassigned') list = list.filter((c) => !c.owner);
        else if (owner === 'me') {
          const me = (await api.get('/auth/me')).user.id;
          list = list.filter((c) => c.owner?.id === me);
        } else if (owner) list = list.filter((c) => String(c.owner?.id) === owner);
        return {
          total: list.length,
          companies: list.map((c) => ({ id: c.id, name: c.name, tier: c.tier, stage: c.stage, industry: c.industry, size: c.size, website: c.website, owner: c.owner?.name ?? null, pullMode: c.pullMode, people: c.people, pulled: c.pulled })),
        };
      }),
  );

  server.registerTool(
    'update_company',
    {
      title: 'Update a company',
      description: "Admins: set a company's owner (its people without their own owner follow it; synced to Notion) or its pull setting ('always', 'never', or 'auto' to follow the pull rules).",
      inputSchema: {
        companyId: z.number().int(),
        owner: z.union([z.string(), z.number(), z.null()]).optional(),
        pullMode: z.enum(['auto', 'always', 'never']).optional(),
      },
      annotations: { idempotentHint: true },
    },
    ({ companyId, owner, pullMode }) =>
      run(async () => {
        const body: Record<string, unknown> = {};
        if (owner !== undefined) body.ownerId = await ownerId(owner);
        if (pullMode) body.pullMode = pullMode;
        await api.patch(`/accounts/${companyId}`, body);
        const c = ((await api.get('/accounts')).accounts as any[]).find((x) => x.id === companyId);
        return c ? { id: c.id, name: c.name, owner: c.owner?.name ?? null, pullMode: c.pullMode, people: c.people, pulled: c.pulled } : { ok: true };
      }),
  );

  // --- Pulls ----------------------------------------------------------------

  server.registerTool(
    'list_pulls',
    {
      title: 'List pulls',
      description: 'Recent Bright Data pulls (posts and profile refreshes): when, who asked, what they found, and any errors.',
      inputSchema: { limit: z.number().int().min(1).max(100).default(15) },
      annotations: { readOnlyHint: true },
    },
    ({ limit }) => run(async () => ({ pulls: (await api.get(`/syncs?limit=${limit}`)).runs.map(runOut) })),
  );

  server.registerTool(
    'start_pull',
    {
      title: 'Pull posts now',
      description:
        "Ask Bright Data for the latest posts now. scope 'eligible' = everyone the pull rules cover (syncs Notion first); 'new' = only those never pulled; or pass personIds. Each pull sees about the 10 newest items per person and is billed per record: ask the user first. Returns at once; check list_pulls or get_status for the result.",
      inputSchema: {
        scope: z.enum(['eligible', 'new', 'people']).default('eligible'),
        personIds: z.array(z.number().int()).max(500).optional().describe("With scope 'people'."),
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      },
      annotations: { openWorldHint: true },
    },
    ({ scope, personIds, startDate, endDate }) =>
      run(async () => {
        if (scope === 'people') {
          if (!personIds?.length) throw new Error("Pass personIds with scope 'people'.");
          return api.post('/contacts/sync', { ids: personIds, start: startDate, end: endDate });
        }
        return api.post('/contacts/pull', { scope, start: startDate, end: endDate });
      }),
  );

  server.registerTool(
    'refresh_profile',
    {
      title: 'Refresh a profile',
      description: "Re-read a person's LinkedIn profile (name, headline, photo, followers) through Bright Data. Costs a little; ask first.",
      inputSchema: { personId: z.number().int() },
      annotations: { openWorldHint: true },
    },
    ({ personId }) => run(async () => api.post(`/contacts/${personId}/refresh-profile`)),
  );

  server.registerTool(
    'get_settings',
    {
      title: 'Pull and sync settings',
      description: 'The automatic pull schedule, the pull rules (and who they cover), and the Notion sync schedule.',
      annotations: { readOnlyHint: true },
    },
    () =>
      run(async () => {
        const [settings, rules, me] = await Promise.all([api.get('/settings'), api.get('/settings/pull-rules'), api.get('/auth/me')]);
        const notion = me.user.role === 'admin' ? await api.get('/notion').catch(() => null) : null;
        return { autoPull: settings.autoPull, pullRules: rules, ...(notion ? { notionSyncEveryHours: notion.status.hours } : {}) };
      }),
  );

  server.registerTool(
    'update_settings',
    {
      title: 'Change pull and sync settings',
      description:
        "Admins: change the automatic pull schedule (every 0/6/12/24/48 hours, lined up with an IST time), the pull rules (tiers, only companies with an owner, include disqualified) or the Notion sync schedule (0/6/12/24 hours). Leave out what shouldn't change.",
      inputSchema: {
        autoPullHours: z.union([z.literal(0), z.literal(6), z.literal(12), z.literal(24), z.literal(48)]).optional(),
        autoPullAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().describe('HH:MM, India time.'),
        tiers: z.array(z.enum(['A', 'B', 'C', 'none'])).optional(),
        onlyOwnedCompanies: z.boolean().optional(),
        includeDisqualified: z.boolean().optional(),
        notionSyncHours: z.union([z.literal(0), z.literal(6), z.literal(12), z.literal(24)]).optional(),
      },
      annotations: { idempotentHint: true },
    },
    (a) =>
      run(async () => {
        if (a.autoPullHours !== undefined || a.autoPullAt) await api.patch('/settings', { autoPullHours: a.autoPullHours, autoPullAt: a.autoPullAt });
        if (a.tiers || a.onlyOwnedCompanies !== undefined || a.includeDisqualified !== undefined) {
          const { rules } = await api.get('/settings/pull-rules');
          await api.put('/settings/pull-rules', {
            tiers: a.tiers ?? rules.tiers,
            onlyOwnedCompanies: a.onlyOwnedCompanies ?? rules.onlyOwnedCompanies,
            includeDisqualified: a.includeDisqualified ?? rules.includeDisqualified,
          });
        }
        if (a.notionSyncHours !== undefined) await api.patch('/notion', { hours: a.notionSyncHours });
        const [settings, rules] = await Promise.all([api.get('/settings'), api.get('/settings/pull-rules')]);
        return { autoPull: settings.autoPull, pullRules: rules };
      }),
  );

  server.registerTool(
    'sync_notion',
    {
      title: 'Sync with Notion now',
      description: 'Admins: push Pulse changes (owners, touches) to the Notion ABM CRM, then pull its accounts, contacts and activities.',
      annotations: { openWorldHint: true },
    },
    () =>
      run(async () => {
        const r = await api.post('/notion/sync');
        return { ok: r.result.ok, error: r.result.error ?? null, pushed: r.result.pushed, pulled: r.result.pulled };
      }),
  );

  // --- Team and the Brain ---------------------------------------------------

  server.registerTool(
    'list_team',
    {
      title: 'List the team',
      description: 'Teammates with their role, how many people they own and how many of those people have open posts.',
      annotations: { readOnlyHint: true },
    },
    () =>
      run(async () => ({
        team: (await api.get('/users')).users.map((u: any) => ({ id: u.id, name: u.name, email: u.email, title: u.title, role: u.role, active: u.active, people: u.contacts, openPosts: u.openPosts })),
      })),
  );

  server.registerTool(
    'get_brain',
    {
      title: 'Read the Brain',
      description: "The team's notes on itself: positioning, tone, offers, talking points. Read it before drafting replies or messages.",
      annotations: { readOnlyHint: true },
    },
    () => run(async () => ({ entries: (await api.get('/brain')).entries.map((e: any) => ({ id: e.id, title: e.title, body: e.body, updatedAt: e.updatedAt, updatedBy: e.updatedBy })) })),
  );

  server.registerTool(
    'update_brain',
    {
      title: 'Edit the Brain',
      description: "Admins: add an entry to the Brain, change one, or delete one.",
      inputSchema: {
        action: z.enum(['add', 'update', 'delete']),
        entryId: z.number().int().optional().describe('For update and delete.'),
        title: z.string().max(120).optional(),
        body: z.string().max(20_000).optional(),
      },
    },
    ({ action, entryId, title, body }) =>
      run(async () => {
        if (action === 'add') {
          if (!title) throw new Error('Give the entry a title.');
          return api.post('/brain', { title, body: body ?? '' });
        }
        if (!entryId) throw new Error('Pass entryId.');
        return action === 'update' ? api.patch(`/brain/${entryId}`, { title, body }) : api.del(`/brain/${entryId}`);
      }),
  );

  return server;
}

// ---------------------------------------------------------------------------
// HTTP

/** Bearer token required; a 401 points the client at the OAuth metadata so it can sign in. */
export function requireMcpAuth(req: Request, res: Response, next: NextFunction) {
  if (req.user && req.via && bearerToken(req)) return next();
  const metadata = getOAuthProtectedResourceMetadataUrl(mcpUrl());
  res.set('WWW-Authenticate', `Bearer error="invalid_token", error_description="Connect Pulse to continue", resource_metadata="${metadata}"`);
  res.status(401).json({ error: 'invalid_token', error_description: `Sign in to Pulse at ${publicUrl().origin} to connect.` });
}

export async function handleMcp(req: Request, res: Response) {
  const server = buildMcpServer(bearerToken(req)!);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
