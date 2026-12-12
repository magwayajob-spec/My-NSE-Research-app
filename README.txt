THE COUNTER DESK v1.3.0 - deploy folder
=======================================
public/        the app (index.html, sw.js, manifest, icons)
src/index.js   the Cloudflare Worker: serves the app, forwards counting to GoatCounter, routes /api/*
src/auth.js    optional accounts: sign-up, sign-in, and the saved copy of each person's desk
public/account.js  the sign-in button, dialog and sync logic that the page loads
wrangler.jsonc Worker settings (name must match your Worker: my-nse-research-app)

1. IN GITHUB (magwayajob-spec/My-NSE-Research-app)
   - Delete the old copies of index.html, sw.js, manifest.webmanifest and the 4 icon .png files
     if they sit at the top of the repo.
   - Upload this folder's contents with the folders kept: public/, src/, wrangler.jsonc.
   - If the repo already has a wrangler.toml or wrangler.jsonc, replace it with this one
     (two config files for one Worker will conflict).
   - Commit. Cloudflare rebuilds the Worker from the repo by itself.

2. CHECK THE GOATCOUNTER NAME
   Open src/index.js and look at GC_SITE. It must be exactly your GoatCounter address:
   https://CODE.goatcounter.com   (set to maigwajob; your Cloudflare name is spelled magwayajob,
   so confirm which spelling your GoatCounter dashboard uses).

3. TEST
   a) Visit https://my-nse-research-app.magwayajob.workers.dev/gc/count.js
      You should see JavaScript text, not an error page.
   b) Open https://my-nse-research-app.magwayajob.workers.dev/ in a private window.
   c) After 10-30 seconds, refresh GoatCounter. One visit should appear.
   d) Look at Locations. If it shows Kenya, visitor addresses are being passed through. If it
      shows nothing useful, tell me; some setups need a different arrangement.

3b. OPTIONAL ACCOUNTS (new in 1.3.0)
   People can sign in with an email and password and the desk is kept in step across their devices.
   It is optional: with no account everything works exactly as before, and offline too.
   The accounts live in a Cloudflare D1 database that the Worker reaches as AUTH_DB.
   wrangler.jsonc already declares it ("counter-desk-accounts") without an id, so a normal deploy
   creates the database for you (needs wrangler 4.45 or newer, which Cloudflare's build uses).
   The tables are created automatically on first use. Nothing to run by hand.
   If your deploy complains about the database instead:
     - Cloudflare dashboard > Storage & Databases > D1 > Create database "counter-desk-accounts".
     - Copy its Database ID and add it to the d1_databases entry in wrangler.jsonc:
         { "binding": "AUTH_DB", "database_name": "counter-desk-accounts", "database_id": "PASTE-ID-HERE" }
     - Commit. Keep the binding name AUTH_DB.
   Until the database exists, the sign-in button simply stays hidden and the site is unaffected.
   Test: open the site, press "Account sign in" in the top bar, create an account, change a figure,
   then sign in from another browser. The same desk should appear.
   Notes: passwords are stored only as salted PBKDF2 hashes. The saved desk is NOT end-to-end
   encrypted (the "Save & lock" file still is). There is no password-reset email yet, because that
   needs an email service. To remove someone, delete their row in the D1 console (tables: users,
   desks, sessions) or let them use "Delete this account" in the account dialog.

4. WHAT IS COUNTED
   Visits, installs and big feature use, with no cookies and nothing the visitor types.
   (Signing in uses one cookie, cd_session, only for people who choose to sign in. Sign-ins are
   not counted.)
   Visitors whose browser sends Do Not Track or Global Privacy Control are not counted.
   Counting goes through your own address, so ad blockers that list goatcounter.com will not
   block it. The note at the bottom of "How to use this" tells visitors the same.

5. LATER UPDATES
   Change the version in public/sw.js (VERSION) and in public/index.html (app-version) every
   time you change the app, so installed phones pick up the new copy.
