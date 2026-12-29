<#-- After the right password on an account we closed because the child is under 13 (extension:
     ClosedAccountSignIn). The words are Leroy's (Dec 29 2026): don't change them without asking. -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=false; section>
    <#if section = "header">
        ${msg("dinoClosedTitle")}
    <#elseif section = "form">
        <p class="${properties.kcLabelClass!}">${msg("dinoClosedUnder13", askBy)}</p>
        <p><a href="${url.loginRestartFlowUrl}">${msg("backToLogin")}</a></p>
    </#if>
</@layout.registrationLayout>
