package org.mrsalih.keycloak;

import jakarta.ws.rs.DefaultValue;
import jakarta.ws.rs.GET;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.PathParam;
import jakarta.ws.rs.Produces;
import jakarta.ws.rs.QueryParam;
import jakarta.ws.rs.core.MediaType;
import jakarta.ws.rs.core.Response;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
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
 * GET /realms/mrsalih/console-events/{user|admin}?dateFrom=&first=&max=
 *
 * The saved events of "master", Keycloak's own admin realm, oldest first, for UMS's audit log
 * ("Breach detection process", UMS-6). A login of one realm can't read another realm's events
 * through the standard admin API, and a UMS login in "master" would be one more powerful secret to
 * keep, hence this. Only UMS's own service account may ask, with the view-events role it already
 * has. Read only, and without the username typed.
 */
public class ConsoleEventsResource {
    static final int MAX = 200;
    private final KeycloakSession session;

    public ConsoleEventsResource(KeycloakSession session) {
        this.session = session;
    }

    @GET
    @Path("{kind}")
    @Produces(MediaType.APPLICATION_JSON)
    public Response events(@PathParam("kind") String kind, @QueryParam("dateFrom") @DefaultValue("0") long dateFrom,
                           @QueryParam("first") @DefaultValue("0") int first, @QueryParam("max") @DefaultValue("200") int max) {
        AuthenticationManager.AuthResult auth = new AppAuthManager.BearerTokenAuthenticator(session).authenticate();
        if (auth == null) return Response.status(Response.Status.UNAUTHORIZED).build();
        if (!SignInTimeLimit.REALM.equals(session.getContext().getRealm().getName()) || !mayRead(auth.token())) {
            return Response.status(Response.Status.FORBIDDEN).build();
        }
        RealmModel console = session.realms().getRealmByName(SavedEvents.CONSOLE_REALM);
        EventStoreProvider store = session.getProvider(EventStoreProvider.class);
        int from = Math.max(0, first), size = Math.min(MAX, Math.max(1, max));
        List<Map<String, Object>> out;
        switch (kind) {
            case "user":
                out = store.createQuery().realm(console.getId()).fromDate(dateFrom).orderByAscTime()
                    .firstResult(from).maxResults(size).getResultStream().map(ConsoleEventsResource::view).toList();
                break;
            case "admin":
                out = store.createAdminQuery().realm(console.getId()).fromTime(dateFrom).orderByAscTime()
                    .firstResult(from).maxResults(size).getResultStream().map(ConsoleEventsResource::view).toList();
                break;
            default:
                return Response.status(Response.Status.NOT_FOUND).build();
        }
        return Response.ok(out).build();
    }

    static boolean mayRead(AccessToken token) {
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
