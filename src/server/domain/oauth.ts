// OAuth 2.1 für den MCP-Server (/mcp): KI-Assistenten wie Claude verbinden sich ohne API-Schlüssel.
// Öffentliche Clients per dynamischer Registrierung (RFC 7591), PKCE nur S256 (RFC 7636), Zustimmung über die
// normale Paraph-Anmeldung (lokal + TOTP oder OIDC). Ein Zugang (Grant) gehört genau einer Person in genau einer
// Organisation; wirksam ist bei jedem Aufruf die aktuelle Rolle geschnitten mit den erteilten Berechtigungen.
// Codes und Tokens liegen nur als SHA-256 in der Datenbank.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Ctx } from '../context.js';
import { tx } from '../db/index.js';
import { hashToken, hmacHex, id, openString, safeEqual, sealString, secretToken } from '../lib/crypto.js';
import { roleAllowsScope, type Principal, type Role, type Scope } from './authz.js';
import { logActivity } from './users.js';

/** Berechtigungen, die ein MCP-Client anfragen kann. `offline_access` wird akzeptiert und ignoriert (Refresh gibt es immer). */
export const MCP_SCOPES = ['envelopes:read', 'envelopes:write', 'templates:read'] as const satisfies readonly Scope[];
export type McpScope = (typeof MCP_SCOPES)[number];
const IGNORED_SCOPES = new Set(['offline_access']);

