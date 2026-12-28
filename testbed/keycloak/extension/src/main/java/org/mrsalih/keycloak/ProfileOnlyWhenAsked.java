package org.mrsalih.keycloak;

import org.keycloak.authentication.InitiatedActionSupport;
import org.keycloak.authentication.requiredactions.UpdateProfile;

/**
 * Keycloak's "Update profile" page, but nobody can open it for themselves.
 *
 * Keycloak shows this page to anyone signed in who adds kc_action=UPDATE_PROFILE
 * to a sign-in address, whatever their roles. A pupil of a teacher without a
 * school could type a real name or an email address there, which no page may
 * allow (GDPR rule 25). No app or UMS page uses that link. Keycloak can still
 * ask for the page itself, as a required action.
 *
 * Same id as the built-in one (UPDATE_PROFILE); the higher order replaces it.
 */
public class ProfileOnlyWhenAsked extends UpdateProfile {
    @Override
    public InitiatedActionSupport initiatedActionSupport() {
        return InitiatedActionSupport.NOT_SUPPORTED;
    }

    @Override
    public int order() {
        return 100;
    }
}
