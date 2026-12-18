const puppeteer = require('puppeteer-core');
const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const readline = require('readline');

function isRealPdf(buf) {
    if (!buf || buf.length < 1024) return false;
    const limit = Math.min(buf.length - 5, 1024);
    for (let i = 0; i <= limit; i++) {
        if (buf.slice(i, i + 5).toString('ascii') === '%PDF-') return true;
    }
    return false;
}

function isRealDoc(buf) {
    if (!buf || buf.length < 1024) return null;
    // .docx is a ZIP container containing Word XML entries
    if (buf[0] === 0x50 && buf[1] === 0x4B && buf[2] === 0x03 && buf[3] === 0x04) {
        const probe = buf.slice(0, Math.min(buf.length, 65536)).toString('latin1');
        if (probe.includes('word/') || probe.includes('[Content_Types].xml')) {
            return '.docx';
        }
        return null;
    }
    // Legacy .doc (OLE2 compound file)
    if (buf[0] === 0xD0 && buf[1] === 0xCF && buf[2] === 0x11 && buf[3] === 0xE0) {
        return '.doc';
    }
    return null;
}

function detectResumeExt(buf) {
    if (isRealPdf(buf)) return '.pdf';
    return isRealDoc(buf);
}

function getBufferHash(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeText(str) {
    return (str || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function cleanFileName(rawName) {
    const cleaned = (rawName || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 80)
        .replace(/_+$/, '');
    return cleaned.length > 1 ? cleaned : `Candidate_${Date.now()}`;
}

function namesMatch(headerText, rawTargetName) {
    const headerNorm = normalizeText(headerText);
    if (!headerNorm || !rawTargetName) return false;

    const isTruncated = /\.{2,}|…$/.test(rawTargetName.trim());
    const targetClean = normalizeText(rawTargetName.replace(/(\.{2,}|…)+$/g, ''));
    if (!targetClean) return false;

    if (targetClean.length >= 3 && headerNorm.includes(targetClean)) return true;
    const compactHeader = headerNorm.replace(/[^a-z0-9]/g, '');
    const compactTarget = targetClean.replace(/[^a-z0-9]/g, '');
    if (compactTarget.length >= 4 && compactHeader.includes(compactTarget)) return true;

    const headerTokens = headerNorm.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
    const targetTokens = targetClean.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length >= 2);
    if (targetTokens.length === 0) return false;

    const tokenMatches = (tok, idx) => {
        const isLast = idx === targetTokens.length - 1;
        if (isTruncated && isLast && tok.length >= 2) {
            return headerTokens.some(ht => ht.startsWith(tok));
        }
        return headerTokens.includes(tok);
    };

    if (targetTokens.length >= 2) {
        let hits = 0;
        for (let i = 0; i < targetTokens.length; i++) {
            if (tokenMatches(targetTokens[i], i)) hits++;
        }
        return hits >= 2;
    }

    const single = targetTokens[0];
    if (single.length < 3) return false;
    return tokenMatches(single, 0);
}

function isLikelyResumeUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    const u = rawUrl.toLowerCase();
    if (!u.startsWith('http://') && !u.startsWith('https://') && !u.startsWith('blob:')) return false;

    if (
        u.includes('/dms/image') ||
        u.includes('/dms/prv/image') ||
        u.includes('/dms/video') ||
        u.includes('/dms/prv/video') ||
        u.includes('/dms/audio') ||
        u.includes('static.licdn.com') ||
        u.includes('/li/track') ||
        u.includes('/analytics') ||
        u.includes('realtime.www.linkedin.com') ||
        /\.(js|css|png|jpe?g|webp|gif|svg|woff2?|ttf|ico|mp4|m3u8)(\?|$)/i.test(u)
    ) {
        return false;
    }

    return (
        u.startsWith('blob:') ||
        u.includes('/dms/document') ||
        u.includes('/dms/prv/document') ||
        u.includes('/dms/') ||
        u.includes('/ambry/') ||
        u.includes('/ambry?') ||
        u.includes('x-li-ambry') ||
        /\.pdf(\?|$|&)/i.test(u) ||
        /\.docx?(\?|$|&)/i.test(u)
    );
}

function extractUrlsFromText(text) {
    if (!text) return [];
    const decoded = text
        .replace(/\\u0026/gi, '&')
        .replace(/\\u003d/gi, '=')
        .replace(/\\u002f/gi, '/')
        .replace(/\\\//g, '/')
        .replace(/\\\\/g, '\\');
    const matches = decoded.match(/https?:\/\/[^\s"'<>\\)]+/g) || [];
    return matches.filter(isLikelyResumeUrl);
}

function downloadBuffer(url, cookieHeader, userAgent) {
    return new Promise((resolve) => {
        if (!url || (!url.startsWith('https://') && !url.startsWith('http://'))) {
            return resolve(null);
        }

        const timeout = setTimeout(() => resolve(null), 20000);
        const done = (val) => {
            clearTimeout(timeout);
            resolve(val);
        };

        const request = (targetUrl, redirects = 0) => {
            if (redirects > 8) return done(null);
            try {
                const client = targetUrl.startsWith('http://') ? http : https;
                const req = client.get(targetUrl, {
                    headers: {
                        'Cookie': cookieHeader || '',
                        'User-Agent': userAgent || 'Mozilla/5.0',
                        'Referer': 'https://www.linkedin.com/',
                        'Accept': 'application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/msword,application/octet-stream,*/*'
                    }
                }, (res) => {
                    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                        const nextUrl = new URL(res.headers.location, targetUrl).href;
                        res.resume();
                        return request(nextUrl, redirects + 1);
                    }
                    if (res.statusCode >= 400) {
                        res.resume();
                        return done(null);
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

async function fetchBufferInContext(ctx, url) {
    try {
        const base64 = await ctx.evaluate(async (targetUrl) => {
            try {
                const resp = await fetch(targetUrl, { credentials: 'include' });
                if (!resp.ok) return null;
                const arrBuf = await resp.arrayBuffer();
                if (arrBuf.byteLength < 1024 || arrBuf.byteLength > 25 * 1024 * 1024) return null;
                const bytes = new Uint8Array(arrBuf);
                let binary = '';
                const chunkSize = 0x8000;
                for (let i = 0; i < bytes.length; i += chunkSize) {
                    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
                }
                return btoa(binary);
            } catch (e) {
                return null;
            }
        }, url);

        if (!base64) return null;
        return Buffer.from(base64, 'base64');
    } catch (e) {
        return null;
    }
}

function findExistingResume(downloadPath, sanitizedName) {
    const exts = ['.pdf', '.docx', '.doc'];
    for (const ext of exts) {
        const fullPath = path.join(downloadPath, `${sanitizedName}${ext}`);
        if (!fs.existsSync(fullPath)) continue;
        try {
            const stat = fs.statSync(fullPath);
            if (stat.size < 1024) continue;
            const buf = fs.readFileSync(fullPath);
            if (detectResumeExt(buf)) {
                return { exists: true, fullPath, ext, hash: getBufferHash(buf) };
            }
        } catch (e) {}
    }
    return { exists: false };
}

async function closeOpenModals(page) {
    const isResumeModalOpen = async () => {
        return page.evaluate(() => {
            // 1. Standard dialog/modal check
            const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .artdeco-modal, [data-test-modal]'));
            if (dialogs.some(d => {
                const r = d.getBoundingClientRect();
                return r.width > 120 && r.height > 120;
            })) return true;

            // 2. Fallback: LinkedIn's Resume viewer popup (top-left "Resume" header + blue "Download" button at bottom-right)
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const hasResumeTitle = Array.from(document.querySelectorAll('h1, h2, h3, span, div')).some(el => {
                if (el.children.length > 0) return false;
                const txt = (el.textContent || '').trim().toLowerCase();
                if (txt !== 'resume') return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.top > 0 && r.top < 140 && r.left < vw * 0.25;
            });
            const hasDownloadPill = Array.from(document.querySelectorAll('a, button, [role="button"]')).some(el => {
                const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
                if (txt !== 'download') return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.top > vh * 0.7 && r.left > vw * 0.7;
            });
            return hasResumeTitle && hasDownloadPill;
        }).catch(() => false);
    };

    if (!(await isResumeModalOpen())) return;

    // Attempt 1: Escape key
    await page.keyboard.press('Escape').catch(() => {});
    await new Promise(r => setTimeout(r, 350));
    if (!(await isResumeModalOpen())) return;

    // Attempt 2: Click the X button inside the Resume modal header
    const xBtnCoords = await page.evaluate(() => {
        const vw = window.innerWidth;
        const buttons = Array.from(document.querySelectorAll('button, [role="button"]'));

        // Priority A: labelled close/dismiss button inside any dialog or top-right corner
        const labelled = buttons.find(b => {
            const label = (b.getAttribute('aria-label') || '').toLowerCase();
            const txt = (b.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            if (txt.includes('download') || label.includes('download')) return false;
            if (!(label.includes('dismiss') || label.includes('close') || b.classList.contains('artdeco-modal__dismiss'))) return false;
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.top < 160 && r.left > vw * 0.75;
        });
        if (labelled) {
            labelled.click();
            const r = labelled.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }

        // Priority B: unlabelled icon-only button sitting at the top-right corner of the Resume modal
        const topRightIcon = buttons.find(b => {
            const r = b.getBoundingClientRect();
            const txt = (b.textContent || '').trim();
            return r.width > 12 && r.width < 64 && r.height > 12 && r.height < 64 &&
                   r.top > 10 && r.top < 140 && r.left > vw * 0.85 &&
                   (txt === '' || txt === '×' || txt === '✕' || txt === 'X');
        });
        if (topRightIcon) {
            topRightIcon.click();
            const r = topRightIcon.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
        return null;
    }).catch(() => null);

    await new Promise(r => setTimeout(r, 350));
    if (!(await isResumeModalOpen())) return;

    // Attempt 3: Real mouse click on the detected X coordinates
    if (xBtnCoords) {
        await page.mouse.click(xBtnCoords.x, xBtnCoords.y).catch(() => {});
        await new Promise(r => setTimeout(r, 350));
        if (!(await isResumeModalOpen())) return;
    }

    // Attempt 4: Click the dark backdrop margin outside the modal
    await page.mouse.click(12, 300).catch(() => {});
    await new Promise(r => setTimeout(r, 350));
}

async function findPaneGeometry(page) {
    return page.evaluate(() => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const metadataExact = new Set([
            'must-have', 'preferred', 'top fit', 'good fit', 'maybe', 'not a fit',
            'review', 'in review', 'auto-rejected', 'shortlisted',
            'hiring pro', 'applicants', 'filter and sort', 'name', 'title',
            'company', 'location', 'qualifications', 'view resume', 'resume',
            'download', 'message', 'call', 'more', 'messaging', 'search',
            'hiring dashboard', 'candidate search', 'next', 'previous'
        ]);

        const isNoise = (txt) => {
            const low = txt.toLowerCase();
            if (txt.length < 3 || txt.length > 90) return true;
            if (metadataExact.has(low)) return true;
            if (/^\d+\/\d+$/.test(txt) || /^\d+$/.test(txt)) return true;
            if (/^(applied|updated)\b/i.test(txt)) return true;
            if (/(must-have|preferred|others|in review|auto-rejected|top fit|good fit|not a fit|filter and sort|applicants\s*\(|view resume|download resume|hiring pro)/i.test(txt)) return true;
            if (/^\(?[123](st|nd|rd)\)?$/i.test(txt)) return true;
            return false;
        };

        const rawEls = Array.from(document.querySelectorAll(
            'a[href*="/hiring/applicants/"] span[aria-hidden="true"], .hiring-applicants__list-item .artdeco-entity-lockup__title span[aria-hidden="true"], .artdeco-entity-lockup__title strong, .artdeco-entity-lockup__title span[aria-hidden="true"], p span[aria-hidden="true"]'
        ));

        const candidateEls = rawEls.filter(el => {
            if (el.closest('[role="dialog"], .artdeco-modal, header, nav')) return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || r.top < 110) return false;
            if (r.top > vh - 60 && r.left > vw * 0.65) return false;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            return !isNoise(txt);
        });

        const getCard = (el) => el.closest('a[href*="/hiring/applicants/"], li.hiring-applicants__list-item, li, div[role="row"], div[role="button"], div[tabindex]');

        // Group candidate name spans by vertical left-column alignment (within 60px)
        const clusters = [];
        for (const el of candidateEls) {
            const r = el.getBoundingClientRect();
            let cluster = clusters.find(c => Math.abs(c.anchorX - r.left) <= 60);
            if (!cluster) {
                cluster = { anchorX: r.left, els: [] };
                clusters.push(cluster);
            }
            cluster.els.push(el);
        }
        clusters.sort((a, b) => (b.els.length - a.els.length) || (a.anchorX - b.anchorX));
        const primaryEls = clusters.length > 0 ? clusters[0].els : candidateEls;

        const minSpanLeft = primaryEls.length > 0
            ? Math.min(...primaryEls.map(el => el.getBoundingClientRect().left))
            : 0;
        const maxSpanRight = primaryEls.length > 0
            ? Math.max(...primaryEls.map(el => el.getBoundingClientRect().right))
            : vw * 0.45;

        // 1. Detect real right-pane signals (Resume button or profile heading outside list/table rows)
        const rightSignalEls = [];
        const signalNodes = Array.from(document.querySelectorAll('a, button, [role="button"], h1, h2, h3, .artdeco-entity-lockup__title, a[href*="/in/"]'));
        for (const el of signalNodes) {
            if (el.closest('[role="dialog"], .artdeco-modal, header, nav')) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || r.top < 70 || r.top > vh - 40) continue;
            if (r.left < minSpanLeft + 180 || r.left > vw - 60) continue;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            const aria = (el.getAttribute('aria-label') || '').toLowerCase();
            const tag = el.tagName.toLowerCase();
            const isResumeBtn = (txt === 'resume' || txt === 'view resume' || txt === 'download resume' || aria.includes('view resume') || aria.includes('download resume')) && txt.length < 40;
            const inRow = Boolean(el.closest('tr, [role="row"], .hiring-applicants__list-item'));
            const isProfileHeading = !inRow && (tag === 'h1' || tag === 'h2' || tag === 'h3' || el.classList.contains('artdeco-entity-lockup__title') || (tag === 'a' && (el.getAttribute('href') || '').includes('/in/'))) &&
                r.top < 520 && txt.length >= 3 && txt.length <= 90 &&
                !/(applicants|hiring pro|messaging|filter and sort|qualifications|screening|mutual connection)/i.test(txt);
            if (isResumeBtn || isProfileHeading) {
                rightSignalEls.push({ left: r.left, isResumeBtn });
            }
        }
        const hasRightPane = rightSignalEls.length > 0;
        const earliestDetailLeft = hasRightPane
            ? Math.min(...rightSignalEls.map(s => s.left))
            : null;

        // 2. Find the tightest scrollable list container holding candidate items
        const scrollCounts = new Map();
        for (const el of primaryEls) {
            let cur = el.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const style = window.getComputedStyle(cur);
                const scrollable = (style.overflowY === 'auto' || style.overflowY === 'scroll' || cur.scrollHeight > cur.clientHeight + 20) && cur.clientHeight > 180;
                if (scrollable && cur.getBoundingClientRect().width > 180) {
                    scrollCounts.set(cur, (scrollCounts.get(cur) || 0) + 1);
                    break;
                }
                cur = cur.parentElement;
            }
        }

        let bestContainer = null;
        let bestScore = -1;
        for (const [el, count] of scrollCounts.entries()) {
            const r = el.getBoundingClientRect();
            const narrowBonus = r.width <= vw * 0.62 ? 50 : 0;
            const score = narrowBonus + count * 10 - (r.left / vw);
            if (count >= 1 && score > bestScore) {
                bestScore = score;
                bestContainer = el;
            }
        }

        if (bestContainer) {
            const r = bestContainer.getBoundingClientRect();
            const itemsInContainer = primaryEls.filter(el => bestContainer.contains(el));

            // Seeded at 0 so narrow card edges are never overridden by a wide wrapper
            let narrowCardRight = 0;
            for (const el of itemsInContainer) {
                const card = getCard(el) || el;
                const cr = card.getBoundingClientRect();
                if (cr.width > 0 && cr.width <= vw * 0.62) {
                    narrowCardRight = Math.max(narrowCardRight, cr.right);
                }
            }

            let paneLeft = Math.max(0, Math.min(r.left, minSpanLeft - 20));
            let paneRight;

            if (r.width <= vw * 0.62) {
                paneLeft = r.left;
                paneRight = r.right;
            } else if (earliestDetailLeft !== null) {
                paneRight = Math.min(Math.max(maxSpanRight + 15, earliestDetailLeft - 12), vw * 0.68);
                if (narrowCardRight > paneLeft + 180 && narrowCardRight < earliestDetailLeft + 20) {
                    paneRight = Math.min(narrowCardRight, vw * 0.68);
                }
            } else if (narrowCardRight > paneLeft + 180) {
                paneRight = Math.min(narrowCardRight, vw * 0.65);
            } else {
                paneRight = Math.min(Math.max(maxSpanRight + 80, paneLeft + 320), vw * 0.65);
            }

            const isTableView = !hasRightPane && r.width > vw * 0.72;

            return {
                found: true,
                viewportWidth: vw,
                left: paneLeft,
                right: paneRight,
                top: r.top,
                bottom: r.bottom,
                width: r.width,
                scrollTop: bestContainer.scrollTop,
                scrollHeight: bestContainer.scrollHeight,
                clientHeight: bestContainer.clientHeight,
                isTableView,
                hasRightPane,
                itemCount: itemsInContainer.length
            };
        }

        const fallbackRight = earliestDetailLeft !== null
            ? Math.min(Math.max(maxSpanRight + 15, earliestDetailLeft - 12), vw * 0.68)
            : Math.min(Math.max(maxSpanRight + 60, vw * 0.45), vw * 0.62);

        return {
            found: primaryEls.length > 0,
            viewportWidth: vw,
            left: Math.max(0, minSpanLeft - 60),
            right: fallbackRight,
            top: 110,
            bottom: vh,
            width: fallbackRight - Math.max(0, minSpanLeft - 60),
            isTableView: !hasRightPane && primaryEls.length > 0,
            hasRightPane,
            itemCount: primaryEls.length
        };
    }).catch(() => ({
        found: false,
        viewportWidth: 1280,
        left: 0,
        right: 540,
        top: 110,
        bottom: 720,
        width: 540,
        isTableView: false,
        hasRightPane: false,
        itemCount: 0
    }));
}

async function getRightPaneHeader(page, splitRight) {
    return page.evaluate((minRightX) => {
        const candidates = [];
        const els = Array.from(document.querySelectorAll('h1, h2, h3, .artdeco-entity-lockup__title, a[href*="/in/"]'));
        for (const el of els) {
            if (el.closest('[role="dialog"], .artdeco-modal, header, nav, tr, [role="row"], .hiring-applicants__list-item')) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            if (r.left < minRightX - 25) continue;
            if (r.top < 50 || r.top > 520) continue;

            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (txt.length < 3 || txt.length > 100) continue;
            if (/(mutual connection|people you may know|messaging|hiring pro|applicant highlights|screening questions|resume|qualifications)/i.test(txt)) continue;

            const tag = el.tagName.toLowerCase();
            const fontSize = parseFloat(window.getComputedStyle(el).fontSize) || 14;
            const priority = tag === 'h1' ? 4 : tag === 'h2' ? 3 : el.classList.contains('artdeco-entity-lockup__title') ? 2.5 : tag === 'h3' ? 2 : 1;
            candidates.push({ txt, top: r.top, fontSize, priority });
        }

        if (candidates.length === 0) return '';
        candidates.sort((a, b) => {
            if (Math.abs(a.priority - b.priority) > 0.1) return b.priority - a.priority;
            if (Math.abs(a.top - b.top) > 60) return a.top - b.top;
            return b.fontSize - a.fontSize;
        });
        return candidates[0].txt;
    }, splitRight).catch(() => '');
}

async function scrollListContainer(page, pane, mode) {
    return page.evaluate((p, scrollMode) => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        // Exclude the right-hand "Applicant details" drawer if open
        let detailsPanel = null;
        const panelLabels = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p')).filter(el => {
            if (el.children.length > 1) return false;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            if (txt !== 'applicant details') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.top < 160 && r.left > vw * 0.22;
        });
        for (const label of panelLabels) {
            let cur = label.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const r = cur.getBoundingClientRect();
                if (r.left < vw * 0.20 || r.width > vw * 0.72) break;
                if (r.width >= 280 && r.height >= vh * 0.45) detailsPanel = cur;
                cur = cur.parentElement;
            }
            if (detailsPanel) break;
        }

        // Use the SAME selectors as getVisibleCandidates to hit the real INNER list container
        const sampleEls = Array.from(document.querySelectorAll(
            'a[href*="/hiring/applicants/"] span[aria-hidden="true"], .hiring-applicants__list-item .artdeco-entity-lockup__title span[aria-hidden="true"], .artdeco-entity-lockup__title strong, .artdeco-entity-lockup__title span[aria-hidden="true"], p span[aria-hidden="true"]'
        )).filter(el => {
            if (el.closest('[role="dialog"], .artdeco-modal, header, nav')) return false;
            if (detailsPanel && detailsPanel.contains(el)) return false;
            const r = el.getBoundingClientRect();
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            return r.width > 0 && r.height > 0 && r.left >= p.left - 25 && r.left <= p.right + 25 && txt.length >= 3;
        });

        // Vote on the nearest scrollable ancestor (the inner candidate list scrollbar)
        const containerVotes = new Map();
        for (const el of sampleEls) {
            let cur = el.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const style = window.getComputedStyle(cur);
                const canScroll = (style.overflowY === 'auto' || style.overflowY === 'scroll') && cur.scrollHeight > cur.clientHeight + 15;
                if (canScroll && cur.clientHeight >= 140 && cur.getBoundingClientRect().width > 180) {
                    containerVotes.set(cur, (containerVotes.get(cur) || 0) + 1);
                    break;
                }
                cur = cur.parentElement;
            }
        }

        let targetContainer = null;
        let bestVotes = 0;
        for (const [el, votes] of containerVotes.entries()) {
            if (votes > bestVotes) {
                bestVotes = votes;
                targetContainer = el;
            }
        }

        // Fallback for classic single-scroll LinkedIn pages with no inner container
        if (!targetContainer) {
            targetContainer = document.scrollingElement || document.documentElement;
        }

        const before = targetContainer.scrollTop;
        if (scrollMode === 'top') {
            targetContainer.scrollTop = 0;
        } else if (scrollMode === 'bottom') {
            targetContainer.scrollTop = targetContainer.scrollHeight;
        } else {
            const step = Math.min(Math.max(Math.round(targetContainer.clientHeight * 0.55), 180), 260);
            targetContainer.scrollTop = Math.min(targetContainer.scrollHeight, targetContainer.scrollTop + step);
        }

        const after = targetContainer.scrollTop;
        const atBottom = (after + targetContainer.clientHeight) >= (targetContainer.scrollHeight - 15);
        return { found: true, moved: Math.abs(after - before) > 5, atBottom, scrollTop: after };
    }, pane, mode).catch(() => ({ found: false, moved: false, atBottom: true }));
}

async function scrollOuterPage(page, mode) {
    await page.evaluate((scrollMode) => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const targets = [document.scrollingElement || document.documentElement];

        // Also scroll any full-page outer layout wrapper (distinct from the inner list)
        for (const el of document.querySelectorAll('*')) {
            if (el === document.body || el === document.documentElement) continue;
            const style = window.getComputedStyle(el);
            const canScroll = (style.overflowY === 'auto' || style.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 20;
            if (!canScroll) continue;
            const r = el.getBoundingClientRect();
            if (r.width >= vw * 0.72 && r.height >= vh * 0.65) {
                targets.push(el);
            }
        }

        for (const t of targets) {
            t.scrollTop = scrollMode === 'bottom' ? t.scrollHeight : 0;
        }
        window.scrollTo(0, scrollMode === 'bottom' ? document.body.scrollHeight : 0);
    }, mode).catch(() => {});
}

async function getVisibleCandidates(page, pane) {
    return page.evaluate((p) => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const metadataExact = new Set([
            'must-have', 'preferred', 'top fit', 'good fit', 'maybe', 'not a fit',
            'review', 'in review', 'auto-rejected', 'shortlisted',
            'hiring pro', 'applicants', 'filter and sort', 'name', 'title',
            'company', 'location', 'qualifications', 'view resume', 'resume',
            'download', 'message', 'call', 'more', 'messaging', 'search',
            'hiring dashboard', 'candidate search', 'next', 'previous', 'applicant details'
        ]);

        const isNoise = (txt) => {
            const low = txt.toLowerCase();
            if (txt.length < 3 || txt.length > 90) return true;
            if (metadataExact.has(low)) return true;
            if (/^\d+\/\d+$/.test(txt) || /^\d+$/.test(txt)) return true;
            if (/^(applied|updated)\b/i.test(txt)) return true;
            if (/(must-have|preferred|others|in review|auto-rejected|top fit|good fit|not a fit|filter and sort|applicants\s*\(|view resume|download resume|hiring pro|applicant details)/i.test(txt)) return true;
            if (/^\(?[123](st|nd|rd)\)?$/i.test(txt)) return true;
            return false;
        };

        // Exclude anything inside the right-hand "Applicant details" drawer
        let detailsPanel = null;
        const panelLabels = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p')).filter(el => {
            if (el.children.length > 1) return false;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            if (txt !== 'applicant details') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.top < 160 && r.left > vw * 0.22;
        });
        for (const label of panelLabels) {
            let cur = label.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const r = cur.getBoundingClientRect();
                if (r.left < vw * 0.20 || r.width > vw * 0.72) break;
                if (r.width >= 280 && r.height >= vh * 0.45) detailsPanel = cur;
                cur = cur.parentElement;
            }
            if (detailsPanel) break;
        }

        const rawEls = Array.from(document.querySelectorAll(
            'a[href*="/hiring/applicants/"] span[aria-hidden="true"], .hiring-applicants__list-item .artdeco-entity-lockup__title span[aria-hidden="true"], .artdeco-entity-lockup__title strong, .artdeco-entity-lockup__title span[aria-hidden="true"], p span[aria-hidden="true"]'
        ));

        const filtered = [];
        for (const el of rawEls) {
            if (el.closest('[role="dialog"], .artdeco-modal, header, nav')) continue;
            if (detailsPanel && detailsPanel.contains(el)) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            if (r.left < p.left - 15 || r.left > p.right + 15) continue;
            if (r.top > vh - 60 && r.left > vw * 0.65) continue;

            const name = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (isNoise(name)) continue;

            filtered.push({ el, name, r });
        }

        // Keep the leftmost vertical column of candidate names (ignores Title/Company/Location columns)
        const clusters = [];
        for (const item of filtered) {
            let cluster = clusters.find(c => Math.abs(c.anchorX - item.r.left) <= 50);
            if (!cluster) {
                cluster = { anchorX: item.r.left, items: [] };
                clusters.push(cluster);
            }
            cluster.items.push(item);
        }

        let primaryItems = filtered;
        if (clusters.length > 0) {
            const maxCount = Math.max(...clusters.map(c => c.items.length));
            const majorClusters = clusters
                .filter(c => c.items.length >= Math.max(1, Math.floor(maxCount * 0.5)))
                .sort((a, b) => a.anchorX - b.anchorX);
            primaryItems = majorClusters[0].items;
        }

        const results = [];
        const seenInDom = new Set();
        for (const { el, name, r } of primaryItems) {
            const card = el.closest('a[href*="/hiring/applicants/"], li.hiring-applicants__list-item, li, div[role="row"], div[role="button"], div[tabindex]') || el.parentElement;
            const link = (card && card.tagName === 'A' ? card : (card && card.querySelector ? card.querySelector('a[href*="/hiring/applicants/"]') : null));
            const href = link ? (link.getAttribute('href') || '').split('?')[0] : '';
            const key = href || name.toLowerCase();

            if (seenInDom.has(key)) continue;
            seenInDom.add(key);

            results.push({ key, name, href, top: r.top });
        }

        results.sort((a, b) => a.top - b.top);
        return results;
    }, pane).catch(() => []);
}

async function clickCandidateInList(page, pane, targetKey, targetName, mode) {
    const coords = await page.evaluate((p, key, name, clickMode) => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        let detailsPanel = null;
        const panelLabels = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p')).filter(el => {
            if (el.children.length > 1) return false;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            if (txt !== 'applicant details') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.top < 160 && r.left > vw * 0.22;
        });
        for (const label of panelLabels) {
            let cur = label.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const r = cur.getBoundingClientRect();
                if (r.left < vw * 0.20 || r.width > vw * 0.72) break;
                if (r.width >= 280 && r.height >= vh * 0.45) detailsPanel = cur;
                cur = cur.parentElement;
            }
            if (detailsPanel) break;
        }

        const rawEls = Array.from(document.querySelectorAll(
            'a[href*="/hiring/applicants/"] span[aria-hidden="true"], .hiring-applicants__list-item .artdeco-entity-lockup__title span[aria-hidden="true"], .artdeco-entity-lockup__title strong, .artdeco-entity-lockup__title span[aria-hidden="true"], p span[aria-hidden="true"]'
        ));

        let matchEl = null;
        for (const el of rawEls) {
            if (el.closest('[role="dialog"], .artdeco-modal, header, nav')) continue;
            if (detailsPanel && detailsPanel.contains(el)) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            if (r.left < p.left - 15 || r.left > p.right + 15) continue;

            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            const card = el.closest('a[href*="/hiring/applicants/"], li.hiring-applicants__list-item, li, div[role="row"], div[role="button"], div[tabindex]') || el.parentElement;
            const link = (card && card.tagName === 'A' ? card : (card && card.querySelector ? card.querySelector('a[href*="/hiring/applicants/"]') : null));
            const href = link ? (link.getAttribute('href') || '').split('?')[0] : '';
            const elKey = href || txt.toLowerCase();

            if (elKey === key || txt === name) {
                matchEl = el;
                break;
            }
        }

        if (!matchEl) return null;

        const card = matchEl.closest('a[href*="/hiring/applicants/"], li.hiring-applicants__list-item, div[role="button"], a, li') || matchEl.parentElement;
        matchEl.scrollIntoView({ behavior: 'instant', block: 'center' });

        if (clickMode === 'js-card' && card && typeof card.click === 'function') {
            card.click();
        } else if (clickMode === 'js-span' && typeof matchEl.click === 'function') {
            matchEl.click();
        }

        const r = matchEl.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, pane, targetKey, targetName, mode).catch(() => null);

    if (coords && mode === 'mouse') {
        await new Promise(r => setTimeout(r, 150));
        await page.mouse.click(coords.x, coords.y).catch(() => {});
    }
    return Boolean(coords);
}

