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
 * "Pupil card sign-in": school code + pupil ID + PIN, or class code + made-up
 * name + PIN for a class without a school.
 *
 * It sits in the browser flow as an ALTERNATIVE before the username/password
 * form. It only shows itself when the app asks for it with the extra
 * authorization request parameter {@code pupil_login=pin}; otherwise it steps
 * aside ({@code attempted()}) and the normal email/password form appears.
 *
 * The Keycloak username of a PIN pupil is {@code <school_code>.<pupil_id>},
 * lower case, e.g. {@code westfield.ak7}.
 *
 * With {@code pupil_login=class} it asks for a class code, a made-up name and
 * the PIN instead (UMS docs/design/22-teacher-without-a-school.md). That
 * username is {@code <class_code>.<made-up-name>}, e.g. {@code k7mnp2.red-goose};
 * see {@link PupilUsername}.
 */
public class PupilPinAuthenticator implements Authenticator {

    static final String REQUEST_PARAM_NOTE = "client_request_param_pupil_login";
    static final String TEMPLATE = "pupil-pin.ftl";
    static final String CLASS_TEMPLATE = "pupil-class.ftl";

    @Override
    public void authenticate(AuthenticationFlowContext context) {
        String wanted = wanted(context);
        if (!"pin".equals(wanted) && !"class".equals(wanted)) {
            context.attempted();
            return;
        }
        context.challenge(form(context, null, null));
    }

    @Override
    public void action(AuthenticationFlowContext context) {
        MultivaluedMap<String, String> data = context.getHttpRequest().getDecodedFormParameters();
        // After a wrong PIN Keycloak still holds that pupil. Someone may have typed another
        // pupil's name by mistake, so every try starts with nobody.
        context.clearUser();
        boolean byClass = byClass(context);
        // "school" is what the form shows again after a mistake: the school code or the class code.
        String school = trim(data.getFirst(byClass ? "class_code" : "school_code"));
        String pupilId = trim(data.getFirst(byClass ? "made_up_name" : "pupil_id"));
        String pin = trim(data.getFirst("pin"));

        if (school.isEmpty() || pupilId.isEmpty() || pin.isEmpty()) {
            context.failureChallenge(AuthenticationFlowError.INVALID_USER,
                form(context, school, "pupilPinMissing"));
            return;
        }

        String username = byClass ? PupilUsername.inClass(school, pupilId) : PupilUsername.onCard(school, pupilId);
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
            // UMS disables a class's logins while the teacher has closed the class code.
            context.failureChallenge(AuthenticationFlowError.USER_DISABLED,
                form(context, school, byClass ? "pupilPinClosed" : "pupilPinInvalid"));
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
        boolean byClass = byClass(context);
        if (school != null) form.setAttribute(byClass ? "classCode" : "schoolCode", school);
        if (error != null) form.setError(byClass ? error.replace("pupilPin", "pupilClass") : error);
        return form.createForm(byClass ? CLASS_TEMPLATE : TEMPLATE);
    }

    private static String wanted(AuthenticationFlowContext context) {
        return context.getAuthenticationSession().getClientNote(REQUEST_PARAM_NOTE);
    }

    private static boolean byClass(AuthenticationFlowContext context) {
        return "class".equals(wanted(context));
    }

    private static String trim(String s) {
        return s == null ? "" : s.trim();
    }

    @Override public boolean requiresUser() { return false; }
    @Override public boolean configuredFor(KeycloakSession session, RealmModel realm, UserModel user) { return true; }
    @Override public void setRequiredActions(KeycloakSession session, RealmModel realm, UserModel user) { }
    @Override public void close() { }
}
