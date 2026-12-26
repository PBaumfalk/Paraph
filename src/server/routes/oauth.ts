// OAuth 2.1 für MCP-Clients: Discovery (RFC 9728, RFC 8414), dynamische Registrierung (RFC 7591),
// Autorisierung mit Zustimmungsseite, Token-Endpunkt mit PKCE und Refresh-Rotation, Widerruf (RFC 7009).
// Nur aktiv mit MCP_ENABLED=true; sonst antworten alle Pfade mit 404.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Ctx } from '../context.js';
import { allowedOrigins, SESSION_COOKIE } from '../http.js';
import { principalFromSession, readSession } from '../domain/users.js';
import { approve, AUTHORIZE_KEYS, checkAuthorize, isLoopbackRedirect, consentCsrf, consentCsrfOk, deny, exchangeCode, grantableScopes, MCP_SCOPES, OAuthError, refresh, registerClient, resourceUrl, revokeToken, type AuthorizeParams } from '../domain/oauth.js';
import { CONSENT_CSS, consentPage, messagePage } from './oauth-pages.js';

/** Höchstlängen je Parameter: Zusammen passen sie (in üblicher Kodierung) in den Rücksprung nach der Anmeldung. */
const MAX_LEN: Record<(typeof AUTHORIZE_KEYS)[number], number> = { response_type: 32, client_id: 64, redirect_uri: 500, code_challenge: 128, code_challenge_method: 32, state: 512, scope: 200, resource: 300 };
/** Längste Rücksprung-URL nach der Anmeldung (wie `safeNextPath`; muss in den OIDC-Zustands-Cookie passen). */
export const MAX_AUTHORIZE_NEXT = 2000;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length <= 2000 ? v : undefined);
/** Übernimmt nur die bekannten Parameter; zu lange Werte → null (nie stillschweigend kürzen oder weglassen, etwa `state`). */
const pick = (src: unknown): AuthorizeParams | null => {
  const o = (src ?? {}) as Record<string, unknown>;
  const out: Record<string, string | undefined> = {};
  for (const k of AUTHORIZE_KEYS) {
    const v = o[k];
    if (v === undefined) continue;
    if (typeof v !== 'string' || v.length > MAX_LEN[k]) return null;
    out[k] = v;
  }
  return out as AuthorizeParams;
};
const tooLong = 'Die Anmeldeanfrage ist zu lang oder enthält ungültige Parameter. Bitte die Verbindung in der Anwendung neu einrichten.';

/** CSP der Zustimmungsseite: wie die Oberfläche, aber das Formular darf zur Rücksprungadresse des Clients weiterleiten –
 *  Chrome prüft `form-action` auch für die 302 nach dem Absenden, sonst bliebe die Zustimmung hängen. */
export function consentCsp(redirectOrigin?: string) {
  return [
    "default-src 'none'",
    "style-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    `form-action 'self'${redirectOrigin ? ' ' + redirectOrigin : ''}`,
    "frame-ancestors 'none'",
  ].join('; ');
}

const limit = (max: number, timeWindow: string) => ({ config: { rateLimit: { max, timeWindow, allowList: () => false } } });

