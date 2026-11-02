const puppeteer = require('puppeteer-core');
const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const https = require('https');
const readline = require('readline');

function isRealPdf(buf) {
    if (!buf || buf.length < 1024) return false;
    const header = buf.slice(0, 5).toString('ascii');
    if (header === '%PDF-') return true;
    for (let i = 0; i < Math.min(buf.length - 5, 1024); i++) {
        if (buf.slice(i, i + 5).toString('ascii') === '%PDF-') return true;
    }
    return false;
}

function isRealDoc(buf) {
    if (!buf || buf.length < 1024) return false;
    // PK\x03\x04 is .docx (ZIP), \xD0\xCF\x11\xE0 is .doc (OLE2)
    if (buf[0] === 0x50 && buf[1] === 0x4B && buf[2] === 0x03 && buf[3] === 0x04) return '.docx';
    if (buf[0] === 0xD0 && buf[1] === 0xCF && buf[2] === 0x11 && buf[3] === 0xE0) return '.doc';
    return null;
}

function cleanFileName(rawName) {
    const cleaned = (rawName || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_|_$/g, '');
    return cleaned.length > 1 ? cleaned : `Candidate_${Date.now()}`;
}

function downloadBuffer(url, cookieHeader, userAgent) {
    return new Promise((resolve) => {
        const timeout = setTimeout(() => resolve(null), 20000);
        const done = (val) => {
            clearTimeout(timeout);
            resolve(val);
        };

        const request = (targetUrl, redirects = 0) => {
            if (redirects > 8) return done(null);
            try {
                const req = https.get(targetUrl, {
                    headers: {
                        'Cookie': cookieHeader || '',
                        'User-Agent': userAgent || 'Mozilla/5.0',
                        'Referer': 'https://www.linkedin.com/',
                        'Accept': 'application/pdf,application/octet-stream,*/*'
                    }
                }, (res) => {
                    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                        const nextUrl = new URL(res.headers.location, targetUrl).href;
                        return request(nextUrl, redirects + 1);
                    }
                    const chunks = [];
                    res.on('data', d => chunks.push(d));
                    res.on('end', () => done(Buffer.concat(chunks)));
                    res.on('error', () => done(null));
                });
                req.on('error', () => done(null));
            } catch (e) {
                done(null);
            }
        };
        request(url);
    });
}

