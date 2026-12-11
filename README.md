# n8n + Railway Baileys WhatsApp automation

The Railway-hosted Baileys Node.js backend is stored in `railway-baileys-gateway/` as ordinary extracted source files.

- **Railway service Root Directory:** `/railway-baileys-gateway`
- **WhatsApp connection:** Baileys runs directly inside the Node.js backend.
- **AI and automation:** The single workflow stays in your existing n8n Cloud workspace and uses your Gemini and MongoDB Atlas credentials.
- **Database:** n8n connects to MongoDB Atlas; the Gateway stores WhatsApp session/auth state on its Railway Volume.

Open `railway-baileys-gateway/README.md` for deployment steps, environment variables, QR connection, API endpoints and security notes.

The n8n workflow export is intentionally not duplicated in this Railway service folder because it is already imported in your n8n Cloud workspace.

Do not commit live API keys, database passwords, WhatsApp authentication state, QR codes, or `.env` files.
