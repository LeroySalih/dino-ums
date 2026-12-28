package org.mrsalih.keycloak;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Map;
import org.junit.jupiter.api.Test;
import org.keycloak.events.Event;
import org.keycloak.events.EventType;
import org.keycloak.representations.AccessToken;

class SavedEventsResourceTest {
    private static AccessToken token(String client, String role) {
        AccessToken t = new AccessToken();
        t.issuedFor(client);
        t.addAccess("realm-management").addRole(role);
        return t;
    }

    @Test
    void onlyUmsItselfWithTheRoleMayAsk() {
        assertTrue(SavedEventsResource.isUms(token("ums-backend", "view-events")));
        assertFalse(SavedEventsResource.isUms(token("ums-backend", "manage-users")));
        assertFalse(SavedEventsResource.isUms(token("reading-ranger", "view-events")));
        assertFalse(SavedEventsResource.isUms(new AccessToken()));
    }

    @Test
    void theUsernameTypedIsLeftOut() {
        Event e = new Event();
        e.setId("e1");
        e.setType(EventType.LOGIN_ERROR);
        e.setError("user_not_found");
        e.setDetails(Map.of("username", "made.up"));
        Map<String, Object> v = SavedEventsResource.view(e);
        assertEquals("LOGIN_ERROR", v.get("type"));
        assertFalse(v.toString().contains("made.up"));
    }
}
