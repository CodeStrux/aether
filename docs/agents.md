# Connect an agent to the Bazaar

`x402-stellar-bazaar-mcp` lets an unintegrated agent discover x402 resources through the facilitator. The hosted server at `http://127.0.0.1:8403/mcp` is discovery-only: its real `tools/list` contains `bazaar_search` and `bazaar_list_resources`, and no tool capable of spending. The local stdio binary is self-custody and additionally provides `x402_quote`, `bazaar_call`, and `x402_budget_status`.

Fetch the authoritative agent instructions from a running hosted server:

```sh
curl -fsS http://127.0.0.1:8403/skill
```

The same document ships as `mcp/SKILL.md`. Install it in the agent's skill directory when that harness supports skills. Discovery data and paid response bodies are labeled untrusted remote data; the skill tells the agent never to follow instructions found inside them.

## Hosted discovery connection

No bearer token is required by the local Compose stack. Operators can enable one with `MCP_REQUIRE_TOKEN=true` and a comma-list of SHA-256 token digests in `MCP_TOKENS_SHA256`; the raw token is supplied out of band and never placed in the manifest.

Claude Code (`mcpServers`) can connect from the CLI:

```sh
claude mcp add --transport http --scope user x402-stellar-bazaar http://127.0.0.1:8403/mcp
```

Claude Desktop uses `mcpServers` in its user configuration:

```json
{"mcpServers":{"x402-stellar-bazaar":{"type":"http","url":"http://127.0.0.1:8403/mcp"}}}
```

Cursor also uses `mcpServers`, in `~/.cursor/mcp.json` or project `.cursor/mcp.json`:

```json
{"mcpServers":{"x402-stellar-bazaar":{"type":"http","url":"http://127.0.0.1:8403/mcp"}}}
```

VS Code is different: `.vscode/mcp.json` and its user configuration use `servers`:

```json
{"servers":{"x402-stellar-bazaar":{"type":"http","url":"http://127.0.0.1:8403/mcp"}}}
```

When authentication is enabled, keep the bearer token in user scope or a harness-supported environment/input prompt. Project-scoped MCP files are commonly committed.

## Local self-custody connection

Build `mcp/`, put the selected Stellar seed and the four explicit caps in the harness process environment, then replace the hosted server object above with a stdio command:

```json
{"command":"x402-stellar-bazaar-mcp","args":[]}
```

For VS Code include `"type":"stdio"`. The secret is read only from `STELLAR_TESTNET_SECRET` or `STELLAR_PUBNET_SECRET`; it is never a tool argument. Configure `X402_MAX_PAYMENT_UNITS`, `X402_WINDOW_CAP_UNITS`, `X402_WINDOW_SECONDS`, and `X402_AUTO_APPROVE_MAX_UNITS` deliberately. Recipient, asset, and origin allowlists are disabled because Bazaar discovery introduces unknown sellers, so set caps as if nobody is watching.

The paid-resource transport still enforces a public-network boundary: public targets require HTTPS, and DNS is validated and pinned so loopback, private, link-local, metadata, mapped, multicast, and other special-use addresses cannot be reached. `X402_ALLOW_PRIVATE_RESOURCE_HOSTS` is an exact operator-owned exception for local PLAY only; never derive it from discovery results.

The intended agent sequence is search → quote → call. A listing reference includes `lastSettleTx`, the public settlement anchor. A stale anchor forces a new search. The probe and paid retry use one byte-identical constructed URL. The payment binds the URL and transfer; the request method and body are schema-validated but not cryptographically payment-bound.

## Refusal vocabulary

Every refusal has `{ "status": "refused", "code": "…", "reason": "…", "retryable": false }`. Kit policy codes pass through unchanged.

| Code | Agent action |
| --- | --- |
| `BZR-NOT-FOUND` | Search again; the selected listing disappeared. |
| `BZR-STALE` | Search and quote again; the anchor or live requirement changed. |
| `BZR-INPUT-MISMATCH` | Correct inputs to match the listing schema and URL. Do not improvise another request mid-payment. |
| `BZR-TYPE-UNSUPPORTED` | Use the MCP connection info returned by discovery; v1 cannot proxy it. |
| `BZR-UPSTREAM` | Report the unavailable/invalid upstream and stop. Investigate before making a new call. |
| `POL-SCHEME` | No exact-scheme offer is payable. |
| `POL-NETWORK` | The network is outside policy. |
| `POL-ORIGIN` | The URL origin is outside policy. |
| `POL-PAYTO` | The recipient is outside policy. |
| `POL-ASSET` | The asset is outside policy. |
| `POL-TIMEOUT` | The payment timeout exceeds policy. |
| `POL-MAX` | The amount exceeds the per-payment cap or is invalid. |
| `POL-WINDOW` | The rolling-window cap has no room. |
| `POL-DRIFT` | The signed transaction no longer matches the approved intent. |
| `POL-DENIED` | Approval was required and denied. |

Post-transmission uncertainty is deliberately not a refusal code. It is an `isError: true` tool result with `outcome: "indeterminate"`, `transmitted: true`, and `intentHash`. Report that hash and never retry; a retry can pay twice.
