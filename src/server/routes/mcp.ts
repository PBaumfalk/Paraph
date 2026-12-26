// MCP über Streamable HTTP unter /mcp, zustandslos: je Anfrage ein neuer Server und Transport.
// Anmeldung per Bearer: OAuth-Access-Token (ppa_…) oder API-Schlüssel (pk_live_…/pk_test_…). Ohne gültiges Token 401
// mit WWW-Authenticate, damit Clients die OAuth-Metadaten finden (RFC 9728).
// Reihenfolge je Anfrage: onRequest prüft das Token (vor dem Lesen des Körpers), dann zählt das Rate-Limit (je Zugang bzw.
// je IP ohne gültiges Token, deutlich enger), dann preParsing: ohne gültiges Token 401, bevor ein Byte Körper gelesen wird.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Ctx } from '../context.js';
import type { Principal } from '../domain/authz.js';
import { principalFromApiKey } from '../domain/users.js';
import { principalFromAccessToken } from '../domain/oauth.js';
import { createMcpServer, MCP_MAX_FILE } from '../mcp/tools.js';

/** Größter Körper: eine Datei in Base64 (4/3) plus JSON-RPC-Hülle und Felder. */
export function mcpBodyLimit(maxUploadBytes: number) {
  return Math.ceil((maxUploadBytes * 4) / 3) + 1024 * 1024;
}
/** Anfragen je Minute: mit gültigem Token je Zugang bzw. API-Schlüssel, ohne je IP. */
/** Größte Antwort: eine Datei bis MCP_MAX_FILE in Base64 plus Hülle. Werkzeuge bleiben darunter; dies ist das Sicherheitsnetz. */
export const MCP_MAX_RESPONSE = Math.ceil((MCP_MAX_FILE * 4) / 3) + 1024 * 1024;

/**
 * Zählt die Bytes, die der Transport schreibt, und bricht die Verbindung ab, sobald `cap` überschritten würde.
 * Der Status ist dann schon gesendet; ein abgeschnittenes JSON ist für den Client als Fehler erkennbar.
 */
export function limitResponse(raw: { write: (...a: any[]) => any; end: (...a: any[]) => any; destroy: (e?: Error) => any }, cap: number, onExceed: () => void) {
  let sent = 0;
  const size = (c: unknown) => (typeof c === 'string' ? Buffer.byteLength(c) : c instanceof Uint8Array ? c.length : 0);
  const write = raw.write.bind(raw);
  const end = raw.end.bind(raw);
  const over = () => {
    onExceed();
    raw.destroy();
  };
  raw.write = (chunk: unknown, ...rest: any[]) => {
    sent += size(chunk);
    if (sent > cap) return (over(), false);
    return write(chunk, ...rest);
  };
  raw.end = (chunk?: unknown, ...rest: any[]) => {
    if (typeof chunk !== 'function') sent += size(chunk);
    if (sent > cap) return (over(), raw);
    return end(chunk, ...rest);
  };
}
export const MCP_RATE_AUTHED = 120;
export const MCP_RATE_ANON = 20;

declare module 'fastify' {
  interface FastifyRequest {
    mcpAuth?: { principal: Principal | null; tokenGiven: boolean };
  }
}

