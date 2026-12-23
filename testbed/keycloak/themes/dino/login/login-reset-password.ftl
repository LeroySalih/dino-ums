<#-- "Forgot your password?" in the DINO look. Base's form, plus what to do with no email address of
     your own: ask your teacher, or the parent who made the account (UMS /signup/child-password). -->
<#import "template.ftl" as layout>
<#assign umsSignup = (properties.umsSignupUrl!"")>
<@layout.registrationLayout displayInfo=false displayMessage=!messagesPerField.existsError('username'); section>
    <#if section = "header">
        ${msg("emailForgotTitle")}
    <#elseif section = "form">
        <p class="kp-lead">${msg("emailInstruction")}</p>
        <form id="kc-reset-password-form" class="kp-form" action="${url.loginAction}" method="post">
            <div class="kp-field">
                <label for="username" class="kp-label">${msg("usernameOrEmail")}</label>
                <input type="text" id="username" name="username" class="kp-input" autofocus value="${(auth.attemptedUsername!'')}"
                       autocomplete="username" autocapitalize="none" spellcheck="false" dir="ltr"
                       aria-invalid="<#if messagesPerField.existsError('username')>true</#if>"/>
                <#if messagesPerField.existsError('username')>
                    <span id="input-error-username" class="kp-alert kp-alert-error" aria-live="polite">${kcSanitize(messagesPerField.get('username'))?no_esc}</span>
                </#if>
            </div>
            <button class="kp-btn kp-primary" type="submit">${msg("dinoResetSend")}</button>
            <a class="kp-textlink" href="${url.loginUrl}">${msg("backToLogin")}</a>
        </form>
        <p class="kp-hint">${msg("dinoResetNoEmail")}</p>
        <#if umsSignup?has_content>
            <p class="kp-hint"><a class="kp-textlink" href="${umsSignup?remove_ending("/")}/child-password">${msg("dinoResetParent")}</a></p>
        </#if>
    </#if>
</@layout.registrationLayout>
