package org.mrsalih.keycloak;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.lang.reflect.Proxy;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.keycloak.events.EventType;
import org.keycloak.models.RealmModel;

class SavedEventsTest {
    @Test
    @SuppressWarnings("unchecked")
    void anOlderRealmSavesEverythingAndDeletesNothingUntilItIsCopied() {
        Map<String, Object> v = new HashMap<>(Map.of("EventsEnabled", true, "EventsExpiration", 0L, "EnabledEventTypes", Set.of("LOGIN"),
            "AdminEventsEnabled", false, "AdminEventsDetailsEnabled", true));
        RealmModel realm = (RealmModel) Proxy.newProxyInstance(RealmModel.class.getClassLoader(), new Class<?>[] { RealmModel.class }, (p, m, args) -> {
            switch (m.getName()) {
                case "getEnabledEventTypesStream": return ((Set<String>) v.get("EnabledEventTypes")).stream();
                case "getAttribute": return v.get(args[0]);
                case "setAttribute": v.put((String) args[0], args[1]); return null;
                default:
                    if (m.getName().startsWith("set")) { v.put(m.getName().substring(3), args[0]); return null; }
                    return v.get(m.getName().replaceFirst("^(get|is)", ""));
            }
        });
        assertTrue(SavedEvents.apply(realm, SavedEvents.TYPES));
        assertEquals(0L, v.get("EventsExpiration"), "older events may not be copied yet");
        assertEquals(null, v.get("adminEventsExpiration"));
        assertEquals(true, v.get("AdminEventsEnabled"));
        assertEquals(false, v.get("AdminEventsDetailsEnabled"), "admin events don't hold names or emails");
        assertTrue(((Set<String>) v.get("EnabledEventTypes")).contains("USER_DISABLED_BY_TEMPORARY_LOCKOUT"));
        assertFalse(SavedEvents.apply(realm, SavedEvents.TYPES), "nothing left to change");

        assertFalse(SavedEvents.expires(realm));
        assertTrue(SavedEvents.expire(realm), "UMS has copied them");
        assertEquals(30L * 24 * 60 * 60, v.get("EventsExpiration"));
        assertEquals("2592000", v.get("adminEventsExpiration"));
        assertTrue(SavedEvents.expires(realm));
        assertFalse(SavedEvents.expire(realm), "saying it again changes nothing");
    }

    @Test
    void everyTypeIsOneKeycloakKnows() {
        for (String t : SavedEvents.CONSOLE_TYPES) EventType.valueOf(t);
    }
}
