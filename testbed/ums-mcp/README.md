# UMS admin connector (MCP)

A remote MCP server (streamable HTTP, stateless) that Claude adds as a custom
connector, so a platform admin can manage UMS from a chat. Production setup:
[`deploy/README.md`, Claude admin connector](../../deploy/README.md#claude-admin-connector).

```
Claude ──HTTPS──> Caddy ──> ums-mcp ──(admin's own token)──> UMS /v1/admin ──> Postgres
   │                           │
   └──OAuth (code + PKCE)──> Keycloak (client claude-ums-mcp)
```

- **Sign-in.** `POST /mcp` without a token answers 401 with
  `WWW-Authenticate: Bearer resource_metadata=...`. The metadata
  (`/.well-known/oauth-protected-resource/mcp`, RFC 9728) names Keycloak as
  the authorization server. Claude signs in there with the pre-registered
  client `claude-ums-mcp` (authorization code, PKCE S256). An audience
  mapper puts the MCP URL in the access token's `aud`; the token carries no
  name or email.
- **No data here.** This server has no database login. It checks the token
  (issuer, audience, client), then each tool forwards the same token to UMS.
- **UMS decides.** [`../ums/src/admin.js`](../ums/src/admin.js) checks the
  token again, requires an active account with `is_platform_admin`, runs the
  call in a transaction with one audit row (`capacity=platform_admin`,
  `via_app=ums-admin`), and returns redacted data.
- **Redaction is in UMS, in SQL.** People appear only as `person_id` plus
  `short_name()` (first name + family initial, migration
  `002_admin.sql`). No emails, usernames, full names, PINs, birth dates, audit
  before/after, or DINO import warning texts. Solo teacher and personal group
  names become a label ("Solo teacher: Sam T."), and personal schools
  "Personal school". Nothing in the MCP layer can ask for more, because the
  API has no route that returns more.

## Tools

| Area | Tools |
|---|---|
| Overview | `ums_overview` |
| Groups and schools | `list_groups`, `get_group`, `list_schools`, `create_school`, `set_school_verification` |
| Classes | `list_classes`, `create_class`, `update_class`, `add_class_member`, `import_class_members`, `remove_class_member` |
| People | `list_people`, `get_person`, `list_memberships`, `change_membership`, `add_membership`, `set_account_status`, `reset_password`, `remove_person` |
| Guardians | `list_guardianships`, `link_guardian`, `set_guardianship_status` |
| Plans | `list_plans`, `set_group_plan` |
| Reporting | `activity_summary`, `audit_log`, `migration_status` |

Reads are marked `readOnlyHint`; suspensions, removals and revocations are
marked `destructiveHint`, so Claude asks before running them.

`remove_person` is for duplicates and mistakes. Without `confirm` it previews
what would go and changes nothing. With `confirm: true` it deletes the person,
their memberships, class places, group roles, guardian links and activity, and
their solo or personal group if nobody else is in it. Their login is deleted
only if it has no other person, and it refuses when the group has billing
history or a licence, when they are the last owner of a group with other people,
or when the login is a platform admin's or the caller's own.

`reset_password` (Leroy, Dec 12 2026) runs the same checks as the site admin
page's Password section: `method: "email"` has Keycloak email a link to choose a
new password; `method: "set"` sets the password you give (8 to 128 characters,
`temporary` true by default, so they choose their own at the next sign-in). It
refuses your own login, a login that isn't active, and setting a platform
admin's password (an email link is fine). The answer is the person's id and
short name only, never the login or the password, and the audit row
(`admin.person.reset_password`) keeps only the method and whether it was temporary.

Not here on purpose: creating logins (it would need an email or a PIN to pass
through Claude), resetting PINs, granting platform admin (use
`scripts/make-platform-admin.js` on the server), and running the DINO import
(run it on the server; `migration_status` shows the results).

## Run and test locally

With the testbed up (`docker compose up -d --build` in `..`, then
`import:dino -- --activate-guardians` and `seed:extra`), the connector is at
`http://localhost:4100/mcp`. MCP Inspector (`npx @modelcontextprotocol/inspector`)
can use it with client `claude-ums-mcp`, secret `claude-ums-mcp-dev-secret`,
and log in as `leroy@westfield.test` / `Dino-test-1`.

```sh
npm ci
node test/e2e.js
```

The e2e test discovers Keycloak from the 401, signs in through the real login
page with PKCE and a `resource` parameter (as Claude does), calls all 25 tools
including writes, checks that no result holds an email or a family name,
and checks that a non-admin, an ID token and a junk token are refused.

Settings (env): `MCP_PUBLIC_URL` (exact URL Claude is given; also the token
audience), `KC_PUBLIC_URL`, `KC_INTERNAL_URL`, `KC_REALM`, `MCP_CLIENTS`,
`UMS_INTERNAL_URL`. UMS needs `UMS_ADMIN_AUDIENCE` set to the same URL as
`MCP_PUBLIC_URL`.
