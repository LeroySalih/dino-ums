# Working on dino-ums (UMS)

UMS is the school account service behind every mr-salih.org app: accounts, schools, classes,
pupils, parents, subscriptions and sign-in (Keycloak). See `README.md`.

- `testbed/ums/`: the UMS service (Node, PostgreSQL); migrations in `testbed/ums/migrations/`
  (never edit one that is on the preview or in `main`: add the next number, and its line in `fingerprints.txt`).
- `testbed/keycloak/`: Keycloak with the UMS extension and the "dino" theme. `testbed/ums-mcp/`: the
  Claude admin connector. The rest of `testbed/` is a local stand-in with made-up data.
- `deploy/`: the live stack on the UMS server (`/opt/dino-ums`, ums.mr-salih.org and
  auth.mr-salih.org); `scripts/deploy.sh` is the live deploy (backup, pull, build, health check).
- `cd testbed/ums && npm test`: the UMS tests (they need PostgreSQL and a `*_test` database in
  `UMS_DATABASE_URL`).
- `scripts/release-test.sh`: everything a change must pass (the UMS tests, the compose files, then the
  live images on an empty database with a smoke test). Needs Docker only.
- `scripts/preview.sh`: the preview on coding; `deploy/dino-app.json`: how the dashboard's Add repo
  sets the preview up (the live copy is set up by hand, so Add repo leaves it alone).

**UMS holds every school's accounts, and the data stays in Saudi Arabia.** Never put real people,
real schools or live secrets in tests, fixtures, the preview or the release test. The preview runs its
own Keycloak, database and random preview-only secrets with the testbed's made-up data; keep it
that way (the release test checks it names no live address).

## How work moves in this repo (Leroy's rules, 17-12-2026)

1. **Work on a branch.** Commit to your `claude/<topic>` branch (or the one your thread was given),
   started from a fresh `origin/main`, and push. **Every push to a `claude/*` branch shows on the
   preview, ums-preview.mr-salih.org, within a few minutes** (the most recently pushed `claude/*`
   branch; its own Keycloak under `/auth`, emails in Mailpit at `/mail`, the stand-in app DINO-lite at `/dino`; site admin `leroy@mr-salih-test.org`, school
   admin of the made-up school BISAK `leroy@bisak-test.org`, school admin of BISAK (Test) `a01@bisak-test.org` (of its second school `a02@bisak-test.org`; `t02@bisak-test.org` teaches in two groups), all password `Ums-test-1`
   (`testbed/ums/scripts/preview-logins.js`); the other test logins in `testbed/README.md`). Tell Leroy: "On the preview: `<branch>` at `<short sha>`".
   **Push first, test after** (Leroy, 29-12-2026): push a change as soon as it is written and say that its tests
   are still to run, then run them, and push again if one fails. They must pass before any merge.
2. **Open a pull request into `main`.** The "Tests" check (`.github/workflows/tests.yml`) runs
   `scripts/release-test.sh` on it. Fix it until it is green.
3. **Merge only on Leroy's word.** When Leroy says "merge the PR" (or the same in other words) in your
   thread, merge it with a merge commit:
   `gh api -X PUT repos/LeroySalih/dino-ums/pulls/<n>/merge -f merge_method=merge`.
   Never merge a red PR, never merge without his words, and never push `main` directly. If GitHub
   refuses the merge, stop and ask Leroy to press Merge on the PR; don't get round it.
4. **Leroy approves on the dashboard.** Live UMS follows `main`; the dashboard holds each deploy as
   **Needs approval** until Leroy approves with his passkey, and allows that only once the "Tests" run
   on that commit in `main` passed. After the merge, tell Leroy: "Merged PR <n> into main at
   `<short sha>`; it is waiting for your Approve on the dashboard." If the tests on `main` fail, fix it
   on a new branch and PR.

- Add or update tests with every change: a fix gets a test that failed before it.
- **Add a What's new line with every pull request** that changes what UMS does, for its users or for
  whoever runs a server (Leroy, 23-12-2026): one file `testbed/ums/whats-new/<year-month-day>-<topic>.txt`
  with one plain sentence or two, at most 200 characters, saying what people will notice, not how it was built. Say so
  if it needs switching on. No names of people or schools. It shows on Site admin > What's new once a
  server has the change. Skip it for changes only to tests or docs, and for Dependabot's pull requests.
- Work is not finished until it is committed and pushed. Never end a turn with uncommitted changes.
- If your branch falls behind main, merge `origin/main` into it (no rebase) and push.
- Run `scripts/release-test.sh` (or at least the UMS tests) before you tell Leroy something is ready,
  and say which you ran.
- Never run `docker compose down -v` on the live stack (`deploy/`, project `ums`), and don't rename
  the project or its volumes. `scripts/preview.sh --reset` only wipes the preview's own volumes.
- Never commit secrets: `.env` files, keys, tokens, passwords.

## Branch rules

1. **One working branch for UMS at a time.** Before you start, check for an open PR or a `claude/*`
   branch not yet merged into `main`. If there is one, carry on on it if it is your thread's or the
   work belongs together; otherwise ask Leroy (or the coordinator) whether to wait, build on it, or
   have it closed first.
2. **Always branch from a fresh `main`** (`git fetch origin main`, start from `origin/main`).
3. **Merged branches are deleted automatically**; don't recreate one, start the next work from `main`.
4. **Old branches show on the dashboard** (older than about a week with no merge): finish them, or
   tell Leroy so he can close them.
- Branch names `claude/<topic>`: 2 to 5 lowercase hyphenated words. Commit messages: one plain
  summary line saying what changes for users (about 70 characters, no full stop), a blank line,
  then why and which tests you ran.
- If a push is refused (rulesets, hooks), stop and tell Leroy what was refused. Never get round it.

The guides for agents are at https://dashboard.mr-salih.org/public/ (no sign-in needed); this file
wins where they differ.
