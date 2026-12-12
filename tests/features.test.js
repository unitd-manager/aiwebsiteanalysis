import test from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
import { issueFingerprint, classifyIssues } from '../server/issues.js';
import { backupOverdue, backupGraceHours } from '../server/backups.js';
import { expiredEventDates } from '../server/pages.js';
import { deliverAlert, alertRecipients, setMailTransportForTests } from '../server/notify.js';
import { setSettingsCacheForTests } from '../server/settings.js';

test('issue fingerprints ignore which page the crawler saw first and AI wording', () => {
  const a = { type: 'broken_link', page_url: 'https://s.com/a', detail: 'Broken link (HTTP 404)', evidence: 'https://x.com/dead' };
  const b = { ...a, page_url: 'https://s.com/b', detail: 'Broken link (HTTP 404) (on 3 pages)' };
  assert.equal(issueFingerprint(a), issueFingerprint(b));
  const ai1 = { type: 'outdated_banner', page_url: 'https://s.com/', detail: 'AI: Webinar passed, remove it', evidence: 'Webinar: Secure AI Agents' };
  const ai2 = { ...ai1, type: 'expired_date', detail: 'AI: The webinar already happened' };
  assert.equal(issueFingerprint(ai1), issueFingerprint(ai2), 'same quote = same issue');
  assert.notEqual(issueFingerprint({ type: 'page_error', page_url: 'https://s.com/x', detail: 'HTTP 500' }), issueFingerprint({ type: 'page_error', page_url: 'https://s.com/y', detail: 'HTTP 500' }));
});

test('daily scans flag only new issues; ignored stay quiet; fixed ones come back if still there', () => {
  const link = { type: 'broken_link', page_url: 'https://s.com/', detail: 'Broken', evidence: 'https://x.com/1' };
  const known = { ...link, evidence: 'https://x.com/2' };
  const ignored = { ...link, evidence: 'https://x.com/3' };
  const fixed = { ...link, evidence: 'https://x.com/4' };
  const prev = new Set([issueFingerprint(known), issueFingerprint(fixed)]);
  const statuses = new Map([[issueFingerprint(ignored), 'ignored'], [issueFingerprint(fixed), 'fixed']]);
  const { issues, reopened } = classifyIssues([link, known, ignored, fixed], prev, statuses);
  const by = (e) => issues.find((i) => i.evidence === e);
  assert.equal(by('https://x.com/1').is_new, 1, 'never seen before');
  assert.equal(by('https://x.com/2').is_new, 0, 'seen yesterday');
  assert.equal(by('https://x.com/3').ignored, true);
  assert.equal(by('https://x.com/4').reopened, true);
  assert.deepEqual(reopened, [issueFingerprint(fixed)]);
});

test('backup is overdue only after the interval plus grace', () => {
  const last = new Date('2026-11-25T00:00:00Z');
  const site = { backup_expected_hours: 24, last_backup_at: last };
  assert.equal(backupGraceHours(24), 2);
  assert.equal(backupGraceHours(2), 1);
  assert.equal(backupOverdue(site, new Date('2026-11-26T01:00:00Z')).overdue, false, '25h: within grace');
  assert.equal(backupOverdue(site, new Date('2026-11-26T03:00:00Z')).overdue, true, '27h: overdue');
  assert.equal(backupOverdue({ backup_expected_hours: null, last_backup_at: last }, new Date('2027-01-01')).overdue, false, 'monitoring off');
  assert.equal(backupOverdue({ backup_expected_hours: 24, backup_since: last }, new Date('2026-11-27T00:00:00Z')).overdue, true, 'never checked in');
});

test('dates without a year are caught on event banners (the October 26th webinar case)', () => {
  const now = new Date('2026-11-26T00:00:00Z');
  const banner = 'Webinar: Building Secure AI Agents for the Enterprise\nOctober 26th | 11:00 AM EDT\nRegister now';
  const found = expiredEventDates(banner, now);
  assert.equal(found.length, 1);
  assert.equal(found[0].yearless, true);
  assert.equal(found[0].date.toISOString().slice(0, 10), '2026-10-26');
  // Upcoming, far past (= probably next year), dated with a year, and lowercase "may" are not flagged as year-less.
  assert.equal(expiredEventDates('Upcoming webinar: December 10th', now).length, 0);
  assert.equal(expiredEventDates('Annual summit: January 15th', now).length, 0);
  assert.equal(expiredEventDates('Webinar: you may 5 times register', now).length, 0);
  assert.equal(expiredEventDates('Webinar on October 26, 2026', now).filter((d) => d.yearless).length, 0);
});

