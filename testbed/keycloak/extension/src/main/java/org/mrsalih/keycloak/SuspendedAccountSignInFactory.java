package org.mrsalih.keycloak;

import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.authenticators.browser.UsernamePasswordFormFactory;
import org.keycloak.models.KeycloakSession;

/** Same id as Keycloak's own form (auth-username-password-form); the higher order replaces it, so realms need no change. */
public class SuspendedAccountSignInFactory extends UsernamePasswordFormFactory {
    @Override public Authenticator create(KeycloakSession session) { return new SuspendedAccountSignIn(session); }
    @Override public int order() { return 100; }
}
