package org.mrsalih.keycloak;

import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.authenticators.browser.UsernamePasswordForm;
import org.keycloak.events.Errors;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.UserModel;

/**
 * The email or username + password form, with one page more: a child under 13
 * who made an account alone, which we have suspended, is told why (Leroy, Dec 29
 * 2026; UMS src/underthirteen.js).
 *
 * Keycloak looks at whether a login is switched off only after the right
 * password, so nobody else learns that the child is under 13. UMS marks the
 * login with {@link #ATTRIBUTE} ({@link SuspendedAccountResource}).
 */
public class SuspendedAccountSignIn extends UsernamePasswordForm {
    static final String ATTRIBUTE = "ums.suspended_under_13";
    static final String TEMPLATE = "suspended-under-13.ftl";

    public SuspendedAccountSignIn(KeycloakSession session) {
        super(session);
    }

    @Override
    public boolean enabledUser(AuthenticationFlowContext context, UserModel user) {
        if (user.isEnabled() || user.getFirstAttribute(ATTRIBUTE) == null) return super.enabledUser(context, user);
        if (isDisabledByBruteForce(context, user)) return false; // it has answered already
        context.getEvent().user(user);
        context.getEvent().error(Errors.USER_DISABLED);
        context.forceChallenge(context.form().createForm(TEMPLATE));
        return false;
    }
}
