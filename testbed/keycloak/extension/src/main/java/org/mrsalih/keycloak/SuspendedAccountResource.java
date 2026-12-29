package org.mrsalih.keycloak;

import jakarta.ws.rs.DELETE;
import jakarta.ws.rs.PUT;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.PathParam;
import jakarta.ws.rs.core.Response;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.UserModel;

/**
 * PUT    /realms/{realm}/suspended-account/users/{userId}
 * DELETE /realms/{realm}/suspended-account/users/{userId}
 *
 * UMS says that a login is suspended because the child is under 13, or takes
 * that back; {@link SuspendedAccountSignIn} shows the page. Our own address,
 * because the admin API drops attributes that are not in the realm's user
 * profile. The caller needs what the PIN address needs: realm-management/manage-users.
 */
public class SuspendedAccountResource {
    private final KeycloakSession session;

    public SuspendedAccountResource(KeycloakSession session) {
        this.session = session;
    }

    @PUT
    @Path("users/{userId}")
    public Response set(@PathParam("userId") String userId) {
        return change(userId, true);
    }

    @DELETE
    @Path("users/{userId}")
    public Response clear(@PathParam("userId") String userId) {
        return change(userId, false);
    }

    private Response change(String userId, boolean suspended) {
        Response refused = PupilPinAdminResource.refusal(session);
        if (refused != null) return refused;
        UserModel user = session.users().getUserById(session.getContext().getRealm(), userId);
        if (user == null) return Response.status(Response.Status.NOT_FOUND).build();
        if (suspended) user.setSingleAttribute(SuspendedAccountSignIn.ATTRIBUTE, "true");
        else user.removeAttribute(SuspendedAccountSignIn.ATTRIBUTE);
        return Response.noContent().build();
    }
}
