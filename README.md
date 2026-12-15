# HIROBOT

WhatsApp and Discord bot. This source is based on the upstream HirooSy/HIROBOT snapshot from November 19, 2026 (version 1.0), with the Baileys dependency updated to `@hiroosy/baileys-lite` `^0.4.9` to match the Wispbyte installation. Four hard-coded API-key literals were removed; set `YTM_API_KEY`, `ALIGHTMOTION_API_KEY`, `REACTION_API_KEY`, and `OCR_SPACE_API_KEY` in a private environment if you need those optional integrations.

## Run

Requires Node.js 20. Install dependencies with `npm ci`. Keep `.env` and all authentication/session files private. For local pairing, load the environment and start the bot with:

```sh
node --env-file=.env lib/start.js --pair <WhatsApp phone number>
```

In WhatsApp, open **Linked devices**, choose **Link with phone number**, and enter the pairing code shown in the terminal. The bot's start script is `lib/start.js`.

Commands include `.ssweb`, `.video`, and `.videodl`; the bot also includes AI, media download, group management, and owner tools. Configuration names are listed in `.env.example`. Store any real values only in a private local `.env` or the repository's Actions secrets, never in this repository.

Upstream source: https://github.com/HirooSy/HIROBOT. The upstream license is included in `LICENSE`.