(async () => {
    const chromePaths = [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(os.homedir(), 'AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'),
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ];
    const executablePath = chromePaths.find(p => fs.existsSync(p)) || chromePaths[0];

    const browser = await puppeteer.launch({ 
        headless: false, 
        executablePath: executablePath,
        defaultViewport: null,
        protocolTimeout: 600000,
        args: [
            '--start-maximized',
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows',
            '--disable-renderer-backgrounding',
            '--disable-ipc-flooding-protection',
            '--safebrowsing-disable-download-protection'
        ]
    });

    const downloadPath = path.join(os.homedir(), 'Downloads');
    await fs.ensureDir(downloadPath);

    try {
        const existingFiles = fs.readdirSync(downloadPath);
        for (const f of existingFiles) {
            if (/^\d{10,16}\.pdf$/i.test(f)) {
                fs.unlinkSync(path.join(downloadPath, f));
            }
        }
    } catch (e) {}

    const pages = await browser.pages();
    let page = pages[0] || await browser.newPage();
    page.setDefaultTimeout(60000);

    const browserClient = await browser.target().createCDPSession().catch(() => null);
    if (browserClient) {
        await browserClient.send('Browser.setDownloadBehavior', {
            behavior: 'allow',
            downloadPath: downloadPath,
            eventsEnabled: true
        }).catch(() => {});
    }

    let validPdfBuffer = null;
    let validDocBuffer = null;
    let validDocExt = '.pdf';
    let extractedCdnUrls = new Set();
    let captureActive = false;
    const attachedPages = new WeakSet();

    const inspectPayloadForPdfOrUrls = async (buf, url) => {
        if (!captureActive || !buf) return;
        if (isRealPdf(buf)) {
            validPdfBuffer = buf;
            return;
        }
        const docExt = isRealDoc(buf);
        if (docExt && (url.includes('dms') || url.includes('licdn') || url.includes('ambry'))) {
            validDocBuffer = buf;
            validDocExt = docExt;
            return;
        }
        if (buf.length < 150000 && (url.includes('dms') || url.includes('document') || url.includes('licdn') || url.includes('voyager') || url.includes('hiring'))) {
            const text = buf.toString('utf8');
            const matches = text.match(/https?:\/\/[^\s"'<>\\]+/g) || [];
            for (let m of matches) {
                m = m.replace(/\\u0026/g, '&').replace(/\\+/g, '');
                if (m.includes('licdn.com') || m.includes('dms') || m.includes('document') || m.includes('pdf') || m.includes('ambry')) {
                    extractedCdnUrls.add(m);
                }
            }
        }
    };

    const attachListeners = async (targetPage) => {
        if (!targetPage || attachedPages.has(targetPage)) return;
        attachedPages.add(targetPage);

        try {
            const client = await targetPage.target().createCDPSession();
            await client.send('Page.setDownloadBehavior', {
                behavior: 'allow',
                downloadPath: downloadPath,
            }).catch(() => {});
        } catch (e) {}

        targetPage.on('request', (req) => {
            if (!captureActive) return;
            const u = req.url();
            if (u.includes('media.licdn.com/dms') || u.includes('ambry') || u.includes('.pdf') || u.includes('.docx')) {
                extractedCdnUrls.add(u);
            }
        });

        targetPage.on('response', async (res) => {
            if (!captureActive) return;
            try {
                const url = res.url();
                const ct = (res.headers()['content-type'] || '').toLowerCase();
                if (
                    url.includes('dms') ||
                    url.includes('document') ||
                    url.includes('.pdf') ||
                    url.includes('media.licdn.com') ||
                    url.includes('ambry') ||
                    url.includes('voyager') ||
                    ct.includes('pdf') ||
                    ct.includes('octet-stream') ||
                    ct.includes('word')
                ) {
                    const buf = await res.buffer().catch(() => null);
                    await inspectPayloadForPdfOrUrls(buf, url);
                }
            } catch (e) {}
        });
    };

    await attachListeners(page);

    browser.on('targetcreated', async (target) => {
        const tUrl = target.url();
        if (captureActive && tUrl && (tUrl.includes('dms') || tUrl.includes('document') || tUrl.includes('.pdf') || tUrl.includes('licdn'))) {
            extractedCdnUrls.add(tUrl);
        }
        if (target.type() === 'page' || target.type() === 'iframe' || target.type() === 'other') {
            try {
                const p = await target.page();
                if (p) await attachListeners(p);
            } catch (e) {}
        }
    });

    console.log('Opening LinkedIn...');
    await page.goto('https://www.linkedin.com/login', { waitUntil: 'networkidle2' });

    console.log('\n======================================================');
    console.log('ACTION REQUIRED: Log into LinkedIn.');
    console.log('Navigate to Jobs -> Manage job posts -> Click a job role -> Applicants tab.');
    console.log('======================================================\n');

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    await new Promise(resolve => {
        const ask = () => {
            rl.question('Type "go" and press ENTER once you can see the split-screen applicant list: ', (ans) => {
                if (ans.trim().toLowerCase() === 'go') {
                    rl.close();
                    resolve();
                } else {
                    ask();
                }
            });
        };
        ask();
    });

    try {
        console.log('>>> RUNNING V71 UNIVERSAL RESUME DOWNLOADER <<<');
        await new Promise(r => setTimeout(r, 1500));

        const allOpenPages = await browser.pages();
        for (const p of allOpenPages) {
            await attachListeners(p);
            const u = p.url();
            if (u.includes('/hiring/') || u.includes('applicants')) {
                page = p;
            }
        }

        const pageClient = await page.target().createCDPSession();
        await pageClient.send('Page.setDownloadBehavior', {
            behavior: 'allow',
            downloadPath: downloadPath,
        }).catch(() => {});
        await pageClient.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
        await pageClient.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});

        const processedNames = new Set();
        let totalProcessed = 0;

        while (true) {
            try {
                captureActive = false;

                await pageClient.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
                await pageClient.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});

                const openTabs = await browser.pages();
                for (const p of openTabs) {
                    if (p !== page) {
                        await p.close().catch(() => {});
                    }
                }

                if (page.url().includes('/dms/') || page.url().includes('document')) {
                    await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
                    await new Promise(r => setTimeout(r, 2500));
                }

                await page.keyboard.press('Escape').catch(() => {});
                await new Promise(r => setTimeout(r, 300));
                await page.evaluate(() => {
                    const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
                    for (const b of btns) {
                        const label = (b.getAttribute('aria-label') || '').toLowerCase();
                        const r = b.getBoundingClientRect();
                        if (r.width > 0 && !(b.textContent || '').includes('Download')) {
                            if (label.includes('dismiss') || label.includes('close') || b.classList.contains('artdeco-modal__dismiss')) {
                                b.click();
                            }
                        }
                    }
                    const backdrop = document.querySelector('.artdeco-modal-overlay, [data-test-modal-container]');
                    if (backdrop) backdrop.click();
                }).catch(() => {});
                await new Promise(r => setTimeout(r, 400));

                const doneListJson = JSON.stringify(Array.from(processedNames));
                const candidateInfo = await page.evaluate((doneJson) => {
                    const doneSet = new Set(JSON.parse(doneJson));
                    const splitX = Math.max(window.innerWidth * 0.48, 520);

                    const rawElements = Array.from(document.querySelectorAll(
                        'p span[aria-hidden="true"], .hiring-applicants__list-item .artdeco-entity-lockup__title span[aria-hidden="true"], .artdeco-entity-lockup__title strong, a[href*="/hiring/applicants/"] span[aria-hidden="true"]'
                    ));

                    const spans = rawElements.filter(s => {
                        const r = s.getBoundingClientRect();
                        const txt = (s.textContent || '').replace(/\s+/g, ' ').trim();
                        const isMetadata = /^\d+\/\d+$/.test(txt) || 
                                           txt === 'Must-have' || 
                                           txt === 'Preferred' || 
                                           txt.includes('fit') || 
                                           txt.startsWith('Applied ') || 
                                           txt.includes('others') || 
                                           txt.includes('Review') || 
                                           txt.includes('In Review') ||
                                           txt.includes('Auto-rejected') ||
                                           txt.includes('1st') || txt.includes('2nd') || txt.includes('3rd') ||
                                           /^\d+$/.test(txt);
                        return r.width > 0 && r.top > 70 && r.left < splitX && !isMetadata && txt.length > 2;
                    });

                    for (const span of spans) {
                        const name = span.textContent.replace(/\s+/g, ' ').trim();
                        if (!doneSet.has(name)) {
                            const card = span.closest('a, li, div[role="button"], div[tabindex]') || span.parentElement.parentElement;
                            card.scrollIntoView({ behavior: 'instant', block: 'center' });
                            return { found: true, name: name };
                        }
                    }

                    const allEls = document.querySelectorAll('*');
                    for (const el of allEls) {
                        const r = el.getBoundingClientRect();
                        if (r.left < splitX && r.width > 180 && el.scrollHeight > el.clientHeight) {
                            el.scrollTop = el.scrollHeight;
                        }
                    }
                    if (spans.length > 0) {
                        spans[spans.length - 1].scrollIntoView({ behavior: 'instant', block: 'end' });
                        return { found: false, scrollMore: true };
                    }

                    return { found: false, scrollMore: false };
                }, doneListJson);

                if (!candidateInfo.found) {
                    await page.evaluate(() => {
                        const splitX = Math.max(window.innerWidth * 0.48, 520);
                        const allEls = document.querySelectorAll('*');
                        for (const el of allEls) {
                            const r = el.getBoundingClientRect();
                            if (r.left < splitX && r.width > 180 && el.scrollHeight > el.clientHeight) {
                                el.scrollTop = el.scrollHeight;
                            }
                        }
                    });
                    await new Promise(r => setTimeout(r, 1500));

                    const movedToNextPage = await page.evaluate(() => {
                        const splitX = Math.max(window.innerWidth * 0.52, 580);
                        const allEls = document.querySelectorAll('*');
                        for (const el of allEls) {
                            const r = el.getBoundingClientRect();
                            if (r.left < splitX && r.width > 180 && el.scrollHeight > el.clientHeight) {
                                el.scrollTop = el.scrollHeight;
                            }
                        }

                        const activeNumEl = document.querySelector('.artdeco-pagination__indicator--number.active button, button[aria-current="true"], li.active button');
                        let nextTargetNum = '2';
                        if (activeNumEl) {
                            const currentNum = parseInt(activeNumEl.textContent.trim(), 10);
                            if (!isNaN(currentNum)) {
                                nextTargetNum = String(currentNum + 1);
                            }
                        }

                        const paginationButtons = Array.from(document.querySelectorAll('button, a, li')).filter(el => {
                            const txt = (el.textContent || '').trim();
                            const r = el.getBoundingClientRect();
                            const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                            return r.width > 0 && r.left < splitX && (txt === nextTargetNum || aria.includes('next') || txt === 'Next');
                        });

                        if (paginationButtons.length > 0) {
                            const btn = paginationButtons[0].querySelector('button') || paginationButtons[0];
                            btn.scrollIntoView({ behavior: 'instant', block: 'center' });
                            btn.click();
                            return nextTargetNum;
                        }

                        return null;
                    });

                    if (movedToNextPage) {
                        console.log(`\n=== Automatically moving to Page (${movedToNextPage}) ===`);
                        await new Promise(r => setTimeout(r, 6000));
                        continue;
                    }

                    console.log('\n======================================================');
                    console.log(`SUCCESS! Finished processing all applicants across all pages (${totalProcessed} total).`);
                    console.log('======================================================');
                    break;
                }

                const candidateName = candidateInfo.name;
                processedNames.add(candidateName);
                totalProcessed++;

                const sanitizedName = cleanFileName(candidateName);
                const finalPath = path.join(downloadPath, `${sanitizedName}.pdf`);

                if (fs.existsSync(finalPath)) {
                    try {
                        const existingStat = fs.statSync(finalPath);
                        if (existingStat.size > 2048) {
                            const existingBuf = fs.readFileSync(finalPath);
                            if (isRealPdf(existingBuf)) {
                                console.log(`Skipping candidate #${totalProcessed}: ${candidateName} (Already downloaded)`);
                                continue;
                            }
                        }
                    } catch (e) {}
                }

                console.log(`\nProcessing candidate #${totalProcessed}: ${candidateName}`);

                validPdfBuffer = null;
                validDocBuffer = null;
                extractedCdnUrls.clear();
                captureActive = true;

                const leftClickCoords = await page.evaluate((targetName) => {
                    const splitX = Math.max(window.innerWidth * 0.48, 520);
                    const rawElements = Array.from(document.querySelectorAll(
                        'p span[aria-hidden="true"], .hiring-applicants__list-item .artdeco-entity-lockup__title span[aria-hidden="true"], .artdeco-entity-lockup__title strong, a[href*="/hiring/applicants/"] span[aria-hidden="true"]'
                    ));
                    const spans = rawElements.filter(s => {
                        const r = s.getBoundingClientRect();
                        return r.width > 0 && r.left < splitX && s.textContent.replace(/\s+/g, ' ').trim() === targetName;
                    });
                    if (spans.length > 0) {
                        const span = spans[0];
                        const card = span.closest('a, li, div[role="button"], div[tabindex]') || span.parentElement;
                        card.click();
                        const r = span.getBoundingClientRect();
                        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
                    }
                    return null;
                }, candidateName);

                if (leftClickCoords) {
                    await page.mouse.click(leftClickCoords.x, leftClickCoords.y).catch(() => {});
                }

                await new Promise(r => setTimeout(r, 3000));

                let resumeCoords = { found: false };
                for (let attempt = 0; attempt < 12; attempt++) {
                    await page.evaluate(() => {
                        const allEls = document.querySelectorAll('*');
                        for (const el of allEls) {
                            const r = el.getBoundingClientRect();
                            if (r.left > 250 && el.scrollTop > 0) {
                                el.scrollTop = 0;
                            }
                        }
                    }).catch(() => {});

                    await page.mouse.move(750, 300).catch(() => {});
                    await page.mouse.wheel({ deltaY: -1500 }).catch(() => {});
                    await new Promise(r => setTimeout(r, 300));

                    resumeCoords = await page.evaluate(() => {
                        const minRightX = Math.min(window.innerWidth * 0.28, 340);
                        const candidates = Array.from(document.querySelectorAll('a, button, [role="button"], span'));
                        const resumeEl = candidates.find(el => {
                            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
                            const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                            const r = el.getBoundingClientRect();
                            const isResumeBtn = (txt === 'Resume' || txt.startsWith('Resume') || aria.includes('resume') || aria.includes('download')) &&
                                                !txt.includes('screening') &&
                                                txt.length < 35;
                            return isResumeBtn && r.width > 0 && r.height > 0 && r.left > minRightX;
                        });

                        if (resumeEl) {
                            const clickable = resumeEl.closest('a, button, [role="button"]') || resumeEl;
                            clickable.scrollIntoView({ behavior: 'instant', block: 'center' });
                            const r = clickable.getBoundingClientRect();
                            const directHref = clickable.href || clickable.getAttribute('href') || clickable.getAttribute('data-url') || '';
                            const allRightLinks = Array.from(document.querySelectorAll('a[href]'))
                                .filter(a => a.getBoundingClientRect().left > minRightX)
                                .map(a => a.href)
                                .filter(h => h.includes('dms') || h.includes('licdn') || h.includes('ambry') || h.includes('pdf') || h.includes(' resume'));
                            return {
                                found: true,
                                x: r.left + r.width / 2,
                                y: r.top + r.height / 2,
                                href: directHref,
                                extraLinks: allRightLinks
                            };
                        }
                        return { found: false };
                    }).catch(() => ({ found: false }));

                    if (resumeCoords.found) break;
                    await new Promise(r => setTimeout(r, 300));
                }

                if (resumeCoords.found) {
                    if (resumeCoords.href && resumeCoords.href.startsWith('http')) {
                        extractedCdnUrls.add(resumeCoords.href);
                    }
                    if (Array.isArray(resumeCoords.extraLinks)) {
                        for (const l of resumeCoords.extraLinks) extractedCdnUrls.add(l);
                    }

                    const filesBefore = new Set(fs.readdirSync(downloadPath));
                    const downloadStartTime = Date.now();
                    console.log('-> Clicking Resume button...');
                    
                    await page.evaluate(() => {
                        const minRightX = Math.min(window.innerWidth * 0.28, 340);
                        const candidates = Array.from(document.querySelectorAll('a, button, [role="button"], span'));
                        const resumeEl = candidates.find(el => {
                            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
                            const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                            const r = el.getBoundingClientRect();
                            return (txt === 'Resume' || txt.startsWith('Resume') || aria.includes('resume')) && !txt.includes('screening') && txt.length < 35 && r.width > 0 && r.left > minRightX;
                        });
                        if (resumeEl) {
                            const clickable = resumeEl.closest('a, button, [role="button"]') || resumeEl;
                            clickable.click();
                        }
                    }).catch(() => {});
                    await page.mouse.click(resumeCoords.x, resumeCoords.y).catch(() => {});

                    await new Promise(r => setTimeout(r, 4000));

                    const allPages = await browser.pages();
                    for (const p of allPages) await attachListeners(p);
                    const activeTargetPage = allPages.find(p => p.url().includes('/dms/') || p.url().includes('.pdf') || p.url().includes('licdn')) || page;

                    if (activeTargetPage !== page && activeTargetPage.url().startsWith('http')) {
                        extractedCdnUrls.add(activeTargetPage.url());
                    }

                    const needNativeClick = !validPdfBuffer && !validDocBuffer;
                    for (const frame of activeTargetPage.frames()) {
                        try {
                            const fUrl = frame.url();
                            if (fUrl && (fUrl.includes('dms') || fUrl.includes('licdn') || fUrl.includes('pdf') || fUrl.includes('ambry'))) {
                                extractedCdnUrls.add(fUrl);
                            }
                            const frameUrls = await frame.evaluate((shouldClick) => {
                                const found = [];
                                const walk = (root) => {
                                    const els = root.querySelectorAll ? root.querySelectorAll('*') : [];
                                    for (const el of els) {
                                        if (el.src && el.src.startsWith('http')) found.push(el.src);
                                        if (el.href && el.href.startsWith('http')) found.push(el.href);
                                        if (el.data && el.data.startsWith('http')) found.push(el.data);

                                        if (shouldClick) {
                                            const label = ((el.getAttribute && el.getAttribute('aria-label')) || el.title || el.id || '').toLowerCase();
                                            const txt = (el.textContent || '').trim().toLowerCase();
                                            if (label.includes('download') || label === 'save' || txt === 'download') {
                                                if (typeof el.click === 'function') el.click();
                                            }
                                        }
                                        if (el.shadowRoot) walk(el.shadowRoot);
                                    }
                                };
                                walk(document);
                                return found;
                            }, needNativeClick).catch(() => []);

                            for (const u of frameUrls) {
                                if (u.includes('dms') || u.includes('licdn') || u.includes('pdf') || u.includes('ambry')) {
                                    extractedCdnUrls.add(u);
                                }
                            }
                        } catch (e) {}
                    }

                    if (!validPdfBuffer && !validDocBuffer && extractedCdnUrls.size > 0) {
                        const cookies = await activeTargetPage.cookies().catch(() => []);
                        const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');
                        const ua = await activeTargetPage.evaluate(() => navigator.userAgent).catch(() => 'Mozilla/5.0');

                        for (const candidateUrl of Array.from(extractedCdnUrls)) {
                            if (validPdfBuffer || validDocBuffer) break;
                            const buf = await downloadBuffer(candidateUrl, cookieHeader, ua);
                            if (buf) {
                                if (isRealPdf(buf)) {
                                    validPdfBuffer = buf;
                                    break;
                                }
                                const dExt = isRealDoc(buf);
                                if (dExt) {
                                    validDocBuffer = buf;
                                    validDocExt = dExt;
                                    break;
                                }
                                await inspectPayloadForPdfOrUrls(buf, candidateUrl);
                            }
                        }

                        if (!validPdfBuffer && !validDocBuffer) {
                            for (const candidateUrl of Array.from(extractedCdnUrls)) {
                                const buf = await downloadBuffer(candidateUrl, cookieHeader, ua);
                                if (isRealPdf(buf)) {
                                    validPdfBuffer = buf;
                                    break;
                                }
                                const dExt = isRealDoc(buf);
                                if (dExt) {
                                    validDocBuffer = buf;
                                    validDocExt = dExt;
                                    break;
                                }
                            }
                        }
                    }

                    captureActive = false;
                    let savedSuccess = false;

                    if (validPdfBuffer && isRealPdf(validPdfBuffer)) {
                        fs.writeFileSync(finalPath, validPdfBuffer);
                        const sizeKb = Math.round(validPdfBuffer.length / 1024);
                        console.log(`-> SUCCESS! Saved verified PDF: ${sanitizedName}.pdf (${sizeKb} KB)`);
                        savedSuccess = true;
                    } else if (validDocBuffer) {
                        const docPath = path.join(downloadPath, `${sanitizedName}${validDocExt}`);
                        fs.writeFileSync(docPath, validDocBuffer);
                        const sizeKb = Math.round(validDocBuffer.length / 1024);
                        console.log(`-> SUCCESS! Saved verified Resume: ${sanitizedName}${validDocExt} (${sizeKb} KB)`);
                        savedSuccess = true;
                    } else {
                        for (let waitStep = 0; waitStep < 30; waitStep++) {
                            await new Promise(r => setTimeout(r, 500));
                            try {
                                const currentFiles = fs.readdirSync(downloadPath);
                                const isDownloading = currentFiles.some(f => f.endsWith('.crdownload') || f.endsWith('.tmp'));

                                const newCompletedFiles = currentFiles
                                    .filter(f => !filesBefore.has(f) && !f.endsWith('.crdownload') && !f.endsWith('.tmp') && !f.startsWith('.'))
                                    .map(file => {
                                        const full = path.join(downloadPath, file);
                                        const stat = fs.statSync(full);
                                        return { name: file, full, time: stat.mtime.getTime(), size: stat.size };
                                    })
                                    .filter(f => f.size > 512 && f.time >= downloadStartTime - 3000)
                                    .sort((a, b) => b.time - a.time);

                                if (newCompletedFiles.length > 0) {
                                    const latestFile = newCompletedFiles[0];
                                    const ext = path.extname(latestFile.name) || '.pdf';
                                    const targetPathWithExt = path.join(downloadPath, `${sanitizedName}${ext}`);
                                    if (latestFile.full !== targetPathWithExt) {
                                        if (fs.existsSync(targetPathWithExt)) fs.unlinkSync(targetPathWithExt);
                                        fs.renameSync(latestFile.full, targetPathWithExt);
                                    }
                                    const sizeKb = Math.round(latestFile.size / 1024);
                                    console.log(`-> SUCCESS! Saved native resume: ${sanitizedName}${ext} (${sizeKb} KB)`);
                                    savedSuccess = true;
                                    break;
                                }

                                if (!isDownloading && waitStep >= 10) break;
                            } catch (err) {}
                        }
                    }

                    await new Promise(r => setTimeout(r, 400));
                    try {
                        const filesAfter = fs.readdirSync(downloadPath);
                        for (const f of filesAfter) {
                            const full = path.join(downloadPath, f);
                            const isTargetFile = f.startsWith(sanitizedName + '.');
                            if (!filesBefore.has(f) && !isTargetFile) {
                                if (!savedSuccess && !f.endsWith('.crdownload') && !f.endsWith('.tmp')) {
                                    const ext = path.extname(f) || '.pdf';
                                    const rescuePath = path.join(downloadPath, `${sanitizedName}${ext}`);
                                    if (fs.existsSync(rescuePath)) fs.unlinkSync(rescuePath);
                                    fs.renameSync(full, rescuePath);
                                    const sizeKb = Math.round(fs.statSync(rescuePath).size / 1024);
                                    console.log(`-> SUCCESS! Rescued and renamed native file: ${sanitizedName}${ext} (${sizeKb} KB)`);
                                    savedSuccess = true;
                                } else {
                                    try { fs.unlinkSync(full); } catch (e) {}
                                }
                            } else if (/^\d{10,16}\.pdf$/i.test(f)) {
                                try { fs.unlinkSync(full); } catch (e) {}
                            }
                        }
                    } catch (e) {}

                    if (!savedSuccess) {
                        console.log(`-> Could not extract binary PDF for ${candidateName}.`);
                    }

                    const currentPages = await browser.pages();
                    for (const p of currentPages) {
                        if (p !== page) {
                            await p.close().catch(() => {});
                        }
                    }

                    if (page.url().includes('/dms/') || page.url().includes('document')) {
                        await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
                        await new Promise(r => setTimeout(r, 2000));
                    } else {
                        await page.keyboard.press('Escape').catch(() => {});
                        await new Promise(r => setTimeout(r, 500));
                    }

                } else {
                    console.log('-> No attached resume for this candidate. Skipping.');
                }

            } catch (candidateErr) {
                console.log(`-> Recovering from minor glitch (${candidateErr.message}) and continuing...`);
                await new Promise(r => setTimeout(r, 2000));
            }
        }

    } catch (error) {
        console.error('An error occurred:', error.message);
    }

    console.log('\nProcess complete. Browser will stay open.');
})();