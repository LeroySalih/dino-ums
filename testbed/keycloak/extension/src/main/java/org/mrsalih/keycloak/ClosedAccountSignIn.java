package org.mrsalih.keycloak;

import java.time.LocalDate;
import java.time.format.DateTimeFormatter;
import java.util.Locale;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.authenticators.browser.UsernamePasswordForm;
import org.keycloak.events.Errors;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.UserModel;

/**
 * The email or username + password form, with one page more: a child under 13
 * who made an account alone, which we have closed, is told so and told what a
 * parent can do (Leroy, Dec 29 2026; UMS src/underthirteen.js).
 *
 * Keycloak looks at whether a login is switched off only after the right
 * password, so nobody else learns that the child is under 13. The page comes
 * from the attribute {@link #ATTRIBUTE} ({@link ClosedAccountResource}): the
 * last day a parent can ask, as 2027-01-28.
 */
public class ClosedAccountSignIn extends UsernamePasswordForm {
    static final String ATTRIBUTE = "ums.closed_under_13_ask_by";
    static final String TEMPLATE = "closed-under-13.ftl";

    public ClosedAccountSignIn(KeycloakSession session) {
        super(session);
    }

    @Override
    public boolean enabledUser(AuthenticationFlowContext context, UserModel user) {
        String askBy = user.isEnabled() ? null : user.getFirstAttribute(ATTRIBUTE);
        if (askBy == null) return super.enabledUser(context, user);
        if (isDisabledByBruteForce(context, user)) return false; // it has answered already
        context.getEvent().user(user);
        context.getEvent().error(Errors.USER_DISABLED);
        context.forceChallenge(context.form().setAttribute("askBy", words(askBy)).createForm(TEMPLATE));
        return false;
    }

    /** 2027-01-28 as "28 January 2027". */
    static String words(String day) {
        return LocalDate.parse(day).format(DateTimeFormatter.ofPattern("d MMMM uuuu", Locale.UK));
    }
}
