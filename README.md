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
4. Let the deploy user restart it without a password:
   ```bash
   echo 'deploy ALL=(root) NOPASSWD: /usr/bin/systemctl restart english-tutor' | sudo tee /etc/sudoers.d/english-tutor
   ```
5. Point your domain at the server, put it in `deploy/Caddyfile`, copy that to `/etc/caddy/Caddyfile`, and run `sudo systemctl reload caddy`.

The service will not start until the first deploy has copied the app over.

## Automatic deploys

Every push to `main` runs `.github/workflows/deploy.yml`, which copies the app to the server, installs dependencies, restarts the service, and checks that it answers.

Add these under **Settings → Secrets and variables → Actions**:

| Secret | Value |
|---|---|
| `VPS_HOST` | Server IP or hostname |
| `VPS_USER` | SSH user, for example `deploy` |
| `VPS_SSH_KEY` | Private key whose public half is in that user's `~/.ssh/authorized_keys` |
| `VPS_PORT` | Optional, defaults to `22` |
| `VPS_PATH` | Optional, defaults to `/opt/english_learn` |
| `VPS_KNOWN_HOSTS` | Optional, output of `ssh-keyscan your-host`, to pin the server's identity |

Until the first three are set, the workflow checks the code and skips the deploy.

To make a deploy key: `ssh-keygen -t ed25519 -f deploy_key -N ""`, append `deploy_key.pub` to `~/.ssh/authorized_keys` on the server, and paste the contents of `deploy_key` into `VPS_SSH_KEY`.
