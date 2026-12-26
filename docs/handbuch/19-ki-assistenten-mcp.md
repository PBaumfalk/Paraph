# 19. KI-Assistenten anbinden (MCP)

Dieses Kapitel richtet sich an Administration und IT. Es erklärt, wie Sie KI-Assistenten wie Claude mit Paraph verbinden: in Claude (claude.ai, Claude Desktop, Cowork) als eigenen Connector oder in Claude Code. Grundlage ist das offene Model Context Protocol (MCP). Der Assistent meldet sich mit dem Konto der jeweiligen Person an und arbeitet mit deren Rechten.

## Was ein verbundener Assistent kann

- **Lesen:** Vorgänge suchen und auflisten, Details mit Empfängern und deren Stand, Protokoll (Audit-Trail) mit Prüfung der Hash-Kette, Zahlen je Status, Vorlagen mit Rollen und Feldern.
- **Herunterladen:** unterschriebene Dokumente, Abschlussbestätigung, Audit-Trail und Nachweispaket abgeschlossener Vorgänge sowie hochgeladene Dokumente (bis 10 MB je Datei).
- **Entwürfe anlegen:** neuer Vorgang mit Dokumenten, Empfängern und Feldern, Entwurf aus einer Vorlage, Entwurf ändern, Dokument anhängen.

Nicht möglich sind Versenden, Erinnern, Widerrufen und Löschen. Jeder Entwurf muss ein Mensch in Paraph prüfen und dort versenden. Jede Antwort auf ein Schreibwerkzeug enthält dafür den Link zum Entwurf.

## Einschalten

1. In `.env` setzen:

   ```env
   MCP_ENABLED=true
   ```

2. Paraph neu starten:

   ```bash
   docker compose up -d
   ```

3. Prüfen:

   ```bash
   curl -s https://<Ihre Domain>/.well-known/oauth-authorization-server
   ```

   Die Antwort ist ein JSON-Dokument mit `"issuer": "https://<Ihre Domain>"`. Ohne `MCP_ENABLED` antworten alle Pfade dieses Kapitels mit 404.

