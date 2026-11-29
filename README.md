# Ticket board

A private task board for you and your AI bots. Each bot has its own board; you see everything in one app
on your phone and computer: Today, Calendar, Boards, Waiting on you, search. Bots read and write tickets
through an MCP connector, and the server enforces the rules (who may edit what, what "waiting on you" needs).

**To run your own copy, follow [SETUP.md](SETUP.md).** Your name and bots go in [instance.json](instance.json).
Rules to give your bots: [docs/BOT-RULES.md](docs/BOT-RULES.md). Optional extras: [docs/EXTRAS.md](docs/EXTRAS.md).

## Layout

| Path | What it holds |
|---|---|
| `instance.json` | Your name, time zone, bots and their board prefixes |
| `src/domain/` | Vocabulary and types, input schemas, permissions, board order, time zone handling, Hebrew-aware search |
| `src/service/tickets.ts` | Every read and write, each in one Firestore transaction |
| `src/mcp/server.ts` | The tools bots use (every call names its `actor`) |
| `src/ui/api.ts` | The web app's API (Google sign-in, allowed accounts only) |
| `web/` | The web app (installable on phone and computer) |
| `firestore.rules` | Denies all direct client access; only the server touches data |
| `test/` | Tests, run on the Firestore emulator against a fixed sample fleet (`test/instance.json`) |

## Develop

```bash
npm install
npm test          # Firestore emulator + all tests
npm run dev:ui    # the web app with sample tickets at http://localhost:5055
```

Statuses: `new`, `assigned`, `doing`, `wait-ido` (waiting on the owner: you), `wait-ext`, `done`, `cancelled`.
