# Leanova Voice: AI receptionist platform (Powered by Leanova)

## Run it
1. Install Node.js 20 or newer.
2. In this folder: `npm install`, then `npm start`.
3. Open http://localhost:3000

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

## Before going live (not done yet)
- Move data from data/db.json to a real database (e.g. Supabase)
- Send an email to Leanova on each demo request
- Host it (e.g. Render / Railway / Azure) with HTTPS and a domain
- Limit free-trial minutes in ElevenLabs so trials don't run up the bill
