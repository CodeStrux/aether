# End-to-end tests

Prerequisites: `corepack` on PATH (some distro node packages omit it — Fedora needs
`npm_config_prefix=$HOME/.local npm install -g corepack`), podman or docker with a compose
provider, and network access to Stellar testnet.

The testnet path uses throwaway Stellar keys. It deliberately does not contact
the Circle faucet: the operator treasury supplies testnet USDC after setup has
created the client trustline.

1. Install the facilitator dependencies, including the pinned `x402-stellar-kit`.
2. Generate or re-check throwaway accounts and trustlines:

   ```sh
   node --experimental-strip-types e2e/setup-testnet-accounts.ts
   ```

   The first run exits `2` after printing the client address and `fund client USDC from the operator treasury, then re-run`.
3. Fund that address from the operator treasury. The helper requires the
   treasury secret only in its process environment and prints only the submitted
   transaction hash:

   ```sh
   X402F_FUNDER_SECRET=... node --experimental-strip-types e2e/fund-client.ts --to "$(awk -F= '/^CLIENT_STELLAR_ADDRESS=/{print $2}' e2e/.testnet-keys.env)" --amount 1
   ```
4. Run the exact Stellar selector. It starts and tears down the local stack,
   installs the ignored upstream proxy, captures diagnostics under
   `e2e/results/`, and verifies the upstream checkout has no tracked edits:

   ```sh
   e2e/run-testnet.sh
   ```

The generated `e2e/.testnet-keys.env` is strictly parsed before reuse, is mode
`0600`, and is ignored by Git. Do not source or commit it outside the runner.

The upstream selector is:

```sh
corepack pnpm test --testnet --families=stellar --facilitators=x402-stellar-facilitator -v
```
