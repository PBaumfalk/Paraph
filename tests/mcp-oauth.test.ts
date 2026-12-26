// MCP-Server (/mcp) mit OAuth 2.1: Discovery, Registrierung, Zustimmung, Tokens, Werkzeuge, Rechte.
// Echter Server auf einem freien Port; der MCP-Client ist der offizielle SDK-Client.
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Client, lastMail, setupAdmin, startTestServer, type TestServer } from './helpers/server.js';
import { makePdf } from './helpers/pdfs.js';
import { cleanupOAuth } from '../src/server/domain/oauth.js';
import { safeNextPath } from '../src/server/routes/auth.js';
import { limitResponse, MCP_MAX_RESPONSE } from '../src/server/routes/mcp.js';

const APP = 'http://paraph.test';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const form = (data: Record<string, string>) => new URLSearchParams(data).toString();

let s: TestServer;
let base: string;
let admin: Client;

beforeEach(async () => {
  s = await startTestServer({ mcpEnabled: true });
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = s.app.server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  admin = await setupAdmin(s, 'admin@beispiel.test', 'Beispiel GmbH');
});
afterEach(async () => {
  await s.close();
});

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function register(name = 'Claude', redirect = REDIRECT) {
  const r = await s.app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] } });
  expect(r.statusCode).toBe(201);
  return r.json().client_id as string;
}

const query = (clientId: string, challenge: string, extra: Record<string, string> = {}) =>
  new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'st-1', scope: 'envelopes:read envelopes:write templates:read offline_access', resource: `${APP}/mcp`, ...extra }).toString();

const hiddenFields = (body: string) => Object.fromEntries([...body.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2].replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)))]));

async function consentPage(c: Client, clientId: string, challenge: string, extra: Record<string, string> = {}) {
  return s.app.inject({ method: 'GET', url: `/oauth/authorize?${query(clientId, challenge, extra)}`, headers: { cookie: c.cookie } });
}

async function authorize(c: Client, clientId: string, challenge: string, decision = 'allow', extra: Record<string, string> = {}) {
  const page = await consentPage(c, clientId, challenge, extra);
  expect(page.statusCode).toBe(200);
  const res = await s.app.inject({ method: 'POST', url: '/oauth/authorize', headers: { cookie: c.cookie, origin: APP, ...FORM }, payload: form({ ...hiddenFields(page.body), decision }) });
  expect(res.statusCode).toBe(302);
  return new URL(String(res.headers.location));
}

const token = (data: Record<string, string>) => s.app.inject({ method: 'POST', url: '/oauth/token', headers: FORM, payload: form(data) });

async function grant(c: Client = admin, extra: Record<string, string> = {}) {
  const clientId = await register();
  const { verifier, challenge } = pkce();
  const cb = await authorize(c, clientId, challenge, 'allow', extra);
  const code = cb.searchParams.get('code')!;
  const res = await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
  expect(res.statusCode).toBe(200);
  return { clientId, code, verifier, tokens: res.json() as { access_token: string; refresh_token: string; scope: string; expires_in: number; token_type: string } };
}

async function mcp(bearer: string) {
  const client = new McpClient({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${bearer}` } } }));
  return client;
}
const text = (r: any) => (r.content as { type: string; text: string }[])[0].text;
const mcpStatus = async (bearer: string) => (await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).status;

/** Mitglied einladen und anmelden. */
async function member(email: string, role: 'member' | 'viewer' | 'admin') {
  expect((await admin.post('/api/v1/members/invite', { email, role })).status).toBe(201);
  const link = lastMail(s, email)!.link!;
  const c = new Client(s);
  expect((await c.post(`/api/auth/invite/${link.split('/invite/')[1]}/accept`, { name: role, password: 'ein-sicheres-passwort-9' })).status).toBe(200);
  await c.refreshCsrf();
  return c;
}

describe('OAuth: Discovery und Registrierung', () => {
  it('veröffentlicht Metadaten; /mcp verlangt Anmeldung mit WWW-Authenticate', async () => {
    for (const url of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const r = await s.app.inject({ method: 'GET', url });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ resource: `${APP}/mcp`, authorization_servers: [APP], bearer_methods_supported: ['header'], scopes_supported: ['envelopes:read', 'envelopes:write', 'templates:read'] });
    }
    const as = (await s.app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })).json();
    expect(as).toMatchObject({
      issuer: APP,
      authorization_endpoint: `${APP}/oauth/authorize`,
      token_endpoint: `${APP}/oauth/token`,
      registration_endpoint: `${APP}/oauth/register`,
      revocation_endpoint: `${APP}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      authorization_response_iss_parameter_supported: true,
    });
    for (const headers of [{}, { authorization: 'Bearer ppa_falsch' }, { authorization: 'Bearer pk_live_falsch' }, { cookie: admin.cookie }]) {
      const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toMatch(new RegExp(`^Bearer resource_metadata="${APP}/.well-known/oauth-protected-resource/mcp"`));
    }
    for (const method of ['GET', 'DELETE']) expect((await fetch(`${base}/mcp`, { method })).status).toBe(405);
  });

  it('prüft Rücksprungadressen bei der Registrierung', async () => {
    for (const bad of [
      'http://evil.example/cb',
      'https://claude.ai/cb#frag',
      'https://user:pw@claude.ai/cb',
      'javascript:alert(1)',
    ]) {
      const r = await s.app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Böse', redirect_uris: [bad] } });
      expect([r.statusCode, r.json().error]).toEqual([400, 'invalid_redirect_uri']);
    }
    const secret = await s.app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_basic' } });
    expect(secret.json().error).toBe('invalid_client_metadata');
    await register('Claude', REDIRECT);
    await register('Claude', 'https://claude.com/api/mcp/auth_callback');
    await register('Claude Code', 'http://localhost:33418/callback');
    await register('Lokal', 'http://127.0.0.1:5000/cb');
  });

  it('Positivliste: nur die Rücksprungadressen von Claude, exakt und in Normalform', async () => {
    for (const bad of ['https://evil.example/cb', 'https://claude.ai/api/mcp/auth_callback2', 'https://claude.ai/api/mcp/x/../auth_callback', 'https://CLAUDE.ai/api/mcp/auth_callback', 'https://claude.ai.evil.example/api/mcp/auth_callback']) {
      const r = await s.app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Claude', redirect_uris: [bad] } });
      expect([r.statusCode, r.json().error]).toEqual([400, 'invalid_redirect_uri']);
    }
  });

  it('Registrierung ist begrenzt (10 je Stunde)', async () => {
    for (let i = 0; i < 10; i++) await register();
    const r = await s.app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [REDIRECT] } });
    expect(r.statusCode).toBe(429);
  });
});

