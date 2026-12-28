package org.mrsalih.keycloak;

import org.jboss.logging.Logger;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.models.RealmModel;
import org.keycloak.models.utils.KeycloakModelUtils;
import org.keycloak.models.utils.PostMigrationEvent;

/**
 * Keycloak's saved sign-in events hold IP addresses, and without an expiry it keeps them for ever.
 * They are deleted after 30 days (Leroy, Dec 28 2026). Like SignInTimeLimit, this is set each time
 * Keycloak starts, so servers that already exist get it with an ordinary deploy. Keycloak's own
 * clean-up then deletes the older events too, within about 15 minutes.
 */
final class SignInEventLimit {
    static final long EXPIRY_SECONDS = 2592000; // 30 days
    private static final Logger LOG = Logger.getLogger(SignInEventLimit.class);

    private SignInEventLimit() { }

    static void register(KeycloakSessionFactory factory) {
        factory.register(event -> {
            if (event instanceof PostMigrationEvent) {
                KeycloakModelUtils.runJobInTransaction(factory, session -> {
                    RealmModel realm = session.realms().getRealmByName(SignInTimeLimit.REALM);
                    if (realm != null && apply(realm)) LOG.infof("Realm %s: sign-in events are now deleted after %d days", SignInTimeLimit.REALM, EXPIRY_SECONDS / 86400);
                });
            }
        });
    }

    /** True if it had to change. */
    static boolean apply(RealmModel realm) {
        if (realm.getEventsExpiration() == EXPIRY_SECONDS) return false;
        realm.setEventsExpiration(EXPIRY_SECONDS);
        return true;
    }
}
