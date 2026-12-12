# Private Inference Budgets

A signed-in wallet can set a shared cap across its agent grants. The cap counts
settled charges and open reservations, including contributor-response checkouts.
Existing grant caps and one pending checkout per grant still apply.

- `POST /api/my/inference-budget` sets the cap. Send `{"capMicros":10000000}` for 10 USDC.
- `GET /api/my/inference-budget` reads the cap and balance using the wallet session.
- `GET /api/agent/v1/inference-budget` reads the shared balance using an agent key.

Amounts in responses are strings in micro-USDC. A null cap means that only the
individual grant caps apply. A wallet cannot lower its cap below committed spend.

Failed inference releases its reservation. Use the existing call recovery
endpoint for expired checkouts. It confirms expiry and checks for payment
before releasing funds. For a batch, recovering an expired checkout makes the
batch ready again. Cancel the batch to release its reservation.
