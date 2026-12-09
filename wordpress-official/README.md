# WordPress.com MCP Server Official

This is the **official WordPress.com MCP Server**, hosted by Automattic.

## About WordPress.com

WordPress.com is Automattic's hosted WordPress platform. With this official MCP, an AI agent can:

- **Content** - Read, create, and edit posts and pages
- **Media** - Manage the media library
- **Comments** - Read, reply to, and update comments
- **Sites** - Read site details, settings, and stats

Tool availability depends on the account's MCP settings, the site's plan, and the user's role on the site.

## Connection

This MCP connects to the official WordPress.com server at:

```
https://public-api.wordpress.com/wpcom/v2/mcp/v1
```

Authentication is OAuth 2.1 with PKCE and dynamic client registration; no client secret or API key is needed. At sign-in you pick Read only or Full access (read and write tools).

## Official Resources

- Website: [wordpress.com](https://wordpress.com)
- Documentation: [developer.wordpress.com/docs/mcp](https://developer.wordpress.com/docs/mcp/)

---

*This MCP works with sites hosted on WordPress.com, not self-hosted WordPress installs.*
