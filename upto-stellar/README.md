# Stellar `upto` scheme

This private incubation package contains the contract-free Stellar allowance-mode client,
facilitator, deterministic fixtures, and the upstream-ready normative draft at
[`spec/scheme_upto_stellar.md`](spec/scheme_upto_stellar.md).

Allowance mode signs a SEP-41 `approve` for MAX and settles actual usage through a confirmed
`approve` transaction followed by a confirmed `transfer_from` transaction. Read the spec's
“Trust model of allowance mode” before adopting it: recipient binding, compliant single
settlement, and failure atomicity are not on-chain properties in this mode.

```sh
npm ci --ignore-scripts
npm run verify
```
