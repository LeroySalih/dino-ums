<#-- DINO email frame. Inline styles only: mail apps drop <style> and web fonts. -->
<#macro emailLayout>
<html lang="${locale.language}" dir="${(ltr)?then('ltr','rtl')}">
<body style="margin:0;padding:0;background:#f5f4ef;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f4ef;">
<tr><td align="center" style="padding:32px 16px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #e5e5e5;border-radius:16px;">
    <tr><td style="padding:24px 32px;border-bottom:1px solid #e5e5e5;font-family:'Segoe UI',Arial,sans-serif;font-size:26px;font-weight:800;letter-spacing:-0.02em;color:#1b3a28;">${msg("dinoEmailBrand")}</td></tr>
    <tr><td style="padding:28px 32px;font-family:'Segoe UI',Arial,sans-serif;font-size:16px;line-height:1.6;color:#1a1a1a;">
      <#nested>
    </td></tr>
    <tr><td style="padding:18px 32px;border-top:1px solid #e5e5e5;font-family:'Segoe UI',Arial,sans-serif;font-size:13px;color:#6b6b6b;">${msg("dinoEmailFooter")}</td></tr>
  </table>
</td></tr>
</table>
</body>
</html>
</#macro>

<#-- A big black button, as on the sign-in page, -->
<#macro button href label>
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0;"><tr>
<td style="background:#171717;border-radius:10px;"><a href="${href}" style="display:inline-block;padding:14px 26px;font-family:'Segoe UI',Arial,sans-serif;font-size:17px;font-weight:700;color:#fafafa;text-decoration:none;">${label}</a></td>
</tr></table>
</#macro>
