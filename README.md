# Sentilense

Sentilense connects to the managed Tish Lyon Google Business Profile, discovers its five branches, loads paginated reviews ordered by latest update, extracts artist mentions, and classifies sentiment.

## Run locally

1. Copy `.env.example` to `.env.local`. It documents every variable the app reads, with defaults: sign-in, the Apify source and its cost controls, the scheduled sync, the Shopify payroll section.
2. Create a Google Cloud OAuth **Web application** client.
3. Enable three APIs: **My Business Account Management** (`mybusinessaccountmanagement.googleapis.com`), **My Business Business Information** (`mybusinessbusinessinformation.googleapis.com`), and **My Business API v4** (`mybusiness.googleapis.com`, serves the Reviews resource). The v4 library page is broken in the *new* Cloud Console UI — enable it from the **old** Console at `https://console.developers.google.com/apis/api/mybusiness.googleapis.com/overview` or via `gcloud services enable mybusiness.googleapis.com --project=<your-gcp-project-id>` (the id used in Aug 2026 is quoted in `docs/PROMPT-HISTORY.md`, first Google setup entry). Request Business Profile API access if Google requires it.
4. Add these values to `.env.local`:

```env
GOOGLE_CLIENT_ID=your-client-id
GOOGLE_CLIENT_SECRET=your-client-secret
GOOGLE_REDIRECT_URI=http://localhost:3000/api/auth/google/callback
GOOGLE_SESSION_SECRET=use-a-long-random-value
```

5. Add the same callback URL in Google Cloud OAuth credentials.
6. Run `npm.cmd run dev`, open `http://localhost:3000`, click **Connect now**, approve access, then click **Sync now**.

## Railway deployment

1. Push this repository to GitHub.
2. In Railway, create a project and choose **Deploy from GitHub repo**.
3. Railway will use `railway.json`, run `npm run build`, and start with `npm run start`.
4. In Railway service **Variables**, add:

```text
GOOGLE_CLIENT_ID
GOOGLE_CLIENT_SECRET
GOOGLE_SESSION_SECRET
GOOGLE_REDIRECT_URI=https://YOUR-RAILWAY-DOMAIN.up.railway.app/api/auth/google/callback
```

5. In Google Cloud, add that exact HTTPS callback URL to the OAuth client.
6. Deploy, open the Railway domain, click **Connect now**, choose the Google account that manages Tish Lyon, approve access, and click **Sync now**.

Use Railway variables for secrets. Never commit `.env.local` or paste credentials into chat. The Google account must manage the Tish Lyon Business Profile and its verified locations. The app currently stores workspace records as JSON under `DATA_DIR`; use a database before sharing one workspace across multiple users or devices.

## Access control

Sentilense is a private workspace. Anyone opening the URL without a valid password session is sent to the sign-in page.

- Admin accounts are listed in `ADMIN_EMAILS` (comma-separated) and seeded from `ADMIN_PASSWORD`, which must be set in the deployment environment. `ADMIN_PASSWORD` stays authoritative: changing it there changes the password on the next sign-in.
- The admin clicks **Invite users** in the sidebar, sets an email + password, and that person can sign in.
- Only the admin can add/remove invited users; everyone else sees the shared, synced data.
- Any signed-in member can run **Sync now** and **Refresh replies** (since v0.2.1). Both bill Apify per review returned; the server-side guards - pause switch, monthly review budget, projected-size gate, one paid run at a time - apply to every caller alike.
- Persisted state (synced reviews + user list) lives in `DATA_DIR` (Railway: attach a volume at `/data` and set `DATA_DIR=/data`).
