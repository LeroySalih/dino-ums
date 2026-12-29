package org.mrsalih.keycloak;

import jakarta.ws.rs.DefaultValue;
import jakarta.ws.rs.GET;
import jakarta.ws.rs.POST;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.PathParam;
import jakarta.ws.rs.Produces;
import jakarta.ws.rs.QueryParam;
import jakarta.ws.rs.core.MediaType;
import jakarta.ws.rs.core.Response;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jboss.logging.Logger;
import org.keycloak.events.Event;
import org.keycloak.events.EventStoreProvider;
import org.keycloak.events.admin.AdminEvent;
import org.keycloak.events.admin.AuthDetails;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.representations.AccessToken;
import org.keycloak.services.managers.AppAuthManager;
import org.keycloak.services.managers.AuthenticationManager;

/**
 * GET /realms/mrsalih/saved-events/console/{user|admin}?dateFrom=&first=&max=
 * POST /realms/mrsalih/saved-events/copied
 *
 * The first gives UMS the events of the admin console ("Breach detection process", UMS-6). With the second,
 * UMS says its audit log holds every saved event, so Keycloak may start deleting them after 30
 * days (SavedEvents). Only UMS's own service account may, with the view-events role it already has.
 * It can't set any other time, and saying it again changes nothing.
 */
public class SavedEventsResource {
    static final int MAX = 200;
    private static final Logger LOG = Logger.getLogger(SavedEventsResource.class);
    private final KeycloakSession session;

    public SavedEventsResource(KeycloakSession session) {
        this.session = session;
    }

    /**
     * The saved events of "master", Keycloak's own admin realm, oldest first. A login of one realm
     * can't read another realm's events through the standard admin API, and a UMS login in "master"
     * would be one more powerful secret to keep, hence this. Without the username typed.
     */
    @GET
    @Path("console/{kind}")
    @Produces(MediaType.APPLICATION_JSON)
    public Response events(@PathParam("kind") String kind, @QueryParam("dateFrom") @DefaultValue("0") long dateFrom,
                           @QueryParam("first") @DefaultValue("0") int first, @QueryParam("max") @DefaultValue("200") int max) {
        AuthenticationManager.AuthResult auth = new AppAuthManager.BearerTokenAuthenticator(session).authenticate();
        if (auth == null) return Response.status(Response.Status.UNAUTHORIZED).build();
        if (!SignInTimeLimit.REALM.equals(session.getContext().getRealm().getName()) || !isUms(auth.token())) {
            return Response.status(Response.Status.FORBIDDEN).build();
        }
        RealmModel console = session.realms().getRealmByName(SavedEvents.CONSOLE_REALM);
        EventStoreProvider store = session.getProvider(EventStoreProvider.class);
        int from = Math.max(0, first), size = Math.min(MAX, Math.max(1, max));
        List<Map<String, Object>> out;
        switch (kind) {
            case "user":
                out = store.createQuery().realm(console.getId()).fromDate(dateFrom).orderByAscTime()
                    .firstResult(from).maxResults(size).getResultStream().map(SavedEventsResource::view).toList();
                break;
            case "admin":
                out = store.createAdminQuery().realm(console.getId()).fromTime(dateFrom).orderByAscTime()
                    .firstResult(from).maxResults(size).getResultStream().map(SavedEventsResource::view).toList();
                break;
            default:
                return Response.status(Response.Status.NOT_FOUND).build();
        }
        return Response.ok(out).build();
    }

    @POST
    @Path("copied")
    public Response copied() {
        AuthenticationManager.AuthResult auth = new AppAuthManager.BearerTokenAuthenticator(session).authenticate();
        if (auth == null) return Response.status(Response.Status.UNAUTHORIZED).build();
        RealmModel realm = session.getContext().getRealm();
        if (!SignInTimeLimit.REALM.equals(realm.getName()) || !isUms(auth.token())) return Response.status(Response.Status.FORBIDDEN).build();
        RealmModel console = session.realms().getRealmByName(SavedEvents.CONSOLE_REALM);
        if (console != null) SavedEvents.expire(console);
        if (SavedEvents.expire(realm)) LOG.infof("Realm %s: UMS has copied the saved events; they are now deleted after %d days", realm.getName(), SavedEvents.EXPIRY_SECONDS / 86400);
        return Response.noContent().build();
    }

    static boolean isUms(AccessToken token) {
        AccessToken.Access rm = token.getResourceAccess("realm-management");
        return "ums-backend".equals(token.getIssuedFor()) && rm != null && rm.isUserInRole("view-events");
    }

    /** What UMS keeps, under the names the admin API uses. Never the details: they hold the username typed. */
    static Map<String, Object> view(Event e) {
        Map<String, Object> v = new LinkedHashMap<>();
        v.put("id", e.getId());
        v.put("time", e.getTime());
        v.put("type", e.getType().name());
        v.put("clientId", e.getClientId());
        v.put("userId", e.getUserId());
        v.put("ipAddress", e.getIpAddress());
        v.put("error", e.getError());
        return v;
    }

    static Map<String, Object> view(AdminEvent e) {
        Map<String, Object> v = new LinkedHashMap<>(), by = new LinkedHashMap<>();
        AuthDetails d = e.getAuthDetails();
        if (d != null) {
            by.put("userId", d.getUserId());
            by.put("ipAddress", d.getIpAddress());
        }
        v.put("id", e.getId());
        v.put("time", e.getTime());
        v.put("operationType", String.valueOf(e.getOperationType()));
        v.put("resourceType", e.getResourceTypeAsString());
        v.put("resourcePath", e.getResourcePath());
        v.put("error", e.getError());
        v.put("authDetails", by);
        return v;
    }
}
