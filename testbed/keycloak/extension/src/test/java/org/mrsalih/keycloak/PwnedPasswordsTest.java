package org.mrsalih.keycloak;

import static org.junit.jupiter.api.Assertions.*;

import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

class PwnedPasswordsTest {
    // SHA-1("password") = 5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8
    private static final String SUFFIX = "1E4C9B93F3F0682250B6CF8331B7EE68FD8";

    @Test
    void onlyTheFirstFiveHashCharactersAreSent() {
        List<String> asked = new ArrayList<>();
        new PwnedPasswords(p -> { asked.add(p); return ""; }).timesSeen("password");
        assertEquals(List.of("5BAA6"), asked);
    }

    @Test
    void findsTheSuffixAndItsCount() {
        String body = "0018A45C4D1DEF81644B54AB7F969B88D65:0\r\n" + SUFFIX + ":52256179\r\nFFFF:3\r\n";
        assertEquals(52256179L, new PwnedPasswords(p -> body).timesSeen("password"));
    }

    @Test
    void notListedOrOnlyPaddingIsZero() {
        assertEquals(0L, new PwnedPasswords(p -> "ABC:4\n").timesSeen("password"));
        assertEquals(0L, new PwnedPasswords(p -> SUFFIX + ":0\n").timesSeen("password"));
    }

    @Test
    void anOutageIsMinusOne() {
        assertEquals(-1L, new PwnedPasswords(p -> null).timesSeen("password"));
    }

    @Test
    void policyRefusesAPwnedPasswordAndAllowsTheRest() {
        PwnedPasswords seen = new PwnedPasswords(p -> SUFFIX + ":3\n");
        assertNotNull(new PwnedPasswordPolicyProvider(() -> 1, seen).validate("u", "password"));
        assertEquals(PwnedPasswordPolicyProvider.ERROR, new PwnedPasswordPolicyProvider(() -> 1, seen).validate("u", "password").getMessage());
        // Threshold above the count: allowed.
        assertNull(new PwnedPasswordPolicyProvider(() -> 4, seen).validate("u", "password"));
        // Not in the list, or the service is down: allowed.
        assertNull(new PwnedPasswordPolicyProvider(() -> 1, new PwnedPasswords(p -> "")).validate("u", "password"));
        assertNull(new PwnedPasswordPolicyProvider(() -> 1, new PwnedPasswords(p -> null)).validate("u", "password"));
    }
}
