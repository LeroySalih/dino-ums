package org.mrsalih.keycloak;

import static org.junit.jupiter.api.Assertions.*;

import org.junit.jupiter.api.Test;

/** The lock itself is tried on a real Keycloak in scripts/release-test/pin-lock.mjs. */
class PupilPinLockTest {
    @Test
    void wrongPinsCountTowardsKeycloaksLock() {
        // Keycloak's DefaultBruteForceProtector ignores failures of any category but these.
        assertTrue(java.util.Set.of("password", "otp", "recovery-authn-codes")
            .contains(new PupilPinAuthenticatorFactory().getReferenceCategory()));
    }
}
