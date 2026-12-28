package org.mrsalih.keycloak;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;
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
}
