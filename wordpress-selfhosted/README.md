# WordPress (self-hosted) MCP

Edits a **self-hosted** WordPress site (WordPress 5.6+, served over HTTPS)
through the core REST API (`/wp-json/wp/v2`), authenticated with an
application password. For sites on WordPress.com use `wordpress-official`.

## Connection

The MCP endpoint is guarded by `withAuth`: requests must carry
`Authorization: Bearer <AUTH_TOKEN>` (the connection token in Studio). The
WordPress credentials live in the connection's configuration state, which
Studio sends in the `x-studio-token` / `x-mesh-token` JWT:

| Field | Required | Description |
| --- | --- | --- |
| `siteUrl` | ✅ | Site address, e.g. `https://example.com` (or `https://example.com/blog`). HTTPS only; private, loopback and non-default-port hosts are refused. |
| `username` | ✅ | WordPress `user_login` that owns the application password. |
| `applicationPassword` | ✅ | The application password (masked by Studio). Spaces are ignored. |

These are exactly what WordPress returns from its authorize-application screen
(`<site>/wp-admin/authorize-application.php?app_name=…&app_id=…&success_url=…&reject_url=…`):
on approval it redirects to `success_url` with `site_url`, `user_login` and
`password` appended as query parameters. Store them as `siteUrl`, `username`
and `applicationPassword`.

The MCP sends `Authorization: Basic base64(username:applicationPassword)` to
`<siteUrl>/wp-json/wp/v2/...` (falling back to `?rest_route=` on sites without
pretty permalinks). It never follows redirects, so the credentials only go to
the configured host.

## Tools

| Tool | Description |
| --- | --- |
| `WORDPRESS_GET_SITE_INFO` | Title, tagline, URL, WordPress version (if exposed), user role, application passwords enabled, active theme / block theme, front page, page builder. |
| `WORDPRESS_LIST_CONTENT` | List or search pages or posts (id, title, status, link, modified). |
| `WORDPRESS_GET_CONTENT` | Read a page or post: raw (`context=edit`) and rendered content, excerpt, meta, page builder. |
| `WORDPRESS_UPDATE_CONTENT` | Update title, content or excerpt, or move back to draft/pending; never publishes. Content edits are refused on Elementor and Divi pages, and when the site cannot be checked for them (see below). |
| `WORDPRESS_PUBLISH_CONTENT` | Publish a page or post. |
| `WORDPRESS_CREATE_DRAFT` | Create a page or post, always as a draft. |
| `WORDPRESS_UPLOAD_MEDIA` | Upload media from a public HTTPS URL or base64; returns id and URL. |
| `WORDPRESS_UPDATE_SITE_IDENTITY` | Change the site title and tagline (Administrator only). |
| `WORDPRESS_LIST_TEMPLATES` | List block theme templates or template parts. |
| `WORDPRESS_GET_TEMPLATE` | Read one template's block markup. |

Page builders: content edits are refused when the page carries Elementor
(meta, template or markup) or Divi (`et_pb_` shortcodes, `divi/` blocks)
markers; when Elementor is active (plugin list, or the homepage generator tag
for users who cannot list plugins) and the page has no Elementor meta, because
Elementor only exposes that meta in REST since early 2025; and when neither the
plugin list nor the homepage can be read.

Responses are read as streams and capped at 25 MB of decoded data (media
downloads and WordPress responses); the homepage is read up to 1 MB.

WordPress errors are returned with their HTTP status, code and message
(trimmed), plus a one-line hint: application passwords disabled, wrong or
revoked password, missing capability, REST API blocked by a security plugin or
firewall, or a redirect to another address.

Host names are resolved over DNS-over-HTTPS (`cloudflare-dns.com`) and every
A/AAAA address must be public; a resolver error refuses the URL.

## Deployment

Deployed as a Cloudflare Worker (`wrangler.jsonc`, custom domain
`wordpress-selfhosted-mcp.decocms.com`) by
`.github/workflows/deploy-wordpress-selfhosted.yml` on every push to `main`
that touches this folder. Set the `AUTH_TOKEN` worker secret once, from this
folder, before the first deploy (without it every request answers 500):

```bash
openssl rand -hex 32 | bunx wrangler secret put AUTH_TOKEN
```

## Development

```bash
echo "AUTH_TOKEN=$(openssl rand -hex 32)" > .dev.vars
bun run dev      # wrangler dev, http://localhost:8787/mcp
bun test
bun run check    # tsc
```
