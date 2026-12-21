<#-- Pupil card sign-in (school code + pupil ID + PIN) in the DINO look. Overrides the extension's plain pupil-pin.ftl;
     the field names (school_code, pupil_id, pin) are what PupilPinAuthenticator reads. -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=true; section>
    <#if section = "header">
        ${msg("pupilPinTitle")}
    <#elseif section = "form">
        <p class="kp-lead">${msg("dinoPupilLead")}</p>
        <div class="kp-card-panel">
            <form id="kc-pupil-pin-form" class="kp-form" action="${url.loginAction}" method="post" novalidate onsubmit="this.querySelector('button[type=submit]').disabled = true; return true;">
                <div class="kp-field">
                    <label for="school_code" class="kp-label">${msg("pupilPinSchoolCode")}</label>
                    <input id="school_code" name="school_code" type="text" class="kp-input kp-code"
                           value="${(schoolCode!'')}" autocomplete="organization" autocapitalize="characters" spellcheck="false" dir="ltr"
                           <#if !(schoolCode??)>autofocus</#if> />
                </div>
                <div class="kp-field">
                    <label for="pupil_id" class="kp-label">${msg("pupilPinPupilId")}</label>
                    <input id="pupil_id" name="pupil_id" type="text" class="kp-input"
                           autocomplete="username" autocapitalize="none" spellcheck="false" dir="ltr"
                           <#if schoolCode??>autofocus</#if> />
                </div>
                <div class="kp-field">
                    <label for="pin" class="kp-label">${msg("pupilPinPin")}</label>
                    <input id="pin" name="pin" type="password" inputmode="numeric" pattern="[0-9]*" class="kp-input kp-code"
                           autocomplete="current-password" dir="ltr" />
                </div>
                <label class="kp-check"><input type="checkbox" class="kp-checkbox" data-show-password="pin"><span>${msg("dinoShowPin")}</span></label>
                <div class="kp-note">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"></rect><circle cx="8" cy="12" r="2.5"></circle><path d="M13 10h5M13 14h3"></path></svg>
                    <span>${msg("dinoPupilCardNote")}</span>
                </div>
                <button class="kp-btn kp-primary" type="submit">${msg("doLogIn")}</button>
            </form>
            <#assign umsHome = (properties.dinoHomeUrl!"https://ums.mr-salih.org")><#if !umsHome?starts_with("http")><#assign umsHome = "https://ums.mr-salih.org"></#if>
            <p class="kp-hint"><a class="kp-textlink" href="${umsHome?remove_ending("/")}/legal/pupils" target="_blank" rel="noopener">${msg("dinoPupilNotice")}</a></p>
        </div>
        <script type="module" src="${url.resourcesPath}/js/dino-show-password.js"></script>
    </#if>
</@layout.registrationLayout>
