<#--
  DINO frame for every UMS sign-in page. Layout follows Kerf's sign-in page (header, a welcome
  column with a picture, the sign-in card, footer) in DINO's logo, colours and font.
  Based on Keycloak 26.8 base/login/template.ftl: keep its scripts and sections when upgrading.
-->
<#import "footer.ftl" as loginFooter>
<#import "theme-resources.ftl" as themeResourceTags>
<#macro registrationLayout bodyClass="" displayInfo=false displayMessage=true displayRequiredFields=false appTitle=false>
<!DOCTYPE html>
<html class="${properties.kcHtmlClass!}" lang="${lang}"<#if realm.internationalizationEnabled> dir="${(locale.rtl)?then('rtl','ltr')}"</#if>>

<head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <meta name="robots" content="noindex, nofollow">
    <#if properties.meta?has_content>
        <#list properties.meta?split(' ') as meta>
            <meta name="${meta?split('==')[0]}" content="${meta?split('==')[1]}"/>
        </#list>
    </#if>
    <title>${msg("dinoBrowserTitle")}</title>
    <link rel="icon" href="${url.resourcesPath}/img/favicon.ico" />
    <link rel="preload" href="${url.resourcesPath}/fonts/Geist-Variable.woff2" as="font" type="font/woff2" crossorigin>
    <#if properties.styles?has_content>
        <#list properties.styles?split(' ') as style>
            <link href="${url.resourcesPath}/${style}" rel="stylesheet" />
        </#list>
    </#if>
    <#if properties.scripts?has_content>
        <#list properties.scripts?split(' ') as script>
            <script src="${url.resourcesPath}/${script}" type="text/javascript" defer></script>
        </#list>
    </#if>
    <script type="importmap">
        {
            "imports": {
                "rfc4648": "${url.resourcesCommonPath}/vendor/rfc4648/rfc4648.js"
            }
        }
    </script>
    <script src="${url.resourcesPath}/js/menu-button-links.js" type="module"></script>
    <#if scripts??>
        <#list scripts as script>
            <script src="${script}" type="text/javascript"></script>
        </#list>
    </#if>
    <script type="module">
        <#outputformat "JavaScript">
        import { startSessionPolling } from ${(url.resourcesPath + "/js/authChecker.js")?c};

        startSessionPolling(
            ${url.ssoLoginInOtherTabsUrl?c}
        );
        </#outputformat>
    </script>
    <script type="module">
        document.addEventListener("click", (event) => {
            const link = event.target.closest("a[data-once-link]");
            if (!link) {
                return;
            }
            if (link.getAttribute("aria-disabled") === "true") {
                event.preventDefault();
                return;
            }
            const { disabledClass } = link.dataset;
            if (disabledClass) {
                link.classList.add(...disabledClass.trim().split(/\s+/));
            }
            link.setAttribute("role", "link");
            link.setAttribute("aria-disabled", "true");
        });
    </script>
    <#if authenticationSession??>
        <script type="module">
            <#outputformat "JavaScript">
            import { checkAuthSession } from ${(url.resourcesPath + "/js/authChecker.js")?c};

            checkAuthSession(
                ${authenticationSession.authSessionIdHash?c}
            );
            </#outputformat>
        </script>
    </#if>
</head>

