package org.mrsalih.keycloak;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.lang.reflect.Proxy;
import java.util.HashMap;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.keycloak.models.RealmModel;

class SignInTimeLimitTest {
    private static RealmModel realm(Map<String, Object> values) {
        return (RealmModel) Proxy.newProxyInstance(RealmModel.class.getClassLoader(), new Class<?>[] { RealmModel.class }, (p, m, args) -> {
            if (m.getName().startsWith("set")) { values.put(m.getName().substring(3), args[0]); return null; }
            return values.get(m.getName().replaceFirst("^(get|is)", ""));
        });
    }

    @Test
    void anOlderRealmGetsTwoHoursAndNoRememberMe() {
        Map<String, Object> values = new HashMap<>(Map.of("SsoSessionIdleTimeout", 3600, "RememberMe", true));
        assertTrue(SignInTimeLimit.apply(realm(values)));
        assertEquals(7200, values.get("SsoSessionIdleTimeout"));
        assertEquals(false, values.get("RememberMe"));
        assertFalse(SignInTimeLimit.apply(realm(values)), "nothing left to change");
    }
}
