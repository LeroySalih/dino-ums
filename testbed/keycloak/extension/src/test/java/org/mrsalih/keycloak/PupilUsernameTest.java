package org.mrsalih.keycloak;

import static org.junit.jupiter.api.Assertions.*;

import org.junit.jupiter.api.Test;

class PupilUsernameTest {
    @Test
    void aCardIsSchoolCodeAndPupilId() {
        assertEquals("westfield.ak7", PupilUsername.onCard("WESTFIELD", "AK7"));
    }

    @Test
    void everyWayOfTypingAMadeUpNameIsTheSamePupil() {
        for (String typed : new String[] { "Red Goose", "red goose", "red-goose", "RED  GOOSE", "red_goose", " Red - Goose " }) {
            assertEquals("k7mnp2.red-goose", PupilUsername.inClass("K7MNP2", typed), typed);
        }
    }

    @Test
    void theClassCodeCanBeTypedInPieces() {
        assertEquals("k7mnp2.red-goose", PupilUsername.inClass("k7m np2", "Red Goose"));
        assertEquals("k7mnp2.red-goose", PupilUsername.inClass("K7M-NP2", "Red Goose"));
    }
}
