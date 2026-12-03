package org.mrsalih.keycloak;

import org.keycloak.credential.hash.PasswordHashProvider;
import org.keycloak.models.PasswordPolicy;
import org.keycloak.models.credential.PasswordCredentialModel;
import org.mindrot.jbcrypt.BCrypt;

/**
 * Verifies passwords imported from DINO, which stores bcrypt hashes
 * ($2a$/$2b$, cost 10). It only verifies: policyCheck() always says the
 * credential is out of date, so Keycloak re-hashes the password with the
 * realm's own algorithm on the user's first successful sign-in.
 */
public class BcryptPasswordHashProvider implements PasswordHashProvider {

    public static final String ID = "bcrypt";

    @Override
    public boolean policyCheck(PasswordPolicy policy, PasswordCredentialModel credential) {
        return false;
    }

    @Override
    public PasswordCredentialModel encodedCredential(String rawPassword, int iterations) {
        throw new UnsupportedOperationException("bcrypt is import-only; set the realm hash algorithm to pbkdf2/argon2");
    }

    @Override
    public boolean verify(String rawPassword, PasswordCredentialModel credential) {
        String hash = credential.getPasswordSecretData().getValue();
        if (hash == null || rawPassword == null) return false;
        // jBCrypt only knows the $2a$ prefix; $2b$ and $2y$ are the same algorithm.
        if (hash.startsWith("$2b$") || hash.startsWith("$2y$")) {
            hash = "$2a$" + hash.substring(4);
        }
        try {
            return BCrypt.checkpw(rawPassword, hash);
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    @Override
    public void close() {
    }
}
