# CRM for WhatsApp

<!-- epifive:header -->
> One shared WhatsApp inbox for your team, with contacts, deals, campaigns, chatbots and an AI assistant, on the official Cloud API or a QR-linked number.

[![Licence: MIT](https://img.shields.io/badge/licence-MIT-0a7560?style=flat-square)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/epifive/whatsapp-crm?style=flat-square&label=release&color=4f5bd5)](https://github.com/epifive/whatsapp-crm/releases/latest)
[![GitHub stars](https://img.shields.io/github/stars/epifive/whatsapp-crm?style=flat-square&color=b5791b)](https://github.com/epifive/whatsapp-crm/stargazers)

**[Docs & guide on epifive.com](https://www.epifive.com/blog/crm-for-whatsapp-open-source-whatsapp-crm?utm_source=github&utm_medium=readme&utm_campaign=whatsapp-crm)** · **[Live demo](https://crm-for-whatsapp-demo.epifive.com)** · **[Download the latest release](https://github.com/epifive/whatsapp-crm/releases/latest)**

**Open-source, multi-tenant WhatsApp CRM SaaS: shared team inbox, contacts and deals, campaigns,
chatbot flows and an AI assistant** — on the official WhatsApp Cloud API or any WhatsApp number via
QR code (an unofficial connection: read the ban-risk note below), with plans and online payments. Built with Next.js 16,
React 19, Prisma and PostgreSQL.

**Live demo:** https://crm-for-whatsapp-demo.epifive.com — one-click demo logins on the sign-in page
(`admin@demo.test`, `owner@demo.test` or `agent@demo.test`, password `demo1234`; data resets daily).

![Team inbox](documentation/images/app-inbox.jpg)

> [!WARNING]
> **QR-code connections are unofficial and can get a number banned.** They use
> [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial WhatsApp Web client. WhatsApp does not allow
> unofficial clients and may temporarily or permanently ban numbers that use them. The warm-up, pacing and daily
> limits in this app lower the risk but cannot remove it, so never connect a number you cannot afford to lose. For
> business-critical numbers use the official
> [WhatsApp Business Platform (Cloud API)](https://developers.facebook.com/docs/whatsapp/cloud-api), which this app
> fully supports.

## Features

- **Two ways to connect WhatsApp**, chosen per number: Meta's official Cloud API, or any WhatsApp
  number by scanning a QR code (with warm-up, pacing and daily limits to lower the ban risk).
- **Real-time team inbox:** assignment, internal notes, tags, quick replies, media, read receipts,
  typing indicators, 24-hour window handling and approved templates.
- **CRM:** contacts with custom fields, CSV import/export, segments, consent tracking, a
  drag-and-drop deals pipeline, tasks with reminders and a contact timeline.
- **Campaigns:** Meta templates (sync, create and submit for approval) or free text with spintax on
  QR numbers, scheduling, throttled sending and live delivery reports.
- **Chatbot flow builder:** menus, questions with validation, conditions, delays, assignment, tags,
  deals, webhooks and AI replies; keyword, first-message and campaign-reply triggers.
- **AI assistant** on each workspace's own OpenAI, Gemini or Claude key: reply suggestions, rewrite,
  translation, chat summaries and auto-replies from a knowledge base.
- **REST API and signed webhooks** for every workspace.
- **SaaS billing:** plans with limits and features, trials, Stripe, Razorpay, PayPal and bank
  transfer, coupons, taxes and invoices.
- **Super-admin panel:** workspaces, plans, payments, "view as owner", branding, email templates
  and SMTP.
- **White label** (app name, logo, colour, favicon), **translation-ready** (right-to-left
  supported) and a **web installer**.

| Dashboard | Contacts | Deals pipeline |
| --- | --- | --- |
| ![Dashboard](documentation/images/app-dashboard.jpg) | ![Contacts](documentation/images/app-contacts.jpg) | ![Deals](documentation/images/app-deals.jpg) |
| **Campaign report** | **Chatbot flow builder** | **AI assistant** |
| ![Campaign](documentation/images/app-campaign-report.jpg) | ![Flow builder](documentation/images/app-flow-builder.jpg) | ![AI](documentation/images/app-settings-ai.jpg) |

More screenshots are in [`documentation/images`](documentation/images).

## Hosted version & paid installation

Need CRM for WhatsApp hosted for you, installed on your own server, or customised? Contact
**[EpiFive](https://www.epifive.com/services#custom-app-development)**.
- Step-by-step guide: [CRM for WhatsApp on the EpiFive blog](https://www.epifive.com/blog/crm-for-whatsapp-open-source-whatsapp-crm)
- More open-source projects: [epifive.com/open-source](https://www.epifive.com/open-source)

## Quick start

```bash
git clone https://github.com/epifive/whatsapp-crm.git
cd whatsapp-crm
npm install
npm run dev                   # web app + realtime -> http://localhost:3000 (opens the installer)
npm run dev:worker            # background worker, in a second terminal
```

The web installer (`/install`) checks the server, connects the PostgreSQL database, runs the
migrations and creates the platform admin (optionally with demo data). The full guide (installation,
connecting WhatsApp, billing, updating, FAQ) is in
[`documentation/index.html`](documentation/index.html) (open it in a browser).

## Requirements

- Node.js 20.9+ (22 LTS recommended) and PostgreSQL 14+ — or Docker with Compose
- Or MySQL 8.0.13+ / MariaDB 10.6+ instead of PostgreSQL (see [MySQL / cPanel](#mysql--cpanel))
- A domain with HTTPS for production (Meta only sends webhooks to HTTPS)

## Production install

**Docker:**

```bash
cp .env.example .env          # set POSTGRES_PASSWORD, APP_KEY and APP_URL
docker compose up -d --build
```

**VPS (PM2):**

```bash
npm ci
npm run build
pm2 start ecosystem.config.cjs
```

Then open the app in the browser: the **web installer** (`/install`) checks the server, connects the database, runs the migrations and creates the platform admin (optionally with demo data). Nginx: see `deploy/nginx.conf`.

Command-line alternative to the installer:

```bash
cp .env.example .env          # set DATABASE_URL, APP_KEY, APP_URL
npx prisma migrate deploy
npm run create-admin -- --email you@example.com --name "Your Name" --password "a-strong-password"
npm run seed:demo             # optional demo data
```

The app runs as two processes: the web app (`npm start`) and the background **worker** (`npm run worker`) for campaigns, QR connections, chatbot timers, reminders and billing.

## MySQL / cPanel

PostgreSQL is the default and recommended database. Where only MySQL is available (most cPanel
shared hosting), the app also runs on **MySQL 8.0.13+ or MariaDB 10.6+**:

- Use a `mysql://` connection URL — in the installer pick **Database type: MySQL / MariaDB**, or set
  `DATABASE_URL="mysql://USER:PASSWORD@localhost:3306/DBNAME"` in `.env`. `DATABASE_PROVIDER=mysql` is
  optional (it must match the URL). Driver options go in the query string, e.g. `?connectionLimit=3`
  (default 5 connections; shared hosts limit connections per user).
- `npx prisma migrate deploy` (and the installer) then use `prisma/mysql/schema.prisma` and
  `prisma/mysql/migrations`. Both database clients are generated on `npm install`.
- **cPanel "Setup Node.js App"**: Node.js 22, application root = the app folder, startup file `app.cjs`.
  Upload the code, run `npm install`, `npm run build` and `npm run build:server` (compiles the
  custom server and worker to `dist/`), then open `/install`.
- **Background worker**: shared hosting usually allows no always-on process. Without it the CRM,
  inbox, contacts, deals, tasks and the Cloud API webhooks work, but campaigns don't send, QR
  numbers can't connect, chatbot delays/timeouts, task reminders, outgoing webhooks and billing
  emails don't run (they wait as jobs until a worker runs). If your host allows it, keep
  `node dist/worker.mjs` running (e.g. a VPS, PM2 or the host's process manager).

How MySQL differs, for developers:

| | PostgreSQL | MySQL / MariaDB |
| --- | --- | --- |
| Schema | `prisma/schema.prisma` (source of truth) | `prisma/mysql/schema.prisma`, generated by `npm run db:mysql`: long text fields become `TEXT`/`LONGTEXT` (never `VARCHAR(191)`), `String[]` becomes a JSON array |
| Migrations | `prisma/migrations` | `prisma/mysql/migrations` (`npm run db:mysql -- --migration NAME`, needs `SHADOW_DATABASE_URL`) |
| Job queue | pg-boss | `wacrm_job` table polled by the worker (`QUEUE_POLL_SECONDS`, default 2): same retries, schedules and per-chat ordering, no priorities |
| Realtime | LISTEN/NOTIFY | in-process + `wacrm_realtime` table polled while browsers are connected (`REALTIME_POLL_MS`, default 1000) |
| Search | `mode: "insensitive"` | the `utf8mb4_unicode_ci` collation (case-insensitive; unique names are too) |

After changing `prisma/schema.prisma`, run `npm run db:mysql` and add a MySQL migration; the tests
fail while the generated schema is out of date. Code that needs a provider-specific query uses
`isMysql()` from `src/lib/db-provider.ts` and the helpers in `src/lib/db-dialect.ts`.

## Development

Until SMTP is configured in **Admin › Settings**, outgoing emails are saved as JSON files in `storage/mail-outbox/`.

## Scripts

| Script | Purpose |
| --- | --- |
| `npm run dev` / `npm run dev:worker` | Web app / worker with reload |
| `npm run build` / `npm start` / `npm run worker` | Production build, web app, worker |
| `npm run build:server` | Compile the server, worker and scripts to `dist/` (cPanel / Passenger: startup file `app.cjs`) |
| `npm run db:mysql` | Regenerate the MySQL schema from `prisma/schema.prisma` (`-- --check`, `-- --migration NAME`) |
| `npm run typecheck` / `npm run lint` | TypeScript (with route types) / ESLint |
| `npm test` | Unit and integration tests (needs `TEST_DATABASE_URL`) |
| `npm run test:e2e` | Browser tests: the main journey and a layout scan of every page at 6 screen widths. Uses its own `*_e2e` database (wiped on each run), a fake Meta API and Google Chrome; run `npm run build` first for speed |
| `npm run create-admin` | Create or promote a platform admin (also closes the web installer) |
| `npm run seed:demo` | Add the demo workspace and example plans |
| `npm run demo:reset` | Public demo server only (`DEMO_MODE=true`): **wipes all data** and creates the demo accounts; the worker repeats it every `DEMO_RESET_HOURS` |

## Project structure

```
server.ts                 Next.js + Socket.IO server (and the installer gate)
src/app/                  Pages and API routes (App Router); /install is the web installer
src/server/               Realtime server, background worker and its jobs
src/lib/                  Auth, tenancy, WhatsApp, campaigns, flows, AI, billing, installer
prisma/                   Database schema, migrations and the demo seeder
messages/                 UI translations (en.json)
documentation/            User and admin guide (HTML)
deploy/                   Nginx example
tests/                    Vitest tests
e2e/                      Playwright end-to-end tests
```

## Translations

UI text lives in `messages/en.json`. To add a language, copy it to `messages/<code>.json`, translate the values and add the code to `LOCALES` in `src/i18n/config.ts` (and to `RTL_LOCALES` for right-to-left languages).

## Contributing

Bug reports and pull requests are welcome — please open an
[issue](https://github.com/epifive/whatsapp-crm/issues) first for larger changes. Run
`npm run lint`, `npm run typecheck` and `npm test` before sending a PR.

## License

[MIT](LICENSE) © 2026 EpiFive

---

<p align="center">Made by <b>EpiFive</b> — <a href="https://www.epifive.com/?utm_source=github&utm_medium=readme&utm_campaign=whatsapp-crm">www.epifive.com</a> · <a href="https://www.epifive.com/open-source?utm_source=github&utm_medium=readme&utm_campaign=whatsapp-crm">more open-source projects</a></p>