async function findResumeButton(page, pane, targetKey, targetName) {
    return page.evaluate((p, key, name) => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        const findDetailsPanel = () => {
            const labels = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p')).filter(el => {
                if (el.children.length > 1) return false;
                const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
                if (txt !== 'applicant details') return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && r.top < 160 && r.left > vw * 0.22;
            });

            for (const label of labels) {
                let best = null;
                let cur = label.parentElement;
                while (cur && cur !== document.body && cur !== document.documentElement) {
                    const r = cur.getBoundingClientRect();
                    if (r.left < vw * 0.20 || r.width > vw * 0.72) break;
                    if (r.width >= 280 && r.height >= vh * 0.45) {
                        best = cur;
                    }
                    cur = cur.parentElement;
                }
                if (best) return best;
            }
            return null;
        };

        const isVisibleOnTop = (el) => {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            const cx = Math.min(Math.max(r.left + r.width / 2, 1), vw - 1);
            const cy = Math.min(Math.max(r.top + r.height / 2, 1), vh - 1);
            const hit = document.elementFromPoint(cx, cy);
            return Boolean(hit && (el === hit || el.contains(hit) || hit.contains(el)));
        };

        const scoreResumeEl = (el, inPanel) => {
            if (!inPanel && el.closest('[role="dialog"], .artdeco-modal, header, nav')) return 0;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return 0;

            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            const aria = (el.getAttribute('aria-label') || '').toLowerCase();
            const href = (el.getAttribute('href') || '').toLowerCase();

            if (txt.length > 45) return 0;
            if (/(screening|upload|edit|build|assistant|review|create|hiring pro|download all)/.test(txt + ' ' + aria)) return 0;

            if (txt === 'resume' || txt === 'download resume' || aria.includes('download resume')) return 100;
            if (txt === 'view resume' || aria.includes('view resume')) return 95;
            if (txt === 'view cv' || txt === 'download cv' || aria.includes('download cv')) return 90;
            if (txt.startsWith('resume ') || txt.endsWith(' resume')) return 85;
            if (href.includes('/dms/document') || href.includes('/dms/prv/document') || href.includes('/ambry/') || /\.pdf(\?|$)/i.test(href)) return 80;
            if (aria.includes('resume') || txt.includes('download')) return 60;
            return 0;
        };

        // 1. Strictly inside the visible "Applicant details" drawer (ignores hidden table rows behind it)
        const panel = findDetailsPanel();
        if (panel) {
            const matches = Array.from(panel.querySelectorAll('a, button, [role="button"]'))
                .map(el => ({ el, score: scoreResumeEl(el, true) }))
                .filter(item => item.score > 0)
                .sort((a, b) => b.score - a.score);

            for (const item of matches) {
                if (!isVisibleOnTop(item.el)) {
                    item.el.scrollIntoView({ behavior: 'instant', block: 'center' });
                }
                if (!isVisibleOnTop(item.el)) continue;
                const r = item.el.getBoundingClientRect();
                return {
                    found: true,
                    source: 'details-panel',
                    label: (item.el.textContent || item.el.getAttribute('aria-label') || 'Resume').replace(/\s+/g, ' ').trim(),
                    x: Math.round(r.left + r.width / 2),
                    y: Math.round(r.top + r.height / 2),
                    href: item.el.href || item.el.getAttribute('href') || ''
                };
            }
            return { found: false };
        }

        // 2. Fallback for classic split-screen without "Applicant details" heading
        const minRightX = p.hasRightPane ? (p.right - 10) : Math.max(p.right - 15, p.viewportWidth * 0.36);
        const matches = Array.from(document.querySelectorAll('a, button, [role="button"]'))
            .filter(el => !el.closest('tr, [role="row"], .hiring-applicants__list-item'))
            .filter(el => el.getBoundingClientRect().left >= minRightX)
            .map(el => ({ el, score: scoreResumeEl(el, false) }))
            .filter(item => item.score > 0)
            .sort((a, b) => b.score - a.score);

        for (const item of matches) {
            if (!isVisibleOnTop(item.el)) {
                item.el.scrollIntoView({ behavior: 'instant', block: 'center' });
            }
            if (!isVisibleOnTop(item.el)) continue;
            const r = item.el.getBoundingClientRect();
            return {
                found: true,
                source: 'right-pane',
                label: (item.el.textContent || item.el.getAttribute('aria-label') || 'Resume').replace(/\s+/g, ' ').trim(),
                x: Math.round(r.left + r.width / 2),
                y: Math.round(r.top + r.height / 2),
                href: item.el.href || item.el.getAttribute('href') || ''
            };
        }

        return { found: false };
    }, pane, targetKey, targetName).catch(() => ({ found: false }));
}

