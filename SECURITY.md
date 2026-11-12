# Security Policy

## Supported versions

Security fixes are applied to the latest release on the default branch.

## Reporting a vulnerability

Please **do not** open a public issue for a vulnerability. Report it privately to the
repository maintainer (see the GitHub profile / repository contact), including:

- affected version or commit
- reproduction steps
- impact and any suggested fix

You will get an acknowledgement as soon as possible. Please allow time for a fix
before public disclosure.

## Threat model

The blog is a single-admin personal site. There are two network surfaces:

1. **Public pages / REST API** — session cookie + CSRF, bcrypt password, rate limiting.
2. **MCP endpoint** — Bearer token, loopback-only listener, Nginx in front.

The MCP endpoint is **disabled by default** and binds to `127.0.0.1`. Nginx is the
only public entry point (`/mcp`). The application deliberately does not implement
an IP/domain allowlist: use Nginx `allow` / `deny`, a firewall, Cloudflare Access
or a VPN for network-level restrictions.

### MCP tokens are administrator credentials

A write token can create, update, soft-delete, restore posts, upload/delete images
and import notes. Treat it like the admin password.

- Tokens are stored as SHA-256 hashes in `data/mcp-tokens.json` (mode 0600).
- Plaintext is shown once at creation and is never logged.
- Tokens never expire automatically; revoke them manually.
- Each token has a `readonly` flag; read-only tokens are rejected by every write
  tool with HTTP 403.
- Revocation takes effect on the next request (no cache TTL beyond the request).

### Token leak response

1. Disable MCP or revoke the token in `/admin/mcp`.
2. If scope is unknown, use **Revoke all tokens** in `/admin/mcp`.
3. Inspect `data/mcp-audit-YYYY-MM-DD.jsonl` for the token prefix, tool, IP and time.
4. Create a new token, update the client, and keep MCP disabled until then.
5. If the admin session may also be compromised, change the admin password.

### What is logged

MCP audit entries contain: timestamp, request id, token id/name, client IP,
whether the request came through a proxy, tool name, a summary of arguments
(types/lengths, never content), status, duration and a short error message.
Post content, passwords, full tokens and the raw `Authorization` header are not logged.

### Transport

Use HTTPS in production. Nginx should terminate TLS, forward
`X-Forwarded-For` / `X-Forwarded-Proto`, disable proxy buffering for `/mcp`, and
set a request body limit (`client_max_body_size 10m`). The MCP process itself only
listens on loopback; never publish port 3100 directly to the internet.

### Dependencies

Run `npm audit` and keep `package-lock.json` committed. Report a vulnerable
dependency through the private channel above if it is exploitable in this app.

### Desensitization

The repository must not contain real deployment domains, public IP addresses,
tokens or ICP/beian numbers. Examples use `example.com`, TEST-NET address ranges
(`203.0.113.0/24`, `198.51.100.0/24`, `2001:db8::/32`) and placeholders.
Author names, repository URLs and sample articles are intentionally kept.

## Scope

In scope: authentication/authorization bypass, CSRF, SQL injection, XSS, path
traversal, upload validation bypass, token leakage, MCP protocol/auth issues.

Out of scope: issues requiring a compromised admin machine or an already-leaked
admin password/token; denial of service from the same host; missing Nginx
hardening that is documented as the operator's responsibility.
