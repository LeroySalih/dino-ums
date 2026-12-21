// Platform admin sign-in rules (GDPR design rule 24, Leroy, Dec 20 2026).
//
//   UMS_ADMIN_TWO_STEP=on        site admin pages and the admin connector only
//                                accept a sign-in that used a one-time code
//                                (Keycloak's "two-step sign-in" flow marks the
//                                token's amr with "otp").
//   UMS_ADMIN_SEPARATE_LOGIN=on  a platform admin account may not also be a
//                                member of any school: admin work uses its own
//                                login, never an everyday teacher account.
//
// Both start off, so turning them on is a step Leroy takes once his separate
// admin login has its one-time code set up (deploy/README.md).
import { config } from "./config.js";

/** True when a Keycloak token (access or id) shows a second step. */
export function usedTwoStep(payload) {
  const amr = Array.isArray(payload?.amr) ? payload.amr : [];
  return amr.includes("otp") || amr.includes("hwk") || amr.includes("webauthn");
}

/**
 * Why this platform admin's sign-in can't be used for admin work, or null.
 * { code, text } with text in plain words for a page.
 */
export async function adminLoginProblem(db, account, { twoStep }) {
  if (config.admin.twoStep && !twoStep) {
    return { code: "two_step_required", text: "Site admin needs a sign-in with a one-time code from your authenticator app. Sign out, then sign in again with your admin login." };
  }
  if (config.admin.separateLogin) {
    const member = (await db.query(
      `select 1 from person p join membership m on m.person_id = p.id
        where p.account_id = $1 and p.status = 'active' and m.status in ('active','pending') limit 1`, [account.id])).rowCount;
    if (member) {
      return { code: "separate_admin_login", text: "This login is also a member of a school. Site admin work needs your separate admin login, which belongs to no school." };
    }
  }
  return null;
}