export function oauthRoutes(app: FastifyInstance, ctx: Ctx) {
  const base = ctx.cfg.appUrl;
  const enabled = ctx.cfg.mcpEnabled;
  const disabled = (reply: FastifyReply) => reply.code(404).send({ error: { code: 'not_found', message: 'Nicht gefunden' } });
  const oauthError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof OAuthError) return reply.code(err.status).header('cache-control', 'no-store').send({ error: err.code, error_description: err.message });
    throw err;
  };
  const html = (reply: FastifyReply, status: number, body: string, redirectOrigin?: string) =>
    reply
      .code(status)
      .header('content-security-policy', consentCsp(redirectOrigin))
      // „same-origin“ statt „no-referrer“: sonst schickt der Browser beim Absenden „Origin: null“
      .header('referrer-policy', 'same-origin')
      .header('cache-control', 'no-store')
      .type('text/html; charset=utf-8')
      .send(body);

  const resourceMetadata = async (_req: FastifyRequest, reply: FastifyReply) =>
    enabled ? { resource: resourceUrl(ctx), authorization_servers: [base], bearer_methods_supported: ['header'], scopes_supported: [...MCP_SCOPES], resource_name: 'Paraph' } : disabled(reply);
  app.get('/.well-known/oauth-protected-resource', resourceMetadata);
  app.get('/.well-known/oauth-protected-resource/mcp', resourceMetadata);

  app.get('/.well-known/oauth-authorization-server', async (_req, reply) =>
    enabled
      ? {
          issuer: base,
          authorization_endpoint: `${base}/oauth/authorize`,
          token_endpoint: `${base}/oauth/token`,
          registration_endpoint: `${base}/oauth/register`,
          revocation_endpoint: `${base}/oauth/revoke`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          revocation_endpoint_auth_methods_supported: ['none'],
          scopes_supported: [...MCP_SCOPES, 'offline_access'],
          authorization_response_iss_parameter_supported: true,
        }
      : disabled(reply),
  );

  app.get('/oauth/consent.css', async (_req, reply) => (enabled ? reply.type('text/css; charset=utf-8').header('cache-control', 'public, max-age=3600').send(CONSENT_CSS) : disabled(reply)));

  // Formulare (Zustimmung, Token-Endpunkt) kommen als application/x-www-form-urlencoded – nur in diesem Bereich
  void app.register(async (oauth) => {
    oauth.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 64 * 1024 }, (_req, body, done) => {
      try {
        done(null, Object.fromEntries(new URLSearchParams(String(body))));
      } catch (e) {
        done(e as Error, undefined);
      }
    });

    // Öffentlich und ohne Anmeldung: eigenes, enges Limit
    oauth.post('/oauth/register', limit(10, '1 hour'), async (req, reply) => {
      if (!enabled) return disabled(reply);
      try {
        const client = registerClient(ctx, (req.body ?? {}) as Record<string, unknown>);
        ctx.log.info({ client: client.client_id, ip: req.ip }, 'OAuth-Client registriert');
        return reply.code(201).header('cache-control', 'no-store').send(client);
      } catch (err) {
        return oauthError(reply, err);
      }
    });

    // Rücksprung nur mit den bekannten Parametern; passt er nicht in die Grenze, lieber gleich eine klare Fehlerseite,
    // statt nach der Anmeldung stillschweigend auf der Startseite zu landen
    const loginRedirect = (params: AuthorizeParams, reply: FastifyReply) => {
      const q = new URLSearchParams();
      for (const k of AUTHORIZE_KEYS) if (params[k] !== undefined) q.set(k, params[k]!);
      const path = `/oauth/authorize?${q}`;
      if (path.length > MAX_AUTHORIZE_NEXT) return html(reply, 400, messagePage('Anfrage ungültig', tooLong));
      const next = encodeURIComponent(path);
      return reply.redirect(ctx.cfg.oidc ? `/api/auth/oidc/start?next=${next}` : `/login?next=${next}`, 302);
    };

    /** Sitzung + Principal der angemeldeten Person (oder Grund, warum keiner da ist). */
    const who = (req: FastifyRequest) => {
      const s = readSession(ctx, req.cookies?.[SESSION_COOKIE]);
      if (!s || s.mfaPending) return { s: null, p: null };
      const p = principalFromSession(ctx, s);
      return { s, p: p?.kind === 'user' ? p : null };
    };

    oauth.get('/oauth/authorize', limit(60, '1 minute'), async (req, reply) => {
      if (!enabled) return disabled(reply);
      const params = pick(req.query);
      if (!params) return html(reply, 400, messagePage('Anfrage ungültig', tooLong));
      const check = checkAuthorize(ctx, params);
      // Fehler nie an die Rücksprungadresse weiterleiten: Per DCR kann jeder eine beliebige https-Adresse registrieren,
      // diese Instanz würde sonst zur offenen Weiterleitung (RFC 9700, 4.11.1). Der Client sieht den Fehler im Browser.
      if (!check.ok) return html(reply, 400, messagePage('Anfrage ungültig', check.fatal ? check.message : `Die Anwendung hat eine ungültige Anmeldeanfrage geschickt (${check.message}). Bitte die Verbindung dort neu einrichten.`));
      const { s, p } = who(req);
      if (!s) return loginRedirect(params, reply);
      if (!p) return html(reply, 403, messagePage('Keine Organisation', 'Ihr Konto gehört noch zu keiner Organisation. Bitte lassen Sie sich einladen.'));
      const granted = grantableScopes(p.role, check.scopes);
      const refused = check.scopes.filter((x) => !granted.includes(x));
      const fields: Record<string, string> = {};
      for (const k of AUTHORIZE_KEYS) if (params[k] !== undefined) fields[k] = params[k]!;
      fields.csrf = consentCsrf(ctx, s.idHash, check);
      const org = ctx.db.prepare('SELECT name FROM orgs WHERE id = ?').get(p.orgId) as { name: string };
      const orgCount = (ctx.db.prepare('SELECT COUNT(*) AS n FROM memberships WHERE user_id = ?').get(p.userId) as { n: number }).n;
      const redirect = new URL(check.redirect_uri);
      return html(reply, 200, consentPage({ clientName: check.client.name, redirectHost: redirect.host, redirectLocal: isLoopbackRedirect(check.redirect_uri), userName: p.name, userEmail: p.email, orgName: org.name, otherOrgs: orgCount > 1, granted, refused, fields }), redirect.origin);
    });

    oauth.post('/oauth/authorize', limit(30, '1 minute'), async (req, reply) => {
      if (!enabled) return disabled(reply);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const params = pick(body);
      if (!params) return html(reply, 400, messagePage('Anfrage ungültig', tooLong));
      const check = checkAuthorize(ctx, params);
      // Auch hier nie weiterleiten: ein fremdes Formular könnte sonst über einen per DCR registrierten Client umleiten.
      // Gültige Formulare der Zustimmungsseite sind immer vollständig geprüft (CSRF-Feld bindet alle Parameter).
      if (!check.ok) return html(reply, 400, messagePage('Anfrage ungültig', check.message));
      const { s, p } = who(req);
      if (!s || !p) return html(reply, 401, messagePage('Nicht angemeldet', 'Die Anmeldung ist abgelaufen. Bitte die Verbindung in der Anwendung erneut starten.'));
      // Formular ohne eigenen Header: CSRF über das HMAC-Feld (an die Sitzung gebunden) und die Herkunft
      const origin = req.headers.origin;
      const originOk = !origin || origin === 'null' || allowedOrigins(ctx).has(origin);
      if (!originOk || !consentCsrfOk(ctx, s.idHash, check, str(body.csrf) ?? '')) return html(reply, 403, messagePage('Anfrage abgewiesen', 'Die Bestätigung kam nicht von dieser Seite. Bitte erneut versuchen.'));
      if (body.decision === 'deny') return reply.redirect(deny(ctx, check), 302);
      if (body.decision !== 'allow') return html(reply, 400, messagePage('Anfrage ungültig', 'Bitte „Zulassen“ oder „Ablehnen“ wählen.'));
      try {
        return reply.redirect(approve(ctx, p, check), 302);
      } catch (err) {
        if (err instanceof OAuthError) return html(reply, err.status, messagePage('Nicht möglich', err.message));
        throw err;
      }
    });

    oauth.post('/oauth/token', limit(30, '1 minute'), async (req, reply) => {
      if (!enabled) return disabled(reply);
      const body = (req.body ?? {}) as Record<string, unknown>;
      try {
        const grantType = str(body.grant_type);
        let result;
        if (grantType === 'authorization_code') result = exchangeCode(ctx, { code: str(body.code), redirect_uri: str(body.redirect_uri), client_id: str(body.client_id), code_verifier: str(body.code_verifier), resource: str(body.resource) });
        else if (grantType === 'refresh_token') result = refresh(ctx, { refresh_token: str(body.refresh_token), client_id: str(body.client_id), resource: str(body.resource) });
        else throw new OAuthError('unsupported_grant_type', 'Nur authorization_code und refresh_token');
        return reply.header('cache-control', 'no-store').header('pragma', 'no-cache').send(result);
      } catch (err) {
        if (err instanceof OAuthError) ctx.log.warn({ error: err.code, ip: req.ip }, 'OAuth-Token abgelehnt');
        return oauthError(reply, err);
      }
    });

    oauth.post('/oauth/revoke', limit(30, '1 minute'), async (req, reply) => {
      if (!enabled) return disabled(reply);
      revokeToken(ctx, str(((req.body ?? {}) as Record<string, unknown>).token));
      return reply.code(200).header('cache-control', 'no-store').send({});
    });
  });
}
