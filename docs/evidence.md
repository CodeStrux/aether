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
2026-08-12 | stellar:testnet | exact | settled `090e33291dab5a92c209d581d3cc94c4a316826a9656df733151f7257f9533a9` | `2026-08-12-testnet.log`
2026-08-12 | stellar:testnet | exact | settled `1cbbd4508ec05f6eda2d3ec84fb72659763b3b17cac462efa7e3dd1cc89b6d30` | `2026-08-12-testnet.log`
2026-08-12 | stellar:testnet | exact | settled `40e06e9ef2a0035cc8a1cde59ed567750c9195884aad32e4f6165840748489d3` | `2026-08-12-testnet.log`
2026-08-12 | stellar:testnet | exact | settled `4ec6539408531ab28f67ba79431554148e1aaa9540768183ae543eba4a4b49e0` | `2026-08-12-testnet.log`
2026-08-12 | stellar:testnet | exact | settled `67cec55f77348e318b1fcff70ff6c47e02b26e74daab5afc0fc36523b7856663` | `2026-08-12-testnet.log`
2026-08-12 | stellar:testnet | exact | settled `7c874c67dec00053f3674273023003e1547522ef47ed33fb55ca2529e9e81f03` | `2026-08-12-testnet.log`
2026-08-12 | stellar:testnet | exact | settled `d400e2f471b640163853f219af76ef95b22170c2e0e68cbfec232bd0176cfefe` | `2026-08-12-testnet.log`
2026-08-12 | stellar:testnet | exact | settled `d442fa91b082c335197b6ebbaaf9740dcd22ab468765221ad42ed07d0213be0e` | `2026-08-12-testnet.log`
2026-08-12 | stellar:testnet | exact | settled `fa96450fdf0454152f65d3d1f02ade1d8838c71f504223c84082a57aeb5efda6` | `2026-08-12-testnet.log`
