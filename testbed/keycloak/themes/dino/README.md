# `dino` theme: DINO's look for UMS sign-in

Keycloak login and email theme for realm `mrsalih`. Every page a pupil, parent
or teacher sees while signing in (sign in, pupil card, forgot password, choose a
new password, errors) and the emails Keycloak sends (password reset, account
set-up, email check) say **Dino** and use DINO's logo, colours and font, laid
out like Kerf's sign-in page. Screenshots: [`docs/screenshots/sign-in-theme`](../../../../docs/screenshots/sign-in-theme).

| Where | What |
|---|---|
| `login/template.ftl` | The frame on every page: header with the dino, welcome column (DINO's amber hero, hidden on phones), the card, footer. Copied from Keycloak 26.8's `base/login/template.ftl`: keep its scripts when upgrading Keycloak. |
| `login/login.ftl` | Email or username + password, with "Show password". |
| "Signing in to …" | The title of the sign-in page, with "Sign in to Dino" as the small line above it. On the other pages it is the small line above the title. From the app's Keycloak client **Name** (Clients, the client, Name). Not from the URL, so a link cannot make the page name another app. Change the wording an app shows by renaming its client. |
| `login/pupil-pin.ftl` | Pupil card sign-in (school code, pupil ID, PIN). Overrides the extension's plain page; shown when an app sends `pupil_login=pin`. |
| `login/pupil-class.ftl` | Sign-in to a class without a school (class code, made-up name, PIN). Overrides the extension's plain page; shown when an app sends `pupil_login=class`. |
| `login/theme.properties` | Maps Keycloak's class hooks onto `css/dino.css`, so the pages this theme does not replace (from `base`) look the same. |
| `login/messages/messages_en.properties` | Every word on the pages. |
| `login/resources/` | CSS, the Geist font (SIL OFL, `fonts/Geist-OFL.txt`), DINO's logo, hero picture and favicon, copied from planner-004. |
| `email/` | HTML frame and the three main emails; plain-text versions use base's layout with DINO's words. |

Nothing is loaded from another site: fonts and pictures are served by Keycloak.

**Arabic later.** The pages follow `dir="rtl"` (logical CSS properties). To
add Arabic: copy both `messages_en.properties` to `messages_ar.properties` and
translate, set `locales=en,ar` in both `theme.properties`, set
`dinoLanguageMenu=true` in `login/theme.properties` to show the language menu,
and add an Arabic font (Geist has no Arabic letters).

**Trying a change quickly** (no image rebuild): run Keycloak in dev mode with
this folder mounted at `/opt/keycloak/themes/dino` (dev mode does not cache
themes), as `../../docker-compose.yml` does after a build.
