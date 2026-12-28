package org.mrsalih.keycloak;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Map;
import org.junit.jupiter.api.Test;
import org.keycloak.events.Event;
import org.keycloak.events.EventType;
import org.keycloak.representations.AccessToken;

class ConsoleEventsResourceTest {
    private static AccessToken token(String client, String role) {
        AccessToken t = new AccessToken();
        t.issuedFor(client);
        t.addAccess("realm-management").addRole(role);
        return t;
    }

    @Test
    void onlyUmsItselfWithTheRoleMayRead() {
        assertTrue(ConsoleEventsResource.mayRead(token("ums-backend", "view-events")));
        assertFalse(ConsoleEventsResource.mayRead(token("ums-backend", "manage-users")));
        assertFalse(ConsoleEventsResource.mayRead(token("reading-ranger", "view-events")));
        assertFalse(ConsoleEventsResource.mayRead(new AccessToken()));
    }

    @Test
    void theUsernameTypedIsLeftOut() {
        Event e = new Event();
        e.setId("e1");
        e.setType(EventType.LOGIN_ERROR);
        e.setError("user_not_found");
        e.setDetails(Map.of("username", "made.up"));
        Map<String, Object> v = ConsoleEventsResource.view(e);
        assertEquals("LOGIN_ERROR", v.get("type"));
        assertFalse(v.toString().contains("made.up"));
    }
}
