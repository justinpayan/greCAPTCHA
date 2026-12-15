# greCAPTCHA: Assessing Understanding as Evidence of Research Authorship Under Generative AI

Authors: Justin Payan*, Bálint Gyevnár*, Atoosa Kasirzadeh, Nihar B. Shah; (* equal contribution)

The `main` branch contains the source code for the public greCAPTCHA web
application at [www.grecaptcha.com](https://www.grecaptcha.com). The code used
to run the paper’s experiments is maintained on the
[`paper_experiments`](https://github.com/justinpayan/greCAPTCHA/tree/paper_experiments) branch.

## Summary

greCAPTCHA is a manuscript-specific assessment tool. Researchers upload a
paper and contribution statement, generate a reusable question set through
OpenRouter, and run timed participant assessments with rubric-based feedback.

It supports fill-in-the-blank, multiple-choice, and free-response questions;
private saved sets and templates; participant links; per-account CSV export;
and SQLite backups. Answer keys and account-only metadata are never sent to
the participant during an assessment.

The [paper](https://arxiv.org/abs/2609.20481) describes
how the assessment elicits evidence that claimed authors understand their
manuscript and can take responsibility for it. The study’s anonymized data
from 31 participants is available in [`data_anonymized/`](data_anonymized/).

If you use our work please cite it. A bibtex blurb is available [below](#please-cite).

## Local setup

Requirements: Node.js 20.9+. Set `OPENROUTER_CREDENTIAL_ENCRYPTION_KEY` to 32
random base64-encoded bytes before connecting a test creator's OpenRouter account.
Production also requires a separate 32-byte `DATA_ENCRYPTION_KEY`. Disposable local
development may set `DATA_ENCRYPTION_REQUIRED=false`, as shown in `.env.example`.

```bash
npm install
cp .env.example .env.local
npm run dev
```

Open <http://localhost:3000>. Signed-out visitors see the project landing page
(`src/components/landing-page.tsx`); signed-in accounts see their dashboard. The database is created under `data/`, and
checked-in Drizzle migrations run automatically on startup.

For question-set PDF downloads, install headless Chromium with
`npx playwright-core install --only-shell chromium` or set `CHROME_PATH` to a
local Chromium or Chrome executable. The production Docker image includes Chromium.

Minimum `.env.local` configuration:

```dotenv
DATABASE_URL=./data/public-grecaptcha.db
RATE_LIMIT_SALT=a_stable_random_value
PUBLIC_BASE_URL=https://your-public-hostname.example
```

Keep `RATE_LIMIT_SALT` secret and stable. Use a fresh `DATABASE_URL` for the
public demo.

## Researcher workflow

Saved question configurations can be shared using the import and export controls
under **Advanced → Saved templates**. See the [template JSON format](docs/template-json.md).

Test owners can import attempt JSON or a completed PDF printout from a generated
question set’s overview. Scans are transcribed into ungraded attempts for the
owner to grade when ready. See the [attempt JSON format and API](docs/attempt-json.md).

1. Create an account at `/signup` with a username and password, or return
   through `/login`.
2. Independently choose **who pays OpenRouter costs** and **who uploads source
   material**. Both controls apply to the Basic and Advanced creation forms.
3. If the test creator pays, connect or paste an app-specific OpenRouter key.
   It is encrypted on the server and used for generation and automatic grading.
   If the test taker pays, their key is used transiently and is never stored.
4. If the test creator uploads, provide the PDF (or a public PDF URL) and
   contribution/coverage statement while creating the test. If the test taker
   uploads, those fields appear on the invitation instead.
5. Creator-pay/creator-upload generates one reusable question set with a
   `/take/...` link. The other three combinations create a reusable `/invite/...`
   link and generate a separate question set for each test taker.
6. Submission starts grading immediately when the creator pays. When the test
   taker pays, the completion screen asks them to provide their key again.
   After the result appears, the test taker may leave optional
   feedback beneath each question and submit all comments once; the submission
   is then immutable.
7. **Tests I've Created** lists generated tests and invitation templates first.
   Expand a test to manage its individual attempts and grading reports. Invitation
   links and whole-test deletion live on the parent; reset, report, and
   single-attempt deletion actions live on each child attempt. Deleting a
   template also deletes every generated manuscript, attempt, grade, and
   feedback record created from that invitation.
8. Export responses with **Export all attempts as CSV**.
9. Select tests and use **Download selected PDFs** to get a ZIP with one
   question PDF per set. Open a set to download its question paper or answer key.

Test names are unique per creator, case-insensitively, across generated sets
and saved invitation templates.

The plan page is researcher-only and includes item descriptions and progress.
The participant sees one question at a time plus a clickable overview of the
entire assessment. Drafts autosave, participants may revisit any question, and
answers are locked together only when the assessment is finally submitted.
Every manual submission asks for confirmation, including when every question
contains an answer.
Skipped and timed-out items remain distinct from ordinary wrong answers in the
review and export.

### Batch assessments for a class

With **Creator pays** and **Creator uploads** selected, choose **Batch** and
add report PDFs, codebase ZIPs, or repository links. Open the resulting folder
under **Tests I've Created** to add late submissions. Use **Download question
PDFs** for a ZIP of ready question sets and **Download grade report PDFs** for a
ZIP of graded attempts. The default account quota is 10,000 saved tests, with one
slot per report or codebase.

Upload completed scans from the folder as they arrive. The app reads the printed
test code and title, imports clear matches as ungraded attempts, and lists scans
that need review. Use **Grade ungraded attempts** when ready. **Edit rubric**
opens the folder's question families with read-only question prompts and a
choice of fixed or model-written rubrics for each family. Use **Regrade folder**
to apply saved rubric changes to existing attempts. For a
codebase folder whose test model handles text only, scan import uses a
PDF-capable model from the same endpoint. Generation and grading use the
folder's configured test model.

## Assessment behavior

- A landing page appears before each question set. It always states the overall
  time limit, or that time is unlimited. Timing starts only when the participant
  presses **Start**.
- The taking screen has no per-question countdowns or soft limits. Question-open
  durations and first-interaction timings are still recorded for analysis.
- New templates default to a 30-minute overall timer, which can be changed or
  cleared for unlimited time. The timer is enforced server-side; when it expires,
  all autosaved drafts are submitted as-is and genuinely unanswered questions
  are marked timed out.
- **Previous**, **Next**, and the numbered overview can open any question.
  **Submit assessment** finalizes all drafts, with a warning if any questions
  remain unanswered.
- Questions are presented by type first (multiple choice, then fill in the
  blank, then free response) and by manuscript page second.
- Warm-up questions are excluded from the overall score.
- Fill-in-the-blank and multiple-choice items are graded deterministically;
free responses are graded in grouped model calls using their rubrics.
- Questions, options, rubrics, feedback, and answers support LaTeX through
  KaTeX. Malformed math is shown as source text.
## Access and data

Accounts use scrypt password hashes and revocable, opaque server-side sessions.
Signed-in users can select **Change password** from the dashboard, confirm their
current password, and choose a new password of at least 10 characters. A
successful change revokes every existing session and immediately creates a new
session for the browser that performed the change.
Test-taker keys are never stored by the server. A pasted or
browser-managed key is sent over HTTPS only for generation or grading, held in
process memory for that job, and discarded. Test-creator keys connected through
OAuth PKCE or direct paste are encrypted at rest with
`OPENROUTER_CREDENTIAL_ENCRYPTION_KEY` so creator-funded submissions can be graded
immediately even when the creator is offline. Every stored creator key must
have a positive spending limit and future expiration date.
Connected-key screens show only generic status and safeguard metadata, never a
plaintext or shortened key value.
Each account can access only its own sets, templates, attempts, and exports.
Participant links are capability URLs, so treat them as sensitive. The server
keeps API keys and answer keys private, and timing is recorded authoritatively
on the server.

The app stores research data in SQLite at `DATABASE_URL`. In production the complete
database is encrypted at the page level with SQLCipher-compatible AES-256 encryption.
That includes generated questions and answer keys, drafts and submitted answers, grades,
rubrics, timing records, contribution statements, and participant feedback. Manuscripts,
template materials, temporary generation uploads, and app-created backups are encrypted
separately with authenticated AES-256-GCM envelopes. Decryption occurs only in the
authorized server process's memory.

TLS protects browser/API traffic when the app is served from its Railway HTTPS domain,
and plaintext HTTP PDF links are rejected. OpenRouter requests also use HTTPS. Generation
and free-response grading necessarily disclose relevant manuscript, question, answer,
grade, or feedback content to OpenRouter for processing; configure OpenRouter retention
and privacy controls under the study's data-processing requirements.

Exports contain submitted responses, scores, answer keys, and timing data. Downloads are
plaintext on the researcher's device and leave the server-side encryption boundary, so
handle them under the study's retention and privacy requirements. Signup and login are
throttled, and per-account set/attempt limits are configurable. The app does not provide
email recovery or an audit log.

Enable backups with:

```dotenv
BACKUP_DIR=./data/backups
BACKUP_INTERVAL_MINUTES=60
BACKUP_KEEP=48
```

Backups include a consistent encrypted database snapshot and encrypted companion files.
Do not use the stock `sqlite3` CLI's `.backup` command: it does not configure this
application's cipher or key. Use the app-created backup directory or a Railway volume
snapshot, both of which retain ciphertext at rest.

With the app stopped, restore an app-created backup using the same master key:

```bash
npm run data:restore -- ./data/backups/<backup-folder>
```

The restore command verifies the backup key, re-encrypts the restored database under the
live database subkey, restores encrypted companion files, and retains the previous encrypted
data in a timestamped rollback directory until the operator removes it after verification.

## Production on Railway

Railway Hobby is the intended low-cost deployment. The app runs as one
long-lived Node container with one persistent SQLite volume. Do not increase
the replica count: SQLite and a Railway volume belong to one service instance.

1. Push the repository to GitHub and create a Railway project from it. Railway
   detects `railway.toml` and builds the included `Dockerfile`.
2. Add a 1–5 GB volume mounted at `/app/data`.
3. Set `DATABASE_URL=./data/public-grecaptcha.db`,
   `BACKUP_DIR=./data/backups`, `RATE_LIMIT_SALT`, `PUBLIC_BASE_URL`, and
   both `DATA_ENCRYPTION_KEY` and `OPENROUTER_CREDENTIAL_ENCRYPTION_KEY`, plus the
   optional limits shown in `.env.example`. Set `DATA_ENCRYPTION_REQUIRED=true`.
   Keep the salt and both encryption keys stable across deployments. Replacing
   `DATA_ENCRYPTION_KEY` without a controlled rekey makes all research data and
   backups unreadable; replacing the credential key makes registered creator
   credentials unreadable.
4. Generate a Railway HTTPS domain or attach a custom domain, then set
   `PUBLIC_BASE_URL` to that exact `https://` origin.
5. In the volume Backups tab, schedule daily, weekly, and monthly snapshots.
   Before a schema deployment, create and lock a manual snapshot.

The `/api/health` readiness probe checks the database and volume directory.
Question generation and free-response grading use SQLite-backed job metadata.
A restart interrupts jobs using temporary test-taker keys, while creator-funded
generation and grading jobs resume from the encrypted creator credential. Run one Railway instance.
Two jobs run at once by default; adjust
`JOB_CONCURRENCY` between 1 and 4 only after checking memory and OpenRouter limits.

Railway volume snapshots can be restored from the Backups tab. To take an
off-platform copy, use Railway's volume file browser/CLI to download the newest
database backup directory. A volume wipe also removes Railway-hosted snapshots,
so retain occasional off-platform copies for important data.

### One-time encryption of an existing volume

Do this during a maintenance window, with the app unavailable to users:

1. Create a final pre-migration recovery copy and restrict access to it.
2. Generate `DATA_ENCRYPTION_KEY` with `openssl rand -base64 32`; store it as a
   Railway secret and place one recovery copy in an institution-approved secrets
   manager with MFA and limited access.
3. Set `DATA_ENCRYPTION_REQUIRED=true`.
4. For one deployment only, override the service start command with
   `npm run data:encrypt && npm start`. The converter is resumable: it verifies and
   skips already-encrypted data.
5. Verify health, login, PDF viewing, an assessment, grading, feedback, export, and
   backup restoration. Restore the normal `npm start` command afterward.
6. Securely delete the pre-migration plaintext recovery copy and any plaintext
   Railway snapshots after an encrypted recovery point has been verified.

Never run the converter while another app instance is using the SQLite database.
Losing `DATA_ENCRYPTION_KEY` permanently loses access to the database, stored files,
and backups.

To rotate the key, stop the app, leave `DATA_ENCRYPTION_KEY` set to the old key, set
`NEW_DATA_ENCRYPTION_KEY` to a newly generated 32-byte base64 key, and run
`npm run data:encrypt`. After it verifies and re-encrypts the live data and retained
backups, replace `DATA_ENCRYPTION_KEY` with the new value, remove
`NEW_DATA_ENCRYPTION_KEY`, and restart. Retain the old key only until an encrypted
recovery point under the new key has been restored successfully.

This single-replica design is appropriate for roughly 5–50 concurrent demo
users. If write contention, high-availability requirements, or hundreds of
simultaneous users become likely, migrate the data and sessions to managed
Postgres and run the job worker as a separate service.

## Automated tests

The default suite uses a temporary SQLite database and deterministic fake
OpenRouter responses. Unexpected network requests fail, so it costs nothing
and requires no API key.

```bash
npm test
npm run test:watch
```

Tests cover account/session security, encrypted creator credentials, ephemeral
test-taker keys, all four payer/uploader combinations, automatic and taker-funded grading,
immutable per-question feedback, generation, assessment stages, tenant
isolation, duplicate job prevention, and bounded concurrent provider work.

There is also an explicitly opt-in live grading smoke test. It is excluded from
`npm test` and can spend OpenRouter credit. Set all three variables before
running it:

```bash
RUN_LIVE_OPENROUTER_TEST=1
OPENROUTER_TEST_API_KEY=your_test_key
OPENROUTER_TEST_MODEL=provider/model
npm run test:live-openrouter
```

Use a restricted low-balance key and a low-cost model. Never put test keys in
source control or CI logs.

After deployment, run the unauthenticated health/authentication smoke test:

```bash
RUN_DEPLOYED_SMOKE_TEST=1
DEPLOYED_BASE_URL=https://your-domain.example
npm run test:deployed
```

This checks health, login redirection for both link types, redesigned protected
API boundaries, and security headers without creating data. Then follow the
[manual deployment test plan](docs/manual-deployment-test-plan.md) with separate
evaluator and taker browser profiles.

## Development commands

```bash
npm run dev          # development server
npm run build        # production build
npm run start        # run a production build
npm run db:generate  # generate a migration after changing the schema
npm run db:migrate   # apply pending migrations explicitly
npm run db:push      # push the Drizzle schema manually
npm run data:encrypt # one-time offline conversion of existing persistent data
npm run data:restore -- <backup-folder> # offline encrypted backup restore
npm test             # deterministic mocked unit/integration suite
npx drizzle-kit studio
```

Schema definitions live in `src/db/schema.ts`; checked-in migrations live in
`drizzle/`. To reset local data, stop the server and remove the database plus
its `-wal` and `-shm` files. This permanently deletes saved sets, attempts, and
answers.

## Please cite
If you use our work please use the following citation:

```
@misc{payan2026grecaptcha,
  title         = {{greCAPTCHA}: Assessing Understanding as Evidence of Research Authorship Under Generative {AI}},
  author        = {Payan, Justin and Gyevn{\'a}r, B{\'a}lint and Kasirzadeh, Atoosa and Shah, Nihar B.},
  year          = {2026},
  eprint        = {2609.20481},
  archivePrefix = {arXiv},
  primaryClass  = {cs.DL},
  url           = {https://arxiv.org/abs/2609.20481},
  note          = {Justin Payan and B{\'a}lint Gyevn{\'a}r contributed equally.}
}
```

## Safe Exam Browser for conference invitations

Enable **Require Safe Exam Browser** on a timed conference invitation. For an
author-paid invitation, configure `OPENROUTER_CREDENTIAL_ENCRYPTION_KEY` before
publishing. greCAPTCHA uses the author's OpenRouter connection for generation and
grading. Authors connect from their regular browser. Their SEB session only
authorizes the assigned assessment.

With **Creator pays** and **Creator uploads**, **Require Safe Exam Browser** does
not create an invitation. Questions are generated straight away, singly or as a
batch, like any other creator test. Each participant who opens the test's share
link gets their own SEB-proctored attempt, timed by the test's overall limit,
which cannot be removed while SEB is required.

Set these variables on the deployed service:

| Variable | Value |
| --- | --- |
| `SEB_PUBLIC_ORIGIN` | Exact public HTTPS origin, with no trailing slash |
| `SEB_CONFIG_URL` | Same-origin HTTPS URL or absolute path ending in `.seb` |
| `SEB_BROWSER_EXAM_KEYS` | Comma-separated Browser Exam Keys for the approved SEB builds |

Create the configuration in the SEB Config Tool. Set the Start URL to
`<origin>/seb/start` and the Quit URL to `<origin>/seb/quit`. Enable **Allow
Query Parameter**, **Send Browser Exam Key**, and kiosk restrictions. Turn off
quit confirmation and application switching. Restrict browsing to the same-origin
start, attempt, assessment API, asset, and quit routes needed for the assessment.
Serve the configuration at the configured URL and copy the Browser Exam Keys
from the saved configuration on each approved Windows and macOS build. Keep
the keys in server configuration and omit launch query strings from proxy logs.

Pilot with a fresh SEB profile on both platforms before publishing. Check the
automatic handoff and download-and-code fallback, PDF rendering, early and
automatic countdown completion, answer autosave during an interruption, flagged
grading, and SEB exit after feedback. Verify that an author can retry grading
from the regular browser after an OpenRouter credential failure.

### Account security

Accounts require a verified email address. MFA enrollment can be skipped during setup, and an
MFA-verified session is required for all test administration. The dashboard's Settings page
provides password changes, recovery email changes, passkeys, authenticator enrollment, backup codes,
trusted browser management, and permanent account deletion.

Before deploying account security, configure `PUBLIC_BASE_URL` to the public HTTPS origin,
`DATA_ENCRYPTION_KEY` to a stable 32-byte base64 key, and these SMTP settings:
`SMTP_HOST`, `SMTP_PORT` (587 for STARTTLS or 465 for implicit TLS), `SMTP_USER`,
`SMTP_PASSWORD`, and `SMTP_FROM`. Both SMTP modes require TLS and authentication. The sender
must be permitted by your relay. Keep these credentials in deployment secrets. Development
also needs `DATA_ENCRYPTION_KEY` for authenticator enrollment. See `.env.example` for fields.

Passkeys use the origin and hostname of `PUBLIC_BASE_URL` for WebAuthn verification. Use HTTPS in production or HTTP on localhost for development. Startup applies `0036_passkeys` before serving requests. Before rollout, use a disposable account and a real device to enroll and sign in on the intended HTTPS hostname.

The normal application startup applies migration `0033_account_security`. It revokes existing
account sessions once so existing users verify an email at their next sign-in. Rehearse the
migration against a backup before production rollout. Smoke-test signup, delivery and resend
of verification mail, authenticator enrollment, backup-code acknowledgement, remembered-browser
sign-in, password reset, and deletion using a disposable account and a real mailbox. SMTP
credentials and mailbox access are needed for this deployment check.

Remembered browsers expire after 30 days. Security credential changes revoke browser trust.
Password recovery for MFA-enrolled accounts requires both the email reset link and a
passkey, authenticator code, or backup code. Save the ten backup codes when enrolling. Email alone recovers
accounts that deferred MFA.

Account deletion requires explicitly deleting every owned test (including invitation tests) first. Saved reusable templates and their uploaded materials are removed automatically with the account. Test
administrators can delete an entire test or a single submission from the dashboard. Deleting an
account removes its login, credentials, and sessions while preserving submissions, uploaded
materials, answers, grades, and feedback on other administrators' tests, including recorded
submission usernames. Participants must contact each test administrator to request deletion of
those submissions. The administrator's current verified email appears with test results.
Pending submitted generation is stopped when its submitter deletes their account, and its
material and job history are retained under the test administrator's ownership. Running workers
check that their job and accounts still exist before publishing generated data. Disk deletions are recorded transactionally
and retried at startup and every minute. Existing backups age out through `BACKUP_KEEP` and
`BACKUP_INTERVAL_MINUTES`; restore procedures must account for deletions made after a backup.
