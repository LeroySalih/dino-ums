package org.mrsalih.keycloak;

import org.jboss.logging.Logger;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.models.RealmModel;
import org.keycloak.models.utils.KeycloakModelUtils;
import org.keycloak.models.utils.PostMigrationEvent;

/**
 * 5 wrong passwords lock a login of Keycloak's own admin console ("master" realm; "Breach detection
 * process", UMS-6; Leroy, Dec 29 2026). Keycloak leaves this off there. The lock is the one the
 * "mrsalih" realm file has: 1 minute at first, longer each time up to 15 minutes, and never for
 * good, so nobody can shut the only admin out by typing wrong passwords. Set each time Keycloak
 * starts, like SignInTimeLimit, so servers that already exist get it with an ordinary deploy.
 */
final class ConsoleLock {
    static final int WRONG_TRIES = 5;
    static final int WAIT_SECONDS = 60;
    static final int LONGEST_WAIT_SECONDS = 900;
    static final int FORGET_AFTER_SECONDS = 43200;
    private static final Logger LOG = Logger.getLogger(ConsoleLock.class);

    private ConsoleLock() { }

    static void register(KeycloakSessionFactory factory) {
        factory.register(event -> {
            if (event instanceof PostMigrationEvent) {
                KeycloakModelUtils.runJobInTransaction(factory, session -> {
                    RealmModel realm = session.realms().getRealmByName(SavedEvents.CONSOLE_REALM);
                    if (realm != null && apply(realm)) LOG.infof("Realm %s: %d wrong passwords now lock an admin console login", SavedEvents.CONSOLE_REALM, WRONG_TRIES);
                });
            }
        });
    }

    /** True if anything had to change. */
    static boolean apply(RealmModel realm) {
        if (realm.isBruteForceProtected() && !realm.isPermanentLockout() && realm.getFailureFactor() == WRONG_TRIES
            && realm.getWaitIncrementSeconds() == WAIT_SECONDS && realm.getMaxFailureWaitSeconds() == LONGEST_WAIT_SECONDS
            && realm.getMaxDeltaTimeSeconds() == FORGET_AFTER_SECONDS) return false;
        realm.setBruteForceProtected(true);
        realm.setPermanentLockout(false);
        realm.setFailureFactor(WRONG_TRIES);
        realm.setWaitIncrementSeconds(WAIT_SECONDS);
        realm.setMaxFailureWaitSeconds(LONGEST_WAIT_SECONDS);
        realm.setMaxDeltaTimeSeconds(FORGET_AFTER_SECONDS);
        return true;
    }
}
