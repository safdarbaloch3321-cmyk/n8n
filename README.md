# Railway Baileys WhatsApp Gateway

This repository branch packages a Node.js backend that runs **Baileys directly**. It does not use Meta WhatsApp Cloud API or a third-party WhatsApp gateway provider.

## Deploy this branch to Railway

1. In Railway, create a project and choose **Deploy from GitHub Repo**.
2. Select this repository and branch: `feature/railway-baileys-gateway`.
3. Use the repository root as the service root. The root `Dockerfile` reconstructs and builds the backend bundle.
4. Add a Railway Volume to the service with mount path **`/data`**.
5. Add the environment variables below.
6. Generate a public HTTPS domain under Settings → Networking.
7. Keep **one replica** for this first version. The Baileys session registry is designed as one long-running process with one persistent volume.

## Required Railway variables

- `GATEWAY_API_KEY`: long random secret, at least 32 characters.
- `WEBHOOK_SIGNING_SECRET`: separate random secret, at least 32 characters.
- `N8N_WEBHOOK_URL`: the n8n **Production URL**, for example `https://YOUR-SUBDOMAIN.app.n8n.cloud/webhook/whatsapp-ai`.
- `DATA_DIR`: `/data`.
- `AUTH_DIR`: `/data/auth`.
- `STATE_FILE`: `/data/gateway-state.json`.
- `IGNORE_GROUPS`: `true` (recommended initially).
- `ADMIN_WHATSAPP_NUMBER`: optional admin number with country code, digits only.

Railway provides `PORT`. The service listens on `0.0.0.0:$PORT`.

Generate separate secrets on your computer (do not commit them and do not paste them into chat):

```bash
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

Run the command twice: once for `GATEWAY_API_KEY` and once for `WEBHOOK_SIGNING_SECRET`.

## n8n setup

1. Import `n8n/WHATSAPP_AI_AUTOMATION_SYSTEM_RAILWAY.json` from the backend bundle, or keep using the updated workflow already imported into your n8n account.
2. Re-select your MongoDB Atlas credential on all MongoDB nodes.
3. Re-select your Google Gemini credential on the Gemini Chat Model node.
4. Set the workflow's `gateway_base_url` to the Railway HTTPS domain (without a trailing slash).
5. Create one reusable n8n Header Auth credential for the Gateway:
   - Header name: `Authorization`
   - Header value: `Bearer YOUR_GATEWAY_API_KEY`
   Assign it to every HTTP Request node that calls the Railway backend.
6. Set Railway's `N8N_WEBHOOK_URL` to the n8n Production URL.
7. Activate the n8n workflow only after credentials and the Gateway URL are configured.

**MongoDB architecture:** n8n connects directly to your existing remote MongoDB Atlas database and stores customers, conversations, messages and leads. This Gateway stores only its WhatsApp session/auth data and delivery state on the Railway Volume; it does not connect to MongoDB, so no Railway outbound IP allowlist entry is needed.

## First connection

Use the authenticated session API to create a business/account session, connect it, then retrieve its QR code from the session QR endpoint. Scan it from WhatsApp → Linked Devices. Each separate number must be authorised by scanning its own QR code. Sessions are then restored from `/data/auth` on restart, subject to WhatsApp's session validity.

Check service health at:

- `https://YOUR-RAILWAY-DOMAIN/health`
- `https://YOUR-RAILWAY-DOMAIN/health/ready`

## Important limitations and safety

- Baileys is an unofficial WhatsApp Web integration, not an official WhatsApp Business API. Accounts may be restricted or logged out. Test with a dedicated number and do not send unsolicited bulk messages.
- The Railway Volume contains sensitive WhatsApp authentication material. Restrict project access; never commit or share the `/data` folder.
- Keep one replica. Do not horizontally scale this first version.
- Unit tests and static workflow checks are included in the bundle. A Railway deployment, real QR scan, and real WhatsApp message exchange must still be tested after deployment.

## Project bundle

The `deployment/baileys-bundle-XX.part` files are ordered binary fragments of the compressed backend source archive. The root Dockerfile concatenates them and extracts the source during Railway's build. You do not need to manually unpack the parts.
