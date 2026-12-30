# HIROBOT

WhatsApp and Discord bot. This copy tracks upstream HirooSy/HIROBOT `main`, synced to commit `72bf6b0` (December 16, 2026), with these local changes kept on top:

- `config.js` is committed here and holds only non-secret settings. Owners, moderators, API keys and tunnel values are read from `.env` (`OWNER`, `MODERATOR`, `GEMINI_KEYS`, `CF_TOKEN`, `CF_HOSTNAME`, `GIT_TOKEN`, ...).
- The Baileys dependency stays on `@hiroosy/baileys-lite` `^0.4.9`, the version the saved WhatsApp session was created with.
- Hard-coded API-key literals are removed; set `YTM_API_KEY`, `ALIGHTMOTION_API_KEY`, `REACTION_API_KEY`, and `OCR_SPACE_API_KEY` in `.env` if you need those optional integrations.
- Local plugins kept on top of upstream: `plugins/internet/anime.js`, `plugins/internet/tv.js`, `plugins/dl/apkpure.js` with `lib/scrapers/src/apkpure.js`, `plugins/tools/viewonce.js`, and the owner commands `plugins/owner/limit.js` (`.limit`) and `plugins/owner/update.js` (`.update`).
- `upstream.json` records the upstream commit this copy was synced to; `.update` uses it to tell your edits apart from upstream changes.

## Run

Requires Node.js 20. Install dependencies with `npm ci`. Keep `.env` and all authentication/session files private. For local pairing, load the environment and start the bot with:

```sh
node --env-file=.env lib/start.js --pair <WhatsApp phone number>
```

In WhatsApp, open **Linked devices**, choose **Link with phone number**, and enter the pairing code shown in the terminal. The bot's start script is `lib/start.js`.

Commands include `.ssweb`, `.video`, and `.videodl`; the bot also includes AI, media download, group management, and owner tools. Configuration names are listed in `.env.example`. Store any real values only in a private local `.env` or the repository's Actions secrets, never in this repository.

Upstream source: https://github.com/HirooSy/HIROBOT. The upstream license is included in `LICENSE`.