describe('OAuth: Zustimmung', () => {
  it('ohne Anmeldung: Weiterleitung zur Anmeldung mit Rücksprung; Rücksprungpfad ist sicher', async () => {
    const clientId = await register();
    const { challenge } = pkce();
    const r = await s.app.inject({ method: 'GET', url: `/oauth/authorize?${query(clientId, challenge)}` });
    expect(r.statusCode).toBe(302);
    const loc = new URL(String(r.headers.location), APP);
    expect(loc.pathname).toBe('/login');
    const next = loc.searchParams.get('next')!;
    expect(next.startsWith('/oauth/authorize?')).toBe(true);
    expect(safeNextPath(APP, next)).toBe(next);
    for (const evil of ['//evil.example/oauth/authorize?x', '/oauth/authorize?\\x', '/oauth/../..//evil', `/oauth/authorize?${'a'.repeat(2100)}`]) expect(safeNextPath(APP, evil)).toBe('/');
  });

  it('mit SSO: Weiterleitung über /api/auth/oidc/start', async () => {
    await s.close();
    s = await startTestServer({ mcpEnabled: true, oidc: { issuer: 'https://idp.example', clientId: 'x', clientSecret: 'y', name: 'SSO', autoCreate: false, trustEmail: false, scopes: 'openid', allowedGroups: [] } });
    const clientId = await register();
    const r = await s.app.inject({ method: 'GET', url: `/oauth/authorize?${query(clientId, pkce().challenge)}` });
    expect(r.statusCode).toBe(302);
    expect(String(r.headers.location)).toMatch(/^\/api\/auth\/oidc\/start\?next=%2Foauth%2Fauthorize%3F/);
  });

  it('Zustimmungsseite: ohne Skript, CSP mit Client-Herkunft, nennt Anwendung, Person und Organisation', async () => {
    const clientId = await register('Claude <b>');
    const page = await consentPage(admin, clientId, pkce().challenge);
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).not.toMatch(/<script/i);
    expect(page.body).toContain('Claude &#60;b&#62;');
    expect(page.body).toContain('Anna Admin');
    expect(page.body).toContain('Beispiel GmbH');
    expect(page.body).toContain('Entwürfe anlegen');
    const csp = String(page.headers['content-security-policy']);
    expect(csp).toContain("form-action 'self' https://claude.ai");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(page.headers['referrer-policy']).toBe('same-origin');
    expect((await s.app.inject({ method: 'GET', url: '/oauth/consent.css' })).headers['content-type']).toContain('text/css');
  });

  it('GET leitet Fehler nie weiter (keine offene Weiterleitung über DCR)', async () => {
    const clientId = await register();
    const { challenge } = pkce();
    const cases: Record<string, string>[] = [
      { response_type: 'token' },
      { code_challenge_method: 'plain' },
      { code_challenge: 'zu-kurz' },
      { scope: 'webhooks:manage' },
      { resource: 'https://evil.example/mcp' },
      { redirect_uri: 'https://evil.example/cb' },
      { client_id: 'pcl_unbekannt' },
    ];
    for (const extra of cases) {
      for (const c of [admin, new Client(s)]) {
        const r = await consentPage(c, clientId, challenge, extra);
        expect(r.statusCode, JSON.stringify(extra)).toBe(400);
        expect(r.headers.location).toBeUndefined();
        expect(r.headers['content-type']).toContain('text/html');
      }
    }
    // Auch ein (fremdes) Formular per POST leitet Fehler nicht weiter
    const post = await s.app.inject({ method: 'POST', url: '/oauth/authorize', headers: FORM, payload: new URLSearchParams(query(clientId, challenge, { response_type: 'token' })).toString() + '&decision=allow' });
    expect([post.statusCode, post.headers.location]).toEqual([400, undefined]);
  });

  it('Ablehnen liefert access_denied mit state und iss', async () => {
    const clientId = await register();
    const cb = await authorize(admin, clientId, pkce().challenge, 'deny');
    expect(cb.searchParams.get('error')).toBe('access_denied');
    expect(cb.searchParams.get('state')).toBe('st-1');
    expect(cb.searchParams.get('iss')).toBe(APP);
    expect(cb.searchParams.get('code')).toBeNull();
  });

  it('CSRF: falsches Feld, fremde Sitzung oder fremde Herkunft → 403', async () => {
    const clientId = await register();
    const { challenge } = pkce();
    const fields = hiddenFields((await consentPage(admin, clientId, challenge)).body);
    const post = (cookie: string, data: Record<string, string>, origin = APP) => s.app.inject({ method: 'POST', url: '/oauth/authorize', headers: { cookie, origin, ...FORM }, payload: form({ ...data, decision: 'allow' }) });
    expect((await post(admin.cookie, { ...fields, csrf: 'falsch' })).statusCode).toBe(403);
    expect((await post(admin.cookie, fields, 'https://evil.example')).statusCode).toBe(403);
    const other = await member('zweite@test.example', 'admin');
    expect((await post(other.cookie, fields)).statusCode).toBe(403);
    // Gebunden an die Anfrage: geänderter Scope passt nicht mehr zum Feld
    expect((await post(admin.cookie, { ...fields, scope: 'envelopes:read' })).statusCode).toBe(403);
    expect((await post('', fields)).statusCode).toBe(401);
    expect((await post(admin.cookie, fields)).statusCode).toBe(302);
  });
});

