# Leanova Voice: AI receptionist platform (Powered by Leanova)

## Run it
1. Install Node.js 22 or newer.
2. In this folder: `npm install`, then `npm start`.
3. Open http://localhost:3000

## Hosting: Azure App Service
Leanova Voice runs on **Azure App Service** (Linux, Node 22). No other host is used.
1. Azure portal > **Create a resource > Web App**: Publish **Code**, Runtime **Node 22 LTS**, Operating system **Linux**,
   region close to customers, and an App Service plan (Basic B1 or higher keeps it awake; Free F1 sleeps and has a daily limit).
2. Web App > **Settings > Environment variables**: add the values from `.env.example` (at least `NODE_ENV=production`,
   `SESSION_SECRET` = a long random value, `ELEVENLABS_API_KEY`, `PUBLIC_URL` = the app's https address).
   Data: either `DATABASE_URL` for **Azure Database for PostgreSQL** (with `PGSSL=true`), or `DB_FILE=/home/data/db.json`
   (App Service keeps `/home`; one instance only).
3. Web App > **Configuration > General settings**: Startup command `npm start`, **HTTPS only** on.
   **Health check** path: `/api/config`.
4. Web App > **Overview > Download publish profile**. In GitHub: Settings > Secrets and variables > Actions:
   secret `AZURE_WEBAPP_PUBLISH_PROFILE` = the whole file, variable `AZURE_WEBAPP_NAME` = the Web App's name.
5. Every push to `main` now runs the tests and, if they pass, deploys (`.github/workflows/azure-deploy.yml`).
   Pull requests only run the tests.

## Turn on voice (ElevenLabs)
1. In ElevenLabs, open **Developers → API Keys** and create a key with access to **Agents / Conversational AI**.
2. Copy `.env.example` to `.env` and paste the key after `ELEVENLABS_API_KEY=`.
3. Restart with `npm start`. New sign-ups now get a real ElevenLabs voice agent.
   For workspaces created before the key was added, open Knowledge and click "Read website again".

## Pages
- `/`: home page (6 domains, animated graphics, pricing, FAQ)
- `/demo`: Book a demo form (saved in data/db.json under "leads")
- `/signup`: Try for free. Reads the website and creates the workspace and agent.
- `/login`: log in
- `/app`: workspace (Assistant, Your agent, Knowledge, Conversations, Share & embed)
- `/talk/<id>`: public page where anyone can talk to a company's agent

## Tests
`npm test` runs the server against a local fixture website and a local mock of ElevenLabs (no real calls, no cost).
It covers website-reader address checks, duplicate sign-ups, honest agent status, transcript ownership,
call limits and settlement, restart persistence, account isolation and rate limits.

## How calls are limited
- The ElevenLabs agent only accepts calls with a signed URL (`enable_auth`), so every call goes through `POST /api/call/start`.
- Before handing out a signed URL the server checks: the agent is ready, the request comes from this site or the business's own website,
  the free-trial allowance (`TRIAL_SECONDS`), calls per workspace (`CALLS_PER_WORKSPACE`) and across the service (`MAX_CONCURRENT_CALLS`).
- Each admitted call reserves up to `CALL_MAX_SECONDS`. The provider ends calls at that length, and the widget ends them earlier if less time is left.
- After the call the server settles the actual duration from ElevenLabs' own record, exactly once. Until then the full reservation counts.
- Embed code from before this change (`data-agent=...`) keeps working through the same checks.

## Workspace status
`ready` (shown as "Agent ready") means the voice agent was created and confirmed. Other states:
`knowledge-ready` (no ElevenLabs key), `voice-failed` (with a "Try again" button), `error` (website could not be read).

## Sign in with Google, Microsoft or Apple
One click, no password. Each product has its own separate login:
- Leanova Voice uses its **own** registration with each provider. Only tokens issued to Leanova Voice's client ID by the
  provider's issuer are accepted, so a login to HKAIVERSE, Practice Studio or any other product cannot open Leanova Voice
  (and a Leanova Voice login cannot open them).
- Accounts, workspaces and permissions live only in Leanova Voice's database. Nothing is shared with other products.
- Each button appears once its values are set (see `.env.example`). Register `<PUBLIC_URL>/auth/<google|microsoft|apple>/callback`
  as the return link with each provider. Apple needs an Apple Developer account and HTTPS (it answers with a form POST).
- Optional guards: `<PROVIDER>_BLOCKED_CLIENT_IDS` (refuse to start with another product's registration),
  `MICROSOFT_ALLOWED_TENANTS`, `MICROSOFT_REQUIRED_ROLE`. An email the provider marks as unverified is not used.
- A new person who signs in with a button adds their company, with no password. A sign-in is never joined to an existing
  account by email alone: the owner logs in first, then uses "Connect Google / Microsoft / Apple sign-in" in the dashboard.

## Before going live (still to do)
- Check the ElevenLabs workspace: agent authentication works with the pinned SDK, real call durations, and account-level spending limits.
- Run real calls (microphone, interruptions, end and reload) in Chrome, Safari and on a phone.
- Run the tests against Postgres and test a restore.
- Set up Azure App Service and Azure Database for PostgreSQL (see Hosting) and point the domain at it.
- Email verification and password reset, demo-request notifications, and self-service data deletion (privacy policy and terms are at /privacy and /terms; have them reviewed).
- Booking, transfer and CRM actions do not exist yet: the agent only takes requests.
