# DINO-UMS

User management service for mr-salih.org apps: accounts, groups, schools,
classes, teachers, pupils, parents, subscriptions and activity history.
It takes these over from DINO (planner-004) so that DINO, and later other
apps such as Kerf, share one roster and one sign-in.

Status: **design draft**. No implementation yet. Start with
[`docs/design/README.md`](docs/design/README.md).

Hard constraints:

- All data and hosting stay in Saudi Arabia.
- Self-hosted Keycloak, one realm, for authentication only. Domain data lives
  in this service's own PostgreSQL database.
- Curriculum, lessons, assessments and marks stay in the apps.