describe('OAuth: Tokens', () => {
  it('kompletter Ablauf: Code → Tokens → MCP → Refresh-Rotation → Wiederverwendung widerruft', async () => {
    const { tokens, clientId } = await grant();
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'envelopes:read envelopes:write templates:read' });
    expect(tokens.access_token).toMatch(/^ppa_/);
    expect(tokens.refresh_token).toMatch(/^ppr_/);
    expect(await mcpStatus(tokens.access_token)).toBe(200);
    // OAuth-Tokens gelten nur für /mcp, nicht für die REST-API
    expect((await s.app.inject({ method: 'GET', url: '/api/v1/envelopes', headers: { authorization: `Bearer ${tokens.access_token}` } })).statusCode).toBe(401);

    const r1 = await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId, resource: `${APP}/mcp` });
    expect(r1.statusCode).toBe(200);
    const t1 = r1.json();
    expect(t1.refresh_token).not.toBe(tokens.refresh_token);
    // Wiederholung innerhalb der Kulanzzeit (Antwort ging verloren): dasselbe Nachfolger-Paar, kein Widerruf
    const retry = await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(retry.statusCode).toBe(200);
    expect([retry.json().access_token, retry.json().refresh_token]).toEqual([t1.access_token, t1.refresh_token]);
    expect(await mcpStatus(t1.access_token)).toBe(200);
    // Sobald das neue Zugriffstoken benutzt wurde, liegt kein versiegeltes Paar mehr vor
    expect((s.ctx.db.prepare('SELECT COUNT(*) AS n FROM oauth_tokens WHERE successor_enc IS NOT NULL').get() as any).n).toBe(0);
    // Nach der Kulanzzeit: Diebstahl annehmen, ganzer Zugang weg
    const real = s.ctx.now;
    s.ctx.now = () => new Date(Date.now() + 31_000);
    try {
      const reuse = await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
      expect([reuse.statusCode, reuse.json().error]).toEqual([400, 'invalid_grant']);
    } finally {
      s.ctx.now = real;
    }
    expect(await mcpStatus(t1.access_token)).toBe(401);
    expect((await token({ grant_type: 'refresh_token', refresh_token: t1.refresh_token, client_id: clientId })).statusCode).toBe(400);
  });

  it('Kulanzzeit nur, solange das Nachfolger-Token unbenutzt ist; client_id ist beim Refresh Pflicht', async () => {
    const { tokens, clientId } = await grant();
    expect((await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token })).json().error).toBe('invalid_request');
    expect((await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: await register('Andere') })).json().error).toBe('invalid_grant');
    const t1 = (await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId })).json();
    const t2 = (await token({ grant_type: 'refresh_token', refresh_token: t1.refresh_token, client_id: clientId })).json();
    expect(t2.refresh_token).toMatch(/^ppr_/);
    // Das erste Token ist zwar noch in der Kulanzzeit, sein Nachfolger aber schon benutzt: Wiederverwendung → Widerruf
    const reuse = await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(reuse.json().error).toBe('invalid_grant');
    expect(await mcpStatus(t2.access_token)).toBe(401);
    // Nachfolger-Paare liegen nur versiegelt und nicht länger als nötig in der Datenbank
    expect((s.ctx.db.prepare('SELECT COUNT(*) AS n FROM oauth_tokens WHERE successor_enc IS NOT NULL').get() as any).n).toBe(0);
  });

  it('zweites Einlösen eines Codes widerruft den Zugang', async () => {
    const g = await grant();
    const again = await token({ grant_type: 'authorization_code', code: g.code, redirect_uri: REDIRECT, client_id: g.clientId, code_verifier: g.verifier });
    expect(again.json().error).toBe('invalid_grant');
    expect(await mcpStatus(g.tokens.access_token)).toBe(401);
  });

  it('falscher PKCE-Verifier verbraucht den Code; fremde Ressource wird abgelehnt', async () => {
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const code = (await authorize(admin, clientId, challenge)).searchParams.get('code')!;
    const wrong = await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: pkce().verifier });
    expect(wrong.json().error).toBe('invalid_grant');
    const right = await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
    expect(right.json().error).toBe('invalid_grant');

    const code2 = (await authorize(admin, clientId, challenge)).searchParams.get('code')!;
    const target = await token({ grant_type: 'authorization_code', code: code2, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: 'https://evil.example/mcp' });
    expect(target.json().error).toBe('invalid_target');
    expect((await token({ grant_type: 'password' })).json().error).toBe('unsupported_grant_type');
  });

  it('ohne scope gibt es alle MCP-Berechtigungen; offline_access allein wird akzeptiert', async () => {
    const a = await grant(admin, { scope: '' });
    expect(a.tokens.scope).toBe('envelopes:read envelopes:write templates:read');
    const b = await grant(admin, { scope: 'offline_access' });
    expect(b.tokens.scope).toBe('envelopes:read envelopes:write templates:read');
    const c = await grant(admin, { scope: 'envelopes:read' });
    expect(c.tokens.scope).toBe('envelopes:read');
    const client = await mcp(c.tokens.access_token);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('vorgaenge_auflisten');
    expect(names).not.toContain('entwurf_anlegen');
    expect(names).not.toContain('vorlagen_auflisten');
    await client.close();
  });

  it('RFC 7009: Widerruf per Refresh-Token beendet den Zugang', async () => {
    const g = await grant();
    expect((await s.app.inject({ method: 'POST', url: '/oauth/revoke', headers: FORM, payload: form({ token: 'unbekannt' }) })).statusCode).toBe(200);
    expect((await s.app.inject({ method: 'POST', url: '/oauth/revoke', headers: FORM, payload: form({ token: g.tokens.refresh_token }) })).statusCode).toBe(200);
    expect(await mcpStatus(g.tokens.access_token)).toBe(401);
  });

  it('Aufräumen entfernt abgelaufene Tokens und tote Zugänge', async () => {
    const g = await grant();
    const later = new Date(Date.now() + 31 * 86_400_000);
    s.ctx.now = () => later;
    const r1 = cleanupOAuth(s.ctx);
    expect(r1.tokens).toBeGreaterThanOrEqual(2);
    expect(await mcpStatus(g.tokens.access_token)).toBe(401);
    s.ctx.now = () => new Date(later.getTime() + 31 * 86_400_000);
    const r2 = cleanupOAuth(s.ctx);
    expect(r2.grants).toBe(1);
    expect(r1.clients + r2.clients).toBe(1);
    expect((s.ctx.db.prepare('SELECT COUNT(*) AS n FROM oauth_clients').get() as any).n).toBe(0);
  });
});

