package org.mrsalih.keycloak;

import org.keycloak.Config;
import org.keycloak.models.KeycloakContext;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.models.RealmModel;
import org.keycloak.policy.PasswordPolicyProvider;
import org.keycloak.policy.PasswordPolicyProviderFactory;

public class PwnedPasswordPolicyProviderFactory implements PasswordPolicyProviderFactory {
    private static final PwnedPasswords PWNED = new PwnedPasswords();

    @Override
    public PasswordPolicyProvider create(KeycloakSession session) {
        return new PwnedPasswordPolicyProvider(() -> {
            KeycloakContext ctx = session.getContext();
            RealmModel realm = ctx == null ? null : ctx.getRealm();
            if (realm == null || realm.getPasswordPolicy() == null) return 1;
            Object v = realm.getPasswordPolicy().getPolicyConfig(PwnedPasswordPolicyProvider.ID);
            return v instanceof Integer i ? i : 1;
        }, PWNED);
    }

    @Override public void init(Config.Scope config) { }
    @Override public void postInit(KeycloakSessionFactory factory) { }
    @Override public void close() { }
    @Override public String getId() { return PwnedPasswordPolicyProvider.ID; }
    @Override public String getDisplayName() { return "Not in Pwned Passwords (times seen)"; }
    @Override public String getConfigType() { return PasswordPolicyProvider.INT_CONFIG_TYPE; }
    @Override public String getDefaultConfigValue() { return "1"; }
    @Override public boolean isMultiplSupported() { return false; }
}
