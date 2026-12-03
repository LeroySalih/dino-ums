package org.mrsalih.keycloak;

import org.keycloak.credential.CredentialInput;
import org.keycloak.credential.CredentialInputValidator;
import org.keycloak.credential.CredentialModel;
import org.keycloak.credential.CredentialProvider;
import org.keycloak.credential.CredentialTypeMetadata;
import org.keycloak.credential.CredentialTypeMetadataContext;
import org.keycloak.credential.hash.PasswordHashProvider;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserModel;
import org.keycloak.models.credential.PasswordCredentialModel;

/**
 * A "pupil-pin" credential: a short numeric PIN set by a teacher through UMS.
 * It is a separate credential type so the realm's password policy (length,
 * complexity) does not apply to it. The PIN is hashed with Keycloak's own
 * pbkdf2-sha512 provider and stored in the same JSON shape as a password.
 */
public class PinCredentialProvider implements CredentialProvider<CredentialModel>, CredentialInputValidator {

    public static final String TYPE = "pupil-pin";
    static final String HASH_ALGORITHM = "pbkdf2-sha512";
    static final int HASH_ITERATIONS = 210_000;

    private final KeycloakSession session;

    public PinCredentialProvider(KeycloakSession session) {
        this.session = session;
    }

    private PasswordHashProvider hasher() {
        return session.getProvider(PasswordHashProvider.class, HASH_ALGORITHM);
    }

    /** Replaces any existing PIN with a new one. */
    public void setPin(RealmModel realm, UserModel user, String pin) {
        user.credentialManager().getStoredCredentialsByTypeStream(TYPE).toList()
            .forEach(c -> user.credentialManager().removeStoredCredentialById(c.getId()));
        PasswordCredentialModel hashed = hasher().encodedCredential(pin, HASH_ITERATIONS);
        CredentialModel model = new CredentialModel();
        model.setType(TYPE);
        model.setUserLabel("Pupil PIN");
        model.setCreatedDate(System.currentTimeMillis());
        model.setCredentialData(hashed.getCredentialData());
        model.setSecretData(hashed.getSecretData());
        user.credentialManager().createStoredCredential(model);
    }

    @Override public String getType() { return TYPE; }

    @Override
    public CredentialModel createCredential(RealmModel realm, UserModel user, CredentialModel credentialModel) {
        credentialModel.setType(TYPE);
        return user.credentialManager().createStoredCredential(credentialModel);
    }

    @Override
    public boolean deleteCredential(RealmModel realm, UserModel user, String credentialId) {
        return user.credentialManager().removeStoredCredentialById(credentialId);
    }

    @Override public CredentialModel getCredentialFromModel(CredentialModel model) { return model; }

    @Override
    public CredentialTypeMetadata getCredentialTypeMetadata(CredentialTypeMetadataContext metadataContext) {
        return CredentialTypeMetadata.builder()
            .type(TYPE)
            .category(CredentialTypeMetadata.Category.BASIC_AUTHENTICATION)
            .displayName("pupil-pin-display-name")
            .helpText("pupil-pin-help-text")
            .removeable(false)
            .build(session);
    }

    @Override public boolean supportsCredentialType(String credentialType) { return TYPE.equals(credentialType); }

    @Override
    public boolean isConfiguredFor(RealmModel realm, UserModel user, String credentialType) {
        return supportsCredentialType(credentialType)
            && user.credentialManager().getStoredCredentialsByTypeStream(TYPE).findAny().isPresent();
    }

    @Override
    public boolean isValid(RealmModel realm, UserModel user, CredentialInput input) {
        if (!supportsCredentialType(input.getType()) || input.getChallengeResponse() == null) return false;
        return user.credentialManager().getStoredCredentialsByTypeStream(TYPE)
            .map(PasswordCredentialModel::createFromCredentialModel)
            .anyMatch(stored -> hasher().verify(input.getChallengeResponse(), stored));
    }
}