describe('MCP-Werkzeuge', () => {
  it('listet Werkzeuge mit deutschen Beschreibungen und Annotationen', async () => {
    const { tokens } = await grant();
    const client = await mcp(tokens.access_token);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ['dokument_hinzufuegen', 'entwurf_aendern', 'entwurf_anlegen', 'entwurf_aus_vorlage', 'ergebnis_herunterladen', 'vorgaenge_auflisten', 'vorgaenge_statistik', 'vorgang_lesen', 'vorgang_protokoll', 'vorlage_lesen', 'vorlagen_auflisten'].sort(),
    );
    for (const t of tools) {
      expect(t.description, t.name).toMatch(/[äöüß]|Vorg|Vorlage|Entwurf/);
      expect(t.annotations, t.name).toMatchObject({ destructiveHint: false, openWorldHint: false });
      expect(t.annotations?.readOnlyHint, t.name).toBe(!t.name.startsWith('entwurf') && t.name !== 'dokument_hinzufuegen');
    }
    expect(tools.some((t) => /versend|send|void|remind|delete|loesch/i.test(t.name))).toBe(false);
    expect(client.getInstructions()).toMatch(/in Paraph geprüft und dort versendet/);
    await client.close();
  });

  it('Entwurf anlegen, lesen, ändern, Dokument anhängen – nichts wird versendet', async () => {
    const { tokens } = await grant();
    const client = await mcp(tokens.access_token);
    const pdf = (await makePdf({ pages: 1 })).toString('base64');
    const created = await client.callTool({
      name: 'entwurf_anlegen',
      arguments: { title: 'Vertrag über KI', message: 'Bitte unterschreiben', documents: [{ name: 'Vertrag.pdf', file_base64: pdf }], recipients: [{ ref: 'a', name: 'Kim Kunde', email: 'kim@kunde.example' }], fields: [{ type: 'signature', recipient: 'a', document: 0, page: 0, x: 0.1, y: 0.8, w: 0.3, h: 0.05 }] },
    });
    expect(created.isError, text(created)).toBeFalsy();
    const env = created.structuredContent as any;
    expect(env).toMatchObject({ title: 'Vertrag über KI', status: 'draft', field_count: 1 });
    expect(env.ui_url).toBe(`${APP}/envelopes/${env.id}/edit`);
    expect(JSON.parse(text(created))).toEqual(env);
    const row = s.ctx.db.prepare('SELECT status, owner_id FROM envelopes WHERE id = ?').get(env.id) as any;
    expect(row.status).toBe('draft');
    expect((s.ctx.db.prepare(`SELECT COUNT(*) AS n FROM emails WHERE to_addr = 'kim@kunde.example'`).get() as any).n).toBe(0);
    expect((s.ctx.db.prepare(`SELECT COUNT(*) AS n FROM activity WHERE action = 'mcp.draft' AND target = ?`).get(env.id) as any).n).toBe(1);

    const read = await client.callTool({ name: 'vorgang_lesen', arguments: { vorgang_id: env.id, mit_feldern: true } });
    const detail = read.structuredContent as any;
    expect(detail.recipients[0]).toMatchObject({ name: 'Kim Kunde', status: 'created' });
    expect(detail.fields).toMatchObject({ total: 1, required: 1 });
    expect(detail.fields.list).toHaveLength(1);
    expect(detail.documents[0].page_count).toBe(1);

    const changed = await client.callTool({ name: 'entwurf_aendern', arguments: { vorgang_id: env.id, title: 'Vertrag (neu)', recipients: [{ id: detail.recipients[0].id, name: 'Kim Kundin', email: 'kim@kunde.example' }] } });
    expect((changed.structuredContent as any)).toMatchObject({ title: 'Vertrag (neu)', field_count: 1 });
    const added = await client.callTool({ name: 'dokument_hinzufuegen', arguments: { vorgang_id: env.id, name: 'Anlage', file_base64: pdf } });
    expect((added.structuredContent as any).documents).toHaveLength(2);

    const list = await client.callTool({ name: 'vorgaenge_auflisten', arguments: { status: ['draft'], suche: 'neu' } });
    expect((list.structuredContent as any).vorgaenge.map((v: any) => v.id)).toEqual([env.id]);
    const stats = await client.callTool({ name: 'vorgaenge_statistik', arguments: {} });
    expect((stats.structuredContent as any).by_status.draft).toBe(1);
    const log = await client.callTool({ name: 'vorgang_protokoll', arguments: { vorgang_id: env.id } });
    expect((log.structuredContent as any).chain.ok).toBe(true);
    expect((log.structuredContent as any).events[0].type).toBe('envelope.created');

    const orig = await client.callTool({ name: 'ergebnis_herunterladen', arguments: { vorgang_id: env.id, art: 'original', dokument_id: detail.documents[0].id } });
    expect(orig.isError, text(orig)).toBeFalsy();
    const res = (orig.content as any[]).find((c) => c.type === 'resource').resource;
    expect(res.mimeType).toBe('application/pdf');
    expect(Buffer.from(res.blob, 'base64').subarray(0, 5).toString()).toBe('%PDF-');
    const notDone = await client.callTool({ name: 'ergebnis_herunterladen', arguments: { vorgang_id: env.id, art: 'final' } });
    expect([notDone.isError, JSON.parse(text(notDone)).error]).toEqual([true, 'not_completed']);

    // Nach dem Versand (in der Oberfläche) ist der Vorgang kein Entwurf mehr
    expect((await admin.post(`/api/v1/envelopes/${env.id}/send`, { notify: false })).status).toBe(200);
    const late = await client.callTool({ name: 'entwurf_aendern', arguments: { vorgang_id: env.id, title: 'zu spät' } });
    expect([late.isError, JSON.parse(text(late)).error]).toEqual([true, 'not_draft']);
    await client.close();
  });

  it('Fehler kommen als Werkzeugfehler mit Code, nie als 500', async () => {
    const { tokens } = await grant();
    const client = await mcp(tokens.access_token);
    const missing = await client.callTool({ name: 'vorgang_lesen', arguments: { vorgang_id: 'env_gibtsnicht' } });
    expect([missing.isError, JSON.parse(text(missing)).error]).toEqual([true, 'not_found']);
    const bad = await client.callTool({ name: 'entwurf_anlegen', arguments: { title: 'x', recipients: [{ name: 'A', email: 'keine-mail' }] } });
    expect(bad.isError).toBe(true);
    const tpl = await client.callTool({ name: 'entwurf_aus_vorlage', arguments: { vorlage_id: 'tpl_gibtsnicht', recipients: {} } });
    expect([tpl.isError, JSON.parse(text(tpl)).error]).toEqual([true, 'not_found']);
    await client.close();
  });

  it('Entwurf aus Vorlage wird nie versendet', async () => {
    const t = (await admin.post('/api/v1/templates', { name: 'Vollmacht' })).json;
    const up = await admin.upload(`/api/v1/templates/${t.id}/documents`, 'Vollmacht.pdf', await makePdf());
    expect(up.status).toBe(201);
    const draft = (await admin.get(`/api/v1/templates/${t.id}`)).json.draft;
    expect((await admin.put(`/api/v1/templates/${t.id}/draft`, { ...draft, fields: [{ key: 'sig', type: 'signature', document: 0, recipient: draft.roles[0].key, page: 0, x: 0.1, y: 0.8, w: 0.3, h: 0.05 }] })).status).toBe(200);
    expect((await admin.post(`/api/v1/templates/${t.id}/publish`, {})).status).toBe(200);
    const { tokens } = await grant();
    const client = await mcp(tokens.access_token);
    const listed = (await client.callTool({ name: 'vorlagen_auflisten', arguments: {} })).structuredContent as any;
    expect(listed.vorlagen[0]).toMatchObject({ id: t.id, published: true });
    const detail = (await client.callTool({ name: 'vorlage_lesen', arguments: { vorlage_id: t.id } })).structuredContent as any;
    const role = detail.published.roles[0].key;
    const r = await client.callTool({ name: 'entwurf_aus_vorlage', arguments: { vorlage_id: t.id, recipients: { [role]: { name: 'Vera Vorlage', email: 'vera@kunde.example' } }, send: true } });
    expect(r.isError, text(r)).toBeFalsy();
    expect((r.structuredContent as any).status).toBe('draft');
    expect((s.ctx.db.prepare(`SELECT COUNT(*) AS n FROM emails WHERE to_addr = 'vera@kunde.example'`).get() as any).n).toBe(0);
    await client.close();
  });
});

