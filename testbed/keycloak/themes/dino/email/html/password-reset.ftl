<#import "template.ftl" as layout>
<@layout.emailLayout>
<p style="margin:0 0 16px;font-size:20px;font-weight:700;">${msg("dinoResetHeading")}</p>
<p style="margin:0 0 8px;">${msg("dinoResetIntro")}</p>
<@layout.button href=link label=msg("dinoResetButton")/>
<p style="margin:0 0 8px;">${msg("dinoLinkExpires", linkExpirationFormatter(linkExpiration))}</p>
<p style="margin:0;color:#6b6b6b;">${msg("dinoResetIgnore")}</p>
</@layout.emailLayout>
