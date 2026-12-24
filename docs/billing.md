# Plans and billing

NEXORA Core sells OmniFlow's plans, with every other NEXORA product. People buy, change and cancel them in the
[NEXORA Console](https://console.onenexora.com/billing). OmniFlow holds no Stripe key, checkout, portal or webhook: it is
told the plan, counts runs and enforces the limit.

| Plan | Price | Workflow runs / UTC calendar month |
|---|---:|---:|
| Free | $0 | 25 |
| Pro | $19/month | 500 |
| Team | $49/month | 2,500 |

Plans are monthly only and differ in the number of runs; no feature is held back from a smaller plan. The limits live in
`billing/catalog.ts` and must match the `omniflow` plans in NEXORA's `packages/billing/src/plans.ts`. The product site
(`site/pricing.html`) and `onenexora.com/pricing` show the same table.

## Who is on which plan

- **A NEXORA organisation's workspace** (made by "Continue with NEXORA") is on the plan the organisation bought.
- **A personal workspace** (a NEXORA account that is in no organisation) is on Free. Plans belong to organisations.
- **A workspace made by email sign-up** is on Free. To pay, its owner continues with NEXORA and works in the
  organisation's own workspace. The two stay separate and nothing is moved between them.
- **The operator's own `default` workspace** is never metered.

Quotas are enforced when `NEXORA_SYNC_SECRET` is set, or with `OMNIFLOW_BILLING_ENABLED=true`. A normal self-hosted install
sets neither, and its runs are not limited.

## Setup

```dotenv
NEXORA_SYNC_SECRET=...            # the same value as OMNIFLOW_SYNC_SECRET in NEXORA Core
OMNIFLOW_NEXORA_SSO_SECRET=...    # the same value as OMNIFLOW_SSO_SECRET in NEXORA's account app
```

Make each with `openssl rand -base64 48`; anything shorter than 32 characters stops the server. Use a different value for each.

Setting the sign-in secret lets anyone with a NEXORA account make a workspace, whatever `OMNIFLOW_SIGNUP` says, so read the
open sign-up notes in [security.md](security.md) first.

## How plans arrive

- **Push.** Core calls `POST /api/internal/org-plan` when a subscription changes and on a schedule. The request is signed:
  `X-Nexora-Signature = hex(HMAC-SHA256(secret, "<X-Nexora-Timestamp>.<body>"))`, valid for 5 minutes. An update with an
  older `as_of` than the one already applied is ignored.
- **Pull.** Every `NEXORA_PLAN_SYNC_MINUTES` (and shortly after start) OmniFlow reads Core's full list, which heals a missed
  push. An organisation no longer on the list goes to Free. If Core cannot be read, the last known plans stay.

Plans are stored per organisation id, so one bought before the first sign-in applies when it happens. Every change is written
to the workspace's audit log as `billing.plan-changed`.

## Sign-in

`https://account.onenexora.com/sso/omniflow` sends a signed-in NEXORA user to `GET /v1/auth/nexora` with a token that lives two
minutes and works once. A sign-in completes only in the browser that started it: without `state`, `GET /v1/auth/nexora` stores
a random one in a 10-minute cookie and sends the browser to that address with `?state=`; the account app signs it into the
token and returns it. The token names the person, their organisation and their role: an organisation administrator becomes `admin`
and `approver`, anyone else `viewer`. A workspace administrator can grant other roles in OmniFlow; they stay until the
person's NEXORA role changes. Password accounts are never matched by email.

After the first sign-in the person accepts the Terms of Service and confirms having read the Privacy Policy; until then their
session can do nothing else. They are asked again when `TERMS_VERSION` in `gateway/terms.ts` changes. The links go to the
product site's `terms.html` and `privacy.html`, or to `OMNIFLOW_SIGNUP_TERMS_URL` and `OMNIFLOW_SIGNUP_PRIVACY_URL` when set.

A session lasts `OMNIFLOW_SESSION_TTL_HOURS`. Removing someone from the NEXORA organisation stops new sign-ins, not a session
already open: disable them under **Users & keys** to end it at once.

## Deleting a workspace

The operator does this on request, with [`omniflow admin delete-workspace`](operations.md#deleting-a-workspace). It does not
cancel a subscription, so cancel that in NEXORA first; the command refuses a workspace on a paid plan until then.
