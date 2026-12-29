package org.mrsalih.keycloak;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.lang.reflect.Proxy;
import java.util.HashMap;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.keycloak.models.RealmModel;

class ConsoleLockTest {
    @Test
    void theConsoleLocksAfterFiveWrongPasswordsButNeverForGood() {
        // Keycloak's own defaults for a new realm.
        Map<String, Object> v = new HashMap<>(Map.of("BruteForceProtected", false, "PermanentLockout", false, "FailureFactor", 30,
            "WaitIncrementSeconds", 60, "MaxFailureWaitSeconds", 900, "MaxDeltaTimeSeconds", 43200));
        RealmModel realm = (RealmModel) Proxy.newProxyInstance(RealmModel.class.getClassLoader(), new Class<?>[] { RealmModel.class }, (p, m, args) -> {
            if (m.getName().startsWith("set")) { v.put(m.getName().substring(3), args[0]); return null; }
            return v.get(m.getName().replaceFirst("^(get|is)", ""));
        });
        assertTrue(ConsoleLock.apply(realm));
        assertEquals(true, v.get("BruteForceProtected"));
        assertEquals(5, v.get("FailureFactor"));
        assertEquals(false, v.get("PermanentLockout"));
        assertFalse(ConsoleLock.apply(realm), "nothing left to change");
        v.put("PermanentLockout", true);
        assertTrue(ConsoleLock.apply(realm), "a lock for good is taken off");
        assertEquals(false, v.get("PermanentLockout"));
    }
}
