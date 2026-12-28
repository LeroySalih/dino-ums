package org.mrsalih.keycloak;

import java.util.Set;
import java.util.TreeSet;
import java.util.stream.Collectors;
import org.jboss.logging.Logger;
import org.keycloak.models.ClientModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.models.RealmModel;
import org.keycloak.models.RoleModel;
import org.keycloak.models.UserModel;
import org.keycloak.models.utils.KeycloakModelUtils;
import org.keycloak.models.utils.PostMigrationEvent;

/**
 * What Keycloak records, and for how long (company design rules 13 and 15; "Breach detection
 * process", UMS-6). It saves sign-ins, wrong passwords, lockouts and changes made by admins for
 * 30 days (Leroy, Dec 28 2026). UMS copies them, without the username typed, into its audit log
 * (testbed/ums/src/keycloakevents.js), which keeps them 6 years. Like SignInTimeLimit, this is set
 * each time Keycloak starts, so servers that already exist get it with an ordinary deploy.
 */
final class SavedEvents {
    static final long EXPIRY_SECONDS = 2592000; // 30 days
    static final String ADMIN_EXPIRY = "adminEventsExpiration";
    static final Set<String> TYPES = Set.of("LOGIN", "LOGIN_ERROR", "LOGOUT", "UPDATE_PASSWORD", "RESET_PASSWORD",
        "USER_DISABLED_BY_TEMPORARY_LOCKOUT", "USER_DISABLED_BY_TEMPORARY_LOCKOUT_ERROR",
        "USER_DISABLED_BY_PERMANENT_LOCKOUT", "USER_DISABLED_BY_PERMANENT_LOCKOUT_ERROR");
    private static final Logger LOG = Logger.getLogger(SavedEvents.class);

    private SavedEvents() { }

    static void register(KeycloakSessionFactory factory) {
        factory.register(event -> {
            if (event instanceof PostMigrationEvent) {
                KeycloakModelUtils.runJobInTransaction(factory, session -> {
                    RealmModel realm = session.realms().getRealmByName(SignInTimeLimit.REALM);
                    if (realm == null) return; // first start: the realm file has the same values
                    session.getContext().setRealm(realm); // looking up users and roles needs it
                    if (apply(realm)) LOG.infof("Realm %s: sign-in and admin events are now saved for %d days", SignInTimeLimit.REALM, EXPIRY_SECONDS / 86400);
                    if (letUmsRead(session, realm)) LOG.infof("Realm %s: UMS can now read the saved events", SignInTimeLimit.REALM);
                });
            }
        });
    }

    /** True if anything had to change. */
    static boolean apply(RealmModel realm) {
        Set<String> types = realm.getEnabledEventTypesStream().collect(Collectors.toCollection(TreeSet::new));
        if (realm.isEventsEnabled() && realm.getEventsExpiration() == EXPIRY_SECONDS && types.equals(TYPES)
            && realm.isAdminEventsEnabled() && !realm.isAdminEventsDetailsEnabled()
            && String.valueOf(EXPIRY_SECONDS).equals(realm.getAttribute(ADMIN_EXPIRY))) return false;
        realm.setEventsEnabled(true);
        realm.setEventsExpiration(EXPIRY_SECONDS);
        realm.setEnabledEventTypes(TYPES);
        realm.setAdminEventsEnabled(true);
        realm.setAdminEventsDetailsEnabled(false); // the details would hold names and email addresses
        realm.setAttribute(ADMIN_EXPIRY, String.valueOf(EXPIRY_SECONDS));
        return true;
    }

    /** Gives UMS's own service account Keycloak's "view-events" role. True if it did not have it. */
    private static boolean letUmsRead(KeycloakSession session, RealmModel realm) {
        ClientModel ums = realm.getClientByClientId("ums-backend");
        ClientModel management = realm.getClientByClientId("realm-management");
        UserModel user = ums == null ? null : session.users().getServiceAccount(ums);
        RoleModel role = management == null ? null : management.getRole("view-events");
        if (user == null || role == null) {
            LOG.warnf("Realm %s: UMS can't be given access to the saved events", SignInTimeLimit.REALM);
            return false;
        }
        if (user.hasRole(role)) return false;
        user.grantRole(role);
        return true;
    }
}
