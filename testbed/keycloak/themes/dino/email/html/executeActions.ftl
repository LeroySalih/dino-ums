<#outputformat "plainText">
<#assign requiredActionsText><#if requiredActions??><#list requiredActions><#items as reqActionItem>${msg("requiredAction.${reqActionItem}")}<#sep>, </#sep></#items></#list></#if></#assign>
</#outputformat>
<#import "template.ftl" as layout>
<@layout.emailLayout>
<p style="margin:0 0 16px;font-size:20px;font-weight:700;">${msg("dinoActionsHeading")}</p>
<p style="margin:0 0 8px;">${msg("dinoActionsIntro", requiredActionsText)}</p>
<@layout.button href=link label=msg("dinoActionsButton")/>
<p style="margin:0 0 8px;">${msg("dinoLinkExpires", linkExpirationFormatter(linkExpiration))}</p>
<p style="margin:0;color:#6b6b6b;">${msg("dinoActionsIgnore")}</p>
</@layout.emailLayout>
