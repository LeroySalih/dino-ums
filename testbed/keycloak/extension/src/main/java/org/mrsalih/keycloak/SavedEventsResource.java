package org.mrsalih.keycloak;

import jakarta.ws.rs.POST;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.core.Response;
import org.jboss.logging.Logger;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.representations.AccessToken;
import org.keycloak.services.managers.AppAuthManager;
import org.keycloak.services.managers.AuthenticationManager;

/**
 * POST /realms/mrsalih/saved-events/copied
 *
 * UMS says its audit log holds every saved event, so Keycloak may start deleting them after 30
 * days (SavedEvents). Only UMS's own service account may, with the view-events role it already has.
 * It can't set any other time, and saying it again changes nothing.
 */
public class SavedEventsResource {
    private static final Logger LOG = Logger.getLogger(SavedEventsResource.class);
    private final KeycloakSession session;

    public SavedEventsResource(KeycloakSession session) {
        this.session = session;
    }

    @POST
    @Path("copied")
    public Response copied() {
        AuthenticationManager.AuthResult auth = new AppAuthManager.BearerTokenAuthenticator(session).authenticate();
        if (auth == null) return Response.status(Response.Status.UNAUTHORIZED).build();
        RealmModel realm = session.getContext().getRealm();
        if (!SignInTimeLimit.REALM.equals(realm.getName()) || !isUms(auth.token())) return Response.status(Response.Status.FORBIDDEN).build();
        if (SavedEvents.expire(realm)) LOG.infof("Realm %s: UMS has copied the saved events; they are now deleted after %d days", realm.getName(), SavedEvents.EXPIRY_SECONDS / 86400);
        return Response.noContent().build();
    }

    static boolean isUms(AccessToken token) {
        AccessToken.Access rm = token.getResourceAccess("realm-management");
        return "ums-backend".equals(token.getIssuedFor()) && rm != null && rm.isUserInRole("view-events");
    }
}
