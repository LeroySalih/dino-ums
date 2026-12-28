<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=true; section>
    <#if section = "header">
        ${msg("pupilClassTitle")}
    <#elseif section = "form">
        <form id="kc-pupil-class-form" class="${properties.kcFormClass!}" action="${url.loginAction}" method="post" novalidate="novalidate">
            <div class="${properties.kcFormGroupClass!}">
                <label for="class_code" class="${properties.kcLabelClass!}">${msg("pupilClassCode")}</label>
                <input id="class_code" name="class_code" type="text" class="${properties.kcInputClass!}"
                       value="${(classCode!'')}" autocomplete="organization" autocapitalize="characters" <#if !(classCode??)>autofocus</#if> />
            </div>
            <div class="${properties.kcFormGroupClass!}">
                <label for="made_up_name" class="${properties.kcLabelClass!}">${msg("pupilClassName")}</label>
                <input id="made_up_name" name="made_up_name" type="text" class="${properties.kcInputClass!}"
                       autocomplete="username" autocapitalize="none" <#if classCode??>autofocus</#if> />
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