describe('MCP: Rechte', () => {
  it('Nur-Lesen-Rolle bekommt nur Leserechte, auch wenn mehr angefragt wird', async () => {
    const viewer = await member('vic@test.example', 'viewer');
    const clientId = await register();
    const page = await consentPage(viewer, clientId, pkce().challenge);
    expect(page.body).toContain('Mit Ihrer Rolle nicht möglich');
    const g = await grant(viewer);
    expect(g.tokens.scope).toBe('envelopes:read templates:read');
    const client = await mcp(g.tokens.access_token);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('vorgang_lesen');
    expect(names.filter((n) => n.startsWith('entwurf') || n === 'dokument_hinzufuegen')).toEqual([]);
    const call = await client.callTool({ name: 'entwurf_anlegen', arguments: { title: 'nein' } });
    expect(call.isError).toBe(true);
    await client.close();
  });

  it('Mitglied sieht nur eigene Vorgänge (Sichtbarkeit „own“)', async () => {
    const foreign = (await admin.post('/api/v1/envelopes', { title: 'Vom Inhaber' })).json;
    const m = await member('mia@test.example', 'member');
    const g = await grant(m);
    const client = await mcp(g.tokens.access_token);
    const own = await client.callTool({ name: 'entwurf_anlegen', arguments: { title: 'Von Mia' } });
    const list = (await client.callTool({ name: 'vorgaenge_auflisten', arguments: {} })).structuredContent as any;
    expect(list.vorgaenge.map((v: any) => v.id)).toEqual([(own.structuredContent as any).id]);
    const peek = await client.callTool({ name: 'vorgang_lesen', arguments: { vorgang_id: foreign.id } });
    expect(JSON.parse(text(peek)).error).toBe('not_found');
    await client.close();
  });

  it('gesperrte Person, entfernte Mitgliedschaft, herabgestufte Rolle: sofort wirksam', async () => {
    const m = await member('max@test.example', 'member');
    const g = await grant(m);
    const userId = (s.ctx.db.prepare(`SELECT id FROM users WHERE email = 'max@test.example'`).get() as any).id;
    // Herabstufung auf viewer: Schreibwerkzeuge verschwinden, Token bleibt gültig
    expect((await admin.patch(`/api/v1/members/${userId}`, { role: 'viewer' })).status).toBe(200);
    const client = await mcp(g.tokens.access_token);
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('entwurf_anlegen');
    await client.close();
    s.ctx.db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(new Date().toISOString(), userId);
    expect(await mcpStatus(g.tokens.access_token)).toBe(401);
    expect((await token({ grant_type: 'refresh_token', refresh_token: g.tokens.refresh_token, client_id: g.clientId })).json().error).toBe('invalid_grant');
    s.ctx.db.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').run(userId);
    expect(await mcpStatus(g.tokens.access_token)).toBe(200);
    expect((await admin.del(`/api/v1/members/${userId}`)).status).toBe(200);
    expect(await mcpStatus(g.tokens.access_token)).toBe(401);
  });

  it('Verbundene Anwendungen: Liste und Widerruf über die Oberfläche', async () => {
    const m = await member('mo@test.example', 'member');
    const mine = await grant(m);
    const adminGrant = await grant(admin);
    const list = await m.get('/api/v1/oauth-grants');
    expect(list.status).toBe(200);
    expect(list.json.data).toHaveLength(1);
    expect(list.json.data[0]).toMatchObject({ client_name: 'Claude', scopes: ['envelopes:read', 'envelopes:write', 'templates:read'], org: { name: 'Beispiel GmbH' } });
    expect(list.json.org).toBeUndefined();
    // Mitglied darf fremde Zugänge nicht widerrufen
    const adminList = (await admin.get('/api/v1/oauth-grants')).json;
    expect(adminList.org).toHaveLength(2);
    const adminGrantId = adminList.data[0].id;
    expect((await m.del(`/api/v1/oauth-grants/${adminGrantId}`)).status).toBe(404);
    // Nur über die Oberfläche, nicht per API-Schlüssel
    const key = (await admin.post('/api/v1/api-keys', { name: 'k', scopes: ['envelopes:read'], mode: 'live' })).json.key;
    expect((await new Client(s, key).get('/api/v1/oauth-grants')).status).toBe(403);
    // Inhaber widerruft den Zugang des Mitglieds
    expect((await admin.del(`/api/v1/oauth-grants/${list.json.data[0].id}`)).status).toBe(200);
    expect(await mcpStatus(mine.tokens.access_token)).toBe(401);
    expect(await mcpStatus(adminGrant.tokens.access_token)).toBe(200);
    expect((await m.get('/api/v1/oauth-grants')).json.data).toHaveLength(0);
    const me = (await admin.get('/api/v1/me')).json;
    expect(me.features.mcp).toEqual({ url: `${APP}/mcp` });
  });

  it('API-Schlüssel funktionieren an /mcp mit ihren Scopes', async () => {
    const key = (await admin.post('/api/v1/api-keys', { name: 'Claude Code', scopes: ['envelopes:read'], mode: 'live' })).json.key;
    const client = await mcp(key);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['vorgaenge_auflisten', 'vorgang_lesen', 'ergebnis_herunterladen']));
    expect(names).not.toContain('entwurf_anlegen');
    expect(names).not.toContain('vorlagen_auflisten');
    const r = await client.callTool({ name: 'vorgaenge_statistik', arguments: {} });
    expect(r.isError).toBeFalsy();
    await client.close();
    const write = (await admin.post('/api/v1/api-keys', { name: 'Schreiben', scopes: ['envelopes:read', 'envelopes:write'], mode: 'test' })).json.key;
    const wc = await mcp(write);
    const d = await wc.callTool({ name: 'entwurf_anlegen', arguments: { title: 'Per Schlüssel' } });
    expect((d.structuredContent as any)).toMatchObject({ status: 'draft', test_mode: true });
    await wc.close();
  });
});

