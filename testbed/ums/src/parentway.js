// How parents get to see a school pupil's progress: by the email a school sends (src/parentverify.js), or by the older
// single-use code the school gives (src/parents.js). One switch decides, so a server never has neither.
import { config } from "./config.js";
import { hasFieldKey } from "./fieldcrypt.js";
import { isPreview, mailConfigured } from "./mailer.js";

/**
 * On only on the preview, whose emails all stay in its own mailbox (src/mailer.js), so Leroy can try it (Dec 30
 * 2026). Off everywhere else, whatever is set, until the school agreement and privacy wording that cover it are
 * approved (what the parent types is settled: Leroy, Dec 30 2026). To open it, change this one line; addresses typed
 * before then need a fresh 30 days first (KEEP_DAYS). While it is off there is no send button, no email goes and the
 * links answer as dead ones.
 */
export const mayAsk = (env = process.env) => isPreview(env) && env.UMS_PARENT_EMAILS === "on";
export const asking = { on: mayAsk() };

/**
 * The old codes stop where the emails are open (Leroy, Dec 30 2026), and only where they can really go: with no mail
 * server or no key for encrypted fields the codes go on working. Parents already linked by a code stay linked.
 */
export const codesStopped = () => asking.on && mailConfigured() && hasFieldKey();

/** What someone hears who makes or types an old code. `staff`: who would make one. */
export const codesGone = ({ staff = false } = {}) => Object.assign(new Error(staff
  ? "Parent codes have stopped. Type the parent's email address in UMS instead, and UMS sends them an email to link to the child"
  : "Codes for parents have stopped. Ask the school to send you an email instead. The link in it lets you see your child's progress"),
{ status: 410, code: "parent_codes_stopped", ...(staff ? { details: { url: `${config.publicUrl}/account/parent-emails` } } : {}) });
