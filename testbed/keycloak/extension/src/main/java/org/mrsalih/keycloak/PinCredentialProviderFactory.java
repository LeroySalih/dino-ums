package org.mrsalih.keycloak;

import org.keycloak.credential.CredentialProvider;
import org.keycloak.credential.CredentialProviderFactory;
import org.keycloak.models.KeycloakSession;

public class PinCredentialProviderFactory implements CredentialProviderFactory<PinCredentialProvider> {
    public static final String ID = "pupil-pin";

    @Override public String getId() { return ID; }
    @Override public CredentialProvider create(KeycloakSession session) { return new PinCredentialProvider(session); }
}
