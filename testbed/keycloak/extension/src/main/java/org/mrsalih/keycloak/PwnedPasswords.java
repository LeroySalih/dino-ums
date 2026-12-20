package org.mrsalih.keycloak;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.Locale;
import java.util.function.Function;

/**
 * Pwned Passwords range check (GDPR design rule 17, Leroy, Dec 20 2026).
 *
 * k-anonymity: only the first 5 hex characters of the password's SHA-1 leave
 * the server (https://api.pwnedpasswords.com/range/XXXXX, with padding so the
 * answer's size says nothing either). The rest of the hash is compared here.
 * No password, account or person is ever sent.
 */
public final class PwnedPasswords {
    public static final String API = "https://api.pwnedpasswords.com/range/";
    /** Only for tests of a whole Keycloak: -Dums.pwned.url=http://127.0.0.1:9999/range/ */
    private static final String URL = System.getProperty("ums.pwned.url", API);

    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3)).followRedirects(HttpClient.Redirect.NEVER).build();

    /** Range lookups: prefix -> response body, or null when the service can't be reached. */
    private final Function<String, String> range;

    public PwnedPasswords() { this(PwnedPasswords::fetch); }
    public PwnedPasswords(Function<String, String> range) { this.range = range; }

    /** Upper-case hex SHA-1 of the password. */
    public static String sha1(String password) {
        try {
            return HexFormat.of().withUpperCase().formatHex(
                    MessageDigest.getInstance("SHA-1").digest(password.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    /**
     * How many times the password is in known breaches: 0 if not, or -1 if the
     * service could not be asked (the caller lets the password through then,
     * so an outage never stops anyone setting a password).
     */
    public long timesSeen(String password) {
        String hash = sha1(password);
        String body = range.apply(hash.substring(0, 5));
        if (body == null) return -1;
        return count(body, hash.substring(5));
    }

    /** Finds SUFFIX:COUNT in a range answer. Padding lines have count 0. */
    static long count(String body, String suffix) {
        for (String line : body.split("\r?\n")) {
            int colon = line.indexOf(':');
            if (colon < 0) continue;
            if (line.substring(0, colon).trim().toUpperCase(Locale.ROOT).equals(suffix)) {
                try {
                    return Long.parseLong(line.substring(colon + 1).trim());
                } catch (NumberFormatException e) {
                    return 0;
                }
            }
        }
        return 0;
    }

    private static String fetch(String prefix) {
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(URL + prefix))
                    .timeout(Duration.ofSeconds(3))
                    .header("Add-Padding", "true")
                    .header("User-Agent", "ums-keycloak-extension")
                    .GET().build();
            HttpResponse<String> res = HTTP.send(req, HttpResponse.BodyHandlers.ofString());
            return res.statusCode() == 200 ? res.body() : null;
        } catch (Exception e) {
            if (e instanceof InterruptedException) Thread.currentThread().interrupt();
            return null;
        }
    }
}
