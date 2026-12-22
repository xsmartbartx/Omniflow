# Launch checklist

What stands between the running system and a first paying customer, in order. Items marked **you** need a person with the right
accounts; none of them need code. The state of the code and the deployment is in [`project-status.md`](project-status.md).

## Already done

- The app runs at `https://omniflow.onenexora.com`, the product site at `https://www.omniflow.onenexora.com`, both behind the shared edge Caddy.
- Plans are sold by NEXORA Core: Pro $19 and Team $49 a month, USD ([`billing.md`](billing.md)).

## 1. Back up the master key (you, 2 minutes)

Without `OMNIFLOW_MASTER_KEY`, stored secrets cannot be read again, and a restored backup is useless.

```bash
ssh -i ~/.ssh/nexora-prod.pem -o IdentitiesOnly=yes opc@<host> 'grep ^OMNIFLOW_MASTER_KEY= ~/omniflow/.env'
```

Save the value in a password manager, apart from the server. Then take a data backup and confirm it restores
([`operations.md`](operations.md): `deploy/backup.sh`, `omniflow admin backup`, `omniflow admin restore`).

## 2. Connect NEXORA (you, 5 minutes)

Make two secrets with `openssl rand -base64 48` and put each in both places: `NEXORA_SYNC_SECRET` in `~/omniflow/.env` with
`OMNIFLOW_SYNC_SECRET` in NEXORA's production env, and `OMNIFLOW_NEXORA_SSO_SECRET` with `OMNIFLOW_SSO_SECRET`. Remove any
`OMNIFLOW_STRIPE_*` lines. Restart both, choose **Continue with NEXORA** on the sign-in page, and confirm **Plans & billing**
shows the organisation's plan. Then delete the old `omniflow-billing-test` webhook destination in Stripe.

## 3. Confirm the prices (you)

Free $0 / 25 runs, Pro $19 / 500, Team $49 / 2,500 are live in NEXORA's catalog. To change one, change it there and in
`billing/catalog.ts`. The pricing page on the product site still says "to be announced".

## 4. The name and the legal pages (you, with a lawyer)

Hand over [`lawyer-brief.md`](lawyer-brief.md). When counsel has cleared a name, a rename is one pass over the code (the earlier
rename to Constans, and its revert, are the playbook). When the privacy and terms pages are final, publish them, name the selling
company, and point sign-up at them so acceptance is required and recorded:

```
OMNIFLOW_SIGNUP_TERMS_URL=https://www.omniflow.onenexora.com/terms.html
OMNIFLOW_SIGNUP_PRIVACY_URL=https://www.omniflow.onenexora.com/privacy.html
```

## 5. Open sign-up (you, after 2 to 4)

Read the open sign-up notes in [`security.md`](security.md) first: set `OMNIFLOW_SMTP_URL` and `OMNIFLOW_SIGNUP_VERIFY_EMAIL=true` so emails are verified, and remember that new accounts use the host's compute.
Then set `OMNIFLOW_SIGNUP=true` (and keep `OMNIFLOW_SIGNUP_MAX_TENANTS` modest) and restart. Point the product site's call to
action at `https://omniflow.onenexora.com/#/signup`.

## 6. NEXORA mode (blocked on NEXORA)

NEXORA mode needs the real NEXORA Core and Clerk, and `nx_live_` keys, which do not exist yet. Until then NEXORA mode cannot run in
production (the fake Core is refused), and the standalone product is what is for sale.

## Smoke test after every change

```bash
curl -s https://omniflow.onenexora.com/healthz            # {"status":"ok"}
curl -sI https://www.omniflow.onenexora.com/ | head -1    # HTTP/2 200
```
