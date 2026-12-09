# Stripe sandbox checkout

The reader beta supports Stripe snapshot API version `2026-11-18.endive`. Adaptive Pricing can display a local price at checkout. SatinLore checks the original amount in USD before awarding credits.

| Event | Reader behavior |
| --- | --- |
| `payment_intent.succeeded` | Credit a matching one-time purchase. |
| `invoice.payment_succeeded` | Credit the subscription period after confirming the invoice payment. |
| `invoice.payment_failed` | Keep the existing paid period and its end date. |
| `customer.subscription.updated` | Reflect a change to cancellation at the end of the paid period. |
| `customer.subscription.deleted` | Record the end of the subscription. |
| `refund.created` | Reconcile a successful refund. |
| `refund.updated` | Reconcile a refund when its status changes to succeeded. |
| `charge.dispute.closed` | Reconcile a lost dispute. |

Automated tests exercise signed fixtures, duplicate deliveries, local currency display and refunds arriving before settlement. Hosted acceptance requires a Stripe sandbox checkout, a successful signed webhook delivery and a matching account balance. Replaying the event should leave the balance unchanged.