export const CODE_TTL_MS = 10 * 60_000;
export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_MS = 30 * 86_400_000;
/** Registrierte Clients ohne Zugang und ohne Nutzung werden nach 30 Tagen gelöscht. */
export const CLIENT_IDLE_MS = 30 * 86_400_000;
/** Kulanz für Wiederholungen nach Netzfehlern: dasselbe Refresh-Token liefert so lange dasselbe Nachfolger-Paar. */
export const REFRESH_GRACE_MS = 30_000;
export const ACCESS_PREFIX = 'ppa_';
export const REFRESH_PREFIX = 'ppr_';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** Fehler im OAuth-Format: `{ error, error_description }`. */
export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export function verifyPkce(verifier: string, challenge: string): boolean {
  if (!VERIFIER.test(verifier) || !CHALLENGE.test(challenge)) return false;
  const expected = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const given = Buffer.from(challenge);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Lokale Anwendung (Claude Code, Desktop-Clients): `http://localhost|127.0.0.1|[::1]`, beliebiger Port und Pfad. */
export function isLoopbackRedirect(uri: string) {
  try {
    const url = new URL(uri);
    return url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Rücksprungadressen: Loopback immer, sonst nur `https://…` aus der Positivliste (MCP_REDIRECT_URIS). Ein Eintrag ist eine
 * exakte URI oder, wenn er auf „/“ endet, ein Präfix auf derselben Herkunft. Ohne Fragment und Zugangsdaten; https-Adressen
 * müssen in Normalform vorliegen (keine Punktsegmente, Großschreibung o. Ä., die erst der Browser auflöst).
 * Grund: Per DCR kann sich jeder als „Claude“ registrieren – ohne Liste ginge der Code an eine beliebige Adresse (Phishing).
 */
export function redirectUriAllowed(uri: string, allow: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password || uri.includes('#')) return false;
  if (isLoopbackRedirect(uri)) return true;
  if (url.protocol !== 'https:' || url.href !== uri) return false;
  return allow.some((entry) => {
    let e: URL;
    try {
      e = new URL(entry);
    } catch {
      return false;
    }
    if (e.protocol !== 'https:' || e.hash || e.username || e.password) return false;
    return entry.endsWith('/') ? url.origin === e.origin && url.href.startsWith(e.href) : url.href === e.href;
  });
}

export interface AuthorizeParams {
  response_type?: string;
  client_id?: string;
  redirect_uri?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  state?: string;
  scope?: string;
  resource?: string;
}
export const AUTHORIZE_KEYS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'] as const;

export interface OAuthClientRow {
  client_id: string;
  name: string;
  redirect_uris: string[];
}

export interface CheckedAuthorize {
  client: OAuthClientRow;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  state: string | undefined;
  scopes: McpScope[];
  resource: string | undefined;
}

/**
 * `fatal`: Client oder Rücksprungadresse stimmen nicht. `redirect`: Fehler, den man an die (registrierte) Rücksprungadresse
 * melden könnte. Die Routen leiten Fehler trotzdem nie weiter, sondern zeigen eine Fehlerseite: Per DCR kann jeder eine
 * beliebige https-Adresse registrieren, die Instanz würde sonst zur offenen Weiterleitung (RFC 9700, 4.11.1).
 */
export type AuthorizeCheck = ({ ok: true } & CheckedAuthorize) | { ok: false; fatal: true; message: string } | { ok: false; fatal: false; redirect: string; message: string };

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

const iso = (ms: number) => new Date(ms).toISOString();

export function resourceUrl(ctx: Ctx) {
  return `${ctx.cfg.appUrl}/mcp`;
}

function resourceAllowed(ctx: Ctx, r: string) {
  return r === resourceUrl(ctx) || r === ctx.cfg.appUrl || r === `${ctx.cfg.appUrl}/`;
}

function withParams(base: string, params: Record<string, string | undefined>) {
  const url = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.href;
}

/** Zerlegt `scope`; leer = alle MCP-Berechtigungen. Unbekannte Werte → null. */
export function parseScopes(raw: string | undefined): McpScope[] | null {
  const parts = (raw ?? '').split(/\s+/).filter((s) => s && !IGNORED_SCOPES.has(s));
  if (!parts.length) return [...MCP_SCOPES];
  if (parts.some((s) => !(MCP_SCOPES as readonly string[]).includes(s))) return null;
  return MCP_SCOPES.filter((s) => parts.includes(s));
}

/** Was die Rolle von den angefragten Berechtigungen tatsächlich vergeben darf. */
export function grantableScopes(role: Role, requested: readonly McpScope[]): McpScope[] {
  return requested.filter((s) => roleAllowsScope(role, s));
}

// ───────────────────────────── Registrierung ─────────────────────────────

export function registerClient(ctx: Ctx, input: Record<string, unknown>) {
  const uris = input.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every((u): u is string => typeof u === 'string' && u.length <= 500)) {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uris: 1 bis 10 Adressen');
  }
  if (uris.some((u) => !redirectUriAllowed(u, ctx.cfg.mcpRedirectUris))) {
    throw new OAuthError('invalid_redirect_uri', 'Diese Rücksprungadresse ist hier nicht freigegeben. Erlaubt sind die in MCP_REDIRECT_URIS eingetragenen Adressen und http://localhost bzw. http://127.0.0.1.');
  }
  if (input.token_endpoint_auth_method !== undefined && input.token_endpoint_auth_method !== 'none') throw new OAuthError('invalid_client_metadata', 'Nur öffentliche Clients (token_endpoint_auth_method none)');
  if (input.grant_types !== undefined && (!Array.isArray(input.grant_types) || input.grant_types.some((g) => g !== 'authorization_code' && g !== 'refresh_token'))) {
    throw new OAuthError('invalid_client_metadata', 'grant_types: nur authorization_code und refresh_token');
  }
  if (input.response_types !== undefined && (!Array.isArray(input.response_types) || input.response_types.some((r) => r !== 'code'))) throw new OAuthError('invalid_client_metadata', 'response_types: nur code');
  // Steuer- und Formatzeichen raus (u. a. Bidi-Umkehr, unsichtbare Trenner); der Name erscheint auf der Zustimmungsseite
  // (dort zusätzlich HTML-maskiert und mit der Rücksprungadresse daneben)
  const raw = typeof input.client_name === 'string' ? input.client_name : '';
  const name = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 100) || 'MCP-Client';
  const t = ctx.now().getTime();
  const clientId = id('pcl');
  const unique = [...new Set(uris)];
  ctx.db.prepare('INSERT INTO oauth_clients (client_id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)').run(clientId, name, JSON.stringify(unique), iso(t));
  return {
    client_id: clientId,
    client_name: name,
    redirect_uris: unique,
    token_endpoint_auth_method: 'none' as const,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    client_id_issued_at: Math.floor(t / 1000),
  };
}

function getClient(ctx: Ctx, clientId: string): OAuthClientRow | undefined {
  const r = ctx.db.prepare('SELECT client_id, name, redirect_uris FROM oauth_clients WHERE client_id = ?').get(clientId) as any;
  return r ? { client_id: r.client_id, name: r.name, redirect_uris: JSON.parse(r.redirect_uris) } : undefined;
}

// ───────────────────────────── Autorisierung ─────────────────────────────

