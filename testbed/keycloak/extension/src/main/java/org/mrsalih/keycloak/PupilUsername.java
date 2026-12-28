package org.mrsalih.keycloak;

import java.util.Locale;

/** The Keycloak username behind what a pupil types from their card or slip. */
final class PupilUsername {
    private PupilUsername() { }

    /** A school's pupil card: {@code westfield.ak7}. */
    static String onCard(String schoolCode, String pupilId) {
        return (schoolCode + "." + pupilId).toLowerCase(Locale.ROOT);
    }

    /**
     * A class without a school: "K7M NP2" and "Red Goose" make {@code k7mnp2.red-goose}.
     * Children type "red goose", "red-goose" or "Red  Goose"; all are the same. UMS makes
     * the username the same way (testbed/ums/src/madeupnames.js, nameKey).
     */
    static String inClass(String classCode, String madeUpName) {
        String code = classCode.replaceAll("[\\s-]+", "");
        String name = madeUpName.strip().replaceAll("[\\s_-]+", "-");
        return (code + "." + name).toLowerCase(Locale.ROOT);
    }
}
