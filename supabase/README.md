# Admin inbox: receive emails in `admin.html` and reply through Brevo

```
customer's email ──► Brevo "inbound parsing" ──► Edge Function inbound-email ──► database (Supabase)
                                                                                      │
 admin.html (login) ◄──────────────────────────── reads the inbox ◄───────────────────┘
      │ "Send reply"
      └──► Edge Function send-reply ──► Brevo API ──► customer (reply copy is saved in the inbox)
```

No mail server to run. Brevo receives the mail and sends the replies. Supabase stores the messages and
handles the admin login. Only people listed in the `admins` table can read anything.

| Part | File |
|---|---|
| Admin page | `admin.html`, `assets/js/admin.js`, `assets/css/admin.css`, `assets/js/admin-config.js` |
| Database + security rules | `supabase/migrations/20261214000000_inbox.sql` |
| Receives mail from Brevo | `supabase/functions/inbound-email/` |
| Sends replies | `supabase/functions/send-reply/` |
| Downloads attachments | `supabase/functions/get-attachment/` |
| Shared logic + tests | `supabase/functions/_shared/` |

> **Status:** the database and the three functions are deployed on the project in `assets/js/admin-config.js`
> (steps 2 and 4 are done; what is left is the admin user, the two secrets, Brevo and DNS).
> Tested with a stand-in for Supabase (database rules, the page, the functions' logic), and the database rules were
> checked on the real project. **Not yet tested with a real Brevo account.** Do the test in step 8 first.
> The attachment download uses Brevo's inbound-attachment endpoint from memory and is the least certain part.

## 1. Which address do customers write to?

Brevo receives mail on a **subdomain**, for example `reply.topsuppliesonline.com` (Brevo asks for one that is
different from the domain you send from). So the inbox address is `anything@reply.topsuppliesonline.com`.
Two ways to feed it without changing the public address:

* **Gmail forward (works today):** keep `info.topsupplies@gmail.com` on the website. In Gmail: Settings → Forwarding and
  POP/IMAP → add `inbox@reply.topsuppliesonline.com`. Gmail sends a confirmation code to that address, which shows up in the inbox.
* **Domain address (later):** show `info@topsuppliesonline.com` on the website and forward it to the same
  address at GoDaddy (check that your GoDaddy plan has email forwarding).

Replies are sent from `info@topsuppliesonline.com` (a domain verified in Brevo). Sending from a Gmail address through Brevo
does not work reliably, so do not use one as `SENDER_EMAIL`.

## 2. Supabase project

1. Create a **new** project (do not reuse a project that belongs to something else). Note the **Project URL** and the
   **publishable key** (Project Settings → API Keys).
2. **Authentication → Sign In / Providers**: turn **off** "Allow new users to sign up".
3. **SQL Editor**: paste `supabase/migrations/20261214000000_inbox.sql` and run it.
4. **Authentication → Users → Add user**: email + password for you, tick "Auto Confirm User". Then in the SQL Editor:
   ```sql
   insert into public.admins (user_id) select id from auth.users where email = 'YOUR-LOGIN-EMAIL';
   ```

## 3. Brevo

1. Create an account. In **Senders, Domains & Dedicated IPs** add and authenticate `topsuppliesonline.com`
   (Brevo shows DNS records to add at GoDaddy) and add the sender `info@topsuppliesonline.com`.
2. **SMTP & API → API Keys**: create a key. **Never paste it in a chat or in the website files.**
   It goes only into the Supabase secrets below.
3. Receiving: at GoDaddy add two `MX` records on the name `reply` (so `reply.topsuppliesonline.com`):
   `inbound1.sendinblue.com` priority 10 and `inbound2.sendinblue.com` priority 20.
   Brevo's docs say this subdomain must also be verified in your Brevo account:
   [Parse inbound email](https://developers.brevo.com/docs/inbound-parse-webhooks).

## 4. Deploy the three functions and set the secrets

With the [Supabase CLI](https://supabase.com/docs/guides/cli) (the `supabase/config.toml` in this folder already sets
which functions need a login and which do not):

```bash
supabase login
supabase link --project-ref YOUR_PROJECT_REF
supabase functions deploy inbound-email send-reply get-attachment
supabase secrets set INBOUND_TOKEN="$(openssl rand -hex 32)" BREVO_API_KEY="..."
```

Or set the secrets in the dashboard (Edge Functions → Secrets). Write the `INBOUND_TOKEN` down, you need it in step 5.

| Secret | Meaning |
|---|---|
| `INBOUND_TOKEN` | **required.** Long random text; only Brevo (which has it in the URL) may post mail |
| `BREVO_API_KEY` | **required.** Brevo API key |
| `SENDER_EMAIL` | optional, default `info@topsuppliesonline.com` (must be verified in Brevo) |
| `SENDER_NAME` | optional, default `TOP Supplies & Infrastructures` |
| `REPLY_TO_EMAIL` | optional, default `inbox@reply.topsuppliesonline.com` (an address on the Brevo inbound subdomain, so the customer's answer comes back into the inbox) |

## 5. Tell Brevo where to send incoming mail

Run once on your computer (put your real values in; the key stays on your computer):

```bash
curl -X POST https://api.brevo.com/v3/webhooks \
  -H "api-key: $BREVO_API_KEY" -H "content-type: application/json" \
  -d '{"type":"inbound","events":["inboundEmailProcessed"],"domain":"reply.topsuppliesonline.com",
       "url":"https://YOUR_PROJECT_REF.supabase.co/functions/v1/inbound-email?token=YOUR_INBOUND_TOKEN",
       "description":"Admin inbox"}'
```

## 6. Connect the website

Edit `assets/js/admin-config.js`: put in the **Project URL** and the **publishable key** (both are public by design;
never put a `secret` or `service_role` key there). Then open `https://YOUR-SITE/admin.html` and sign in.

## 7. Where to keep it private

* `admin.html` is not linked from the website and asks for a login. It is marked `noindex`.
* Anyone can open the page, but without an account in the `admins` table the database returns nothing.
* The database lets admins only read emails and change `is_read` / `archived`. Only the functions can add messages.
* Supabase's standard password login is used. Use a long, unique password.

## 8. Test it

1. Send an email from another account to `test@reply.topsuppliesonline.com`. It should appear in the inbox within seconds.
2. Reply from the admin page. The message should arrive, from `info@topsuppliesonline.com`. Check it does not land in spam.
3. Answer that reply from the customer account: the answer should come back into the same conversation.
4. Send an email with a photo attached and download it from the page.
5. If nothing arrives: Brevo → Transactional → Logs shows inbound mail and webhook calls; Supabase → Edge Functions → Logs
   shows what `inbound-email` did.

## Known limits

* The inbox shows the 500 most recent messages. "New email" sends to one address at a time (no CC/BCC, no attachments yet).
* Brevo's inbound feature may depend on your Brevo plan. Check this in your account before relying on it.
* Brevo does not sign its webhooks, so the secret token in the URL is the protection. Keep it private. If it leaks, set a new
  `INBOUND_TOKEN` and re-run step 5.
* Spam: Brevo's spam score is stored, but nothing is filtered automatically.

## Tests included

```bash
deno test supabase/functions/_shared/     # parsing, threading, reply building (16 tests)
```

## Mailboxes (contact@, sales@, ...)

Migration `20261215000000_mailboxes.sql` adds `public.mailboxes`. In the admin, **Mailboxes** creates a new address (for
example `billing@topsuppliesonline.com`): the `manage-mailbox` function registers it as a sender in Brevo and saves it.
Deploy it like the others (`verify_jwt = true`).

- Sending: choose the mailbox in **From** when writing a new email; a reply goes out from the mailbox the message came to.
  Answers return to `<name>@reply.topsuppliesonline.com`, so they land in the same mailbox.
- Receiving: Brevo inbound only works on the `reply` subdomain. Customers can write to `<name>@reply.topsuppliesonline.com`
  directly. To also receive mail sent to `<name>@topsuppliesonline.com`, forward that address to the `reply` one in the
  domain's email settings (GoDaddy forwarding).

## Roles and team

Migration `20261215010000_roles.sql` adds `admins.role` (owner, sales, accounting), `my_role()` and the table
privileges the functions need (`service_role`). The `manage-staff` function (owner only, `verify_jwt = true`) lists,
adds, changes, resets the password of and removes team members. The first admin is the owner.

## Customers and products

Migration `20261215020000_customers_products.sql` adds `public.customers` and `public.products` (USD and HTG prices, both
optional). Every admin can read; owner and sales can add, edit and delete; accounting is read only. The rules live in the
database (row level security), the admin only hides the buttons.

## Proformas

Migration `20261215030000_proformas.sql` adds `company_settings` (one row, edited by the owner in Proformas > Company
details), `proformas`, `proforma_items` and the functions `save_proforma`, `set_proforma_status`, `delete_proforma`.
Everyone in the admin can read; owner and sales write through the functions only (numbers `PF-YYYY-0001`, checks and
the lines are saved in one step). An accepted proforma is locked; only drafts can be deleted. Print / PDF uses the
browser's print dialog (choose "Save as PDF").

## Billing and sending documents

Migration `20261215040000_billing.sql` adds invoices, invoice lines, payments and the functions `save_invoice`,
`issue_invoice`, `void_invoice`, `delete_invoice`, `record_payment`, `delete_payment`, `convert_proforma_to_invoice`.
Numbers are `INV-YYYY-0001`. A proforma becomes an invoice with one click (it is then marked accepted). An issued
invoice cannot be edited; it can be paid (owner and accounting) or voided if it has no payments. A payment can never be
more than the balance. Roles: owner and accounting do everything; sales can create and issue invoices but not take
payments.

The `send-document` function (deploy it like the others, `verify_jwt = true`) builds the PDF with pdf-lib and emails it
with Brevo, from the chosen mailbox, and keeps a copy in the inbox. It fetches the logo from `SITE_URL`
(default https://top-supplies-99e3.onrender.com).

## Product photos and the TOP Mail app

- Product photos: migration `20261215050000_product_photos.sql` adds `products.image_path` and a public bucket
  `product-images` (2 MB, JPG/PNG/WebP). Owner and sales upload from the product form; the admin shrinks the photo to
  900 px first.
- TOP Mail app: `mail.html` is the same inbox without the business sections, with a web app manifest and a service
  worker (`sw.js`), so it can be installed on a phone (Android: Chrome menu, "Install app"; iPhone: Share, "Add to Home
  Screen"). `mail.html` is generated from `admin.html`: run `python3 scripts/build-mail.py` after changing the inbox
  markup.

## Mail like a real mailbox

Migration `20261215060000_mail_folders.sql` adds `emails.starred`, `emails.trashed`, `emails.cc_list`,
`mailboxes.signature` and the `email_drafts` table (each person sees only their own drafts). Folders: Inbox (conversations
that received mail), Starred, Sent, Drafts, Archive, Trash (Delete forever works only from Trash). A new message in an
archived or trashed conversation brings it back to the Inbox. Mailbox signatures are edited in Mailboxes; replies add the
signature and the quoted message unless you untick the box. Cc, Bcc and attachments (5 files, 3 MB in total) are sent by
`send-reply`. Attachments of sent mail are not kept and are not forwarded.

## Push notifications

Migration `20261216000000_push.sql` adds `push_config` (the VAPID key pair, created by the `push` function the first
time it is asked for; nothing to set up by hand) and `push_subscriptions` (one row per phone or computer). Both tables are
only used by the Edge Functions. In the TOP Mail app the button "Turn on notifications" subscribes the device through the
`push` function; `inbound-email` then calls `notifyNewMail` after saving new mail, which sends an encrypted Web Push
message (RFC 8291) to every subscribed device. `sw.js` shows it, refreshes the app instead when it is open in front, and
sets the unread number on the app icon. Devices the push service reports as gone are removed. Only known push services
(Google, Mozilla, Apple, Microsoft) are ever called. On an iPhone this works for the app added to the Home Screen (iOS
16.4 or later). The encryption and the signature are tested by a round trip in `_shared/webpush_test.ts`.