<body class="${properties.kcBodyClass!} ${bodyClass}" data-page-id="login-${pageId}">
<div class="${properties.kcLoginClass!}">

    <header class="dino-bar">
        <div class="dino-bar-inner">
            <#-- The logo goes to the UMS home page (theme.properties dinoHomeUrl, from UMS_PUBLIC_URL). -->
            <#assign dinoHome = properties.dinoHomeUrl!"https://ums.mr-salih.org">
            <#if !dinoHome?starts_with("http")><#assign dinoHome = "https://ums.mr-salih.org"></#if>
            <a class="dino-brand" href="${dinoHome?remove_ending("/")}/" aria-label="${msg("dinoBrand")}: home">
                <img src="${url.resourcesPath}/img/dino-mark.png" alt="" width="44" height="35">
                <span class="dino-word">${msg("dinoBrand")}</span>
            </a>
            <#-- The language menu stays hidden until the theme has Arabic words (theme.properties dinoLanguageMenu=true). -->
            <#if properties.dinoLanguageMenu?? && properties.dinoLanguageMenu == "true" && realm.internationalizationEnabled && locale.supported?size gt 1>
                <div class="${properties.kcLocaleMainClass!}" id="kc-locale">
                    <div id="kc-locale-dropdown" class="menu-button-links ${properties.kcLocaleDropDownClass!}">
                        <button tabindex="1" id="kc-current-locale-link" class="kp-pill" aria-label="${msg("languages")}" aria-haspopup="true" aria-expanded="false" aria-controls="language-switch1">${locale.current}</button>
                        <ul role="menu" tabindex="-1" aria-labelledby="kc-current-locale-link" aria-activedescendant="" id="language-switch1" class="${properties.kcLocaleListClass!}">
                            <#assign i = 1>
                            <#list locale.supported as l>
                                <li role="none"><a role="menuitem" id="language-${i}" href="${l.url}">${l.label}</a></li>
                                <#assign i++>
                            </#list>
                        </ul>
                    </div>
                </div>
            </#if>
        </div>
    </header>

    <main class="dino-main">
        <div class="dino-grid">
            <section class="dino-hero" aria-hidden="true">
                <p class="dino-eyebrow">${msg("dinoHeroEyebrow")}</p>
                <p class="dino-hero-title">${msg("dinoHeroTitle")} <em>${msg("dinoHeroTitleAccent")}</em></p>
                <p class="dino-hero-text">${msg("dinoHeroText")}</p>
                <img class="dino-hero-img dino-hero-logo" src="${url.resourcesPath}/img/dino-mark.png" alt="" width="160" height="128">
            </section>

            <div class="dino-cardwrap">
            <div class="${properties.kcFormCardClass!}">
                <header class="${properties.kcFormHeaderClass!}">
                <#if !(auth?has_content && auth.showUsername() && !auth.showResetCredentials())>
                    <#-- "Signing in to <app>": the name comes from the Keycloak client the app signs in with
                         (Clients, <client>, Name), never from the URL, so a link cannot make the page claim another app.
                         appTitle=true (the sign-in page): the app is the title and the page's own title is the small
                         line above it (Leroy, Dec 27 2026: the app's name matters more). -->
                    <#if client?? && client.name?has_content && appTitle>
                        <p class="kp-app"><span class="kp-app-dot" aria-hidden="true"></span><#nested "header"></p>
                        <h1 id="kc-page-title" class="kp-title">${msg("dinoSigningInTo", advancedMsg(client.name))}</h1>
                    <#else>
                        <#if client?? && client.name?has_content>
                            <p class="kp-app"><span class="kp-app-dot" aria-hidden="true"></span>${msg("dinoSigningInTo", advancedMsg(client.name))}</p>
                        </#if>
                        <h1 id="kc-page-title" class="kp-title"><#nested "header"></h1>
                    </#if>
                    <#if displayRequiredFields>
                        <p class="kp-hint"><span class="kp-required">*</span> ${msg("requiredFields")}</p>
                    </#if>
                <#else>
                    <#nested "show-username">
                    <div id="kc-username" class="kp-username">
                        <span id="kc-attempted-username">${auth.attemptedUsername}</span>
                        <a id="reset-login" class="kp-textlink" href="${url.loginRestartFlowUrl}" aria-label="${msg("restartLoginTooltip")}">${msg("dinoNotYou")}</a>
                    </div>
                    <#if displayRequiredFields>
                        <p class="kp-hint"><span class="kp-required">*</span> ${msg("requiredFields")}</p>
                    </#if>
                </#if>
                </header>

                <div id="kc-content" class="kp-content">
                    <#-- App-initiated actions should not see warning messages about the need to complete the action during login. -->
                    <#if displayMessage && message?has_content && (message.type != 'warning' || !isAppInitiatedAction??)>
                        <div class="${properties.kcAlertClass!} kp-alert-${message.type}" role="<#if message.type = 'error'>alert<#else>status</#if>">
                            <span class="${properties.kcAlertTitleClass!}">${kcSanitize(message.summary)?no_esc}</span>
                        </div>
                    </#if>

                    <#nested "form">

                    <#if auth?has_content && auth.showTryAnotherWayLink()>
                        <form id="kc-select-try-another-way-form" action="${url.loginAction}" method="post">
                            <input type="hidden" name="tryAnotherWay" value="on"/>
                            <button type="submit" id="try-another-way" class="kp-textbtn">${msg("doTryAnotherWay")}</button>
                        </form>
                    </#if>

                    <#if switchOrganizationEnabled?? && switchOrganizationEnabled>
                        <form id="kc-switch-organization-form" action="${url.loginAction}" method="post">
                            <input type="hidden" name="switchOrganization" value="true"/>
                            <button type="submit" id="switch-organization" class="kp-textbtn">${msg("doSwitchOrganization")}</button>
                        </form>
                    </#if>

                    <#nested "socialProviders">

                    <#if displayInfo>
                        <div id="kc-info" class="${properties.kcSignUpClass!}">
                            <div id="kc-info-wrapper" class="${properties.kcInfoAreaWrapperClass!}">
                                <#nested "info">
                            </div>
                        </div>
                    </#if>
                </div>

                <@loginFooter.content/>
            </div>
            </div>
        </div>
    </main>

    <footer class="dino-foot">
        <div class="dino-foot-inner">
            <span>${msg("dinoFooter")}</span>
        </div>
    </footer>
</div>
</body>
</html>
</#macro>