export function checkAuthorize(ctx: Ctx, p: AuthorizeParams): AuthorizeCheck {
  const client = p.client_id ? getClient(ctx, p.client_id) : undefined;
  if (!client) return { ok: false, fatal: true, message: 'Unbekannte Anwendung. Bitte die Verbindung in der Anwendung neu einrichten.' };
  if (!p.redirect_uri || !client.redirect_uris.includes(p.redirect_uri)) return { ok: false, fatal: true, message: 'Die Rücksprungadresse ist für diese Anwendung nicht registriert.' };
  // Positivliste auch hier: gilt für früher registrierte Clients, wenn MCP_REDIRECT_URIS enger gefasst wurde
  if (!redirectUriAllowed(p.redirect_uri, ctx.cfg.mcpRedirectUris)) return { ok: false, fatal: true, message: 'Die Rücksprungadresse dieser Anwendung ist hier nicht freigegeben.' };
  const back = (error: string, description: string): AuthorizeCheck => ({ ok: false, fatal: false, message: description, redirect: withParams(p.redirect_uri!, { error, error_description: description, state: p.state, iss: ctx.cfg.appUrl }) });
  if (p.response_type !== 'code') return back('unsupported_response_type', 'Nur response_type=code');
  if (p.code_challenge_method !== 'S256' || !p.code_challenge || !CHALLENGE.test(p.code_challenge)) return back('invalid_request', 'PKCE mit S256 ist Pflicht');
  const scopes = parseScopes(p.scope);
  if (!scopes) return back('invalid_scope', `Erlaubt sind: ${MCP_SCOPES.join(' ')}`);
  if (p.resource !== undefined && !resourceAllowed(ctx, p.resource)) return back('invalid_target', 'Unbekannte Ressource');
  return { ok: true, client, client_id: client.client_id, redirect_uri: p.redirect_uri, code_challenge: p.code_challenge, state: p.state, scopes, resource: p.resource };
}

/** CSRF-Feld der Zustimmungsseite: HMAC mit Serverschlüssel, gebunden an Sitzung, Client, Rücksprung, Challenge, Scopes und State. */
export function consentCsrf(ctx: Ctx, sessionIdHash: string, c: CheckedAuthorize) {
  return hmacHex(ctx.keys.session, ['oauth-consent', sessionIdHash, c.client_id, c.redirect_uri, c.code_challenge, c.scopes.join(' '), c.state ?? '', c.resource ?? ''].join('\u0000'));
}

export function consentCsrfOk(ctx: Ctx, sessionIdHash: string, c: CheckedAuthorize, given: string) {
  return !!given && safeEqual(given, consentCsrf(ctx, sessionIdHash, c));
}

/** Zustimmung: Code für (Person, Organisation, erteilte Berechtigungen). Liefert die Rücksprung-URL. */
export function approve(ctx: Ctx, p: Principal & { kind: 'user' }, c: CheckedAuthorize) {
  const scopes = grantableScopes(p.role, c.scopes);
  if (!scopes.length) throw new OAuthError('access_denied', 'Keine der angefragten Berechtigungen ist für diese Rolle möglich.', 403);
  const t = ctx.now().getTime();
  const code = secretToken(32);
  ctx.db
    .prepare('INSERT INTO oauth_codes (code_hash, client_id, user_id, org_id, redirect_uri, code_challenge, scopes, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(hashToken(code), c.client_id, p.userId, p.orgId, c.redirect_uri, c.code_challenge, JSON.stringify(scopes), c.resource ?? null, iso(t + CODE_TTL_MS));
  logActivity(ctx, { orgId: p.orgId, userId: p.userId }, 'oauth.consent', c.client_id, { client: c.client.name, scopes });
  return withParams(c.redirect_uri, { code, state: c.state, iss: ctx.cfg.appUrl });
}

export function deny(ctx: Ctx, c: CheckedAuthorize) {
  return withParams(c.redirect_uri, { error: 'access_denied', state: c.state, iss: ctx.cfg.appUrl });
}

// ───────────────────────────── Tokens ─────────────────────────────

/** Aktuelle Mitgliedschaft einer aktiven Person (null: gesperrt oder nicht mehr Mitglied). */
function membership(ctx: Ctx, userId: string, orgId: string) {
  return ctx.db
    .prepare('SELECT m.role, u.name, u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.user_id = ? AND m.org_id = ? AND u.disabled_at IS NULL')
    .get(userId, orgId) as { role: Role; name: string; email: string } | undefined;
}

function grantRow(ctx: Ctx, grantId: string) {
  return ctx.db.prepare('SELECT * FROM oauth_grants WHERE id = ?').get(grantId) as any;
}

function issueTokens(ctx: Ctx, grantId: string, scopes: string[], t: number): TokenResponse {
  const access = ACCESS_PREFIX + secretToken(32);
  const refresh = REFRESH_PREFIX + secretToken(32);
  const ins = ctx.db.prepare('INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at, created_at) VALUES (?, ?, ?, ?, ?)');
  ins.run(hashToken(access), grantId, 'access', iso(t + ACCESS_TTL_S * 1000), iso(t));
  ins.run(hashToken(refresh), grantId, 'refresh', iso(t + REFRESH_TTL_MS), iso(t));
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopes.join(' ') };
}

