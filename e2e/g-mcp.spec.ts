// TEST G – KI-Assistent verbinden (MCP + OAuth) im echten Browser: Anmeldung mit Rücksprung zur
// Zustimmungsseite, Zustimmung (CSP form-action, Origin), Token, MCP-Aufruf, Anzeige und Widerruf in den Einstellungen.
import { test, expect } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import { ADMIN, setupOrLogin } from './helpers';

// Loopback-Rücksprung wie bei Claude Code: es geht nie eine Anfrage ins Internet
const CALLBACK = 'http://127.0.0.1:9/callback';

test('G: Claude als Connector verbinden, nutzen und widerrufen', async ({ page, browser, baseURL }) => {
  // Instanz einrichten (falls dieser Test allein läuft)
  await setupOrLogin(page);

  const reg = await page.request.post('/oauth/register', { data: { client_name: 'Claude', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' } });
  expect(reg.status()).toBe(201);
  const clientId = (await reg.json()).client_id as string;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: 'e2e-state', scope: 'envelopes:read envelopes:write templates:read offline_access', resource: `${baseURL}/mcp` });

  // Neuer, abgemeldeter Browser wie beim Einrichten des Connectors
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await p.goto(`/oauth/authorize?${q}`);
  await expect(p).toHaveURL(/\/login\?next=/);
  await p.getByLabel('E-Mail-Adresse').fill(ADMIN.email);
  await p.getByLabel('Passwort').fill(ADMIN.password);
  await p.getByRole('button', { name: 'Anmelden' }).click();

  await expect(p.getByRole('heading', { name: 'Zugriff erlauben?' })).toBeVisible();
  await expect(p.getByText('Entwürfe anlegen und ändern')).toBeVisible();
  // Der Rücksprung ist eine Weiterleitung (302) – page.route greift dort nicht, das Anfrage-Ereignis schon.
  // Kommt es an, hat der Browser die CSP (form-action mit Client-Herkunft) und die Herkunftsprüfung passiert.
  const cbRequest = p.waitForRequest((r) => r.url().startsWith(CALLBACK));
  await p.getByRole('button', { name: 'Zulassen' }).click();
  const callback = new URL((await cbRequest).url());
  expect(callback.searchParams.get('code')).toBeTruthy();
  expect(callback.searchParams.get('state')).toBe('e2e-state');
  expect(callback.searchParams.get('iss')).toBe(baseURL);

  const tok = await page.request.post('/oauth/token', { form: { grant_type: 'authorization_code', code: callback.searchParams.get('code')!, redirect_uri: CALLBACK, client_id: clientId, code_verifier: verifier } });
  expect(tok.status()).toBe(200);
  const { access_token } = await tok.json();
  const mcp = await page.request.post('/mcp', {
    headers: { authorization: `Bearer ${access_token}`, accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } } },
  });
  expect(mcp.status()).toBe(200);
  expect((await mcp.json()).result.serverInfo.name).toBe('paraph');
  await ctx.close();

  // Einstellungen → Profil: verbundene Anwendung sichtbar und widerrufbar
  await page.goto('/settings/profile');
  const section = page.locator('section', { has: page.getByRole('heading', { name: 'Verbundene Anwendungen', exact: true }) });
  await expect(section.getByText('Claude', { exact: true })).toBeVisible();
  await section.getByRole('button', { name: 'Widerrufen' }).first().click();
  await page.getByRole('dialog').getByRole('button', { name: 'Widerrufen' }).click();
  await expect(section.getByText('Keine Anwendung verbunden.')).toBeVisible();
  const after = await page.request.post('/mcp', { headers: { authorization: `Bearer ${access_token}` }, data: { jsonrpc: '2.0', id: 2, method: 'tools/list' } });
  expect(after.status()).toBe(401);
});
