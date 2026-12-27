<#-- DINO sign-in page (email or username + password). Based on Keycloak 26.8 base/login/login.ftl. -->
<#import "template.ftl" as layout>
<#import "passkeys.ftl" as passkeys>
<#-- "Create an account" goes to UMS's sign-up page (age gate first), not straight to Keycloak's registration form. -->
<#assign umsSignup = (properties.umsSignupUrl!"")>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('username','password') displayInfo=realm.password && realm.registrationAllowed && !registrationDisabled?? && umsSignup?has_content appTitle=true; section>
    <#if section = "header">
        ${msg("loginAccountTitle")}
    <#elseif section = "form">
        <p class="kp-lead">${msg("dinoLoginLead")}</p>
        <#if realm.password>
            <form id="kc-form-login" class="kp-form" onsubmit="login.disabled = true; return true;" action="${url.loginAction}" method="post" novalidate>
                <#if !usernameHidden??>
                    <div class="kp-field">
                        <label for="username" class="kp-label"><#-- Always "Email or username": pupils who joined by class link may have a username (Leroy, Dec 4). -->${msg("usernameOrEmail")}</label>
                        <input tabindex="2" id="username" class="kp-input kp-email" name="username" value="${(login.username!'')}" type="text"
                               autofocus autocapitalize="none" spellcheck="false"
                               autocomplete="${(enableWebAuthnConditionalUI?has_content)?then('username webauthn', 'username')}"
                               aria-invalid="<#if messagesPerField.existsError('username','password')>true</#if>"
                               <#if messagesPerField.existsError('username','password')>aria-describedby="input-error"</#if>
                               dir="ltr" />
                    </div>
                </#if>

                <div class="kp-field">
                    <label for="password" class="kp-label">${msg("password")}</label>
                    <input tabindex="3" id="password" class="kp-input" name="password" type="password" autocomplete="current-password"
                           autocapitalize="none" spellcheck="false" dir="ltr"
                           aria-invalid="<#if messagesPerField.existsError('username','password')>true</#if>"
                           <#if messagesPerField.existsError('username','password')>aria-describedby="input-error"</#if> />
                </div>

                <label class="kp-check"><input tabindex="4" type="checkbox" class="kp-checkbox" data-show-password="password"><span>${msg("dinoShowPassword")}</span></label>

                <#if messagesPerField.existsError('username','password')>
                    <p id="input-error" class="kp-alert kp-alert-error" aria-live="polite">${kcSanitize(messagesPerField.getFirstError('username','password'))?no_esc}</p>
                </#if>

                <#if realm.rememberMe && !usernameHidden??>
                    <label class="kp-check">
                        <input tabindex="5" id="rememberMe" name="rememberMe" type="checkbox" class="kp-checkbox" <#if login.rememberMe??>checked</#if>>
                        <span>${msg("rememberMe")}</span>
                    </label>
                </#if>

                <input type="hidden" id="id-hidden-input" name="credentialId" <#if auth.selectedCredential?has_content>value="${auth.selectedCredential}"</#if>/>
                <button tabindex="6" class="kp-btn kp-primary" name="login" id="kc-login" type="submit">${msg("doLogIn")}</button>

                <#if realm.resetPasswordAllowed>
                    <a tabindex="7" class="kp-textlink" href="${url.loginResetCredentialsUrl}">${msg("doForgotPassword")}</a>
                </#if>
            </form>
            <p class="kp-hint">${msg("dinoLoginHelp")}</p>
            <#assign umsHome = (properties.dinoHomeUrl!"https://ums.mr-salih.org")><#if !umsHome?starts_with("http")><#assign umsHome = "https://ums.mr-salih.org"></#if>
            <p class="kp-hint"><a class="kp-textlink" href="${umsHome?remove_ending("/")}/legal/pupils" target="_blank" rel="noopener">${msg("dinoPupilNotice")}</a></p>
        </#if>
        <@passkeys.conditionalUIData />
        <script type="module" src="${url.resourcesPath}/js/dino-show-password.js"></script>
    <#elseif section = "info" >
        <#if realm.password && realm.registrationAllowed && !registrationDisabled?? && umsSignup?has_content>
            <p id="kc-registration">${msg("noAccount")} <a tabindex="8" class="kp-textlink" href="${umsSignup}?app=${((client.clientId)!"")?url('UTF-8')}">${msg("doRegister")}</a></p>
        </#if>
    <#elseif section = "socialProviders" >
        <#if realm.password && social?? && social.providers?has_content>
            <div id="kc-social-providers" class="kp-social">
                <div class="kp-divider"><span></span><span>${msg("identity-provider-login-label")}</span><span></span></div>
                <ul class="kp-list">
                    <#list social.providers as p>
                        <li>
                            <a data-once-link data-disabled-class="is-busy" id="social-${p.alias}" class="kp-sso" href="${p.loginUrl}">
                                <span aria-hidden="true" class="kp-sso-mark">${p.displayName?substring(0, 1)}</span>${p.displayName!}
                            </a>
                        </li>
                    </#list>
                </ul>
            </div>
        </#if>
    </#if>
</@layout.registrationLayout>
