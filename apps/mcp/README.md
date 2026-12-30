# mcp: the Claude connector

A remote [MCP](https://modelcontextprotocol.io) server that lets Claude use the
stack's apps: add an album to Crate, record what's in the pantry, build the
grocery list. Claude signs in with OAuth, through a consent page that uses the
same sign-in as every other app here, so the connector acts as you.

## Tools

| Tool | What it does |
|------|--------------|
| `crate_search_albums` | Search Apple Music, the catalogue Crate uses |
| `crate_add_album` | Add an album by artist and title (skips one already queued) |
| `crate_list_queue` | List queued, listened or skipped albums |
| `crate_update_album` | Mark listened, skipped or queued again, and/or rate 1–5 |
| `crate_remove_album` | Remove an album from Crate |
| `pantry_list_items` | List items, optionally by status or name |
| `pantry_update_items` | Set quantity/status/size/notes by name, creating new items |
| `pantry_remove_items` | Delete items by name |
| `pantry_get_grocery_list` | Show the current grocery list |
| `pantry_add_to_grocery_list` | Add to the current list, starting one if needed |

Pantry tools act on your active household, as the app does. Quantities are
totals ("12 eggs"), and a quantity of 0 marks an item out.

## Cloud setup (once)

The connector is the `mcpApi` function on its own Hosting site,
`https://mcp-prod-5c26a.web.app` (staging: `https://mcp-staging-40765.web.app`).

1. **Before merging the PR that adds it**, set the repository variable
   `PROD_MCP_FUNCTION_SA` to `fn-mcp-prod@dash-mini-app-stack-prod.iam.gserviceaccount.com`
   (and `STAGING_MCP_FUNCTION_SA` likewise if staging is on). The deploy
   refuses to run without it; Terraform creates that account in the same run.
2. **For Google sign-in on the consent page**, add the two new entries from
   `terraform output oauth_redirect_uris`
   (`https://mcp-prod-5c26a.web.app/__/auth/handler` and the `.firebaseapp.com`
   one) to the Google OAuth client, as for the other apps. Email and password
   sign-in works without this.
3. In Claude: **Settings → Connectors → Add custom connector**, URL
   `https://mcp-prod-5c26a.web.app/mcp`. Leave the OAuth fields empty: Claude
   registers itself. Sign in, check the permissions, and press Allow.

To disconnect, remove the connector in Claude, which throws its tokens away.
Access tokens last an hour and refresh tokens 90 days from their last use, so
anything left behind runs out on its own.

## Using it from a scheduled task

A scheduled task can call the connector like any other once it is connected.
For the daily album pick, add a line to the task's prompt such as "Add the
album you pick to my Crate with crate_add_album." Adding an album that is
already queued does nothing, so a repeated run is harmless.

## Self-hosted

The `mcp` compose service (port 3107). Claude connects from Anthropic's
servers, not from your browser, so this only works once `MCP_PUBLIC_URL` is a
public HTTPS address in front of that port (a reverse proxy or a tunnel), and
that exact origin plus `/mcp` is what goes into Claude. If you sign in with
Google, add the same origin to `GOOGLE_ALLOWED_ORIGINS`.

It connects to Postgres three times: as `mcp` for its own OAuth tables, and as
`crate` and `pantry` for their data, because it runs their route tables
in-process. For an existing database, provision the `mcp` role and schema by
hand as the root README's "Adding a new app" describes.

## How it works

See the apps/mcp section of [CLAUDE.md](../../CLAUDE.md).
