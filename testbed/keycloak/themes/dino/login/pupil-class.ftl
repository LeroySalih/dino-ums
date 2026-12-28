<#-- Sign-in to a class without a school (class code + made-up name + PIN) in the DINO look. Overrides the extension's plain pupil-class.ftl;
     the field names (class_code, made_up_name, pin) are what PupilPinAuthenticator reads. -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=true; section>
    <#if section = "header">
        ${msg("pupilClassTitle")}
    <#elseif section = "form">
        <p class="kp-lead">${msg("dinoClassLead")}</p>
        <p class="kp-lead"><a class="kp-textlink" href="#first-time">${msg("dinoClassFirstTime")}</a></p>
        <div class="kp-card-panel">
            <form id="kc-pupil-class-form" class="kp-form" action="${url.loginAction}" method="post" novalidate onsubmit="this.querySelector('button[type=submit]').disabled = true; return true;">
                <div class="kp-field">
                    <label for="class_code" class="kp-label">${msg("pupilClassCode")}</label>
                    <input id="class_code" name="class_code" type="text" class="kp-input kp-code"
                           value="${(classCode!'')}" autocomplete="organization" autocapitalize="characters" spellcheck="false" dir="ltr"
                           <#if !(classCode??)>autofocus</#if> />
                </div>
                <div class="kp-field">
                    <label for="made_up_name" class="kp-label">${msg("pupilClassName")}</label>
                    <input id="made_up_name" name="made_up_name" type="text" class="kp-input"
                           autocomplete="username" autocapitalize="none" spellcheck="false" dir="ltr"
                           <#if classCode??>autofocus</#if> />
                </div>
                <div class="kp-field">
                    <label for="pin" class="kp-label">${msg("pupilPinPin")}</label>
                    <input id="pin" name="pin" type="password" inputmode="numeric" pattern="[0-9]*" class="kp-input kp-code"
                           autocomplete="current-password" dir="ltr" />
                </div>
                <label class="kp-check"><input type="checkbox" class="kp-checkbox" data-show-password="pin"><span>${msg("dinoShowPin")}</span></label>
                <div class="kp-note">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"></rect><circle cx="8" cy="12" r="2.5"></circle><path d="M13 10h5M13 14h3"></path></svg>
                    <span>${msg("dinoClassNote")}</span>
                </div>
                <button class="kp-btn kp-primary" type="submit">${msg("doLogIn")}</button>
            </form>
        </div>
        <#-- The pupil notice, shown before a pupil signs in for the first time. The same words as UMS's legal/uk/pupils-no-school.md
             (test/no-school.test.js compares them), so change both together. -->
        <section class="kp-card-panel kp-notice" aria-labelledby="first-time">
            <h2 id="first-time">${msg("dinoClassFirstTime")}</h2>
            <h3>You get a made-up name</h3><p>Your teacher gives you a name like &ldquo;Red Goose&rdquo;, a PIN and a class code. Use all three each time you sign in. Keep your PIN secret. If you forget it, ask your teacher. We never ask for your real name or your email address. Your teacher may keep a list on paper of who has which name.</p>
            <h3>What we keep</h3><p>Your made-up name, your PIN (scrambled, so nobody can read it), your class, your answers and your marks. We also keep a note of the computer address you use, to keep our apps safe. Maths Ranger also works out how you are doing in each topic, to help you practise.</p>
            <h3>Why</h3><p>So that you can do the work and your teacher can help you. The law calls this reason &ldquo;legitimate interests&rdquo;.</p>
            <h3>Who can see it</h3><p>Your teacher, and MR-SALIH LTD, who make the apps. A company called Fasthosts stores it for us in the UK. Sometimes a computer program called AI marks your answer. It may be in another country, but it does not get your made-up name. Computer marks can be wrong, so ask your teacher if one looks wrong. We never sell what we know about you or show you adverts.</p>
            <h3>Keep private things private</h3><p>Do not type your name or anything private in your answers.</p>
            <h3>Are you worried about something?</h3><p>Answers may not be monitored by humans. If you are worried or do not feel safe, talk to an adult you trust or contact <a class="kp-textlink" href="https://www.childline.org.uk" target="_blank" rel="noopener noreferrer">Childline</a>.</p>
            <h3>How long</h3><p>We delete your made-up name and your work 90 days after your class was last used. A note on the screen reminds you. We keep the note of the computer address for longer, to keep our apps safe: up to 6 years.</p>
            <h3>What you can ask for</h3><p>You can ask to see what we keep, fix it, delete it or stop us using it. Ask your teacher or a grown-up to help you, or email privacy@mr-salih.org with your made-up name and your class. You can also complain to the Information Commissioner&rsquo;s Office at ico.org.uk/make-a-complaint.</p><p>MR-SALIH LTD, 43 Mount Pleasant, Swansea, SA1 6EQ.</p>
        </section>
        <script type="module" src="${url.resourcesPath}/js/dino-show-password.js"></script>
    </#if>
</@layout.registrationLayout>
