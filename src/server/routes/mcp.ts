// MCP über Streamable HTTP unter /mcp, zustandslos: je Anfrage ein neuer Server und Transport.
// Anmeldung per Bearer: OAuth-Access-Token (ppa_…) oder API-Schlüssel (pk_live_…/pk_test_…). Ohne gültiges Token 401
// mit WWW-Authenticate, damit Clients die OAuth-Metadaten finden (RFC 9728).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Ctx } from '../context.js';
import { sha256Hex } from '../lib/crypto.js';
import type { Principal } from '../domain/authz.js';
import { principalFromApiKey } from '../domain/users.js';
import { principalFromAccessToken } from '../domain/oauth.js';
import { createMcpServer } from '../mcp/tools.js';

export const MCP_BODY_LIMIT = 60 * 1024 * 1024;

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

  // Je Token bzw. IP begrenzt (Tokens nur gehasht als Schlüssel)
  const rate = { max: 120, timeWindow: '1 minute', allowList: () => false, keyGenerator: (req: FastifyRequest) => (bearer(req) ? 'mcp:' + sha256Hex(bearer(req)).slice(0, 32) : 'mcp-ip:' + req.ip) };

  app.post('/mcp', { bodyLimit: MCP_BODY_LIMIT, config: { rateLimit: rate } }, async (req, reply) => {
    if (!enabled) return disabled(reply);
    const token = bearer(req);
    const pr = resolve(token);
    if (!pr) return unauthorized(reply, token ? 'invalid_token' : undefined);
    req.principal = pr;
    const server = createMcpServer(ctx, pr);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    // Antwort schreibt der Transport selbst; Sicherheitsheader vorher setzen (onSend läuft nach hijack nicht)
    reply.hijack();
    reply.raw.setHeader('cache-control', 'no-store');
    reply.raw.setHeader('x-content-type-options', 'nosniff');
    reply.raw.setHeader('referrer-policy', 'no-referrer');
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
