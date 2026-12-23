# Connecting NetJana: keys, CraftMyFunnel, and signal sources

NetJana delivers buyer signals only. It holds no company database. There are three ways data moves in and out of your workspace. The same notes appear in the app (the plug icon at the top right, and the last step of setup).

## 1. Your API key

- One key per workspace. Send it as `x-api-key` on pull and ingest requests.
- Treat it like a password. Do not paste it into chat, tickets or code. If it leaks, rotate it.

## 2. CraftMyFunnel

Signals push to **your own** CraftMyFunnel workspace. There is no shared workspace.

**Connect:** App > API Manager > CraftMyFunnel Signal Link. Enter the workspace URL, API key and signing secret. Org admins only. The key and secret are stored encrypted; afterwards only the last 4 characters of the key are shown. The URL must be a public `https` address.

**Catch up after a missed push:**

```
GET /v1/intel/leads?since=<ISO-8601>&limit=<1-200>&cursor=<opaque>
x-api-key: <your key>
```

- Oldest first. Follow `next_cursor` until it is `null`.
- Signals only (company, sector, region, stage, score, why now, what they need, next step). No contact details are returned.
- Rate limited to 60 requests per minute per key.
- One lead: `GET /v1/intel/leads/{lead_id}`.

**Operators:** the global `CRAFTMYFUNNEL_*` env vars apply only to tenant ids listed in `CRAFTMYFUNNEL_ENV_FALLBACK_ORGS`, and every use is logged. The global `CONVOSPAN_WEBHOOK_URL` and `CONVOSPAN_API_KEY` work the same way: they apply only to tenant ids listed in `CONVOSPAN_ENV_FALLBACK_ORGS`.

## 3. Other websites feeding signals

Approved sources post buyer signals to your workspace over HTTPS:

```
POST /api/ingest/{source}
x-api-key: <your key>
x-source-signature: <HMAC-SHA256 of the raw body>   # when signing is enabled
```

Sources: `gem`, `indiamart`, `funding`, `naukri`, `zauba`, `mca`, `parivesh`, `rera`. The sending server's IP must be on your allowlist.

## 4. Search terms from Google (optional)

In setup, step 2 ("Target buyers"), **Use search terms from Google** shows what people typed into Google when the user's own website came up. The user ticks terms and they are added to the buyer keywords. No AI is involved.

- Works only for a website in the signed-in person's Google Search Console. New or quiet websites may show few terms or none, and Google leaves out rare searches.
- Read-only (`webmasters.readonly`). Nothing from Google is stored: the access is held encrypted in the open page for up to 15 minutes, and Google ends it after about an hour.
- Keywords are saved only when the user finishes setup.

**Operators:** the button is hidden until these are set.

1. In Google Cloud, enable the **Google Search Console API**.
2. Set up the consent screen in testing mode, add the scope `https://www.googleapis.com/auth/webmasters.readonly`, and list each person who may use it as a test user. Opening it to everyone needs Google's verification and a domain you own.
3. Create an OAuth client of type **Web application**. Its authorized redirect URI must be exactly `https://<your domain>/setup`.
4. Set `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` and `GOOGLE_OAUTH_REDIRECT_URL` (the same address as in step 3; `docker-compose.oracle.yml` fills it in). These are separate from `GOOGLE_API_KEY`.