async function scrollRightPane(page, pane, mode) {
    await page.evaluate((p, scrollMode) => {
        const minRightX = p.hasRightPane ? (p.right - 10) : Math.max(p.right - 15, p.viewportWidth * 0.36);
        const els = Array.from(document.querySelectorAll('*'));
        for (const el of els) {
            if (el.closest('[role="dialog"], .artdeco-modal')) continue;
            const r = el.getBoundingClientRect();
            if (r.left >= minRightX - 40 && r.width > 200 && el.scrollHeight > el.clientHeight + 10) {
                if (scrollMode === 'top') el.scrollTop = 0;
                else el.scrollTop = Math.min(el.scrollHeight, el.scrollTop + 420);
            }
        }
    }, pane, mode).catch(() => {});
}

async function clickModalDownloadButton(page) {
    return page.evaluate(() => {
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .artdeco-modal, [data-test-modal]'))
            .filter(d => {
                const r = d.getBoundingClientRect();
                return r.width > 120 && r.height > 120;
            });

        for (const d of dialogs) {
            const clickables = Array.from(d.querySelectorAll('a, button, [role="button"]'));
            const dlBtn = clickables.find(el => {
                const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
                const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                const title = (el.getAttribute('title') || '').toLowerCase();
                const hasDlAttr = el.hasAttribute('download');
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) return false;
                if (/(dismiss|close|cancel|reject|download all)/.test(txt + ' ' + aria)) return false;
                return hasDlAttr || txt === 'download' || txt.includes('download') || aria.includes('download') || title.includes('download');
            });

            if (dlBtn) {
                dlBtn.click();
                return { clicked: true, href: dlBtn.href || dlBtn.getAttribute('href') || '' };
            }
        }
        return { clicked: false, href: '' };
    }).catch(() => ({ clicked: false, href: '' }));
}

