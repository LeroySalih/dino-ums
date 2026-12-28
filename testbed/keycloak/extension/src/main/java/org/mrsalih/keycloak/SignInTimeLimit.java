package org.mrsalih.keycloak;

import org.jboss.logging.Logger;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.models.RealmModel;
import org.keycloak.models.utils.KeycloakModelUtils;
import org.keycloak.models.utils.PostMigrationEvent;

/**
 * People are signed out after 2 hours without use (Leroy, Dec 28 2026). The realm file sets this
 * only when Keycloak first makes the realm, so it is also set here each time Keycloak starts:
 * servers that already exist get it with an ordinary deploy, and a change made in the admin
 * console lasts until the next start. "Remember me" has its own, longer limits, so it stays off.
 */
final class SignInTimeLimit {
    static final String REALM = "mrsalih";
    static final int IDLE_SECONDS = 7200;
    private static final Logger LOG = Logger.getLogger(SignInTimeLimit.class);

    private SignInTimeLimit() { }

    /** Runs once the database is up to date. On a first start the realm may not be there yet; its file has the same values. */
    static void register(KeycloakSessionFactory factory) {
        factory.register(event -> {
            if (event instanceof PostMigrationEvent) {
                KeycloakModelUtils.runJobInTransaction(factory, session -> {
                    RealmModel realm = session.realms().getRealmByName(REALM);
                    if (realm != null && apply(realm)) LOG.infof("Realm %s: people are now signed out after %d minutes without use", REALM, IDLE_SECONDS / 60);
                });
            }
        });
    }

    /** True if anything had to change. */
    static boolean apply(RealmModel realm) {
        if (realm.getSsoSessionIdleTimeout() == IDLE_SECONDS && !realm.isRememberMe()) return false;
        realm.setSsoSessionIdleTimeout(IDLE_SECONDS);
        realm.setRememberMe(false);
        return true;
    }
}