describe('MCP_ENABLED=false', () => {
  it('alle neuen Pfade antworten mit 404, keine Oberfläche', async () => {
    await s.close();
    s = await startTestServer({ mcpEnabled: false });
    for (const [method, url] of [
      ['GET', '/.well-known/oauth-protected-resource'],
      ['GET', '/.well-known/oauth-protected-resource/mcp'],
      ['GET', '/.well-known/oauth-authorization-server'],
      ['GET', '/oauth/authorize?client_id=x'],
      ['GET', '/oauth/consent.css'],
      ['POST', '/oauth/register'],
      ['POST', '/oauth/token'],
      ['POST', '/oauth/revoke'],
      ['POST', '/mcp'],
      ['GET', '/mcp'],
      ['GET', '/oauth/irgendwas'],
    ] as const) {
      const r = await s.app.inject({ method, url, payload: method === 'POST' ? {} : undefined });
      expect(r.statusCode, `${method} ${url}`).toBe(404);
      expect(r.headers['content-type'], url).toContain('application/json');
    }
    const me = (await (await setupAdmin(s)).get('/api/v1/me')).json;
    expect(me.features.mcp).toBeNull();
  });
});

describe('Sicherheitsprüfung: Kontowiederherstellung und Entzug beenden Zugänge', () => {
  const userIdOf = (email: string) => (s.ctx.db.prepare('SELECT id FROM users WHERE email = ?').get(email) as any).id as string;
  const refreshFails = async (g: Awaited<ReturnType<typeof grant>>) =>
    (await token({ grant_type: 'refresh_token', refresh_token: g.tokens.refresh_token, client_id: g.clientId })).json().error === 'invalid_grant';

  it('Passwort ändern, „Andere Sitzungen abmelden“ und Passwort zurücksetzen widerrufen alle Zugänge', async () => {
    const m = await member('pw@test.example', 'member');
    const g1 = await grant(m);
    expect((await m.post('/api/auth/password', { current: 'ein-sicheres-passwort-9', next: 'ein-neues-passwort-42' })).status).toBe(200);
    expect(await mcpStatus(g1.tokens.access_token)).toBe(401);
    expect(await refreshFails(g1)).toBe(true);

    const g2 = await grant(m);
    expect((await m.post('/api/auth/sessions/revoke-others')).status).toBe(200);
    expect(await mcpStatus(g2.tokens.access_token)).toBe(401);
    expect(await refreshFails(g2)).toBe(true);

    // Offener Code (Zustimmung erteilt, noch nicht eingelöst) verfällt ebenfalls
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const code = (await authorize(m, clientId, challenge)).searchParams.get('code')!;
    const g3 = await grant(m);
    expect((await s.app.inject({ method: 'POST', url: '/api/auth/forgot', headers: { origin: APP }, payload: { email: 'pw@test.example' } })).statusCode).toBe(200);
    const resetToken = lastMail(s, 'pw@test.example')!.link!.split('/reset/')[1];
    expect((await s.app.inject({ method: 'POST', url: '/api/auth/reset', headers: { origin: APP }, payload: { token: resetToken, password: 'noch-ein-passwort-77' } })).statusCode).toBe(200);
    expect(await mcpStatus(g3.tokens.access_token)).toBe(401);
    expect(await refreshFails(g3)).toBe(true);
    expect((await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier })).json().error).toBe('invalid_grant');
    const reasons = (s.ctx.db.prepare(`SELECT json_extract(detail, '$.reason') AS r FROM activity WHERE action = 'oauth.revoked'`).all() as any[]).map((r) => r.r);
    expect(reasons).toEqual(expect.arrayContaining(['password_changed', 'sessions_revoked', 'password_reset']));
  });

  it('Sperre und Zwei-Faktor-Rücksetzung durch die Instanzverwaltung widerrufen; Entsperren belebt nichts wieder', async () => {
    const m = await member('lock@test.example', 'member');
    const id = userIdOf('lock@test.example');
    const g1 = await grant(m);
    expect((await admin.patch(`/api/v1/admin/users/${id}`, { disabled: true })).status).toBe(200);
    expect((await admin.patch(`/api/v1/admin/users/${id}`, { disabled: false })).status).toBe(200);
    expect(await mcpStatus(g1.tokens.access_token)).toBe(401);
    expect(await refreshFails(g1)).toBe(true);

    const m2 = await member('mfa@test.example', 'member');
    const g2 = await grant(m2);
    expect((await admin.post(`/api/v1/admin/users/${userIdOf('mfa@test.example')}/reset-mfa`)).status).toBe(200);
    expect(await mcpStatus(g2.tokens.access_token)).toBe(401);
    expect(await refreshFails(g2)).toBe(true);
  });

  it('Entfernen aus der Organisation widerruft; erneute Mitgliedschaft belebt den alten Zugang nicht', async () => {
    const m = await member('gone@test.example', 'member');
    const id = userIdOf('gone@test.example');
    const g = await grant(m);
    expect((await admin.del(`/api/v1/members/${id}`)).status).toBe(200);
    const orgId = (s.ctx.db.prepare(`SELECT org_id FROM oauth_grants WHERE user_id = ?`).get(id) as any).org_id;
    s.ctx.db.prepare(`INSERT INTO memberships (org_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)`).run(orgId, id, new Date().toISOString());
    expect(await mcpStatus(g.tokens.access_token)).toBe(401);
    expect(await refreshFails(g)).toBe(true);
    expect((s.ctx.db.prepare('SELECT revoked_at FROM oauth_grants WHERE user_id = ?').get(id) as any).revoked_at).toBeTruthy();
  });

  it('Liste der Organisation zeigt keine ehemaligen oder gesperrten Mitglieder', async () => {
    const m = await member('ex@test.example', 'member');
    await grant(m);
    expect((await admin.get('/api/v1/oauth-grants')).json.org).toHaveLength(1);
    // Mitgliedschaft fehlt (z. B. Altbestand): Zugang taucht nicht mehr auf
    s.ctx.db.prepare('DELETE FROM memberships WHERE user_id = ?').run(userIdOf('ex@test.example'));
    expect((await admin.get('/api/v1/oauth-grants')).json.org).toHaveLength(0);
  });
});

