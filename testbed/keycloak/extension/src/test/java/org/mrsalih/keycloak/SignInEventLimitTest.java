package org.mrsalih.keycloak;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.lang.reflect.Proxy;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.Test;
import org.keycloak.models.RealmModel;

class SignInEventLimitTest {
    @Test
    void aRealmThatKeepsEventsForEverGetsThirtyDays() {
        AtomicLong expiry = new AtomicLong(0); // 0: Keycloak never deletes them
        RealmModel realm = (RealmModel) Proxy.newProxyInstance(RealmModel.class.getClassLoader(), new Class<?>[] { RealmModel.class }, (p, m, args) -> {
            if (m.getName().equals("setEventsExpiration")) { expiry.set((long) args[0]); return null; }
            return m.getName().equals("getEventsExpiration") ? expiry.get() : null;
        });
        assertTrue(SignInEventLimit.apply(realm));
        assertEquals(30L * 24 * 60 * 60, expiry.get());
        assertFalse(SignInEventLimit.apply(realm), "nothing left to change");
    }
}
