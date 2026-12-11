# GitHub and Railway deployment

This service is committed in the repository folder `railway-baileys-gateway/`.

## Railway

1. Connect the GitHub repository `safdarbaloch3321-cmyk/n8n`.
2. Select the branch you want to deploy.
3. Set the Railway service **Root Directory** to `/railway-baileys-gateway`.
4. Add a Railway Volume mounted at `/data`.
5. Add the variables documented in `.env.example`.
6. Generate the public HTTPS domain and set its URL in the n8n workflow's Gateway Config.

The project is now stored as ordinary extracted files in Git; no source archive reconstruction step is required.

Do not commit real `.env` files, WhatsApp auth state, QR codes, API keys, or database credentials.