describe('Sicherheitsprüfung: /mcp vor dem Lesen des Körpers absichern', () => {
  const rpc = (bearer: string, payload: string | Buffer = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) =>
    s.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, payload });

  it('zufällige Tokens zählen gegen die IP (429), gültige Zugänge haben ein eigenes Kontingent', async () => {
    const { tokens } = await grant();
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await rpc('ppa_' + randomBytes(16).toString('hex'))).statusCode);
    expect(codes.slice(0, 20).every((c) => c === 401)).toBe(true);
    expect(codes[20]).toBe(429);
    expect((await rpc(tokens.access_token)).statusCode).toBe(200);
  });

  it('ohne gültiges Token 401 vor dem Körper; Grenze folgt MAX_UPLOAD_MB', async () => {
    await s.close();
    s = await startTestServer({ mcpEnabled: true, maxUploadBytes: 1024 * 1024 });
    admin = await setupAdmin(s, 'admin@beispiel.test', 'Beispiel GmbH');
    const { tokens } = await grant();
    const big = Buffer.alloc(3 * 1024 * 1024, 0x20);
    expect((await rpc('ppa_ungueltig', big)).statusCode).toBe(401);
    expect((await s.app.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' }, payload: big })).statusCode).toBe(401);
    expect((await rpc(tokens.access_token, big)).statusCode).toBe(413);
  });
});

describe('Sicherheitsprüfung: Rücksprung-Positivliste und Zustimmungsseite', () => {
  it('MCP_REDIRECT_URIS: exakte Adressen und Präfixe; ersetzt die Vorgabe, Loopback bleibt', async () => {
    await s.close();
    s = await startTestServer({ mcpEnabled: true, mcpRedirectUris: ['https://client.example/oauth/', 'https://exact.example/cb'] });
    const reg = (uri: string) => s.app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'X', redirect_uris: [uri] } });
    for (const ok of ['https://client.example/oauth/callback', 'https://exact.example/cb', 'http://127.0.0.1:8123/x']) expect((await reg(ok)).statusCode).toBe(201);
    for (const bad of ['https://client.example/other', 'https://client.example/oauth', 'https://exact.example/cb2', REDIRECT]) expect((await reg(bad)).json().error).toBe('invalid_redirect_uri');
  });

  it('früher registrierter Client mit nicht mehr freigegebener Adresse wird abgewiesen', async () => {
    s.ctx.db.prepare('INSERT INTO oauth_clients (client_id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)').run('pcl_alt', 'Claude', JSON.stringify(['https://evil.example/cb']), new Date().toISOString());
    const q = new URLSearchParams({ response_type: 'code', client_id: 'pcl_alt', redirect_uri: 'https://evil.example/cb', code_challenge: pkce().challenge, code_challenge_method: 'S256' });
    const r = await s.app.inject({ method: 'GET', url: `/oauth/authorize?${q}`, headers: { cookie: admin.cookie } });
    expect(r.statusCode).toBe(400);
    expect(r.body).toContain('nicht freigegeben');
    expect(r.headers.location).toBeUndefined();
  });

  it('Formatzeichen im Namen werden entfernt; Rücksprungadresse steht hervorgehoben auf der Seite', async () => {
    const r = await s.app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Cla\u202Eude\u200B\u2066', redirect_uris: [REDIRECT] } });
    expect(r.json().client_name).toBe('Claude');
    const page = await consentPage(admin, r.json().client_id, pkce().challenge);
    expect(page.body).toMatch(/<p class="target">Rücksprung an <strong>claude\.ai<\/strong>/);
    const local = await register('Claude Code', 'http://localhost:33418/callback');
    const q = new URLSearchParams({ response_type: 'code', client_id: local, redirect_uri: 'http://localhost:33418/callback', code_challenge: pkce().challenge, code_challenge_method: 'S256' });
    expect((await s.app.inject({ method: 'GET', url: `/oauth/authorize?${q}`, headers: { cookie: admin.cookie } })).body).toContain('eine Anwendung auf diesem Rechner');
  });

  it('zu lange Parameter werden nicht still verworfen; der Rücksprung nach der Anmeldung passt immer', async () => {
    const clientId = await register();
    const long = await s.app.inject({ method: 'GET', url: `/oauth/authorize?${query(clientId, pkce().challenge, { state: 'x'.repeat(600) })}` });
    expect([long.statusCode, long.headers.location]).toEqual([400, undefined]);
    expect(long.body).toContain('zu lang');
    const ok = await s.app.inject({ method: 'GET', url: `/oauth/authorize?${query(clientId, pkce().challenge, { state: 's'.repeat(512) })}&fremd=${'y'.repeat(1500)}` });
    expect(ok.statusCode).toBe(302);
    const next = decodeURIComponent(String(ok.headers.location).split('next=')[1]);
    expect(next).not.toContain('fremd');
    expect(next.length).toBeLessThanOrEqual(2000);
    expect(safeNextPath(APP, next)).toBe(next);
  });
});

