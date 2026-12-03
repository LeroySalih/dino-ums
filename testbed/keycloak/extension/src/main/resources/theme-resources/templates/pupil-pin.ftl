<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=true; section>
    <#if section = "header">
        ${msg("pupilPinTitle")}
    <#elseif section = "form">
        <form id="kc-pupil-pin-form" class="${properties.kcFormClass!}" action="${url.loginAction}" method="post" novalidate="novalidate">
            <div class="${properties.kcFormGroupClass!}">
                <label for="school_code" class="${properties.kcLabelClass!}">${msg("pupilPinSchoolCode")}</label>
                <input id="school_code" name="school_code" type="text" class="${properties.kcInputClass!}"
                       value="${(schoolCode!'')}" autocomplete="organization" autocapitalize="none" <#if !(schoolCode??)>autofocus</#if> />
            </div>
            <div class="${properties.kcFormGroupClass!}">
                <label for="pupil_id" class="${properties.kcLabelClass!}">${msg("pupilPinPupilId")}</label>
                <input id="pupil_id" name="pupil_id" type="text" class="${properties.kcInputClass!}"
                       autocomplete="username" autocapitalize="none" <#if schoolCode??>autofocus</#if> />
            </div>
            <div class="${properties.kcFormGroupClass!}">
                <label for="pin" class="${properties.kcLabelClass!}">${msg("pupilPinPin")}</label>
                <input id="pin" name="pin" type="password" inputmode="numeric" pattern="[0-9]*"
                       class="${properties.kcInputClass!}" autocomplete="current-password" />
            </div>
            <div class="${properties.kcFormGroupClass!}">
                <input class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!} ${properties.kcButtonLargeClass!}"
                       type="submit" value="${msg("doLogIn")}" />
            </div>
        </form>
    </#if>
</@layout.registrationLayout>
