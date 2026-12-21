# DINO-UMS

User management service for mr-salih.org apps: accounts, groups, schools,
classes, teachers, pupils, parents, subscriptions and activity history.
It takes these over from DINO (planner-004) so that DINO, and later other
apps such as Kerf, share one roster and one sign-in.

Status: **design draft**. Start with
[`docs/design/README.md`](docs/design/README.md).

**Adding UMS sign-in to an app?** Read
[`docs/integration/README.md`](docs/integration/README.md): the integration
guide for apps and their coding agents (checklist, sign-in flow, token
claims, API, errors and rules).

**Road map:** [`docs/ROADMAP.md`](docs/ROADMAP.md): Version 1 (the current goal) and
ideas for later versions.

[`testbed/`](testbed/README.md) is a runnable stand-in (Keycloak + UMS + a
DINO-like test app with fake DINO data) for trying sign-in and the DINO
migration. It does not touch the real DINO or Kerf.

[`deploy/`](deploy/README.md) runs UMS + Keycloak in production on one
Ubuntu server with Docker Compose: HTTPS, secrets in an uncommitted `.env`,
nightly backups that stay in the Kingdom, and a deploy, upgrade and restore
guide.

Hard constraints:

- All data and hosting stay in Saudi Arabia.
- Self-hosted Keycloak, one realm, for authentication only. Domain data lives
  in this service's own PostgreSQL database.
- Curriculum, lessons, assessments and marks stay in the apps.
