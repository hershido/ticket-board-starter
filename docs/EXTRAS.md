# Optional extras

## Doorbells: wake a bot when someone else changes its board

- Bots can always call `what_changed_for_me` to see what others changed on their boards.
- If your bot tool can run a routine from a webhook, the board can "ring" it: once every 2 minutes at most,
  when you or another bot creates, hands over, comments on, answers, reopens or reschedules one of its tickets.
- Set it up per bot (the webhook key is typed hidden, never shown): `npm run doorbell -- set <bot-id>`.
  Also `list`, `remove <bot-id>`, and `ring <bot-id>` to test.

## Google Calendar

- One-way: timed tickets appear as events in a dedicated calendar.
- Create a calendar (e.g. "Tickets"), share it with your project's runtime service account
  (`<project-number>-compute@developer.gserviceaccount.com`, "Make changes to events"),
  put its id in `CALENDAR_ID` in `.env.<project-id>`, and deploy again.
- Existing tickets: `npm run calendar:backfill -- --live`.

## Backups

- Every night at 03:00 a JSON backup goes to Storage: `backups/ticket-board-YYYY-MM-DD.json`.
- Restore into an empty project:
  `GOOGLE_APPLICATION_CREDENTIALS=<service-account.json> GCLOUD_PROJECT=<project-id> npm run restore -- ticket-board-YYYY-MM-DD.json`

## Checking the connector

`MCP_URL=https://europe-west1-<project-id>.cloudfunctions.net/api/mcp FLEET_API_KEY=$(npx firebase functions:secrets:access FLEET_API_KEY) npm run smoke`
