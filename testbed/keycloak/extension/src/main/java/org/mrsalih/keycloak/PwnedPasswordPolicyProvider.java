package org.mrsalih.keycloak;

import org.jboss.logging.Logger;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserModel;
import org.keycloak.policy.PasswordPolicyProvider;
import org.keycloak.policy.PolicyError;

/**
 * Password policy "pwnedPasswords(N)": refuses a new or changed password that
 * appears at least N times (default 1) in Have I Been Pwned's Pwned Passwords.
 * Applies everywhere Keycloak sets a password: registration, reset, the
 * account page and admin API calls (UMS's pupil join page sets passwords
 * through the admin API, so pupils are checked too). Pupil PINs are a
 * separate credential and are not checked.
 */
public class PwnedPasswordPolicyProvider implements PasswordPolicyProvider {
    public static final String ID = "pwnedPasswords";
    public static final String ERROR = "invalidPasswordPwnedMessage";
    private static final Logger LOG = Logger.getLogger(PwnedPasswordPolicyProvider.class);

    private final RealmModelPolicy policy;
    private final PwnedPasswords pwned;

    /** Reads this policy's threshold from the realm. */
    interface RealmModelPolicy { int threshold(); }

    PwnedPasswordPolicyProvider(RealmModelPolicy policy, PwnedPasswords pwned) {
        this.policy = policy;
        this.pwned = pwned;
    }

    @Override
    public PolicyError validate(String username, String password) {
        if (password == null || password.isEmpty()) return null;
        long seen = pwned.timesSeen(password);
        if (seen < 0) {
            // Ids only in logs: never the username.
            LOG.warn("pwnedPasswords: Pwned Passwords could not be reached; password allowed without the check");
            return null;
        }
        return seen >= Math.max(1, policy.threshold()) ? new PolicyError(ERROR) : null;
    }

    @Override
    public PolicyError validate(RealmModel realm, UserModel user, String password) {
        return validate(user == null ? null : user.getUsername(), password);
    }

    @Override
    public Object parseConfig(String value) {
        return parseInteger(value, 1);
    }

    @Override
    public void close() { }
}