test('alerts go to the team (and client only when opted in), by email and WhatsApp', async () => {
  setSettingsCacheForTests({ team_email: 'web@agency.test', team_whatsapp: '+91 98765 43210', brand_name: 'AcmeGuard' });
  const site = { id: 1, alert_client: 0, client_email: 'boss@client.test', client_whatsapp: '+919000000000' };
  assert.deepEqual(alertRecipients(site), { emails: ['web@agency.test'], phones: ['+919876543210'] });
  assert.deepEqual(alertRecipients({ ...site, alert_client: 1 }).emails, ['web@agency.test', 'boss@client.test']);
  assert.deepEqual(alertRecipients({ ...site, alert_client: 1 }, false).emails, ['web@agency.test'], 'scan alerts are team-only');

  // Email: capture with nodemailer's JSON transport. WhatsApp: capture the Twilio API call.
  const sent = [];
  const jsonTransport = nodemailer.createTransport({ jsonTransport: true });
  setMailTransportForTests({ sendMail: async (m) => { sent.push(m); return jsonTransport.sendMail(m); } });
  const calls = [];
  const realFetch = globalThis.fetch;
  Object.assign(process.env, { WHATSAPP_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC123', TWILIO_AUTH_TOKEN: 'tok', TWILIO_WHATSAPP_FROM: 'whatsapp:+14155238886' });
  globalThis.fetch = async (url, init) => { calls.push({ url, body: String(init.body) }); return new Response('{}', { status: 201 }); };
  try {
    const result = await deliverAlert({ emails: ['web@agency.test'], phones: ['+919876543210'], subject: 'Site DOWN', message: 'acme.com failed 2 checks' });
    assert.deepEqual(result.delivered.sort(), ['email', 'whatsapp']);
    assert.deepEqual(result.errors, []);
    assert.equal(sent[0].subject, '[AcmeGuard] Site DOWN');
    assert.equal(sent[0].to, 'web@agency.test');
    assert.match(calls[0].url, /api\.twilio\.com\/2010-04-01\/Accounts\/AC123\/Messages\.json/);
    const form = new URLSearchParams(calls[0].body);
    assert.equal(form.get('To'), 'whatsapp:+919876543210');
    assert.match(form.get('Body'), /Site DOWN[\s\S]*failed 2 checks/);

    // A provider error is reported, not thrown, and email still goes out.
    globalThis.fetch = async () => new Response('Authenticate', { status: 401 });
    const bad = await deliverAlert({ emails: ['web@agency.test'], phones: ['+919876543210'], subject: 'x', message: 'y' });
    assert.deepEqual(bad.delivered, ['email']);
    assert.match(bad.errors[0], /Twilio WhatsApp failed: HTTP 401/);
  } finally {
    globalThis.fetch = realFetch;
    setMailTransportForTests(null);
    for (const k of ['WHATSAPP_PROVIDER', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_WHATSAPP_FROM']) delete process.env[k];
  }
});

test('monthly report renders as a multi-page PDF, even with emoji and long issue lists', async () => {
  const { renderReportPdf, reportFileName } = await import('../server/reportPdf.js');
  setSettingsCacheForTests({ brand_name: 'Test Agency 🛡️', brand_color: '#1d4ed8' });
  const site = { name: 'example.com', url: 'https://www.example.com/', backup_expected_hours: 24, last_backup_at: new Date(), last_backup_status: 'ok' };
  const issues = Array.from({ length: 25 }, (_, i) => ({ severity: ['high', 'medium', 'low'][i % 3], detail: `Broken link (HTTP 404) → https://example.com/a/very/long/path/${i} “quoted” ₹799 🎉`, page_url: `https://www.example.com/page-${i}` }));
  const pdf = await renderReportPdf({
    site, month: '2026-10', uptime: 99.512, checks: 8000, avgMs: 420,
    incidents: [{ started_at: new Date('2026-10-03T10:00:00Z'), resolved_at: new Date('2026-10-03T10:12:00Z'), cause: 'HTTP 502' }],
    downtimeMinutes: 12, scan: { summary: 'Found 25 issues across 40 pages.', started_at: new Date() }, issues,
    sslExpires: new Date(Date.now() + 10 * 86_400_000), domainExpires: null
  });
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  const pages = (pdf.toString('latin1').match(/\/Type \/Page\b/g) || []).length;
  assert.ok(pages >= 2, `expected 2+ pages, got ${pages}`);
  assert.equal(reportFileName(site, '2026-10'), 'example.com-2026-10-health-report.pdf');
  setSettingsCacheForTests({});
});

test('broken links record their text, where they sit, and every page they are on', async () => {
  const { extractLinkDetails } = await import('../server/pages.js');
  const { dedupeIssues } = await import('../server/scanAgent.js');
  const html = `<header><nav><a href="/about">About&nbsp;us</a></nav></header>
    <main><h2>Latest <b>news</b></h2><p>Intro</p><a href="https://admin.example.com/newsroom/award/">Read more</a>
    <a href="/pic"><img src="x.png" alt="Award photo"></a><a href="/icon"><i class="fa"></i></a></main>
    <div class="site-footer"><a href="/privacy#top">Privacy</a></div><script src="/app.js"></script>`;
  const d = extractLinkDetails(html, 'https://www.example.com/page');
  assert.deepEqual(d['https://www.example.com/about'], { text: 'About us', where: 'In the menu' });
  assert.deepEqual(d['https://admin.example.com/newsroom/award/'], { text: 'Read more', where: 'Under the heading "Latest news"' });
  assert.equal(d['https://www.example.com/pic'].text, '(image: Award photo)');
  assert.equal(d['https://www.example.com/icon'].text, '(icon or empty link)');
  assert.deepEqual(d['https://www.example.com/privacy'], { text: 'Privacy', where: 'In the footer' });
  assert.equal(d['https://www.example.com/app.js'].where, 'Page code (not visible on the page)');

  const d2 = extractLinkDetails('<div class="card-header"><a href="/a">A</a></div><div class="x site-header"><a href="/b">B</a></div><main><a href="/m">M</a></main><div id="footer"><a href="/c">C</a></div>', 'https://e.com/');
  assert.equal(d2['https://e.com/a'].where, 'In the page body', '"card-header" is not the site header');
  assert.equal(d2['https://e.com/b'].where, 'In the header');
  assert.equal(d2['https://e.com/m'].where, 'In the page body');
  assert.equal(d2['https://e.com/c'].where, 'In the footer');

  const merged = dedupeIssues([
    { type: 'broken_image', severity: 'high', page_url: 'https://e.com/a', detail: 'Image missing', evidence: 'https://e.com/x.png' },
    { type: 'broken_image', severity: 'high', page_url: 'https://e.com/b', detail: 'Image missing', evidence: 'https://e.com/x.png' },
    { type: 'broken_link', severity: 'high', page_url: 'https://e.com/a', found_on: ['https://e.com/a', 'https://e.com/c'], detail: 'Broken link (HTTP 404)', evidence: 'https://e.com/gone', link_text: 'Gone' }
  ]);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0].found_on, ['https://e.com/a', 'https://e.com/b']);
  assert.equal(merged[0].detail, 'Image missing (on 2 pages)');
  assert.equal(merged[1].detail, 'Broken link (HTTP 404) (on 2 pages)');
  assert.equal(merged[1].link_text, 'Gone');
});

test('a scan during an outage is marked unreachable; 404s and a few timeouts are not', async () => {
  const { unreachableReason } = await import('../server/scanAgent.js');
  const timeout = (n) => Array.from({ length: n }, (_, i) => ({ type: 'page_error', page_url: `https://x.test/${i}`, detail: 'Page could not load: No response within 20s' }));
  assert.match(unreachableReason(timeout(1), 0), /^Site was unreachable.*1 of 1 pages.*No response within 20s/);
  assert.match(unreachableReason(timeout(43), 42), /43 of 85 pages/);
  assert.equal(unreachableReason(timeout(2), 40), null);
  assert.equal(unreachableReason(timeout(5), 40), null);
  const notFound = Array.from({ length: 30 }, () => ({ type: 'page_error', page_url: 'https://x.test/a', detail: 'Page returns HTTP 404' }));
  assert.equal(unreachableReason(notFound, 10), null);
  assert.equal(unreachableReason([], 0), null);
});

test('SEO tags and links that point to the wrong site are found', async () => {
  const { seoProblems, backendHost, malformedLinkReason } = await import('../server/pages.js');
  const site = 'https://www.qbotica.com/';
  const bad = `<html><head><title>AI Agents</title><meta name="description" content="x">
    <link rel="canonical" href="https://admin.qbotica.com/services/ai-agents/"/>
    <meta property="og:url" content="https://admin.qbotica.com/services/ai-agents/"/></head><body></body></html>`;
  const found = seoProblems(bad, site);
  assert.equal(found.length, 2);
  assert.match(found[0].detail, /admin\.qbotica\.com, not qbotica\.com \(canonical/);
  assert.match(found[1].detail, /og:url/);
  // Same site with or without www is fine; relative canonical is fine.
  const good = '<title>Home</title><meta name="description" content="Hi"><link rel="canonical" href="https://qbotica.com/"><meta property="og:url" content="/">';
  assert.deepEqual(seoProblems(good, site), []);
  const hidden = seoProblems('<meta name="robots" content="noindex, nofollow">', site).map((p) => p.evidence);
  assert.deepEqual(hidden, ['robots meta tag says noindex', 'page has no <title>', 'page has no meta description']);

  assert.equal(backendHost('https://admin.qbotica.com/newsroom/x/', site), 'admin.qbotica.com');
  assert.equal(backendHost('https://dev.qbotica.com/', site), 'dev.qbotica.com');
  assert.equal(backendHost('https://www.qbotica.com/about', site), null);
  assert.equal(backendHost('https://blog.qbotica.com/', site), null);
  assert.equal(backendHost('https://admin.other.com/', site), null);

  assert.match(malformedLinkReason('https://www.qbotica.comcase-studies/x', site), /Missing "\/" after qbotica\.com/);
  assert.match(malformedLinkReason('https://qbotica.comusecases/x', site), /Missing "\/"/);
  assert.match(malformedLinkReason('http://services/', site), /"services" looks like a page name/);
  assert.equal(malformedLinkReason('https://www.qbotica.com/case-studies', site), null);
  assert.equal(malformedLinkReason('https://qbotica.com.au/x', site), null);
});

test('a link that redirects to the back-end site is reported with its text and every page', async () => {
  const { backendRedirectIssue } = await import('../server/scanAgent.js');
  const i = backendRedirectIssue('https://www.qbotica.com/featured-uipath-partner', 'https://admin.qbotica.com/services/featured-uipath-partner/',
    [{ page: 'https://www.qbotica.com/', info: { text: 'A Certified and Featured UiPath Partner', where: 'In the footer' } }, { page: 'https://www.qbotica.com/about' }, { page: 'https://www.qbotica.com/' }],
    'https://www.qbotica.com/');
  assert.equal(i.type, 'wrong_link');
  assert.equal(i.link_text, 'A Certified and Featured UiPath Partner');
  assert.equal(i.location, 'In the footer');
  assert.deepEqual(i.found_on, ['https://www.qbotica.com/', 'https://www.qbotica.com/about']);
  assert.match(i.detail, /takes visitors to admin\.qbotica\.com \(the back-end site\).*redirects to https:\/\/admin\.qbotica\.com\/services/);
});

test('reads every page from the sitemap, following sitemap indexes and robots.txt', async () => {
  const { sitemapUrls } = await import('../server/scanAgent.js');
  const files = {
    'https://www.site.test/robots.txt': 'User-agent: *\nSitemap: https://www.site.test/sitemap_index.xml',
    'https://www.site.test/sitemap_index.xml': '<sitemapindex><sitemap><loc>https://www.site.test/post-sitemap.xml</loc></sitemap><sitemap><loc>https://www.site.test/page-sitemap.xml</loc></sitemap></sitemapindex>',
    'https://www.site.test/post-sitemap.xml': '<urlset><url><loc>https://www.site.test/blog/a/</loc></url><url><loc><![CDATA[https://www.site.test/blog/b/]]></loc></url></urlset>',
    'https://www.site.test/page-sitemap.xml': '<urlset><url><loc>https://www.site.test/about/</loc></url><url><loc>https://other.test/x/</loc></url><url><loc>https://www.site.test/file.pdf</loc></url></urlset>'
  };
  const urls = await sitemapUrls('https://www.site.test/', async (u) => files[u] || '');
  assert.deepEqual(urls.sort(), ['https://www.site.test/about/', 'https://www.site.test/blog/a/', 'https://www.site.test/blog/b/']);
});

test('no false alarms: embedded images, Gravatar d=404 avatars, dates in news articles', async () => {
  const { extractImages, isOptionalAvatar, isNewsArticle } = await import('../server/pages.js');
  const big = 'data:image/png;base64,' + 'A'.repeat(400);
  assert.equal(extractImages(`<img src="${big}" alt="logo">`, 'https://s.test/').emptyTags.length, 0);
  assert.equal(extractImages('<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">', 'https://s.test/').emptyTags.length, 1);
  assert.equal(extractImages('<img alt="x">', 'https://s.test/').emptyTags.length, 1);
  assert.ok(isOptionalAvatar('https://secure.gravatar.com/avatar/abc?s=240&d=404&r=g'));
  assert.ok(!isOptionalAvatar('https://secure.gravatar.com/avatar/abc?s=240&d=mm'));
  const av = extractImages('<img class="author-photo" src="https://secure.gravatar.com/avatar/abc?s=240&amp;d=404&amp;r=g" alt="admin"/>', 'https://s.test/');
  assert.equal(av.images.length, 0);
  assert.equal(av.emptyTags.length, 0);
  assert.ok(isNewsArticle('https://s.test/newsroom/we-won-an-award'));
  assert.ok(!isNewsArticle('https://s.test/newsroom'));
  assert.ok(!isNewsArticle('https://s.test/webinars/join-us'));
});
