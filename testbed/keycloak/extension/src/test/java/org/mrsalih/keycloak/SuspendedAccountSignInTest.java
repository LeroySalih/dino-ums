package org.mrsalih.keycloak;

import static org.junit.jupiter.api.Assertions.*;

import java.util.ServiceLoader;
import org.junit.jupiter.api.Test;
import org.keycloak.authentication.AuthenticatorFactory;
import org.keycloak.authentication.authenticators.browser.UsernamePasswordFormFactory;
import org.keycloak.services.resource.RealmResourceProviderFactory;

/** The page itself is tried on a real Keycloak in the release test (scripts/release-test/suspended-account.mjs). */
class SuspendedAccountSignInTest {
    @Test
    void takesThePlaceOfKeycloaksOwnForm() {
        var ours = new SuspendedAccountSignInFactory();
        assertEquals(UsernamePasswordFormFactory.PROVIDER_ID, ours.getId());
        assertTrue(ours.order() > new UsernamePasswordFormFactory().order());
        assertTrue(ServiceLoader.load(AuthenticatorFactory.class).stream().anyMatch(p -> p.type() == SuspendedAccountSignInFactory.class));
        assertTrue(ServiceLoader.load(RealmResourceProviderFactory.class).stream().anyMatch(p -> p.type() == SuspendedAccountResourceProviderFactory.class));
    }
}