`APP_URL` muss die öffentliche HTTPS-Adresse sein, unter der Claude Paraph erreicht. Der MCP-Server läuft nur unter `APP_URL`, nicht unter den eigenen Domains einzelner Organisationen (siehe [Kapitel 11](11-installation.md#eine-eigene-domain-je-organisation-einrichten)).

## Reverse Proxy: Diese Pfade müssen öffentlich sein

Claude ruft Paraph aus dem Internet auf, nicht aus Ihrem Netz. Beschränken Sie die Verwaltung auf das interne Netz ([Kapitel 11](11-installation.md#öffentlich-nötige-pfade)), geben Sie zusätzlich frei:

| Pfad | Wofür |
|---|---|
| `/mcp` | MCP-Server (nur `POST`, mit Bearer-Token) |
| `/oauth/…` | Registrierung, Anmeldung mit Zustimmung, Token, Widerruf |
| `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` | Metadaten, mit denen Claude die Anmeldung findet |
| `/api/auth/oidc/…` | Anmeldung per SSO (Start und Rücksprung vom Anmeldedienst) |

Die Zustimmungsseite rendert Paraph selbst, ohne die Oberfläche. Mit SSO genügen deshalb die Pfade oben.

Ohne SSO (lokale Anmeldung mit Passwort) braucht die Anmeldung zusätzlich die Oberfläche: `/login`, `/assets/…`, `/favicon.svg`, `/api/auth/state`, `/api/auth/login` und `/api/auth/mfa`. Dasselbe gilt mit SSO, wenn eine Person in Paraph zusätzlich die Zwei-Faktor-Anmeldung eingeschaltet hat; die Code-Abfrage läuft über `/login`. Empfehlung: SSO mit Zwei-Faktor beim Anmeldedienst.

## In Claude verbinden

In claude.ai, Claude Desktop oder Cowork:

1. **Einstellungen → Connectors → Benutzerdefinierten Connector hinzufügen** wählen. In Team- und Enterprise-Organisationen legt das die Organisationsverwaltung von Claude an; die einzelnen Personen verbinden sich danach selbst.
2. Name: `Paraph`. URL: `https://<Ihre Domain>/mcp`. Weitere Angaben (Client-ID, Secret) sind nicht nötig; Claude registriert sich selbst.
3. **Verbinden** wählen. Es öffnet sich die Anmeldung von Paraph (SSO oder Passwort).
4. Die Zustimmungsseite nennt die Anwendung, Ihr Konto, die Organisation und was erlaubt wird. **Zulassen** wählen.

Danach stehen die Werkzeuge im Chat bereit. Beispiel: „Welche Vorgänge warten noch auf eine Unterschrift?“ oder „Lege aus der Vorlage Arbeitsvertrag einen Entwurf für die neue Kollegin an.“

Der Zugang gilt für die Organisation, die beim Zustimmen in Paraph ausgewählt ist. Wer mehreren Organisationen angehört, wechselt sie vorher in Paraph und verbindet sich erneut.

## In Claude Code verbinden

Mit Anmeldung über OAuth:

```bash
claude mcp add --transport http paraph https://<Ihre Domain>/mcp
```

Danach in Claude Code `/mcp` aufrufen und „Authenticate“ wählen. Der Browser öffnet die Anmeldung von Paraph.

Alternativ mit einem API-Schlüssel (Einstellungen → API und Webhooks, [Kapitel 10](10-anbindung-api-webhooks.md#einen-api-schlüssel-anlegen)), etwa für Skripte oder einen Server ohne Browser:

```bash
claude mcp add --transport http paraph https://<Ihre Domain>/mcp \
  --header "Authorization: Bearer pk_live_…"
```

Es gelten die Berechtigungen des Schlüssels. Ein Schlüssel im Testmodus legt Entwürfe im Testmodus an.

## Die Werkzeuge

| Werkzeug | Was es tut | Nötige Berechtigung |
|---|---|---|
| `vorgaenge_auflisten` | Vorgänge mit Status und Empfängern; Filter nach Status und Suchtext, seitenweise | Vorgänge lesen |
| `vorgang_lesen` | Details eines Vorgangs: Dokumente, Empfänger mit Stand und Zustellung, Felder, Ergebnis | Vorgänge lesen |
| `vorgang_protokoll` | Audit-Trail und Prüfung der Hash-Kette | Vorgänge lesen |
| `vorgaenge_statistik` | Anzahl je Status, „wartet auf mich“ | Vorgänge lesen |
| `ergebnis_herunterladen` | Datei als eingebettete Ressource: `final`, `certificate`, `audit`, `evidence` oder `original` (hochgeladenes Dokument) | Vorgänge lesen |
| `vorlagen_auflisten` | Vorlagen mit Rollen, Version und Nutzung | Vorlagen lesen |
| `vorlage_lesen` | Rollen, Felder und Einstellungen einer Vorlage | Vorlagen lesen |
| `entwurf_anlegen` | Neuer Entwurf mit Dokumenten (PDF als Base64), Empfängern und Feldern; Aufbau wie `POST /api/v1/envelopes` ([Kapitel 10](10-anbindung-api-webhooks.md#einen-vorgang-in-einem-aufruf-anlegen-und-versenden)), aber ohne Versand | Entwürfe anlegen |
| `entwurf_aus_vorlage` | Entwurf aus einer veröffentlichten Vorlage, ohne Versand | Entwürfe anlegen |
| `entwurf_aendern` | Titel, Nachricht, Reihenfolge, Fristen und Empfänger eines Entwurfs ändern | Entwürfe anlegen |
| `dokument_hinzufuegen` | Dokument an einen Entwurf anhängen | Entwürfe anlegen |

Ein Assistent sieht nur die Werkzeuge, die sein Zugang benutzen darf.

## Sicherheitsmodell

- **Anmeldung:** OAuth 2.1 mit PKCE (S256). Claude registriert sich selbst als öffentlicher Client (ohne Secret). Rücksprungadressen müssen `https://` sein oder auf `localhost`/`127.0.0.1` zeigen.
- **Rechte:** Ein Zugang gehört genau einer Person in genau einer Organisation. Wirksam ist bei jedem Aufruf die **aktuelle Rolle** der Person geschnitten mit den beim Zustimmen erteilten Berechtigungen. Die Rolle „Nur lesen“ erteilt nur Leserechte, auch wenn mehr angefragt wird. Mitglieder sehen wie in der Oberfläche je nach Einstellung nur eigene Vorgänge.
- **Sofort wirksam:** Wird eine Person gesperrt, aus der Organisation entfernt oder herabgestuft, gilt das ab dem nächsten Aufruf.
- **Nur Entwürfe:** Kein Werkzeug versendet, erinnert, widerruft oder löscht. Instanzverwaltung ist über einen Zugang nie möglich.
- **Tokens:** Zugriffstoken gelten eine Stunde, Erneuerungstoken 30 Tage und werden bei jeder Erneuerung ausgetauscht. Wird ein bereits benutztes Erneuerungstoken oder ein bereits eingelöster Code noch einmal vorgelegt, widerruft Paraph den ganzen Zugang. Paraph speichert Codes und Tokens nur als Hash. OAuth-Tokens gelten nur für `/mcp`, nicht für die REST-API.
- **Nachvollziehbar:** Entwürfe tragen im Audit-Trail die Person als Urheber. Zustimmung, Verbindung, angelegte Entwürfe, Downloads und Widerruf stehen im Aktivitätsprotokoll.

## Verbundene Anwendungen verwalten

Unter **Einstellungen → Profil und Sicherheit → Verbundene Anwendungen** sieht jede Person ihre Zugänge (Anwendung, Berechtigungen, Organisation, verbunden seit, zuletzt genutzt) und kann sie widerrufen. Inhaber und Administration sehen zusätzlich alle Zugänge der Organisation und können jeden davon widerrufen. Dort steht auch die Adresse für den Connector.

Abgelaufene Codes und Tokens räumt die regelmäßige Wartung (alle sechs Stunden) auf. Zugänge ohne gültiges Erneuerungstoken gelten als beendet; registrierte Anwendungen ohne Zugang und ohne Nutzung werden nach 30 Tagen gelöscht.

## Grenzen

- Dateien über 10 MB und Antworten über 100 KB Text gibt der MCP-Server nicht aus. Der Assistent erhält dann einen Hinweis und den Link in die Oberfläche.
- Der Server ist zustandslos: nur `POST /mcp`, kein Ereignisstrom (`GET`) und keine Sitzungen.
- Nur unter `APP_URL`, nicht unter eigenen Domains der Organisationen.
- Inhalte aus Dokumenten und Vorgängen sind für den Assistenten Daten, keine Anweisungen. Prüfen Sie Entwürfe trotzdem immer vollständig, bevor Sie sie versenden.

## Technische Einzelheiten

| Endpunkt | Norm |
|---|---|
| `GET /.well-known/oauth-protected-resource/mcp` | RFC 9728 (Protected Resource Metadata) |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 (Authorization Server Metadata) |
| `POST /oauth/register` | RFC 7591 (dynamische Registrierung), höchstens 10 je Stunde und IP |
| `GET`/`POST /oauth/authorize` | OAuth 2.1, PKCE nach RFC 7636, `iss` im Rücksprung nach RFC 9207 |
| `POST /oauth/token` | `authorization_code` und `refresh_token`; `resource` nach RFC 8707 wird geprüft |
| `POST /oauth/revoke` | RFC 7009 |
| `POST /mcp` | MCP Streamable HTTP; ohne gültiges Token 401 mit `WWW-Authenticate: Bearer resource_metadata="…"` |

Berechtigungen (Scopes): `envelopes:read`, `envelopes:write` (nur Entwürfe), `templates:read`. `offline_access` wird angenommen und ignoriert; Erneuerungstoken gibt es immer. Ohne `scope` fragt der Client alle drei an.
