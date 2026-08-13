# Aether

Aether, an x402 facilitator for Stellar, includes a Bazaar discovery layer and
supports Stellar testnet and pubnet. It is self-hostable; the hosted instance is
available at <https://aether.codestrux.tech>.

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

> **Existing-volume trap:** `POSTGRES_USER` and `POSTGRES_DB` apply only when
> PostgreSQL first initializes its volume. After adopting the Aether database
> names, run `scripts/compose.sh down -v` before starting the stack again. This
> destroys local development data; back up anything you need first.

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
