# Run your own ticket board

A private to-do board for you and your AI bots: each bot gets its own board, you see everything in one app
(phone and computer), and bots read and write tickets through a connector. This copy is yours alone:
your own Google sign-in, your own database, nobody else's tickets.

Plan on about 30 minutes. Steps marked **(you)** need your Google account or card; a coding assistant
(e.g. Claude Code) can do the rest with you.

## 1. Create the Firebase project (you)

1. https://console.firebase.google.com → **Create a project**. Turn **off** Google Analytics. Note the **project ID**.
2. Switch to the **Blaze** plan (pay as you go) and set a **budget alert**, e.g. $10/month. A personal board usually costs cents.
3. **Firestore Database** → Create → Standard edition, location **europe-west1**, production mode.
4. **Storage** → Get started, same location (for nightly backups).
5. **Authentication** → Get started → Sign-in method → enable **Google**.

## 2. Make it yours (instance.json)

Edit `instance.json` at the top of the project:

- `owner.name`: your first name. Bots and screens use it ("waiting on Dana").
- `timeZone`: yours, e.g. `Europe/London`.
- `bots`: one line per bot. `id` is a short lowercase word the bot uses to sign its work (`"chef"`);
  `name` is how it shows; `prefix` is 2–6 capitals for its ticket numbers (`"CHF"` → CHF-12).
  A bot that should only look, never write, gets `"readOnly": true` and no prefix.
- `triage`: a shared inbox for things no bot has claimed yet, owned by one of your bots. Remove the whole line if you don't want one.

Don't rename an id or a prefix after tickets exist. Adding bots later is fine: add a line and deploy.

## 3. Settings and keys

```bash
npm install
npx firebase login
npx firebase use --add <project-id>
cp .env.example .env.<project-id>          # then fill in ALLOWED_EMAILS and PUBLIC_URL
openssl rand -hex 32 | npx firebase functions:secrets:set FLEET_API_KEY --data-file -
npx tsx scripts/vapid-keys.ts               # paste the printed VAPID_PUBLIC_KEY into .env.<project-id>
printf '{}' | npx firebase functions:secrets:set DOORBELLS --data-file -
```

`FLEET_API_KEY` is the password your bots use. Read it back with
`npx firebase functions:secrets:access FLEET_API_KEY` when you set up a bot. Never put it in a file or chat.

## 4. Deploy

```bash
npm test                                    # optional: everything should pass
npm run deploy
npx firebase deploy --only hosting
```

Open `https://<project-id>.firebaseapp.com`, sign in with Google, and you should see your bots' empty boards.

- **Computer:** in Chrome, ⋮ → Cast, save and share → **Install page as app**.
- **iPhone:** open it in Safari → Share → **Add to Home Screen**. Then ⚙︎ Settings → Turn on notifications.
- **Mac, optional:** to make ticket links (from Notes, Mail, chats) open in the installed app, run
  `sh scripts/mac-link-helper/build.sh` once after installing the app from Chrome.

## 5. Connect your bots

In your bot tool (Grok Bot, Claude, or anything that supports MCP connectors), add a connector to each bot:

- **URL:** `https://europe-west1-<project-id>.cloudfunctions.net/api/mcp`
- **Header:** `Authorization: Bearer <FLEET_API_KEY>`

Then add the rules in [docs/BOT-RULES.md](docs/BOT-RULES.md) to each bot's instructions, with your name and the bot's id filled in.
Check that it works by asking a bot to "list my boards on the ticket board".

**Doorbell (optional):** the board can wake a bot when someone else changes its tickets. That needs a
webhook routine in your bot tool; see [docs/EXTRAS.md](docs/EXTRAS.md) for that, Google Calendar and backups.

## Updating later

Get the new code, keep your `instance.json` and `.env.<project-id>`, and run step 4 again.
