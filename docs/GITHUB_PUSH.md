# GitHub and Railway deployment

The Baileys Gateway source code, package files and deployment configuration are stored directly in the repository root. There is no separate `railway-baileys-gateway/` directory.

## Railway

1. Connect the GitHub repository `safdarbaloch3321-cmyk/n8n`.
2. Select the `main` branch.
3. Leave the Railway service **Root Directory** at its default so it builds from the repository root.
4. Add a Railway Volume mounted at `/data`.
5. Add the variables documented in `.env.example`.
6. Generate the public HTTPS domain and set its URL in the n8n workflow's Gateway Config.

The project is stored as ordinary extracted files in Git; no source archive reconstruction step is required.

Do not commit real `.env` files, WhatsApp auth state, QR codes, API keys, or database credentials.
