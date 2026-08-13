# x402 Stellar Facilitator

This repository is the deployable home of an x402 facilitator and Bazaar discovery layer for Stellar. It is intended to support Stellar testnet and pubnet and to be self-hostable.

Status: **pre-alpha**. Exact Stellar verification and settlement, durable channel
coordination, measured Bazaar search, seller validation, MCP access, and the catalog/status
UI are implemented. Testnet proofs are recorded in [docs/evidence.md](docs/evidence.md);
pubnet deployment remains out of scope for this phase.

## Quickstart

Requires Node.js 22, curl, and either Docker Compose or Podman Compose.

```sh
scripts/dev-stack.sh
```

This builds the facilitator, starts PostgreSQL on port 5434 and the facilitator on port 8402, applies migrations, and waits for health. Stop and remove local data with `scripts/dev-stack.sh down`.

## Layout

| Directory | Purpose |
| --- | --- |
| `.github/` | Repository verification workflow. |
| `docs/` | Specification notes, threat model, and operator-facing documentation. |
| `e2e/` | End-to-end conformance and payment-flow tests. |
| `eval/` | Bazaar search-quality fixtures and evaluation harness. |
| `examples/` | Seller and agent integration examples. |
| `facilitator/` | HTTP facilitator and Bazaar service. |
| `mcp/` | MCP discovery server package. |
| `seller-kit/` | Publish-shaped discovery declaration and validation package. |
| `scripts/` | Local stack and repository hygiene commands. |
| `ui/` | Catalog browser and service status interface. |
| `upto-stellar/` | Incubator for the Stellar `upto` payment scheme. |

## License

Apache-2.0. See [LICENSE](LICENSE).