function bearer(req: FastifyRequest) {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

export function mcpRoutes(app: FastifyInstance, ctx: Ctx) {
  const enabled = ctx.cfg.mcpEnabled;
  const disabled = (reply: FastifyReply) => reply.code(404).send({ error: { code: 'not_found', message: 'Nicht gefunden' } });
  const unauthorized = (reply: FastifyReply, error?: string) =>
    reply
      .code(401)
      .header('www-authenticate', `Bearer resource_metadata="${ctx.cfg.appUrl}/.well-known/oauth-protected-resource/mcp"${error ? `, error="${error}"` : ''}`)
      .header('cache-control', 'no-store')
      .send({ jsonrpc: '2.0', error: { code: -32001, message: 'Anmeldung erforderlich' }, id: null });

  const resolve = (token: string): Principal | null => {
    if (!token) return null;
    if (token.startsWith('pk_')) return principalFromApiKey(ctx, token);
    return principalFromAccessToken(ctx, token);
  };

  const principalKey = (pr: Principal) => (pr.kind === 'apikey' ? 'k:' + pr.keyId : 'g:' + (pr.kind === 'user' && pr.oauth ? pr.oauth.grantId : pr.userId));
  // Zufällige oder ungültige Tokens zählen gegen die IP, nicht gegen einen eigenen Schlüssel – sonst gäbe es nie 429
  const rate = {
    timeWindow: '1 minute',
    allowList: () => false,
    keyGenerator: (req: FastifyRequest) => (req.mcpAuth?.principal ? 'mcp:' + principalKey(req.mcpAuth.principal) : 'mcp-ip:' + req.ip),
    max: (req: FastifyRequest) => (req.mcpAuth?.principal ? MCP_RATE_AUTHED : MCP_RATE_ANON),
  };

  // Läuft vor dem Rate-Limit-Hook (der wird beim Registrieren hinten angehängt) und vor dem Lesen des Körpers
  const authenticateEarly = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!enabled) return disabled(reply);
    const token = bearer(req);
    req.mcpAuth = { principal: resolve(token), tokenGiven: !!token };
  };
  const rejectAnonymous = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.mcpAuth?.principal) return unauthorized(reply, req.mcpAuth?.tokenGiven ? 'invalid_token' : undefined);
  };

  app.post('/mcp', { bodyLimit: mcpBodyLimit(ctx.cfg.maxUploadBytes), onRequest: authenticateEarly, preParsing: rejectAnonymous, config: { rateLimit: rate } }, async (req, reply) => {
    const pr = req.mcpAuth?.principal;
    if (!pr) return unauthorized(reply);
    // Keine JSON-RPC-Batches (seit MCP 2025-06-18 entfernt): sonst wären bis zu 100 Werkzeugaufrufe eine Anfrage –
    // am Rate-Limit vorbei und mit bis zu 100 Dateien in einer Antwort
    if (Array.isArray(req.body)) {
      return reply.code(400).header('cache-control', 'no-store').send({ jsonrpc: '2.0', error: { code: -32600, message: 'Batch-Anfragen werden nicht unterstützt: eine JSON-RPC-Nachricht je Anfrage.' }, id: null });
    }
    req.principal = pr;
    const server = createMcpServer(ctx, pr);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    // Antwort schreibt der Transport selbst; Sicherheitsheader vorher setzen (onSend läuft nach hijack nicht)
    reply.hijack();
    reply.raw.setHeader('cache-control', 'no-store');
    reply.raw.setHeader('x-content-type-options', 'nosniff');
    reply.raw.setHeader('referrer-policy', 'no-referrer');
    limitResponse(reply.raw as any, MCP_MAX_RESPONSE, () => ctx.log.warn({ principal: pr.kind }, 'MCP-Antwort zu groß, Verbindung abgebrochen'));
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } catch (err) {
      ctx.log.error({ err }, 'MCP-Anfrage fehlgeschlagen');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'content-type': 'application/json' });
        reply.raw.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Interner Fehler' }, id: null }));
      }
    }
  });

  // Zustandslos: kein SSE-Strom (GET) und keine Sitzung (DELETE)
  const notAllowed = { jsonrpc: '2.0', error: { code: -32000, message: 'Methode nicht erlaubt: zustandsloser Server, nur POST' }, id: null };
  app.get('/mcp', async (_req, reply) => (enabled ? reply.code(405).header('allow', 'POST').send(notAllowed) : disabled(reply)));
  app.delete('/mcp', async (_req, reply) => (enabled ? reply.code(405).header('allow', 'POST').send(notAllowed) : disabled(reply)));
}
