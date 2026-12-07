# English Tutor

A one-page web app for practising spoken English with a voice tutor on the Gemini Live API. Open the page, press **Start talking**, and speak.

## Run locally

Needs Node 22 or newer.

```bash
cp .env.example .env    # then put your Gemini API key in it
npm install
npm start               # http://localhost:3000
```

## Deploy to a VPS

Browsers only allow the microphone over HTTPS, and anyone who can reach the app can spend your API key. So a public server needs both a domain with HTTPS and `APP_PASSWORD` set.

One-time setup on the server (Ubuntu or Debian, as a user called `deploy`):

1. Install Node 22+ and [Caddy](https://caddyserver.com/docs/install).
2. Create the app folder and its `.env`:
   ```bash
   sudo mkdir -p /opt/english_learn && sudo chown deploy: /opt/english_learn
   nano /opt/english_learn/.env     # GOOGLE_AI_STUDIO_API_KEY=... and APP_PASSWORD=...
   chmod 600 /opt/english_learn/.env
   ```
3. Install the service from `deploy/english-tutor.service` (instructions are at the top of that file).
4. Point your domain at the server, put it in `deploy/Caddyfile`, copy that to `/etc/caddy/Caddyfile`, and run `sudo systemctl reload caddy`.

## Automatic deploys

Every push to `main` fires a GitHub webhook (**Settings → Webhooks**) that tells the server to pull the new version and restart the app. There are no deploy secrets in this repository.

GitHub Actions runs a quick check of the code on each push (`.github/workflows/ci.yml`). It does not deploy and does not block the webhook.
