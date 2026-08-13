# E2E evidence

Proof runners append a dated `stellar:testnet` transaction hash only after observing a successful
`exact` settlement or a complete `upto-allowance` MAX/actual balance proof and completing their
post-settlement assertions. A runner
may record `UNFUNDED PARTIAL` only when the proxy reached the local facilitator and the
selected suite reports an exact insufficient-funds result; that is not a settlement claim.

## 2026-08-12 — UNFUNDED PARTIAL — full run pending operator USDC

Upstream suite (`x402` @ c8247c4, `--testnet --families=stellar
--facilitators=x402-stellar-facilitator`): 9/9 scenarios reached payment creation through
our external proxy (express, fastify, hono, next servers × axios/fetch/mcp clients). Every
scenario failed at the SAME single point: the canonical client's own pre-flight simulation of
`transfer(client, server, 10000)` on Circle testnet USDC (`CBIELTK6…`) with
`Error(Contract, #10) "resulting balance is not within the allowed range" [0, -10000, …]` —
client USDC balance is zero. No wire-shape rejection, no proxy error, no facilitator refusal
occurred anywhere; our `/supported` was consumed to form the combos and `/health` stayed ok
throughout. This is not a settlement claim. Full log: `e2e/results/2026-08-12-testnet-manual.log`.
Unblock: fund client `GB6XY65YTAJM3TTIUFLMAFZ2ZVQSDASCCW2XSI3CLAMVK4WZGQVIBTMN` with ≥0.01
testnet USDC (faucet.circle.com directly, or via the treasury + `e2e/fund-client.ts`), then
re-run `e2e/run-testnet.sh`.
2026-08-12 | stellar:testnet | exact | settled `1eeced91871c62ad85c356da2e509876b0d800879929f0bc09c57bc9d15194ed` | `bazaar-local-flow`
2026-08-12 | stellar:testnet | exact | settled `3609ba784eb7843bec1223dff21ef60be8cdd75909e7b97c6d488d26e165753b` | `mcp-flow`
2026-08-12 | stellar:testnet | upto-allowance | settled `d9403029392f0a448e32dcb1843d5cf831424ecf8a4f83d74338d0c896823660` | MAX=100 actual=37 payer_delta=-37 payTo_delta=+37
