package org.mrsalih.keycloak;

import static org.junit.jupiter.api.Assertions.*;

import java.util.ServiceLoader;
import org.junit.jupiter.api.Test;
import org.keycloak.authentication.AuthenticatorFactory;
import org.keycloak.authentication.authenticators.browser.UsernamePasswordFormFactory;
import org.keycloak.services.resource.RealmResourceProviderFactory;

/** The page itself is tried on a real Keycloak in the release test (scripts/release-test/closed-account.mjs). */
class ClosedAccountSignInTest {
    @Test
    void takesThePlaceOfKeycloaksOwnForm() {
        var ours = new ClosedAccountSignInFactory();
        assertEquals(UsernamePasswordFormFactory.PROVIDER_ID, ours.getId());
        assertTrue(ours.order() > new UsernamePasswordFormFactory().order());
        assertTrue(ServiceLoader.load(AuthenticatorFactory.class).stream().anyMatch(p -> p.type() == ClosedAccountSignInFactory.class));
        assertTrue(ServiceLoader.load(RealmResourceProviderFactory.class).stream().anyMatch(p -> p.type() == ClosedAccountResourceProviderFactory.class));
    }

    @Test
    void writesTheDayInWords() {
        assertEquals("28 January 2027", ClosedAccountSignIn.words("2027-01-28"));
    }
}
