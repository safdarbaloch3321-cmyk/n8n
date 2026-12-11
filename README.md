# n8n + Railway Baileys WhatsApp automation

This repository contains the Railway-hosted Baileys Node.js backend at the repository root. The existing WhatsApp AI workflow remains in your n8n Cloud workspace.

## Architecture

- **Railway Gateway:** Baileys connection, QR login, session recovery, incoming/outgoing WhatsApp messages.
- **n8n Cloud:** the existing single workflow, Gemini AI calls, customer conversations, lead logic, and MongoDB Atlas operations.
- **MongoDB Atlas:** accessed directly by n8n. The Gateway does not connect to Atlas.
- **Google Gemini:** configured in your existing n8n credential.

## Deploy from GitHub

1. In Railway, select this repository and the `main` branch (or the branch containing this change).
2. Set the service **Root Directory** to the repository root (`/`; leave the field at its default/root setting if Railway already uses the repository root).
3. Add a Railway Volume mounted at `/data`.
4. Add the environment variables from `.env.example`.
5. Generate a public HTTPS domain in Railway.
6. Set the Gateway URL in the existing n8n workflow's `Workflow Config` node.
7. Set Railway's `N8N_WEBHOOK_URL` to the n8n Webhook node's **Production URL**.
8. Keep one Gateway replica; this service uses one session registry and one attached volume.

Railway injects `PORT`; the app listens on `0.0.0.0:$PORT`. The `/health/ready` route is configured as the Railway health check.

## Required Railway variables

| Variable | Purpose |
|---|---|
| `GATEWAY_API_KEY` | Bearer token used by n8n when calling Gateway endpoints. Use a long random value (48+ characters). |
| `WEBHOOK_SIGNING_SECRET` | Separate secret for Gateway-to-n8n event signing. |
| `N8N_WEBHOOK_URL` | n8n Webhook node's Production URL. |
| `DATA_DIR` | `/data` |
| `AUTH_DIR` | `/data/auth` |
| `STATE_FILE` | `/data/gateway-state.json` |
| `IGNORE_GROUPS` | `true` by default. |
| `ADMIN_WHATSAPP_NUMBER` | Optional admin number, digits and country code only. |

Generate both secrets locally (run twice; do not commit them or paste them into chat):

```bash
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

## n8n configuration

The n8n workflow remains in your n8n Cloud workspace; it is not required to build or run this Railway backend.

- Keep the MongoDB Atlas credential and Gemini credential assigned in n8n.
- Set `Workflow Config.gateway_base_url` to the Railway HTTPS domain (no trailing slash).
- Configure the Gateway HTTP Request nodes with the `Authorization: Bearer YOUR_GATEWAY_API_KEY` header.
- Copy the webhook **Production URL** into Railway as `N8N_WEBHOOK_URL`.
- Activate the n8n workflow only after these values and credentials have been configured.

The Gateway holds WhatsApp auth/session data and its event-delivery state on the Railway Volume. n8n stores customers, messages, conversations, leads and handoffs in MongoDB Atlas. This design avoids requiring a Railway static outbound IP for Atlas.

The workflow export is intentionally not included in this repository because the workflow is already imported and maintained in your n8n Cloud workspace. The short note at `n8n/README.md` documents this separation.

## First WhatsApp connection

All routes except `/health` and `/health/ready` require an Authorization bearer token.

Create a session:

```bash
curl -X POST "https://YOUR-RAILWAY-DOMAIN/api/v1/sessions" \\
  -H "Authorization: Bearer YOUR_GATEWAY_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"business_id":"baloch_web","account_id":"main_whatsapp","business_name":"Baloch Web Services","account_name":"Primary WhatsApp"}'
```

Use the returned `session_id` to start its connection:

```bash
curl -X POST "https://YOUR-RAILWAY-DOMAIN/api/v1/sessions/wa_baloch_web_main_whatsapp/connect" \\
  -H "Authorization: Bearer YOUR_GATEWAY_API_KEY"
```

Read its QR data URL:

```bash
curl "https://YOUR-RAILWAY-DOMAIN/api/v1/sessions/wa_baloch_web_main_whatsapp/qr" \\
  -H "Authorization: Bearer YOUR_GATEWAY_API_KEY"
```

Scan the QR from WhatsApp → Linked devices → Link a device. The QR endpoint returns a PNG data URL. Each additional WhatsApp number must authorise its own session.

## Included functionality

- Baileys pinned to `@whiskeysockets/baileys@7.2.0`.
- Express API protected by a bearer token.
- Multiple sessions, one per business/account.
- QR and optional pairing-code endpoints.
- Persistent auth files in `/data/auth`.
- Automatic reconnect with exponential backoff.
- Incoming message normalisation and duplicate suppression.
- HMAC-SHA256 event signing, verification and processing leases.
- Retry and dead-letter handling.
- Idempotent outgoing messages.
- Human handoff pause/resume and optional urgent admin notification.
- Health endpoints.

## Local checks

```bash
npm install
npm run check
npm test
```

The current automated suite has 8 unit tests. These checks do not replace a real Railway deployment, WhatsApp QR scan, or live message test.

## Important security and operating notes

- The Baileys multi-file auth state is stored on the Railway Volume. Treat `/data/auth` as highly sensitive and never commit or share it. This code does not provide application-level AES encryption of the session files.
- Use one replica with one attached Volume. Do not horizontally scale this first version.
- Baileys is an unofficial WhatsApp Web integration, not the official WhatsApp Business Platform. It may stop working when WhatsApp changes its protocol or the account may be restricted. Test with a dedicated number, obtain customer consent, and do not send unsolicited bulk messages.
- Do not commit `.env`, real API keys, MongoDB passwords, QR codes or WhatsApp auth files.
