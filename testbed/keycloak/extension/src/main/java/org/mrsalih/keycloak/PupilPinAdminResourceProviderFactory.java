package org.mrsalih.keycloak;

import org.keycloak.Config;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.services.resource.RealmResourceProvider;
import org.keycloak.services.resource.RealmResourceProviderFactory;

public class PupilPinAdminResourceProviderFactory implements RealmResourceProviderFactory {
    public static final String ID = "pupil-pin";

    @Override public String getId() { return ID; }
    @Override public RealmResourceProvider create(KeycloakSession session) {
        return new RealmResourceProvider() {
            @Override public Object getResource() { return new PupilPinAdminResource(session); }
            @Override public void close() { }
        };
    }
    @Override public void init(Config.Scope config) { }
    @Override public void postInit(KeycloakSessionFactory factory) { SignInTimeLimit.register(factory); SavedEvents.register(factory); ConsoleLock.register(factory); }
    @Override public void close() { }
}
