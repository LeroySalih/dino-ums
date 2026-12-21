# Keycloak 26.8.2 with the UMS extension (bcrypt import + pupil PIN sign-in)
# and the "dino" login + email theme (themes/dino: DINO's look for every sign-in page and email).
# Mirror if quay.io is blocked: --build-arg KEYCLOAK_IMAGE=keycloak/keycloak:26.8.2 (Docker Hub)
ARG KEYCLOAK_IMAGE=quay.io/keycloak/keycloak:26.8.2
FROM maven:3.10.2-eclipse-temurin-27 AS extension
WORKDIR /src
COPY extension/pom.xml .
RUN mvn -q -B dependency:go-offline
COPY extension/src ./src
RUN mvn -q -B package

FROM ${KEYCLOAK_IMAGE} AS builder
ENV KC_DB=postgres KC_HEALTH_ENABLED=true
COPY --from=extension /src/target/ums-keycloak-extension.jar /opt/keycloak/providers/
RUN /opt/keycloak/bin/kc.sh build

FROM ${KEYCLOAK_IMAGE}
COPY --from=builder /opt/keycloak/ /opt/keycloak/
COPY themes/ /opt/keycloak/themes/
COPY realm/mrsalih-realm.json /opt/keycloak/data/import/mrsalih-realm.json
ENTRYPOINT ["/opt/keycloak/bin/kc.sh"]
