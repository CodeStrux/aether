# Aether MCP

One MCP binary with two postures:

- local `MCP_TRANSPORT=stdio`: Bazaar discovery, live quote, policy-bounded paid HTTP calls, and rolling-budget status using the operator's Stellar key;
- hosted `MCP_TRANSPORT=http`: discovery only. Spending tools are absent from `tools/list`.

The publishable package is `@codestrux/aether-mcp`, with the `aether-mcp`
binary and a restricted file allowlist. In this repository, build and run it
with:

```sh
cd mcp
npm ci --ignore-scripts
npm run build
node dist/main.js
```

Local stdio requires `STELLAR_TESTNET_SECRET` or `STELLAR_PUBNET_SECRET` plus all four explicit guards: `X402_MAX_PAYMENT_UNITS`, `X402_WINDOW_CAP_UNITS`, `X402_WINDOW_SECONDS`, and `X402_AUTO_APPROVE_MAX_UNITS`. No example contains a seed. Prefer user-scoped configuration and provide the seed through the launching process environment; never put it in a project file.

Paid-resource egress requires HTTPS and globally routable DNS/IP targets. DNS answers are checked and pinned for the actual socket connection. For an operator-owned local PLAY seller only, use an exact comma-list such as `X402_ALLOW_PRIVATE_RESOURCE_HOSTS=127.0.0.1`; wildcards are rejected, and listing data never changes this exception list.

## Connect local stdio

Claude Code uses the CLI and writes under `mcpServers`:

```sh
claude mcp add --transport stdio --scope user x402-stellar-bazaar -- aether-mcp
```

Claude Desktop uses the user-only `claude_desktop_config.json` and `mcpServers`:

```json
{
  "mcpServers": {
    "x402-stellar-bazaar": {
      "command": "aether-mcp",
      "args": []
    }
  }
}
```

Cursor uses `mcpServers` in `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project):

```json
{
  "mcpServers": {
    "x402-stellar-bazaar": {
      "command": "aether-mcp",
      "args": []
    }
  }
}
```

VS Code is the exception: `.vscode/mcp.json` and user MCP configuration use `servers`, not `mcpServers`:

```json
{
  "servers": {
    "x402-stellar-bazaar": {
      "type": "stdio",
      "command": "aether-mcp",
      "args": []
    }
  }
}
```

GUI-launched clients may not inherit shell variables. Use a user-only launcher or the harness's user-scoped environment facility; do not copy the seed into a repository. Full agent behavior, the payment boundary, refusal handling, and hosted connection notes are in [SKILL.md](./SKILL.md).

## Hosted discovery

Run `MCP_TRANSPORT=http`; the default bind and endpoint are loopback at `http://127.0.0.1:8403/mcp`. The manifest is at `/.well-known/x402-mcp`, the packaged skill at `/skill`, and health at `/health`. Set `MCP_REQUIRE_TOKEN=true` with a comma-list of accepted SHA-256 token digests in `MCP_TOKENS_SHA256`; there is no issuance endpoint.

The hosted Aether instance is `https://aether.codestrux.tech`, with discovery
at `https://aether.codestrux.tech/mcp`. This documented hosted URL does not
change the loopback runtime default.

`MCP_HTTP_HOST` defaults to `127.0.0.1`. A non-loopback bind is an explicit deployment choice and requires `MCP_PUBLIC_BASE_URL`; use the canonical external HTTPS origin behind a reverse proxy. This prevents a proxy's internal cleartext request URL from downgrading the endpoint advertised to bearer-authenticated clients.

Cleartext `BAZAAR_BASE_URL` is accepted only for loopback. Container deployments must explicitly name an allowed internal host with `BAZAAR_INSECURE_HTTP_HOSTS`; public facilitators must use HTTPS.
