# English Tutor

A one-page web app for practising spoken English with a voice tutor on the Gemini Live API. Open the page, press **Start talking**, and speak.

## Accounts

People sign in with an email and password. New accounts need an invite link, which an admin creates on the **Admin** page (one link per person).

- **First admin:** register with the value of `APP_PASSWORD` as the invite code. That works only until an admin exists.
- **Daily limit:** everyone shares one Gemini API key, so each person has a daily token limit (`DAILY_TOKEN_LIMIT`, default 500,000, resets at midnight UTC). An admin can change it per person or disable an account.
- **Forgotten password:** there is no reset by email yet.

Accounts live in `data/db.json` (or `DATA_DIR`). Passwords are stored as salted scrypt hashes.

Conversations are saved per person, one file each, under `conversations/` in the same data folder (the newest 200 are kept). Each person can re-read or delete their own on the **History** page.

## Run locally

Needs Node 22 or newer.

```bash
cp .env.example .env    # then put your Gemini API key in it
npm install
npm start               # http://localhost:3000
```

With `APP_PASSWORD` empty, the first account created from the same machine becomes the admin.

## Deploy

Browsers only allow the microphone over HTTPS, so a public server needs a domain with HTTPS in front of the app (see `deploy/Caddyfile`).

Settings, as environment variables or a `.env` file next to `server.js`:

| Variable | Purpose |
|---|---|
| `GOOGLE_AI_STUDIO_API_KEY` | Gemini API key. Required. |
| `APP_PASSWORD` | Invite code for the first admin account. Required on a public server. |
| `DATA_DIR` | Folder for `db.json` and the saved conversations. Defaults to `data` next to the app. |
| `HOST`, `PORT` | Address to listen on. Defaults to `127.0.0.1` and `3000`. |
| `DAILY_TOKEN_LIMIT` | Default tokens per person per day. |
| `DAILY_CONNECTION_LIMIT` | Connections per person per day (one lasts about 10 minutes; each resume or reconnect uses one). Default 200. |

**In Docker, mount a volume on the data folder.** Without one, every deploy starts with an empty database and all accounts and saved conversations are lost. For example `-v english_data:/app/data`, or set `DATA_DIR` to wherever the volume is mounted. The image must include every `.js`, `.html` and `.css` file in the repository root.

Without Docker, `deploy/english-tutor.service` is a systemd unit you can adapt.

## Automatic deploys

Every push to `main` fires a GitHub webhook (**Settings → Webhooks**) that tells the server to pull the new version and restart the app. There are no deploy secrets in this repository.

GitHub Actions runs a quick check of the code on each push (`.github/workflows/ci.yml`). It does not deploy and does not block the webhook.
