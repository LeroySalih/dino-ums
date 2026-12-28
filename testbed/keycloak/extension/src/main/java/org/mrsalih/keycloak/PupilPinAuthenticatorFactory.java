package org.mrsalih.keycloak;

import java.util.List;
import org.keycloak.Config;
import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.AuthenticatorFactory;
import org.keycloak.models.AuthenticationExecutionModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.models.credential.PasswordCredentialModel;
import org.keycloak.provider.ProviderConfigProperty;

public class PupilPinAuthenticatorFactory implements AuthenticatorFactory {
    public static final String ID = "pupil-pin-form";
    private static final PupilPinAuthenticator INSTANCE = new PupilPinAuthenticator();

    @Override public String getId() { return ID; }
    @Override public String getDisplayType() { return "Pupil card sign-in (school code + pupil ID + PIN)"; }
    @Override public String getHelpText() { return "Shown when the app sends pupil_login=pin; otherwise steps aside."; }
    // Keycloak counts wrong tries towards its lock only for the categories it knows (password,
    // one-time codes); with a category of our own, wrong PINs were never counted.
    @Override public String getReferenceCategory() { return PasswordCredentialModel.TYPE; }
    @Override public boolean isConfigurable() { return false; }
    @Override public boolean isUserSetupAllowed() { return false; }
    @Override public AuthenticationExecutionModel.Requirement[] getRequirementChoices() {
        return new AuthenticationExecutionModel.Requirement[] {
            AuthenticationExecutionModel.Requirement.ALTERNATIVE,
            AuthenticationExecutionModel.Requirement.DISABLED };
    }
    @Override public List<ProviderConfigProperty> getConfigProperties() { return List.of(); }
    @Override public Authenticator create(KeycloakSession session) { return INSTANCE; }
    @Override public void init(Config.Scope config) { }
    @Override public void postInit(KeycloakSessionFactory factory) { }
    @Override public void close() { }
}