/** Widerruf eines Zugangs samt aller Tokens. */
export function revokeGrant(ctx: Ctx, grantId: string, by?: { orgId: string; userId: string | null; reason: string }) {
  tx(ctx.db, () => {
    const r = ctx.db.prepare('UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(ctx.now().toISOString(), grantId);
    ctx.db.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(grantId);
    if (r.changes && by) logActivity(ctx, { orgId: by.orgId, userId: by.userId }, 'oauth.revoked', grantId, { reason: by.reason });
  });
}

/**
 * Alle Zugänge einer Person widerrufen (optional nur in einer Organisation), samt Tokens und offener Codes.
 * Aufgerufen bei Passwortänderung und -rücksetzung, „Andere Sitzungen abmelden“, Sperre, Zwei-Faktor-Rücksetzung und
 * Entfernen aus der Organisation: Ein Zugang soll eine Kontowiederherstellung nicht überleben.
 */
export function revokeUserGrants(ctx: Ctx, userId: string, opts: { orgId?: string; reason: string; actorId?: string | null }) {
  const byOrg = opts.orgId ? ' AND org_id = ?' : '';
  const args = opts.orgId ? [userId, opts.orgId] : [userId];
  return tx(ctx.db, () => {
    const grants = ctx.db.prepare(`SELECT id, org_id FROM oauth_grants WHERE user_id = ?${byOrg} AND revoked_at IS NULL`).all(...args) as { id: string; org_id: string }[];
    const now = ctx.now().toISOString();
    for (const g of grants) {
      ctx.db.prepare('UPDATE oauth_grants SET revoked_at = ? WHERE id = ?').run(now, g.id);
      ctx.db.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(g.id);
      logActivity(ctx, { orgId: g.org_id, userId: opts.actorId === undefined ? userId : opts.actorId }, 'oauth.revoked', g.id, { reason: opts.reason });
    }
    // Noch nicht eingelöste Codes verfallen ebenfalls
    ctx.db.prepare(`DELETE FROM oauth_codes WHERE user_id = ?${byOrg} AND used_at IS NULL`).run(...args);
    return grants.length;
  });
}

type Outcome = { ok: true; tokens: TokenResponse } | { ok: false; error: OAuthError; revoke?: { grantId: string; orgId: string; userId: string; reason: string } };

/** Führt die Prüfung in einer Transaktion aus, die auch im Fehlerfall festgeschrieben wird (verbrauchter Code, Rotation). */
function settle(ctx: Ctx, fn: () => Outcome): TokenResponse {
  const r = tx(ctx.db, fn);
  if (r.ok) return r.tokens;
  if (r.revoke) revokeGrant(ctx, r.revoke.grantId, { orgId: r.revoke.orgId, userId: r.revoke.userId, reason: r.revoke.reason });
  throw r.error;
}

const bad = (code: string, msg: string): Outcome => ({ ok: false, error: new OAuthError(code, msg) });

function resourceMismatch(ctx: Ctx, given: string | undefined, bound: string | null) {
  return given !== undefined && (!resourceAllowed(ctx, given) || (!!bound && bound !== given));
}

export function exchangeCode(ctx: Ctx, p: { code?: string; redirect_uri?: string; client_id?: string; code_verifier?: string; resource?: string }): TokenResponse {
  if (!p.code || !p.redirect_uri || !p.client_id || !p.code_verifier) throw new OAuthError('invalid_request', 'code, redirect_uri, client_id und code_verifier sind Pflicht');
  const hash = hashToken(p.code);
  const t = ctx.now().getTime();
  return settle(ctx, () => {
    const code = ctx.db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(hash) as any;
    if (!code) return bad('invalid_grant', 'Unbekannter Code');
    if (code.used_at) {
      // Zweites Einlösen: Code womöglich abgefangen – alles aus diesem Code widerrufen (RFC 6749, 4.1.2)
      return { ok: false, error: new OAuthError('invalid_grant', 'Code bereits eingelöst'), revoke: code.grant_id ? { grantId: code.grant_id, orgId: code.org_id, userId: code.user_id, reason: 'code_replay' } : undefined };
    }
    // Ein Fehlversuch verbraucht den Code: kein Durchprobieren von Verifiern
    ctx.db.prepare('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?').run(iso(t), hash);
    if (new Date(code.expires_at).getTime() <= t) return bad('invalid_grant', 'Code abgelaufen');
    if (code.client_id !== p.client_id || code.redirect_uri !== p.redirect_uri) return bad('invalid_grant', 'Code gehört zu einer anderen Anwendung');
    if (!verifyPkce(p.code_verifier!, code.code_challenge)) return bad('invalid_grant', 'PKCE-Prüfung fehlgeschlagen');
    if (resourceMismatch(ctx, p.resource, code.resource)) return bad('invalid_target', 'Die Ressource passt nicht zu diesem Code.');
    if (!membership(ctx, code.user_id, code.org_id)) return bad('invalid_grant', 'Konto gesperrt oder nicht mehr Mitglied');
    const client = getClient(ctx, code.client_id);
    if (!client) return bad('invalid_grant', 'Anwendung unbekannt');
    const grantId = id('grt');
    const scopes = JSON.parse(code.scopes) as string[];
    ctx.db
      .prepare('INSERT INTO oauth_grants (id, client_id, client_name, user_id, org_id, scopes, resource, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(grantId, client.client_id, client.name, code.user_id, code.org_id, code.scopes, code.resource ?? p.resource ?? null, iso(t));
    ctx.db.prepare('UPDATE oauth_codes SET grant_id = ? WHERE code_hash = ?').run(grantId, hash);
    ctx.db.prepare('UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?').run(iso(t), client.client_id);
    logActivity(ctx, { orgId: code.org_id, userId: code.user_id }, 'oauth.connected', grantId, { client: client.name, scopes });
    return { ok: true, tokens: issueTokens(ctx, grantId, scopes, t) };
  });
}

const successorAad = (hash: string) => 'oauth-successor:' + hash;

export function refresh(ctx: Ctx, p: { refresh_token?: string; client_id?: string; resource?: string }): TokenResponse {
  if (!p.refresh_token || !p.client_id) throw new OAuthError('invalid_request', 'refresh_token und client_id sind Pflicht');
  const hash = hashToken(p.refresh_token);
  const t = ctx.now().getTime();
  return settle(ctx, () => {
    const row = ctx.db.prepare(`SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'`).get(hash) as any;
    if (!row) return bad('invalid_grant', 'Unbekanntes Refresh-Token');
    const grant = grantRow(ctx, row.grant_id);
    if (!grant || grant.revoked_at) return bad('invalid_grant', 'Zugang widerrufen');
    if (grant.client_id !== p.client_id) return bad('invalid_grant', 'Refresh-Token gehört zu einer anderen Anwendung');
    if (resourceMismatch(ctx, p.resource, grant.resource)) return bad('invalid_target', 'Die Ressource passt nicht zu diesem Zugang.');
    if (!membership(ctx, grant.user_id, grant.org_id)) return bad('invalid_grant', 'Konto gesperrt oder nicht mehr Mitglied');
    if (row.rotated_at) {
      // Wiederholung kurz nach der Rotation (Antwort ging im Netz verloren): dasselbe Nachfolger-Paar, solange dessen
      // Refresh-Token noch unbenutzt ist. Danach gilt jede Wiederverwendung als Diebstahl: Zugang widerrufen.
      const inGrace = t - new Date(row.rotated_at).getTime() <= REFRESH_GRACE_MS;
      const retry = inGrace && row.successor_enc ? successorPair(ctx, hash, row.successor_enc, t) : null;
      if (retry) return { ok: true, tokens: retry };
      if (row.successor_enc) ctx.db.prepare('UPDATE oauth_tokens SET successor_enc = NULL WHERE token_hash = ?').run(hash);
      return { ok: false, error: new OAuthError('invalid_grant', 'Refresh-Token bereits benutzt'), revoke: { grantId: grant.id, orgId: grant.org_id, userId: grant.user_id, reason: 'refresh_reuse' } };
    }
    if (new Date(row.expires_at).getTime() <= t) return bad('invalid_grant', 'Refresh-Token abgelaufen');
    const tokens = issueTokens(ctx, grant.id, JSON.parse(grant.scopes), t);
    // Ältere Nachfolger-Paare des Zugangs werden nicht mehr gebraucht; nur das jüngste bleibt für die Kulanzzeit
    ctx.db.prepare('UPDATE oauth_tokens SET successor_enc = NULL WHERE grant_id = ? AND successor_enc IS NOT NULL').run(grant.id);
    ctx.db
      .prepare('UPDATE oauth_tokens SET rotated_at = ?, successor_enc = ? WHERE token_hash = ?')
      .run(iso(t), sealString(ctx.keys.secrets, JSON.stringify({ a: tokens.access_token, r: tokens.refresh_token }), successorAad(hash)), hash);
    ctx.db.prepare('UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?').run(iso(t), grant.client_id);
    return { ok: true, tokens };
  });
}

/** Nachfolger-Paar für eine Wiederholung – nur wenn beide Tokens noch gelten und das Refresh-Token unbenutzt ist. */
function successorPair(ctx: Ctx, hash: string, sealed: string, t: number): TokenResponse | null {
  let pair: { a: string; r: string };
  try {
    pair = JSON.parse(openString(ctx.keys.secrets, sealed, successorAad(hash)));
  } catch {
    return null;
  }
  const now = iso(t);
  const next = ctx.db.prepare(`SELECT g.scopes FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.token_hash = ? AND t.kind = 'refresh' AND t.rotated_at IS NULL AND t.expires_at > ?`).get(hashToken(pair.r), now) as any;
  const access = ctx.db.prepare(`SELECT expires_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'access' AND expires_at > ?`).get(hashToken(pair.a), now) as any;
  if (!next || !access) return null;
  return { access_token: pair.a, token_type: 'Bearer', expires_in: Math.max(1, Math.floor((new Date(access.expires_at).getTime() - t) / 1000)), refresh_token: pair.r, scope: JSON.parse(next.scopes).join(' ') };
}

/** RFC 7009: Refresh-Token widerruft den ganzen Zugang, Access-Token nur sich selbst. Unbekanntes ist kein Fehler. */
export function revokeToken(ctx: Ctx, token: string | undefined) {
  if (!token || token.length > 200) return;
  const hash = hashToken(token);
  const row = ctx.db.prepare('SELECT t.kind, g.id, g.org_id, g.user_id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.token_hash = ?').get(hash) as any;
  if (!row) return;
  if (row.kind === 'refresh') revokeGrant(ctx, row.id, { orgId: row.org_id, userId: row.user_id, reason: 'client_revoked' });
  else ctx.db.prepare('DELETE FROM oauth_tokens WHERE token_hash = ?').run(hash);
}

/**
 * Principal zu einem Access-Token: aktuelle Rolle in der Organisation ∩ erteilte Berechtigungen.
 * Gesperrte Person, entfernte Mitgliedschaft, widerrufener Zugang oder abgelaufenes Token → null.
 */
export function principalFromAccessToken(ctx: Ctx, token: string): Principal | null {
  if (!token.startsWith(ACCESS_PREFIX) || token.length > 100) return null;
  const now = ctx.now();
  const row = ctx.db
    .prepare(`SELECT g.* FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.token_hash = ? AND t.kind = 'access' AND t.expires_at > ? AND g.revoked_at IS NULL`)
    .get(hashToken(token), now.toISOString()) as any;
  if (!row) return null;
  const m = membership(ctx, row.user_id, row.org_id);
  if (!m) return null;
  if (!row.last_used_at || now.getTime() - new Date(row.last_used_at).getTime() > 60_000) ctx.db.prepare('UPDATE oauth_grants SET last_used_at = ? WHERE id = ?').run(now.toISOString(), row.id);
  // Der Client benutzt ein Zugriffstoken, hat sein Paar also erhalten: keine Kulanz-Wiederholung mehr nötig
  ctx.db.prepare('UPDATE oauth_tokens SET successor_enc = NULL WHERE grant_id = ? AND successor_enc IS NOT NULL').run(row.id);
  return {
    kind: 'user',
    userId: row.user_id,
    orgId: row.org_id,
    role: m.role,
    name: m.name,
    email: m.email,
    sessionId: `oauth:${row.id}`,
    // Instanzverwaltung nie über einen OAuth-Zugang
    instanceAdmin: false,
    scopes: JSON.parse(row.scopes),
    oauth: { grantId: row.id, clientName: row.client_name },
  };
}

// ───────────────────────────── Verwaltung ─────────────────────────────

function serializeGrant(r: any) {
  return {
    id: r.id,
    client_name: r.client_name,
    scopes: JSON.parse(r.scopes) as string[],
    org: { id: r.org_id, name: r.org_name },
    user: { id: r.user_id, name: r.user_name, email: r.user_email },
    created_at: r.created_at,
    last_used_at: r.last_used_at,
  };
}

const GRANT_SELECT = `SELECT g.*, o.name AS org_name, u.name AS user_name, u.email AS user_email FROM oauth_grants g JOIN orgs o ON o.id = g.org_id JOIN users u ON u.id = g.user_id
  WHERE g.revoked_at IS NULL AND u.disabled_at IS NULL
    AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = g.user_id AND m.org_id = g.org_id)
    AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = g.id AND t.kind = 'refresh' AND t.rotated_at IS NULL AND t.expires_at > ?)`;

/** Aktive Zugänge der Person (alle Organisationen); für Inhaber und Administration zusätzlich alle der aktuellen Organisation. */
export function listGrants(ctx: Ctx, p: Principal & { kind: 'user' }) {
  const now = ctx.now().toISOString();
  const own = (ctx.db.prepare(`${GRANT_SELECT} AND g.user_id = ? ORDER BY g.created_at DESC`).all(now, p.userId) as any[]).map(serializeGrant);
  const admin = p.role === 'owner' || p.role === 'admin';
  const org = admin ? (ctx.db.prepare(`${GRANT_SELECT} AND g.org_id = ? ORDER BY g.created_at DESC`).all(now, p.orgId) as any[]).map(serializeGrant) : undefined;
  return { data: own, org };
}

/** Widerruf über die Oberfläche: eigene Zugänge oder (Inhaber/Administration) alle Zugänge der aktuellen Organisation. */
export function revokeGrantAs(ctx: Ctx, p: Principal & { kind: 'user' }, grantId: string) {
  const g = grantRow(ctx, grantId);
  const admin = (p.role === 'owner' || p.role === 'admin') && g?.org_id === p.orgId;
  if (!g || g.revoked_at || (g.user_id !== p.userId && !admin)) return false;
  revokeGrant(ctx, grantId, { orgId: g.org_id, userId: p.userId, reason: g.user_id === p.userId ? 'user' : 'admin' });
  return true;
}

/** Aufräumen (periodischer Job „cleanup“): abgelaufene Codes und Tokens, tote Zugänge, ungenutzte Clients. */
export function cleanupOAuth(ctx: Ctx) {
  const t = ctx.now().getTime();
  const now = iso(t);
  return tx(ctx.db, () => {
    const codes = ctx.db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').run(iso(t - 86_400_000)).changes;
    const tokens = ctx.db.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').run(now).changes;
    ctx.db.prepare('UPDATE oauth_tokens SET successor_enc = NULL WHERE successor_enc IS NOT NULL AND rotated_at < ?').run(iso(t - REFRESH_GRACE_MS));
    // Zugänge ohne gültiges Refresh-Token sind tot; widerrufene werden nach 30 Tagen gelöscht
    ctx.db.prepare(`UPDATE oauth_grants SET revoked_at = ? WHERE revoked_at IS NULL AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = oauth_grants.id AND t.kind = 'refresh')`).run(now);
    const grants = ctx.db.prepare('DELETE FROM oauth_grants WHERE revoked_at < ?').run(iso(t - 30 * 86_400_000)).changes;
    const idle = iso(t - CLIENT_IDLE_MS);
    const clients = ctx.db
      .prepare('DELETE FROM oauth_clients WHERE created_at < ? AND (last_used_at IS NULL OR last_used_at < ?) AND client_id NOT IN (SELECT client_id FROM oauth_grants WHERE revoked_at IS NULL)')
      .run(idle, idle).changes;
    return { codes, tokens, grants, clients };
  });
}
