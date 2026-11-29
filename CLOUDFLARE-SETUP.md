# Hosting on Cloudflare (Workers + D1)

The same secure portal, running on Cloudflare. The page is served from `public/`, the server code runs as a Worker at `/api`, and the data lives in a D1 database.

## Free plan or paid plan
The project is set for the **free** Workers plan: `wrangler.toml` has `SCRYPT_N = "1024"`, a lighter password check that fits the 10 ms limit. It is still safe against guessing because logins lock after 5 wrong tries. If you later move to Workers Paid (about US$5 a month), delete that line to get the strongest setting, then have users change their passwords.

## Steps (you do these; never send me passwords)
1. Create a free Cloudflare account and, in **Workers & Pages**, subscribe to **Workers Paid**.
2. Add your domain to Cloudflare (buy it there, or change your domain's nameservers to the two Cloudflare gives you).
3. On a computer with Node.js 20+, open this folder in a terminal and run:
   - `npm install`
   - `npx wrangler login` (a browser opens; approve)
   - `npx wrangler d1 create portal-db` then copy the `database_id` it prints into `wrangler.toml`
   - `npm run cf:migrate`
   - `npx wrangler secret put ADMIN_PASSWORD` (type the admin password when asked)
   - `npx wrangler secret put SESSION_SECRET` (type a long random text, 40+ characters)
   - optional for SMS: `npx wrangler secret put ARKESEL_API_KEY` (use the variable name the portal expects, see `.env.example`)
   - `npm run cf:deploy`
4. In Cloudflare: Workers & Pages > student-assessment-portal > Settings > Domains & Routes > Add custom domain > your domain.
5. Open your domain, sign in as admin with the password you set, and change it when asked.
6. Trial with test students and one test SMS, then delete the test data.

## Test on your own computer first
`npm run cf:dev` (needs a `.dev.vars` file with `ADMIN_PASSWORD=...` and `SESSION_SECRET=...`).

## Backups
Cloudflare D1 keeps point-in-time history (Time Travel). Restore with `npx wrangler d1 time-travel restore portal-db --timestamp=<time>`. The Phase 2 plan adds an in-app backup button.

## Backups (built in)
- A backup runs by itself every night at 01:00 UTC (set by `[triggers]` in `wrangler.toml`; no extra step needed after `npm run cf:deploy`). The latest 14 are kept.
- The admin can also use **Settings > Backup & Restore** to back up now, download a copy to their own computer, or restore a backup. A safety copy of the current data is saved before every restore.
- Keep a downloaded copy somewhere outside Cloudflare now and then (for example at the end of each term).
- Free-plan note: Cloudflare D1 allows 500 MB per database on the free plan. Backups of a school with many photos can be large. If a backup ever fails with a storage error, tell me and I will lower how many are kept.

## Sending terminal reports to parents on WhatsApp
Page: **Parent Portal Access**. Pick the semester (and year / department / class to narrow it), then:
- **WhatsApp PDF** on a student's row sends that one parent their child's terminal report.
- **Send Terminal Reports (WhatsApp)** sends to every parent in the current filter.

Each report is made into a PDF named *student name - class*. Students are skipped (and shown why) if the parent has no phone number, the Terminal Report is switched off for them, or no scores are captured for that semester.

**Free way (works now, no setup):** on a phone, *Share PDF to WhatsApp* opens WhatsApp with the PDF attached — pick the parent and send. On a computer, *Download PDF + open chat* saves the PDF and opens the parent's WhatsApp chat with the message typed; attach the PDF (📎) and send. For many parents use *Send one by one* (it prepares the next PDF while you send), or *Download all PDFs (ZIP)*, which also includes a send list.

**Automatic way (one click for the whole class):** uses Meta's official WhatsApp Business Platform. Meta charges a small fee per message (check current WhatsApp pricing for Ghana); everything else stays free.
1. At business.facebook.com create a Meta Business account, then at developers.facebook.com create an app of type **Business** and add **WhatsApp**.
2. Add the school's phone number (a number **not** already used on the WhatsApp app) and verify it. Copy its **Phone number ID**.
3. In Business Settings > System users, create a system user, give it the app with *whatsapp_business_messaging* permission, and generate a **permanent token**.
4. In WhatsApp Manager > Message templates, create a **Utility** template named `terminal_report`, language English, with:
   - Header: **Document**
   - Body: `Dear {{1}}, please find attached the {{2}} Terminal Report for {{3}}. - Asuom Senior High School`
   Wait until it shows **Approved**.
5. In this folder run:
   - `npx wrangler secret put WHATSAPP_TOKEN` (paste the token)
   - `npx wrangler secret put WHATSAPP_PHONE_ID`
   - `npx wrangler secret put WHATSAPP_TEMPLATE` (type `terminal_report`)
   - `npm run cf:deploy`
6. Send one report to your own number to test. Every send (and any failure with WhatsApp's reason) is recorded in the sign-in trace.

Without a template, WhatsApp only delivers to parents who have messaged the school number in the last 24 hours, so set up the template before bulk sending.
