<#-- After the right password on an account we suspended because the child is under 13 (extension:
     SuspendedAccountSignIn). Don't change the words without asking Leroy. -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=false; section>
    <#if section = "header">
        ${msg("dinoSuspendedTitle")}
    <#elseif section = "form">
        <p class="kp-lead">${msg("dinoSuspendedUnder13")}</p>
        <p class="kp-hint"><a class="kp-textlink" href="${url.loginRestartFlowUrl}">${msg("backToLogin")}</a></p>
    </#if>
</@layout.registrationLayout>
