package org.mrsalih.keycloak;

import jakarta.ws.rs.core.MultivaluedMap;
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
 *
 * And one address less: a pupil's email address that the school recorded is for
 * contact only (Leroy, Dec 30 2026), so typing it here is answered as an address
 * nobody has. UMS marks the login with {@link #CONTACT_EMAIL}
 * ({@link PupilPinAdminResource}); the username still signs in, and "Forgot your
 * password?" still sends its link to the address.
 */
public class SuspendedAccountSignIn extends UsernamePasswordForm {
    static final String ATTRIBUTE = "ums.suspended_under_13";
    static final String CONTACT_EMAIL = "ums.contact_email";
    static final String TEMPLATE = "suspended-under-13.ftl";

    public SuspendedAccountSignIn(KeycloakSession session) {
        super(session);
    }

    @Override
    public boolean validateUserAndPassword(AuthenticationFlowContext context, MultivaluedMap<String, String> data) {
        if (!isUserAlreadySetBeforeUsernamePasswordAuth(context) && typedContactEmail(context, data.getFirst("username"))) {
            context.clearUser();
            testInvalidUser(context, null); // takes as long, and says the same, as for an unknown address
            return false;
        }
        return super.validateUserAndPassword(context, data);
    }

    private static boolean typedContactEmail(AuthenticationFlowContext context, String typed) {
        String address = typed == null ? "" : typed.trim();
        if (address.indexOf('@') < 0) return false;
        var users = context.getSession().users();
        if (users.getUserByUsername(context.getRealm(), address) != null) return false;
        UserModel user = users.getUserByEmail(context.getRealm(), address);
        return user != null && user.getFirstAttribute(CONTACT_EMAIL) != null;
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
