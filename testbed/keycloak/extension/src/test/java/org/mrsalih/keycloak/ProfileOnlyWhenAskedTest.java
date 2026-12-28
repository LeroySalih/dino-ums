package org.mrsalih.keycloak;

import static org.junit.jupiter.api.Assertions.*;

import java.util.ServiceLoader;
import org.junit.jupiter.api.Test;
import org.keycloak.authentication.InitiatedActionSupport;
import org.keycloak.authentication.RequiredActionFactory;
import org.keycloak.authentication.requiredactions.UpdateProfile;

class ProfileOnlyWhenAskedTest {
    @Test
    void nobodyOpensTheProfilePageForThemselves() {
        var ours = new ProfileOnlyWhenAsked();
        assertEquals(InitiatedActionSupport.NOT_SUPPORTED, ours.initiatedActionSupport());
        assertEquals(new UpdateProfile().getId(), ours.getId());
        assertTrue(ours.order() > new UpdateProfile().order());
    }

    @Test
    void keycloakFindsIt() {
        assertTrue(ServiceLoader.load(RequiredActionFactory.class).stream().anyMatch(p -> p.type() == ProfileOnlyWhenAsked.class));
    }
}