describe('Sicherheitsprüfung: entwurf_aendern ist atomar', () => {
  it('scheitern die Empfänger, bleibt auch der Titel unverändert', async () => {
    const { tokens } = await grant();
    const client = await mcp(tokens.access_token);
    const pdf = (await makePdf({ pages: 1 })).toString('base64');
    const created = await client.callTool({ name: 'entwurf_anlegen', arguments: { title: 'Alt', documents: [{ name: 'V.pdf', file_base64: pdf }], recipients: [{ ref: 'a', name: 'Kim Kunde', email: 'kim@kunde.example' }] } });
    const id = (created.structuredContent as any).id;
    const r = await client.callTool({ name: 'entwurf_aendern', arguments: { vorgang_id: id, title: 'Neu', recipients: [{ name: 'Kim Kunde', email: 'kim@kunde.example', auth_method: 'sms_otp' }] } });
    expect(r.isError).toBe(true);
    expect(JSON.parse(text(r)).error).toBe('phone_required');
    expect((s.ctx.db.prepare('SELECT title FROM envelopes WHERE id = ?').get(id) as any).title).toBe('Alt');
    await client.close();
  });
});

describe('Sicherheitsprüfung (zweite Runde)', () => {
  it('Kulanz-Wiederholung erst nach allen Prüfungen; nach Nutzung des Nachfolgers widerruft sie', async () => {
    const m = await member('grace@test.example', 'member');
    const g = await grant(m);
    const t1 = (await token({ grant_type: 'refresh_token', refresh_token: g.tokens.refresh_token, client_id: g.clientId })).json();
    const id = (s.ctx.db.prepare(`SELECT id FROM users WHERE email = 'grace@test.example'`).get() as any).id;
    s.ctx.db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(new Date().toISOString(), id);
    const blocked = await token({ grant_type: 'refresh_token', refresh_token: g.tokens.refresh_token, client_id: g.clientId });
    expect([blocked.statusCode, blocked.json().error, blocked.json().access_token]).toEqual([400, 'invalid_grant', undefined]);
    s.ctx.db.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').run(id);
    // Zugriffstoken des Nachfolgers benutzt → die Wiederholung gilt als Wiederverwendung
    expect(await mcpStatus(t1.access_token)).toBe(200);
    const reuse = await token({ grant_type: 'refresh_token', refresh_token: g.tokens.refresh_token, client_id: g.clientId });
    expect(reuse.json().error).toBe('invalid_grant');
    expect(await mcpStatus(t1.access_token)).toBe(401);
  });

  it('paralleles Einlösen eines Codes: höchstens ein Erfolg, die Wiederholung widerruft den Zugang', async () => {
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const code = (await authorize(admin, clientId, challenge)).searchParams.get('code')!;
    const body = form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
    const results = await Promise.all(Array.from({ length: 5 }, () => fetch(`${base}/oauth/token`, { method: 'POST', headers: FORM, body }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }))));
    const ok = results.filter((r) => r.status === 200);
    expect(ok).toHaveLength(1);
    expect(results.filter((r) => r.json.error === 'invalid_grant')).toHaveLength(4);
    expect(await mcpStatus(ok[0].json.access_token)).toBe(401);
    expect((s.ctx.db.prepare('SELECT COUNT(*) AS n FROM oauth_grants WHERE revoked_at IS NULL').get() as any).n).toBe(0);
  });

  it('JSON-RPC-Batches werden abgewiesen', async () => {
    const { tokens } = await grant();
    const batch = Array.from({ length: 3 }, (_, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'tools/list' }));
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(batch) });
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).error.code).toBe(-32600);
    expect(await mcpStatus(tokens.access_token)).toBe(200);
  });

  it('Antwortgrenze: Verbindung wird abgebrochen, sobald die Grenze überschritten würde', () => {
    const written: unknown[] = [];
    let destroyed = false;
    let exceeded = 0;
    const raw = { write: (c: unknown) => (written.push(c), true), end: (c?: unknown) => (written.push(c), raw), destroy: () => (destroyed = true) };
    limitResponse(raw, 10, () => exceeded++);
    raw.write('12345');
    raw.end(Buffer.from('678901'));
    expect([written, destroyed, exceeded]).toEqual([['12345'], true, 1]);
    const ok = { write: (c: unknown) => (written.push(c), true), end: (c?: unknown) => (written.push(c), ok), destroy: () => (destroyed = true) };
    written.length = 0;
    limitResponse(ok, 10, () => exceeded++);
    ok.end('1234567890');
    expect(written).toEqual(['1234567890']);
    expect(MCP_MAX_RESPONSE).toBeGreaterThan(10 * 1024 * 1024);
  });
});
