package org.mrsalih.keycloak;

import jakarta.ws.rs.core.MultivaluedMap;
import jakarta.ws.rs.core.Response;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.AuthenticationFlowError;
import org.keycloak.authentication.Authenticator;
import org.keycloak.events.Errors;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserCredentialModel;
import org.keycloak.models.UserModel;
import org.keycloak.models.credential.PasswordCredentialModel;
import org.keycloak.services.managers.BruteForceProtector;

/**
 * "Pupil card sign-in": school code + pupil ID + PIN.
 *
 * It sits in the browser flow as an ALTERNATIVE before the username/password
 * form. It only shows itself when the app asks for it with the extra
 * authorization request parameter {@code pupil_login=pin}; otherwise it steps
 * aside ({@code attempted()}) and the normal email/password form appears.
 *
 * The Keycloak username of a PIN pupil is {@code <school_code>.<pupil_id>},
 * lower case, e.g. {@code westfield.ak7}.
 */
public class PupilPinAuthenticator implements Authenticator {

    static final String REQUEST_PARAM_NOTE = "client_request_param_pupil_login";
    static final String TEMPLATE = "pupil-pin.ftl";

    @Override
    public void authenticate(AuthenticationFlowContext context) {
        String wanted = context.getAuthenticationSession().getClientNote(REQUEST_PARAM_NOTE);
        if (!"pin".equals(wanted)) {
            context.attempted();
            return;
        }
        context.challenge(form(context, null, null));
    }

    @Override
    public void action(AuthenticationFlowContext context) {
        MultivaluedMap<String, String> data = context.getHttpRequest().getDecodedFormParameters();
        String school = trim(data.getFirst("school_code"));
        String pupilId = trim(data.getFirst("pupil_id"));
        String pin = trim(data.getFirst("pin"));

        if (school.isEmpty() || pupilId.isEmpty() || pin.isEmpty()) {
            context.failureChallenge(AuthenticationFlowError.INVALID_USER,
                form(context, school, "pupilPinMissing"));
            return;
        }

        String username = (school + "." + pupilId).toLowerCase();
        RealmModel realm = context.getRealm();
        KeycloakSession session = context.getSession();
        UserModel user = session.users().getUserByUsername(realm, username);
        context.getEvent().detail("username", username);

        if (user == null) {
            context.getEvent().error(Errors.USER_NOT_FOUND);
            context.failureChallenge(AuthenticationFlowError.INVALID_USER,
                form(context, school, "pupilPinInvalid"));
            return;
        }
        context.getEvent().user(user);

        if (!user.isEnabled()) {
            context.getEvent().error(Errors.USER_DISABLED);
            context.failureChallenge(AuthenticationFlowError.USER_DISABLED,
                form(context, school, "pupilPinInvalid"));
            return;
        }

        // Lockout is per account, not per IP: pupils share a school's IP.
        if (realm.isBruteForceProtected()) {
            BruteForceProtector protector = session.getProvider(BruteForceProtector.class);
            if (protector.isTemporarilyDisabled(session, realm, user)
                || protector.isPermanentlyLockedOut(session, realm, user)) {
                context.getEvent().error(Errors.USER_TEMPORARILY_DISABLED);
                context.failureChallenge(AuthenticationFlowError.USER_TEMPORARILY_DISABLED,
                    form(context, school, "pupilPinLocked"));
                return;
            }
        }

        boolean ok = user.credentialManager()
            .isValid(new UserCredentialModel(null, PinCredentialProvider.TYPE, pin));

        // Setting the user before a failure lets Keycloak count it for brute force.
        context.setUser(user);
        if (!ok) {
            context.getEvent().error(Errors.INVALID_USER_CREDENTIALS);
            context.failureChallenge(AuthenticationFlowError.INVALID_CREDENTIALS,
                form(context, school, "pupilPinInvalid"));
            return;
        }
        // Named as a password so that a right PIN also clears the count of wrong ones.
        context.success(PasswordCredentialModel.TYPE);
    }

    private Response form(AuthenticationFlowContext context, String school, String error) {
        var form = context.form();
        if (school != null) form.setAttribute("schoolCode", school);
        if (error != null) form.setError(error);
        return form.createForm(TEMPLATE);
    }

    private static String trim(String s) {
        return s == null ? "" : s.trim();
    }

    @Override public boolean requiresUser() { return false; }
    @Override public boolean configuredFor(KeycloakSession session, RealmModel realm, UserModel user) { return true; }
    @Override public void setRequiredActions(KeycloakSession session, RealmModel realm, UserModel user) { }
    @Override public void close() { }
}
