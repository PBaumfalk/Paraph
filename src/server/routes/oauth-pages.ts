// Server-gerenderte Seiten der OAuth-Zustimmung: kein Skript, CSS nur aus /oauth/consent.css.
// Funktioniert ohne die Oberfläche (SPA), damit nur /oauth/*, /mcp und die Anmeldung von außen erreichbar sein müssen.

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (title: string, body: string) => `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} – Paraph</title>
<link rel="stylesheet" href="/oauth/consent.css">
</head>
<body>
<main class="card">
<p class="brand">Paraph</p>
${body}
</main>
</body>
</html>`;

export const SCOPE_TEXT: Record<string, string> = {
  'envelopes:read': 'Vorgänge lesen: Status, Empfänger, Protokoll und fertige Dokumente',
  'templates:read': 'Vorlagen lesen',
  'envelopes:write': 'Entwürfe anlegen und ändern (versendet wird nur in Paraph selbst)',
};

export function consentPage(input: { clientName: string; redirectHost: string; redirectLocal: boolean; userName: string; userEmail: string; orgName: string; otherOrgs: boolean; granted: string[]; refused: string[]; fields: Record<string, string> }) {
  const hidden = Object.entries(input.fields)
    .map(([name, value]) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`)
    .join('\n');
  const list = (scopes: string[]) => scopes.map((s) => `<li>${esc(SCOPE_TEXT[s] ?? s)}</li>`).join('\n');
  return page(
    'Zugriff erlauben',
    `<h1>Zugriff erlauben?</h1>
<p class="target">Rücksprung an <strong>${esc(input.redirectHost)}</strong>${input.redirectLocal ? ' – eine Anwendung auf diesem Rechner' : ''}.<br><span class="muted">Der Name „${esc(input.clientName)}“ stammt von der Anwendung selbst. Lassen Sie den Zugriff nur zu, wenn Sie die Verbindung gerade selbst gestartet haben und diese Adresse erwarten.</span></p>
<p><strong>${esc(input.clientName)}</strong> möchte im Namen von <strong>${esc(input.userName)}</strong> (${esc(input.userEmail)}) in der Organisation <strong>${esc(input.orgName)}</strong> auf Paraph zugreifen.</p>
<p>Erlaubt wird:</p>
<ul>
${list(input.granted)}
</ul>
${input.refused.length ? `<p class="muted">Mit Ihrer Rolle nicht möglich und daher nicht erteilt:</p>\n<ul class="muted">\n${list(input.refused)}\n</ul>` : ''}
<p class="muted">Nie möglich: Vorgänge versenden, erinnern, widerrufen oder löschen. Es gelten immer Ihre aktuellen Rechte in Paraph.</p>
<p class="muted">Den Zugang können Sie jederzeit in Paraph unter Einstellungen → Profil und Sicherheit → Verbundene Anwendungen widerrufen.${input.otherOrgs ? ' Für eine andere Organisation wechseln Sie diese zuerst in Paraph und starten die Verbindung erneut.' : ''}</p>
<form method="post" action="/oauth/authorize">
${hidden}
<div class="actions">
<button type="submit" name="decision" value="deny" class="secondary">Ablehnen</button>
<button type="submit" name="decision" value="allow" class="primary">Zulassen</button>
</div>
</form>`,
  );
}

export function messagePage(title: string, text: string) {
  return page(title, `<h1>${esc(title)}</h1>\n<p>${esc(text)}</p>`);
}

export const CONSENT_CSS = `:root{color-scheme:light dark;--bg:#f5f4f0;--card:#fff;--text:#1c2126;--muted:#4b545d;--primary:#1f3a5f;--on-primary:#fff;--border:#d8d5cd}
@media (prefers-color-scheme:dark){:root{--bg:#14171b;--card:#1c2127;--text:#eef0f2;--muted:#b3bac2;--primary:#8fb3e0;--on-primary:#0b1118;--border:#323941}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:24px}
.card{max-width:520px;width:100%;background:var(--card);border:1px solid var(--border);border-radius:14px;padding:28px}
.brand{margin:0 0 8px;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
h1{margin:0 0 12px;font-size:22px}
ul{padding-left:20px}
.target{padding:12px 14px;border:1px solid var(--border);border-left:4px solid var(--primary);border-radius:8px;overflow-wrap:anywhere}
.muted{color:var(--muted);font-size:14px}
.actions{display:flex;gap:12px;justify-content:flex-end;margin-top:20px}
button{font:inherit;padding:10px 18px;border-radius:10px;border:1px solid var(--border);cursor:pointer}
button.primary{background:var(--primary);color:var(--on-primary);border-color:var(--primary)}
button.secondary{background:transparent;color:var(--text)}
button:focus-visible{outline:3px solid var(--primary);outline-offset:2px}
`;
