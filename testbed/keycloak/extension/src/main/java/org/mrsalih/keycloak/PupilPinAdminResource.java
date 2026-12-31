package org.mrsalih.keycloak;

import jakarta.ws.rs.Consumes;
import jakarta.ws.rs.DELETE;
import jakarta.ws.rs.POST;
import jakarta.ws.rs.PUT;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.PathParam;
import jakarta.ws.rs.core.MediaType;
import jakarta.ws.rs.core.Response;
import java.util.Map;
import org.keycloak.credential.CredentialProvider;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserModel;
import org.keycloak.representations.AccessToken;
import org.keycloak.services.managers.AppAuthManager;
import org.keycloak.services.managers.AuthenticationManager;

/**
 * POST /realms/{realm}/pupil-pin/users/{userId}/pin   {"pin": "123456"}
 *
 * Lets UMS set or reset a pupil's PIN. The caller needs a bearer token from
 * this realm carrying realm-management/manage-users (UMS's service account).
 * The standard admin API cannot set a custom credential type, hence this.
 *
 * PUT and DELETE /realms/{realm}/pupil-pin/users/{userId}/contact-email
 *
 * UMS says that the pupil's email address is for contact only, or takes that
 * back (see {@link SuspendedAccountSignIn}).
 */
public class PupilPinAdminResource {

    private final KeycloakSession session;

    public PupilPinAdminResource(KeycloakSession session) {
        this.session = session;
    }

    @POST
    @Path("users/{userId}/pin")
    @Consumes(MediaType.APPLICATION_JSON)
    public Response setPin(@PathParam("userId") String userId, Map<String, String> body) {
        Response refused = refusal(session);
        if (refused != null) return refused;
        String pin = body == null ? null : body.get("pin");
        if (pin == null || !pin.matches("\\d{4,8}")) {
            return Response.status(Response.Status.BAD_REQUEST)
                .entity(Map.of("error", "pin_format", "message", "PIN must be 4 to 8 digits"))
                .type(MediaType.APPLICATION_JSON).build();
        }
        RealmModel realm = session.getContext().getRealm();
        UserModel user = session.users().getUserById(realm, userId);
        if (user == null) {
            return Response.status(Response.Status.NOT_FOUND).build();
        }
        PinCredentialProvider provider = (PinCredentialProvider)
            session.getProvider(CredentialProvider.class, PinCredentialProviderFactory.ID);
        provider.setPin(realm, user, pin);
        // A new PIN starts afresh: a pupil locked out by wrong tries can sign in with it at once.
        session.loginFailures().removeUserLoginFailure(realm, userId);
        return Response.noContent().build();
    }

    @PUT
    @Path("users/{userId}/contact-email")
    public Response contactEmailOnly(@PathParam("userId") String userId) {
        return contactEmail(userId, true);
    }

    @DELETE
    @Path("users/{userId}/contact-email")
    public Response noContactEmail(@PathParam("userId") String userId) {
        return contactEmail(userId, false);
    }

    private Response contactEmail(String userId, boolean only) {
        Response refused = refusal(session);
        if (refused != null) return refused;
        UserModel user = session.users().getUserById(session.getContext().getRealm(), userId);
        if (user == null) return Response.status(Response.Status.NOT_FOUND).build();
        if (only) user.setSingleAttribute(SuspendedAccountSignIn.CONTACT_EMAIL, "true");
        else user.removeAttribute(SuspendedAccountSignIn.CONTACT_EMAIL);
        return Response.noContent().build();
    }

    /** Null when the caller is UMS's service account (manage-users in this realm), else the answer to give. */
    static Response refusal(KeycloakSession session) {
        AuthenticationManager.AuthResult auth = new AppAuthManager.BearerTokenAuthenticator(session).authenticate();
        if (auth == null) {
            return Response.status(Response.Status.UNAUTHORIZED).build();
        }
        AccessToken.Access rm = auth.token().getResourceAccess("realm-management");
        if (rm == null || !rm.isUserInRole("manage-users")) {
            return Response.status(Response.Status.FORBIDDEN).build();
        }
        return null;
    }
}
