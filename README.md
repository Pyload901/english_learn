# English Tutor

A web app for practising spoken English with a voice tutor on the Gemini Live API. Open the page, tap what you want to practise, and speak.

- **Home:** choose a practice; tapping it starts the session. The first time, a screen explains the microphone before the browser asks for it.
- **Missions:** a scene with a goal, such as getting your manager to move a deadline, and three phrases to try. The tutor plays the other person and corrects nothing. The summary says whether the goal was reached, which phrases were used and what to fix, and offers a second try with a twist right away, with those corrections on screen. What is got right in that second try does not count toward learning it: it has to come back another day. The missions are in `missions.js`; adding one there is all it takes.
- **Check-in:** three open questions without help, offered at the start and then every four weeks. From the second one on, its summary puts quotes from the first one next to new ones and says what changed, or that nothing did. Quotes that are not in the transcripts are dropped. It gives no grades.
- **Progress:** days practised in the last four weeks, old mistakes next to how the person says it now, check-ins, and what still comes back.
- **Conversation:** pause, resume, ask for feedback, end the session.
- **Session summary:** ending a session opens its written summary: what to fix, words picked up, what to practise next, and the conversation itself. It is written once by a text model (`SUMMARY_MODEL`) and kept; its tokens count toward the person's day.
- **Mistakes that come back:** a summary lists every mistake it finds, the three that matter most first and the rest behind "Show more", and all of them are remembered. Each one is stored with the rule it breaks, how much it matters and what the learner was talking about. Mistakes that break the same rule are one weakness: the biggest one comes back first, with two of the three places at most. When a mistake is due, the tutor steers a later conversation toward it without saying so (up to three per session, not in Pronunciation, and not when the learner asks to practise something else, such as a tense: then the mistake waits), and the summary says whether it came back or was got right. After being got right it waits 2 days, then 7; the third time right it counts as learned. Getting it wrong starts it again. When each one returns and which goes first is in `mistakes.js`, the list of grammar rules in `rules.js`, and what the tutor is told in `coach.js`. Those notes are written by code from the database, so they stay about as short for someone with a thousand mistakes as for someone with three. A mistake is recorded when the session's summary is written; if someone closes the app without ending the session, the app writes that summary by itself about ten minutes later and leaves an alert. Deleting a session also deletes what it recorded.
- **Say it better:** the summary also shows where the learner was right but plain ("very good"), or explained something because the exact word was missing, with two or three better ways to say it. It comes from the same model call as the corrections. Code counts the words they lean on. The learner keeps the phrases they want, and a mission's second try shows them.
- **Vocabulary:** practises the phrases someone kept. There is no list of English words: everyone's list grows from their own sessions. The tutor describes a situation and the learner has to find the phrase, up to five per session. Code reads in the transcript who said it first: the learner, and it goes away for 2 days, then 7, then it is learned; the tutor, and it stays due. Saying a kept phrase unprompted in any other session counts too. The calendar, the count and what the tutor is told are in `vocabulary.js`.
- **History:** every session, each opening its summary.
- **Alerts:** the bell on Home. The app writes an alert when a summary is ready, when an hour's practice is used up (at most once a day), and when an admin changes the person's hourly limit. New accounts get a welcome.
- **Install:** the app is a PWA. On a phone, "Add to Home screen" (or the browser's Install) gives it its own icon and opens it without the browser's bars. It still needs the internet; with no connection it shows a "No connection" page. The icons in `icons/` are placeholders.
- **Your account:** tutor accent, microphone, light or dark, groups, sign out. Accent, microphone and theme are kept in the browser, not in the account.

## Accounts

People sign in with an email and password. New accounts need an invite link, which an admin creates on the **Admin** page (one link per person).

- **First admin:** register with the value of `APP_PASSWORD` as the invite code. That works only until an admin exists.
- **Hourly limit:** everyone shares one Gemini API key, so each person has a token limit that starts again every hour (`HOURLY_TOKEN_LIMIT`, default 2,000,000). An admin can change it per person or disable an account. A ceiling per day (`DAILY_TOKEN_LIMIT`, default 10,000,000, resets at midnight UTC) keeps one person from using the full hourly limit all day.
- **Forgotten password:** there is no reset by email yet.

### Teachers and groups

An admin makes someone a teacher on the **Admin** page. A teacher creates groups (**Your account → Groups you teach**) and sends each group's link to the students, who need an account of their own and join by themselves.

- **What a teacher sees,** from the day each student joins: the days they practise, the missions they reach, and their corrected mistakes (a short quote and the better version), plus which kinds of mistake the group shares. Never a conversation, what a check-in shows, or anything from before joining. The join page says so before the student accepts; `join.html` and the `/api/teacher/*` routes must keep saying and doing the same.
- **What a teacher can do:** assign missions, which appear on the students' Home until they reach the goal, and remove someone from the group. A student can leave at any time.
- Admins can have groups too, but nobody sees another teacher's group.

Passwords are stored as salted scrypt hashes.

Conversations are saved per person (the newest 200 are kept; check-ins are counted apart). Each person can re-read or delete their own on the **History** page.

## Data

Everything lives in a Postgres database: accounts, sessions, invites, daily usage, saved conversations, mistakes and groups. The app keeps no files of its own, so it can be redeployed, restarted or run as several copies without losing anything.

### Changing the database

The tables are defined in code, in `schema.js` ([Drizzle](https://orm.drizzle.team)). That file is the source of truth; nobody writes `CREATE TABLE` by hand.

1. Edit `schema.js`.
2. Run `npm run db:generate -- --name what_changed`. It compares the schema with the last migration and writes the difference as a new numbered file in `migrations/`. It does not touch any database.
3. Read the new file, then commit it together with `schema.js`.

When the app starts it applies the migrations its database has not seen yet, in order, each one once. So a deploy updates the database by itself, and every environment ends up with the same tables.

Never edit or delete a migration that has shipped: write a new one. GitHub fails the check if `schema.js` and `migrations/` disagree.

Older versions kept everything in JSON files under `data/` (or `DATA_DIR`). If that folder is still there and the database has no accounts, the app copies the accounts, sessions, invites, usage and conversations into the database the first time it starts, and leaves the files untouched.

Back up the database, not the app. For example `pg_dump "$DATABASE_URL" > backup.sql`.

## Run locally

Needs Node 22 or newer and a Postgres database. With Docker, this starts one that matches the `DATABASE_URL` in `.env.example`:

```bash
docker run -d --name english-db -e POSTGRES_PASSWORD=dev -p 5432:5432 \
  -v english_db:/var/lib/postgresql/data postgres:17
```

```bash
cp .env.example .env    # then put your Gemini API key in it
npm install
npm start               # http://localhost:3000
```

With `APP_PASSWORD` empty, the first account created from the same machine becomes the admin.

### Tests

`npm test` runs the server against a real database and checks accounts, invites, limits and saved conversations. It **erases everything** in the database it is given, so it reads a separate setting:

```bash
TEST_DATABASE_URL=postgres://postgres:dev@localhost:5432/english_test npm test
```

GitHub runs the same tests on every push.

## Deploy

Browsers only allow the microphone over HTTPS, so a public server needs a domain with HTTPS in front of the app (see `deploy/Caddyfile`).

Settings, as environment variables or a `.env` file next to `server.js`:

| Variable | Purpose |
|---|---|
| `GOOGLE_AI_STUDIO_API_KEY` | Gemini API key. Required. |
| `APP_PASSWORD` | Invite code for the first admin account. Required on a public server. |
| `DATABASE_URL` | Postgres connection string, `postgres://user:password@host:5432/database`. Required. For a hosted database that needs TLS, add `?sslmode=require`. |
| `DATABASE_POOL_SIZE` | Most database connections one copy of the app opens. Default 10. |
| `HOST`, `PORT` | Address to listen on. Defaults to `127.0.0.1` and `3000`. |
| `HOURLY_TOKEN_LIMIT` | Default tokens per person per hour. Default 2,000,000. Every turn counts the whole conversation so far again, so one long session uses far more than several short ones. |
| `DAILY_TOKEN_LIMIT` | Most tokens per person per day, whatever their hourly limit. Default 10,000,000. If it is lower than a person's hourly limit, the hourly limit counts. |
| `SUMMARY_MODEL` | Text model that writes session summaries (default `gemini-flash-lite-latest`). |
| `CATCH_UP_SECONDS` | How often to look for sessions closed without ending them, to write their summary. Default 60. |
| `DAILY_CONNECTION_LIMIT` | Connections per person per day (one lasts about 10 minutes; each resume or reconnect uses one). Default 200. |

The image must include every `.js`, `.html` and `.css` file in the repository root, **the `migrations/` folder** (the app will not start without it), the `fonts/` folder (without it the pages fall back to the system font), and `manifest.webmanifest` with the `icons/` folder (without them the app cannot be installed on a phone). The app container needs no volume.

**The database is what must survive.** Either use a hosted Postgres (Neon, Supabase, RDS and the like), or run Postgres in its own container with a volume and leave that container alone when the app is redeployed. With Docker Compose:

```yaml
services:
  app:
    build: .
    env_file: .env          # DATABASE_URL=postgres://postgres:<password>@db:5432/postgres
    depends_on:
      db:
        condition: service_healthy
  db:
    image: postgres:17
    environment:
      POSTGRES_PASSWORD: <password>
    volumes:
      - english_db:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD", "pg_isready", "-U", "postgres"]
      interval: 5s
      retries: 10
volumes:
  english_db:
```

Do not publish the database port to the internet.

Without Docker, `deploy/english-tutor.service` is a systemd unit you can adapt.

## Automatic deploys

Every push to `main` fires a GitHub webhook (**Settings → Webhooks**) that tells the server to pull the new version and restart the app. There are no deploy secrets in this repository.

GitHub Actions runs the tests on each push (`.github/workflows/ci.yml`). It does not deploy and does not block the webhook.

## Look and credits

Colours, type, spacing and shapes are defined once, as CSS variables at the top of `style.css`, and every page uses them. The main rules: one main button per screen, every control is a pill, areas are separated by tone and not by lines, yellow is only for corrections and coral is the tutor's voice.

- Fonts: [Figtree](https://github.com/erikdkennedy/figtree) and [Gabarito](https://github.com/naipefoundry/gabarito), served from `fonts/` under the SIL Open Font License (texts in that folder).
- Icons: [Phosphor Icons](https://phosphoricons.com), copyright (c) 2023 Phosphor Icons, MIT License, pasted into the pages as SVG.