async function clickNextPagination(page, pane, currentPageNum) {
    return page.evaluate((p, fallbackPageNum) => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        let detailsPanel = null;
        const panelLabels = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p')).filter(el => {
            if (el.children.length > 1) return false;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            if (txt !== 'applicant details') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.top < 160 && r.left > vw * 0.22;
        });
        for (const label of panelLabels) {
            let cur = label.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const r = cur.getBoundingClientRect();
                if (r.left < vw * 0.20 || r.width > vw * 0.72) break;
                if (r.width >= 280 && r.height >= vh * 0.45) detailsPanel = cur;
                cur = cur.parentElement;
            }
            if (detailsPanel) break;
        }

        // Detect current active page number
        let activeNum = fallbackPageNum;
        const activeSelectors = [
            'button[aria-current="page"]',
            'button[aria-current="true"]',
            '[aria-current="page"]',
            '[aria-current="true"]',
            '.artdeco-pagination__indicator--number.active button',
            'li.active button'
        ];
        for (const sel of activeSelectors) {
            const el = document.querySelector(sel);
            if (!el) continue;
            if (detailsPanel && detailsPanel.contains(el)) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || r.top < 200) continue;
            const parsed = parseInt((el.textContent || '').trim(), 10);
            if (!isNaN(parsed) && parsed > 0) {
                activeNum = parsed;
                break;
            }
        }

        const nextTargetNum = String(activeNum + 1);

        // Search all visible pagination buttons outside header, modals, details panel, and Messaging dock
        const pool = Array.from(document.querySelectorAll('button, a[href]')).filter(el => {
            if (el.closest('header, [role="dialog"], .artdeco-modal')) return false;
            if (detailsPanel && detailsPanel.contains(el)) return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || r.top < 200) return false;
            if (r.top > vh - 65 && r.left > vw * 0.65) return false;
            return true;
        });

        const usable = pool.filter(el => {
            if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
            return true;
        });

        // Priority 1: exact next page number button
        let nextBtn = usable.find(el => {
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            const aria = (el.getAttribute('aria-label') || '').toLowerCase();
            return txt === nextTargetNum || aria === `page ${nextTargetNum}`;
        });

        // Priority 2: explicit "Next" button
        if (!nextBtn) {
            nextBtn = usable.find(el => {
                const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
                const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                if (/(next step|next applicant|next question|next job)/.test(aria + ' ' + txt)) return false;
                return txt === 'next' || aria === 'next' || aria.includes('next page') || aria.includes('view next');
            });
        }

        if (nextBtn) {
            nextBtn.scrollIntoView({ behavior: 'instant', block: 'center' });
            nextBtn.click();
            return { clicked: true, targetPage: activeNum + 1 };
        }

        return { clicked: false, targetPage: activeNum };
    }, pane, currentPageNum).catch(() => ({ clicked: false, targetPage: currentPageNum }));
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
        executablePath,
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

    const pages = await browser.pages();
    let page = pages[0] || await browser.newPage();
    page.setDefaultTimeout(60000);

    const browserClient = await browser.target().createCDPSession().catch(() => null);
    if (browserClient) {
        await browserClient.send('Browser.setDownloadBehavior', {
            behavior: 'allow',
            downloadPath,
            eventsEnabled: true
        }).catch(() => {});
    }

    let validResumeBuf = null;
    let validResumeExt = null;
    let validResumeUrl = null;
    let extractedCdnUrls = new Set();
    let captureActive = false;
    let captureId = 0;

    const attachedPages = new WeakSet();
    const savedFileHashes = new Map(); // sha256 -> sanitizedName
    const usedResumeUrls = new Set();

    const attachListeners = async (targetPage) => {
        if (!targetPage || attachedPages.has(targetPage)) return;
        attachedPages.add(targetPage);

        try {
            const client = await targetPage.target().createCDPSession();
            await client.send('Page.setDownloadBehavior', {
                behavior: 'allow',
                downloadPath
            }).catch(() => {});
        } catch (e) {}

        targetPage.on('request', (req) => {
            if (!captureActive) return;
            const u = req.url();
            if (isLikelyResumeUrl(u) && !usedResumeUrls.has(u)) {
                extractedCdnUrls.add(u);
            }
        });

        targetPage.on('response', async (res) => {
            if (!captureActive) return;
            const myCaptureId = captureId;
            try {
                const url = res.url();
                const status = res.status();
                const ct = (res.headers()['content-type'] || '').toLowerCase();
                const likelyResume = isLikelyResumeUrl(url);

                if (likelyResume && !usedResumeUrls.has(url)) {
                    extractedCdnUrls.add(url);
                }

                const isBinaryDocType =
                    ct.includes('application/pdf') ||
                    ct.includes('application/vnd.openxmlformats-officedocument.wordprocessingml') ||
                    ct.includes('application/msword') ||
                    ct.includes('application/octet-stream');

                const isJsonApi =
                    (ct.includes('json') || url.includes('voyager') || url.includes('graphql')) &&
                    !url.includes('/tracking') &&
                    !url.includes('/analytics');

                if (status === 200 && isBinaryDocType && (likelyResume || ct.includes('pdf') || ct.includes('word'))) {
                    const buf = await res.buffer().catch(() => null);
                    if (!captureActive || myCaptureId !== captureId || !buf) return;
                    const ext = detectResumeExt(buf);
                    if (ext && !usedResumeUrls.has(url)) {
                        const hash = getBufferHash(buf);
                        if (!savedFileHashes.has(hash)) {
                            validResumeBuf = buf;
                            validResumeExt = ext;
                            validResumeUrl = url;
                        }
                    }
                    return;
                }

                if (status === 200 && isJsonApi) {
                    const cl = parseInt(res.headers()['content-length'] || '0', 10);
                    if (cl > 2 * 1024 * 1024) return;
                    const text = await res.text().catch(() => '');
                    if (!captureActive || myCaptureId !== captureId || !text) return;
                    for (const foundUrl of extractUrlsFromText(text)) {
                        if (!usedResumeUrls.has(foundUrl)) extractedCdnUrls.add(foundUrl);
                    }
                }
            } catch (e) {}
        });
    };

    await attachListeners(page);

    browser.on('targetcreated', async (target) => {
        const tUrl = target.url();
        if (captureActive && isLikelyResumeUrl(tUrl) && !usedResumeUrls.has(tUrl)) {
            extractedCdnUrls.add(tUrl);
        }
        if (target.type() === 'page') {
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
    console.log('1. Close the "Hiring Pro" left sidebar if you want more space.');
    console.log('2. Open your job post -> Applicants -> click the first candidate.');
    console.log('======================================================\n');

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    await new Promise(resolve => {
        const ask = () => {
            rl.question('Type "go" and press ENTER once you can see the applicant list: ', (ans) => {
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
        console.log('>>> RUNNING V77 DUAL-SCROLL UNIVERSAL RESUME DOWNLOADER <<<');
        await new Promise(r => setTimeout(r, 1200));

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
            downloadPath
        }).catch(() => {});
        await pageClient.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
        await pageClient.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});

        // If user stayed on full-width Table view, click the first candidate to open split-screen
        let pane = await findPaneGeometry(page);
        if (pane.found && pane.isTableView) {
            console.log('-> Table view detected. Clicking first candidate to open split-screen...');
            const initialList = await getVisibleCandidates(page, pane);
            if (initialList.length > 0) {
                await clickCandidateInList(page, pane, initialList[0].key, initialList[0].name, 'mouse');
                await new Promise(r => setTimeout(r, 3000));
                pane = await findPaneGeometry(page);
            }
        }
        const initialHeader = await getRightPaneHeader(page, pane.right);
        console.log(`-> Layout detected: vw=${pane.viewportWidth}, pane=[${Math.round(pane.left)}..${Math.round(pane.right)}], hasRightPane=${pane.hasRightPane}, table=${pane.isTableView}, rightHeader="${initialHeader || 'none'}"`);

        await scrollOuterPage(page, 'top');
        await scrollListContainer(page, pane, 'top');
        await new Promise(r => setTimeout(r, 800));

        const processedKeys = new Set();
        let totalProcessed = 0;
        let totalSaved = 0;
        let totalSkipped = 0;
        let totalDuplicates = 0;
        let totalFailed = 0;
        let currentPageNum = 1;
        let stuckScrollCount = 0;

        while (true) {
            try {
                captureActive = false;

                await pageClient.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
                await pageClient.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});

                // Close extra tabs from prior download attempts
                const openTabs = await browser.pages();
                for (const p of openTabs) {
                    if (p !== page) await p.close().catch(() => {});
                }

                if (page.url().includes('/dms/') || page.url().includes('/ambry/')) {
                    await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
                    await new Promise(r => setTimeout(r, 2000));
                }

                await closeOpenModals(page);

                pane = await findPaneGeometry(page);
                const visibleCandidates = await getVisibleCandidates(page, pane);
                const nextCandidate = visibleCandidates.find(c => !processedKeys.has(c.key));

                if (!nextCandidate) {
                    const scrollRes = await scrollListContainer(page, pane, 'step');
                    await new Promise(r => setTimeout(r, 900));

                    if (scrollRes.moved && !scrollRes.atBottom) {
                        stuckScrollCount = 0;
                        continue;
                    }

                    // Re-check once after scrolling the inner list
                    const afterScrollPane = await findPaneGeometry(page);
                    const afterScrollList = await getVisibleCandidates(page, afterScrollPane);
                    if (afterScrollList.some(c => !processedKeys.has(c.key))) {
                        stuckScrollCount = 0;
                        continue;
                    }

                    if (stuckScrollCount < 1) {
                        stuckScrollCount++;
                        await scrollListContainer(page, afterScrollPane, 'bottom');
                        await new Promise(r => setTimeout(r, 1000));
                        continue;
                    }

                    stuckScrollCount = 0;
                    const pageSigBefore = afterScrollList.map(c => c.key).join('|');
                    const urlBeforeNav = page.url();

                    // Inner list finished: scroll OUTER page down so pagination (1 2 3 ... Next >) is visible
                    await scrollOuterPage(page, 'bottom');
                    await new Promise(r => setTimeout(r, 700));

                    const navPane = await findPaneGeometry(page);
                    const navRes = await clickNextPagination(page, navPane, currentPageNum);

                    if (navRes.clicked) {
                        console.log(`\n=== Moving to Page ${navRes.targetPage} ===`);
                        currentPageNum = navRes.targetPage;
                        let pageChanged = false;
                        for (let w = 0; w < 24; w++) {
                            await new Promise(r => setTimeout(r, 500));
                            const newPane = await findPaneGeometry(page);
                            const newList = await getVisibleCandidates(page, newPane);
                            const pageSigAfter = newList.map(c => c.key).join('|');
                            if (newList.length > 0 && pageSigAfter !== pageSigBefore) {
                                pageChanged = true;
                                break;
                            }
                        }

                        // If LinkedIn showed its blank error/empty screen after changing URL, reload once
                        if (!pageChanged && page.url() !== urlBeforeNav) {
                            console.log('-> Blank page detected on pagination. Reloading once to recover...');
                            await page.reload({ waitUntil: 'networkidle2' }).catch(() => {});
                            await new Promise(r => setTimeout(r, 2500));
                            const retryPane = await findPaneGeometry(page);
                            const retryList = await getVisibleCandidates(page, retryPane);
                            const retrySig = retryList.map(c => c.key).join('|');
                            if (retryList.length > 0 && retrySig !== pageSigBefore) {
                                pageChanged = true;
                            }
                        }

                        if (pageChanged) {
                            await scrollOuterPage(page, 'top');
                            await new Promise(r => setTimeout(r, 400));
                            const newPane = await findPaneGeometry(page);
                            await scrollListContainer(page, newPane, 'top');
                            await new Promise(r => setTimeout(r, 1000));
                            continue;
                        }
                        console.log('-> Next page is empty or unchanged (check if a filter like "In Review" is hiding the remaining applicants). Stopping.');
                    }

                    console.log('\n======================================================');
                    console.log(`DONE! Processed: ${totalProcessed} | Saved: ${totalSaved} | Already existed: ${totalSkipped} | Duplicates blocked: ${totalDuplicates} | Failed/No resume: ${totalFailed}`);
                    console.log('======================================================');
                    break;
                }

                stuckScrollCount = 0;
                const candidateName = nextCandidate.name;
                const candidateKey = nextCandidate.key;
                processedKeys.add(candidateKey);
                totalProcessed++;

                const sanitizedName = cleanFileName(candidateName);
                const existing = findExistingResume(downloadPath, sanitizedName);
                if (existing.exists) {
                    savedFileHashes.set(existing.hash, sanitizedName);
                    totalSkipped++;
                    console.log(`Skipping candidate #${totalProcessed}: ${candidateName} (Already downloaded: ${sanitizedName}${existing.ext})`);
                    continue;
                }

                console.log(`\nProcessing candidate #${totalProcessed}: ${candidateName}`);

                const prevHeader = await getRightPaneHeader(page, pane.right);
                const prevUrl = page.url();

                // Click candidate and strictly verify right pane updated to match
                let rightPaneMatched = false;
                const clickModes = ['mouse', 'js-card', 'js-span'];
                for (let tryIdx = 0; tryIdx < clickModes.length; tryIdx++) {
                    await clickCandidateInList(page, pane, candidateKey, candidateName, clickModes[tryIdx]);

                    for (let w = 0; w < 8; w++) {
                        await new Promise(r => setTimeout(r, 450));
                        const currHeader = await getRightPaneHeader(page, pane.right);
                        const currUrl = page.url();

                        const nameOk = namesMatch(currHeader, candidateName);
                        const wasSameName = namesMatch(prevHeader, candidateName);
                        const urlChanged = currUrl !== prevUrl;

                        if (nameOk && (!wasSameName || urlChanged || totalProcessed === 1)) {
                            rightPaneMatched = true;
                            break;
                        }
                    }

                    if (rightPaneMatched) break;
                }

                if (!rightPaneMatched) {
                    const currHeader = await getRightPaneHeader(page, pane.right);
                    console.log(`-> WARNING: Right pane stayed on "${currHeader || 'unknown'}" instead of "${candidateName}". Skipping to prevent mismatch.`);
                    totalFailed++;
                    continue;
                }

                await new Promise(r => setTimeout(r, 600));
                await scrollRightPane(page, pane, 'top');

                let resumeBtn = { found: false };
                for (let attempt = 0; attempt < 8; attempt++) {
                    resumeBtn = await findResumeButton(page, pane, candidateKey, candidateName);
                    if (resumeBtn.found) break;
                    if (attempt === 2 || attempt === 4) {
                        await scrollRightPane(page, pane, 'down');
                    }
                    await new Promise(r => setTimeout(r, 350));
                }

                if (!resumeBtn.found) {
                    console.log('-> No attached resume button found for this candidate. Skipping.');
                    totalFailed++;
                    continue;
                }

                // Start fresh capture window strictly right before clicking Resume
                captureId++;
                validResumeBuf = null;
                validResumeExt = null;
                validResumeUrl = null;
                extractedCdnUrls.clear();
                captureActive = true;

                const perfMark = await page.evaluate(() => performance.now()).catch(() => 0);
                if (resumeBtn.href && isLikelyResumeUrl(resumeBtn.href) && !usedResumeUrls.has(resumeBtn.href)) {
                    extractedCdnUrls.add(resumeBtn.href);
                }

                const filesBefore = new Set(fs.readdirSync(downloadPath));
                const downloadStartTime = Date.now();
                console.log(`-> Clicking "${resumeBtn.label}" (${resumeBtn.source} @ ${resumeBtn.x},${resumeBtn.y})...`);

                await new Promise(r => setTimeout(r, 200));
                const hitClickable = await page.evaluate((x, y) => {
                    const el = document.elementFromPoint(x, y);
                    return Boolean(el && el.closest('a, button, [role="button"]'));
                }, resumeBtn.x, resumeBtn.y).catch(() => false);

                if (hitClickable) {
                    await page.mouse.click(resumeBtn.x, resumeBtn.y).catch(() => {});
                } else {
                    console.log('-> WARNING: Target button is covered by an overlay; skipping fallback DOM click.');
                }

                await new Promise(r => setTimeout(r, 1800));

                const checkActivity = async () => {
                    const allP = await browser.pages();
                    const modalOpen = await page.evaluate(() => {
                        return Array.from(document.querySelectorAll('[role="dialog"], .artdeco-modal, [data-test-modal]'))
                            .some(d => {
                                const r = d.getBoundingClientRect();
                                return r.width > 120 && r.height > 120;
                            });
                    }).catch(() => false);
                    return {
                        modalOpen,
                        newTab: allP.length > 1,
                        hasBuf: Boolean(validResumeBuf),
                        hasUrl: extractedCdnUrls.size > 0
                    };
                };

                let act = await checkActivity();
                if (!act.modalOpen && !act.newTab && !act.hasBuf && !act.hasUrl) {
                    // Fallback: single JS click directly on the visible element at resumeBtn coords
                    await page.evaluate((x, y) => {
                        const el = document.elementFromPoint(x, y);
                        const clickable = el ? (el.closest('a, button, [role="button"]') || el) : null;
                        if (clickable && typeof clickable.click === 'function') clickable.click();
                    }, resumeBtn.x, resumeBtn.y).catch(() => {});
                    await new Promise(r => setTimeout(r, 2500));
                    act = await checkActivity();
                } else {
                    await new Promise(r => setTimeout(r, 2000));
                    act = await checkActivity();
                }

                // Collect URLs from performance timeline, new tabs, and scoped drawer/modal
                const allPages = await browser.pages();
                for (const p of allPages) await attachListeners(p);

                const activeTargetPage = allPages.find(p => p !== page && (isLikelyResumeUrl(p.url()) || p.url().includes('licdn') || p.url().includes('linkedin'))) || page;
                if (activeTargetPage !== page && isLikelyResumeUrl(activeTargetPage.url()) && !usedResumeUrls.has(activeTargetPage.url())) {
                    extractedCdnUrls.add(activeTargetPage.url());
                }

                for (const ctx of [page, activeTargetPage]) {
                    for (const frame of ctx.frames()) {
                        try {
                            const fUrl = frame.url();
                            if (isLikelyResumeUrl(fUrl) && !usedResumeUrls.has(fUrl)) {
                                extractedCdnUrls.add(fUrl);
                            }

                            const allowFullDoc = (ctx !== page);
                            const frameUrls = await frame.evaluate((sinceMs, scanWholeDoc) => {
                                const urls = [];
                                try {
                                    const entries = performance.getEntriesByType('resource') || [];
                                    for (const e of entries) {
                                        if (e.startTime >= sinceMs - 50 && e.name) urls.push(e.name);
                                    }
                                } catch (err) {}

                                const roots = Array.from(document.querySelectorAll('[role="dialog"], .artdeco-modal, [data-test-modal]'));
                                let scanList = roots;

                                if (scanList.length === 0 && !scanWholeDoc) {
                                    const vw = window.innerWidth;
                                    const vh = window.innerHeight;
                                    const labels = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p')).filter(el => {
                                        if (el.children.length > 1) return false;
                                        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
                                        const r = el.getBoundingClientRect();
                                        return txt === 'applicant details' && r.width > 0 && r.top < 160 && r.left > vw * 0.22;
                                    });
                                    for (const label of labels) {
                                        let best = null;
                                        let cur = label.parentElement;
                                        while (cur && cur !== document.body && cur !== document.documentElement) {
                                            const r = cur.getBoundingClientRect();
                                            if (r.left < vw * 0.20 || r.width > vw * 0.72) break;
                                            if (r.width >= 280 && r.height >= vh * 0.45) best = cur;
                                            cur = cur.parentElement;
                                        }
                                        if (best) {
                                            scanList = [best];
                                            break;
                                        }
                                    }
                                } else if (scanList.length === 0 && scanWholeDoc) {
                                    scanList = [document];
                                }

                                for (const root of scanList) {
                                    const els = root.querySelectorAll ? root.querySelectorAll('iframe, embed, object, a[href]') : [];
                                    for (const el of els) {
                                        if (el.src) urls.push(el.src);
                                        if (el.data) urls.push(el.data);
                                        if (el.href) urls.push(el.href);
                                    }
                                }
                                return urls;
                            }, perfMark, allowFullDoc).catch(() => []);

                            for (const u of frameUrls) {
                                if (isLikelyResumeUrl(u) && !usedResumeUrls.has(u)) {
                                    extractedCdnUrls.add(u);
                                }
                            }
                        } catch (e) {}
                    }
                }

                let savedSuccess = false;
                let duplicateBlocked = false;

                const trySaveBuffer = (buf, srcUrl, label) => {
                    if (!buf) return false;
                    const ext = detectResumeExt(buf);
                    if (!ext) return false;

                    const hash = getBufferHash(buf);
                    const shortUrl = srcUrl ? ` [${srcUrl.split('?')[0].slice(0, 80)}]` : '';
                    if (savedFileHashes.has(hash)) {
                        duplicateBlocked = true;
                        console.log(`-> DUPLICATE SKIPPED (${label}): Matches ${savedFileHashes.get(hash)}${shortUrl}`);
                        return false;
                    }

                    savedFileHashes.set(hash, sanitizedName);
                    if (srcUrl && srcUrl.length > 10) usedResumeUrls.add(srcUrl);

                    const outPath = path.join(downloadPath, `${sanitizedName}${ext}`);
                    fs.writeFileSync(outPath, buf);
                    totalSaved++;
                    console.log(`-> SUCCESS! Saved ${sanitizedName}${ext} (${Math.round(buf.length / 1024)} KB) via ${label}${shortUrl}`);
                    return true;
                };

                // Layer 1: Network response buffer captured during this candidate window
                if (validResumeBuf && trySaveBuffer(validResumeBuf, validResumeUrl, 'network')) {
                    savedSuccess = true;
                }

                // Layer 2: Fetch each fresh URL (browser context first, Node https fallback)
                if (!savedSuccess && extractedCdnUrls.size > 0) {
                    const cookies = await activeTargetPage.cookies().catch(() => []);
                    const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');
                    const ua = await activeTargetPage.evaluate(() => navigator.userAgent).catch(() => 'Mozilla/5.0');

                    const urlList = Array.from(extractedCdnUrls).filter(u => !usedResumeUrls.has(u));
                    for (const u of urlList) {
                        let buf = null;
                        if (u.startsWith('blob:')) {
                            for (const frame of activeTargetPage.frames()) {
                                buf = await fetchBufferInContext(frame, u);
                                if (buf) break;
                            }
                            if (!buf && activeTargetPage !== page) {
                                for (const frame of page.frames()) {
                                    buf = await fetchBufferInContext(frame, u);
                                    if (buf) break;
                                }
                            }
                        } else {
                            buf = await fetchBufferInContext(activeTargetPage, u);
                            if (!buf) buf = await downloadBuffer(u, cookieHeader, ua);
                        }

                        if (buf && trySaveBuffer(buf, u, u.startsWith('blob:') ? 'blob-fetch' : 'url-fetch')) {
                            savedSuccess = true;
                            break;
                        }
                    }
                }

                // Layer 3: Click Download button inside modal + watch native Downloads folder
                if (!savedSuccess) {
                    const modalDl = await clickModalDownloadButton(page);
                    if (modalDl.clicked && modalDl.href && isLikelyResumeUrl(modalDl.href) && !usedResumeUrls.has(modalDl.href)) {
                        const buf = await fetchBufferInContext(page, modalDl.href);
                        if (buf && trySaveBuffer(buf, modalDl.href, 'modal-link')) {
                            savedSuccess = true;
                        }
                    }

                    if (!savedSuccess) {
                        for (let waitStep = 0; waitStep < 26; waitStep++) {
                            await new Promise(r => setTimeout(r, 500));
                            try {
                                const currentFiles = fs.readdirSync(downloadPath);
                                const isDownloading = currentFiles.some(f => /\.(crdownload|tmp|opdownload)$/i.test(f));

                                const completed = currentFiles
                                    .filter(f => !filesBefore.has(f) && !/\.(crdownload|tmp|opdownload)$/i.test(f) && !f.startsWith('.'))
                                    .map(f => {
                                        const full = path.join(downloadPath, f);
                                        const stat = fs.statSync(full);
                                        return { name: f, full, time: stat.mtime.getTime(), size: stat.size };
                                    })
                                    .filter(f => f.size >= 1024 && f.time >= downloadStartTime - 3000)
                                    .sort((a, b) => b.time - a.time);

                                if (completed.length > 0) {
                                    const newest = completed[0];
                                    const nativeBuf = fs.readFileSync(newest.full);
                                    const detectedExt = detectResumeExt(nativeBuf);
                                    const fileExt = path.extname(newest.name).toLowerCase();
                                    const finalExt = detectedExt || (['.pdf', '.docx', '.doc'].includes(fileExt) ? fileExt : null);

                                    if (!finalExt) {
                                        fs.unlinkSync(newest.full);
                                        continue;
                                    }

                                    const hash = getBufferHash(nativeBuf);
                                    if (savedFileHashes.has(hash)) {
                                        fs.unlinkSync(newest.full);
                                        duplicateBlocked = true;
                                        console.log(`-> DUPLICATE SKIPPED (native download): Matches ${savedFileHashes.get(hash)}`);
                                        break;
                                    }

                                    savedFileHashes.set(hash, sanitizedName);
                                    const outPath = path.join(downloadPath, `${sanitizedName}${finalExt}`);
                                    if (newest.full !== outPath) {
                                        if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
                                        fs.renameSync(newest.full, outPath);
                                    }
                                    totalSaved++;
                                    console.log(`-> SUCCESS! Saved ${sanitizedName}${finalExt} (${Math.round(newest.size / 1024)} KB) via native-download`);
                                    savedSuccess = true;
                                    break;
                                }

                                if (!isDownloading && waitStep >= (modalDl.clicked ? 12 : 4)) break;
                            } catch (e) {}
                        }
                    }
                }

                captureActive = false;

                // Clean up any leftover stray temp/numeric files created during this attempt
                try {
                    const filesAfter = fs.readdirSync(downloadPath);
                    for (const f of filesAfter) {
                        if (!filesBefore.has(f) && !f.startsWith(`${sanitizedName}.`) && /^\d{10,16}\.(pdf|docx?)$/i.test(f)) {
                            try { fs.unlinkSync(path.join(downloadPath, f)); } catch (e) {}
                        }
                    }
                } catch (e) {}

                if (!savedSuccess) {
                    if (duplicateBlocked) totalDuplicates++;
                    else totalFailed++;
                    console.log(`-> Failed for ${candidateName} (modal=${act.modalOpen}, tab=${act.newTab}, urls=${extractedCdnUrls.size}, dup=${duplicateBlocked})`);
                }

                // Clean up extra tabs and modal before moving to the next candidate
                const afterPages = await browser.pages();
                for (const p of afterPages) {
                    if (p !== page) await p.close().catch(() => {});
                }
                await closeOpenModals(page);

            } catch (candidateErr) {
                captureActive = false;
                totalFailed++;
                console.log(`-> Recovering from glitch (${candidateErr.message}) and continuing...`);
                await new Promise(r => setTimeout(r, 1500));
            }
        }

    } catch (error) {
        console.error('An error occurred:', error.message);
    }

    console.log('\nProcess complete. Browser will stay open.');
})();