# SatinLore launch rollout

Keep both production Workers configured to build from `main`. The reader uses `adharasi/SatinLore` and the public homepage uses `adharasi/satinlore-website`. Test the `launch/accounts-usage-commerce` branch before merging it into `main`. [Cloudflare Workers build branches](https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/)

## 1. Test the launch branch before merging

1. Follow the [/beta setup and acceptance guide](beta-preview.md) to deploy this branch to `satinlore-private-beta`, test Stripe in its sandbox and check the isolated account and usage data.
2. Run the [homepage test and deploy guide](https://github.com/adharasi/satinlore-website/blob/launch/accounts-usage-commerce/docs/launch-homepage.md) on the separate website launch branch.
3. Merge each release to `main` after its agreed tests pass. Check that the reader's main-branch deployment has `COMMERCE` and `LAUNCH_USAGE` bindings and the v6 migration. For the first production check, keep whole-host Access enabled and keep `LAUNCH_BILLING_ENABLED=false`. Retain `PRIVATE_APP_ENABLED=true`, `PUBLIC_APP_ORIGIN=https://app.satinlore.com`, the Lovense settings, and any existing `PUBLIC_READER_OTP_KEY`.

## 2. Protect beta and open production

1. Keep the dedicated Access application for both `app.satinlore.com/beta` and `app.satinlore.com/beta/*`. Its policy and exact Stripe sandbox webhook exception are documented in the [beta preview guide](beta-preview.md#1-set-up-cloudflare-access).
2. For production founder billing, keep `/billing-admin`, `/billing-admin/*`, `/api/billing-admin`, and `/api/billing-admin/*` behind the founder-only Access application that uses production `ACCESS_AUD`. Enable `LAUNCH_BILLING_ADMIN_ENABLED=true` when the policy is in place. Check it in a founder browser and verify denial from an ordinary reader.
3. Follow the [email and reader setup](../deploy/cloudflare/public-reader.md) in production. Confirm SES delivery, check signup and login with two browser profiles, and check pairing, Pause and Stop with a supported device. Open the public reader after these checks by removing only the whole-host Access destination for `app.satinlore.com`. Keep the beta and founder policies and the separately hosted beta, Alpha and research scopes. Verify production signup and login from a fresh browser.

## 3. Control AI spending

A credit represents $0.01 of measured Luna API spend. The meter counts actual billable input, cached input and output at the configured Standard GPT-6 Luna short-context rates. It reserves an upper estimate before sending a request. An uncertain request holds that reservation instead of assuming that the provider did not bill it. [Luna pricing](https://developers.openai.com/api/docs/models/gpt-6-luna)

| Purchase | Customer pays | Credits | Price per 100 credits | Provider budget |
| --- | ---: | ---: | ---: | ---: |
| SatinLore Reader | $9.99 monthly | 250 | $4.00 | $2.50 |
| SatinLore Plus | $19.99 monthly | 550 | $3.63 | $5.50 |
| SatinLore Max | $29.99 monthly | 900 | $3.33 | $9.00 |
| Starter top-up | $4.99 once | 100 | $4.99 | $1.00 |
| Plus top-up | $9.49 once | 200 | $4.75 | $2.00 |
| Stock-up top-up | $17.99 once | 400 | $4.50 | $4.00 |

All prices are USD. New readers receive 100 welcome credits when they verify their email. Keep the default catalog to offer these prices. Any signed-in, verified account can buy a pack while purchases are open. Packs carry over. Subscription credits are spent first, expire at the end of each paid period, and renew only upon a confirmed payment. Existing $9.99/200-credit orders keep the grant stored when they checked out, including renewals and refund adjustments. The new $9.99 plan has a separate catalogue ID. Open subscriptions can be cancelled through the billing page, and a different plan can be started once that paid period ends. The reader cap currently allows 1,000 credits per UTC calendar month across all sources. The subscription cycle can cross that reset date.

**Economics.** At Standard short-context rates the meter charges $0.10 per million uncached input tokens, $0.01 per million cached inputs and $0.50 per million output tokens, with separate rates for cache writes. One credit therefore covers up to 100,000 uncached input-only tokens or 20,000 output-only tokens. A real request mixes both. In the recorded v46 development run, 15 clip runs used 154 calls with $0.061706 of estimated settled provider usage, or 6.1706 credits in total. This benchmark measured excerpts and diagnostic calls. It gives no fixed words-per-credit allowance for a whole book. [Model prices](https://developers.openai.com/api/docs/models/gpt-6-luna) · [Recorded run](nocturne-discrepancy-closure.md#v46-live-results-on-14-november-2026)

The following USD scenarios assume full use of the paid grant, 20% VAT included in the price where applicable and a 20% affiliate commission on the gross first payment or attributable top-up. Stripe uses the published standard UK card fee of 1.5% + £0.20 and 0.7% on subscriptions, with £0.20 modelled as $0.26. Verotel uses 15.5% on the first charge or single pack, and 17% on subsequent subscription charges. Commission on renewals is zero under the current ledger. Figures are contributions before fixed costs, welcome grants, tax on profit, refunds, FX, disputes and operating overages. Approval and actual merchant rates require separate confirmation. [Stripe UK fees](https://stripe.com/gb/pricing) · [Verotel pricing and recurring surcharge](https://www.verotel.com/en/pricechart.html) · [UK VAT rates](https://www.gov.uk/vat-rates)

| Purchase | First charge, Stripe scenario | First charge, Verotel scenario | Renewal, Verotel scenario |
| --- | ---: | ---: | ---: |
| Reader | $3.35 | $2.28 | $4.13 |
| Plus | $6.46 | $4.06 | $7.76 |
| Max | $9.07 | $5.35 | $10.89 |
| Starter top-up | $1.83 | $1.39 | — |
| Plus top-up | $3.61 | $2.54 | — |
| Stock-up top-up | $6.86 | $4.61 | — |

The 100-credit welcome grant can cost up to $1 per verified account. For 1,000 signups, 10% average redemption costs $100, while full redemption costs $1,000. If 10% convert, those costs are $1 or $10 per payer. On first Reader payments alone at $2.28 contribution, full redemption needs about 44% paid conversion before fixed costs. Renewals and lower actual redemption change that calculation. Track grant redemption and conversion by signup cohort. Cloudflare Workers Paid starts at $5 per account per month. Standard SES outbound email starts at $0.10 per 1,000 messages plus applicable data charges. Verotel Basic lists €500 annual registration and a 10% six-month rolling reserve. Premium lists a €25 weekly fee below €1,000 weekly volume. Confirm eligibility, FlexPay and currency support before relying on an offer. [Cloudflare Workers rates](https://developers.cloudflare.com/workers/platform/pricing/) · [Amazon SES rates](https://aws.amazon.com/ses/pricing/) · [Verotel account comparison](https://www.verotel.com/en/pricechart.html)

1. In the OpenAI API platform, create a production project and dedicated service-account key for this reader. Use separate test credentials and projects where possible. Add the production key to the reader Worker as a runtime secret named `OPENAI_API_KEY`. Set an OpenAI project budget and alerts. A project budget is an alert threshold and requests can continue after it is reached. Use the Worker cap below to stop new launch requests. [OpenAI project settings](https://help.openai.com/en/articles/9186755-managing-your-work-in-the-api-platform-with-projects)
2. Set these as **Text** in Cloudflare. All monetary caps use nano-USD, with 1,000,000,000 nano-USD per $1.

   | Variable | Suggested initial value | Effect |
   | --- | ---: | --- |
   | `LAUNCH_AI_COST_METERING_ENABLED` | `true` | Applies the priced ledger to public Nocturne. |
   | `LAUNCH_AI_APP_MONTHLY_CAP_NANO_USD` | `100000000000` | The public reader reserves at most $100 across accounts per UTC month. Missing or zero disables new public Nocturne calls. A lower configured value takes precedence. |
   | `LAUNCH_AI_MONTHLY_CAP_NANO_USD` | `10000000000` | $10 per verified reader per UTC month. It covers both subscription and top-up credits. |
   | `LAUNCH_AI_TRIAL_NANO_USD` | `0` | Additional legacy trial allowance. Leave at zero for the verified-signup launch. |
   | `LAUNCH_AI_ACCOUNT_REQUESTS_PER_DAY` | `100` | Daily request count for each reader. |
   | `LAUNCH_AI_APP_REQUESTS_PER_DAY` | `1000` | Daily application request count. |
   | `LAUNCH_AI_APP_REQUESTS_PER_MONTH` | `15000` | Monthly application request count. |
   | `LAUNCH_AI_PAUSED` | `false` | Set to `true` to pause new public paid model calls. |

3. Verify a new account starts at zero. Test reservations and the app cap with the local model fixture. After live activation, use a funded account you control to run one request, check **Plans & usage**, and compare the OpenAI activity. All app-wide accounting starts with this code version. Founder and research traffic follows separate limits. The app cap does not cover other services sharing the OpenAI project. Set `LAUNCH_AI_PAUSED=true` during an incident and keep metering on.

## 4. Configure Stripe

Stripe is the selected provider. Its UK policy lists adult content and services as prohibited, including mature literature intended for sexual gratification. Get Stripe's written decision for the actual adult-reading and device-sync product, subscriptions and service-only AI usage credits on your exact account before accepting live payments. An existing account alone only establishes access to Stripe. Reader registration and homepage deployment can proceed with purchases off. [Stripe UK policy](https://stripe.com/gb/legal/restricted-businesses) · [Stripe Support](https://support.stripe.com/contact)

> Can Stripe Payments support SatinLore and can I use my existing account? It is an 18+ browser reader where users import their own adult fiction and can sync compatible devices including Lovense as they read. We charge $9.99 per month for the software and sell nontransferable AI usage credits redeemable only in SatinLore. We do not sell hardware or operate a story marketplace.

1. In a Stripe sandbox, set your customer-facing business details and configure **Settings → Billing → Customer portal** so subscribers can cancel at the end of the paid period. Disable plan changes from the portal unless you have tested them with SatinLore's price and entitlement rules. Save the portal configuration. [Stripe portal settings](https://docs.stripe.com/customer-management/configure-portal)
2. The Worker creates USD card checkout sessions from its own catalog, including the monthly renewal interval and any one-time discount. There are no Stripe Price IDs to copy. Keep Adaptive Pricing enabled. Match the original USD amount, currency and order metadata. A separate local presentment amount does not determine credit grants. Keep the standard Stripe-hosted Checkout and Customer Portal URLs. [Stripe Adaptive Pricing settings](https://docs.stripe.com/payments/currencies/localize-prices/adaptive-pricing)
3. Complete the [sandbox checkout instructions](beta-preview.md#4-configure-stripe-sandbox-checkout) before configuring the live destination. In **Stripe → Workbench → Webhooks** the live endpoint is `https://app.satinlore.com/api/billing/stripe/webhook`. Select Your account and Snapshot events with API version `2026-11-18.endive`. Choose the event types below and copy the destination's signing secret. Stripe needs to reach the exact webhook path without a reader session or an Access prompt. Keep Access on founder and beta pages. [Stripe webhooks](https://docs.stripe.com/webhooks)

   Subscribe to `payment_intent.succeeded`, `invoice.payment_succeeded`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`, `refund.created`, `refund.updated`, and `charge.dispute.closed`. A lost dispute reverses the applicable credits and commissions after Stripe closes it.

4. Apply these settings to the production reader when ready to enable live payments.

   | Setting | Type | Example |
   | --- | --- | --- |
   | `LAUNCH_PAYMENT_PROVIDER` | Text | `stripe` |
   | `STRIPE_MODE` | Text | `live` after merchant approval. |
   | `STRIPE_SECRET_KEY` | Secret | Restricted server key matching the selected mode. Allow Checkout Sessions, subscriptions and customer portal sessions to be written. Allow reading payment intents, invoices and invoice payments. |
   | `STRIPE_WEBHOOK_SECRET` | Secret | Signing secret for that Stripe endpoint and mode. |
   | `STRIPE_PORTAL_CONFIGURATION_ID` | Text | Optional Stripe configuration ID. With it unset, the selected account's default portal configuration is used. |
   | `LAUNCH_BILLING_POSTBACK_ENABLED` | Text | `true` to receive the configured provider's signed callbacks. |
   | `LAUNCH_BILLING_ENABLED` | Text | `false` during setup. Turn on only for the isolated test or after live acceptance. |

5. After Stripe's decision and sandbox acceptance, create the live webhook destination with the same API version and event list. Use the new live secrets and portal configuration ID. Set `STRIPE_MODE=live` and enable postbacks before enabling charges. Run the production-route fixtures and test purchases, refunds, delayed renewals and portal cancellation in the isolated sandbox. Validate live settings without charging a card. Reconcile the first genuine order with Stripe and check exactly one grant. Once live subscriptions exist, keep the production Worker in live mode so Stripe can reconcile them. Run later sandbox tests against a separate test deployment. Keep the live signing secret connected when pausing new purchases.

In **Billing admin → Payment reconciliation**, use the SatinLore checkout reference or a Stripe payment intent, invoice, subscription, charge, refund or dispute ID. Review the date range and records requiring attention before downloading CSV. Issue refunds from the Stripe dashboard so signed events can reconcile the credits and affiliate commissions. Promotional codes apply to one-time packs. Affiliate commission uses the discounted payment after reversals before processor fees and taxes. It applies to attributable top-ups and first subscription payments.

Review offer and renewal terms, tax display and applicable age-assurance requirements for the markets you plan to open. Signup records an 18+ declaration. [Ofcom age assurance](https://www.ofcom.org.uk/online-safety/protecting-children/age-assurance)

## 5. Publish the redesigned homepage

1. Merge the tested website branch into its `main` branch. Confirm the `satinlore-website` Worker deployed that main commit. That Worker serves both `satinlore.com` and `launch.satinlore.com`. [Cloudflare Workers build branches](https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/)
2. After testing production reader signup, set `MARKETING_LAUNCH_ENABLED=true` in the marketing Worker's **Variables & Secrets**. Keep `MARKETING_BILLING_ENABLED=false` until you have activated and tested live Stripe checkout. Check the public homepage, account and sign-in buttons, privacy links, waitlist destination and canonical URL.
3. After verified live billing, set `MARKETING_BILLING_ENABLED=true` so the public plans button links to the reader's protected billing area. Verify prices agree with the checkout. To pause purchases, switch this off, set `LAUNCH_BILLING_ENABLED=false` on the reader and leave webhooks enabled so existing payments and refunds continue to reconcile.

The [Nocturne recognition and hardware gates](nocturne-release-qualification.md) apply separately. Keep the app's private and billing pages out of search indexing.

## Local checks

```sh
python3 scripts/check.py
npm run build:worker
npx wrangler deploy --config wrangler.beta.jsonc --dry-run
npx wrangler deploy --config wrangler.jsonc --dry-run
node --test tests/private-worker.test.mjs tests/public-auth.test.mjs tests/launch-billing-worker.test.mjs tests/launch-usage.test.mjs tests/billing-ui.test.mjs
node scripts/launch-browser-check.mjs
```

These checks use synthetic inputs and payment fixtures. The browser smoke script uses the older Verotel fixture. Run `node --test tests/stripe-*.test.mjs tests/launch-billing-worker.test.mjs tests/account-closure-*.test.mjs` for checkout, payment verification, renewals, refunds and cancellation before account deletion. The live-mode fixtures intercept all provider requests. Run the separate merchant and hardware acceptance checks before opening paid playback on the production Worker.
