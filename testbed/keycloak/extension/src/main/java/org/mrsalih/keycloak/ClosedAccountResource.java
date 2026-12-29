package org.mrsalih.keycloak;

import jakarta.ws.rs.Consumes;
import jakarta.ws.rs.DELETE;
import jakarta.ws.rs.POST;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.PathParam;
import jakarta.ws.rs.core.MediaType;
import jakarta.ws.rs.core.Response;
import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.util.Map;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.UserModel;

/**
 * POST   /realms/{realm}/closed-account/users/{userId}   {"ask_by": "2027-01-28"}
 * DELETE /realms/{realm}/closed-account/users/{userId}
 *
 * UMS says that a login was closed because the child is under 13, or takes that
 * back; {@link ClosedAccountSignIn} shows the page. Our own address, because the
 * admin API drops attributes that are not in the realm's user profile. The
 * caller needs what the PIN address needs: realm-management/manage-users.
 */
public class ClosedAccountResource {
    private final KeycloakSession session;

    public ClosedAccountResource(KeycloakSession session) {
        this.session = session;
    }

    @POST
    @Path("users/{userId}")
    @Consumes(MediaType.APPLICATION_JSON)
    public Response set(@PathParam("userId") String userId, Map<String, String> body) {
        Response refused = PupilPinAdminResource.refusal(session);
        if (refused != null) return refused;
        String askBy = body == null ? null : body.get("ask_by");
        try {
            LocalDate.parse(askBy == null ? "" : askBy);
        } catch (DateTimeParseException e) {
            return Response.status(Response.Status.BAD_REQUEST).build();
        }
        return change(userId, askBy);
    }

    @DELETE
    @Path("users/{userId}")
    public Response clear(@PathParam("userId") String userId) {
        Response refused = PupilPinAdminResource.refusal(session);
        return refused != null ? refused : change(userId, null);
    }

    private Response change(String userId, String askBy) {
        UserModel user = session.users().getUserById(session.getContext().getRealm(), userId);
        if (user == null) return Response.status(Response.Status.NOT_FOUND).build();
        if (askBy == null) user.removeAttribute(ClosedAccountSignIn.ATTRIBUTE);
        else user.setSingleAttribute(ClosedAccountSignIn.ATTRIBUTE, askBy);
        return Response.noContent().build();
    }
}
