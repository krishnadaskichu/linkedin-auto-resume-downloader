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
    if (buf[0] === 0x50 && buf[1] === 0x4B && buf[2] === 0x03 && buf[3] === 0x04) {
        const probe = buf.slice(0, Math.min(buf.length, 65536)).toString('latin1');
        if (probe.includes('word/') || probe.includes('[Content_Types].xml')) {
            return '.docx';
        }
        return null;
    }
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
        .replace(/\s+is\s+(open\s+to\s+work|hiring)\b.*$/i, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function namesRoughlyMatch(rowName, fullName) {
    const isTrunc = /(\.{2,}|…)\s*$/.test((rowName || '').trim());
    const a = normalizeText((rowName || '').replace(/(\.{2,}|…)+\s*$/g, ''));
    const b = normalizeText((fullName || '').replace(/(\.{2,}|…)+\s*$/g, ''));
    if (!a || !b) return false;
    if (a === b) return true;
    const ca = a.replace(/[^a-z0-9]/g, '');
    const cb = b.replace(/[^a-z0-9]/g, '');
    if (ca && ca === cb) return true;
    if (isTrunc && a.length >= 4 && b.startsWith(a)) return true;
    if (isTrunc && ca.length >= 4 && cb.startsWith(ca)) return true;
    return false;
}

function cleanFileName(rawName) {
    const cleaned = (rawName || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+is\s+(open\s+to\s+work|hiring)\b.*$/i, '')
        .replace(/[^a-zA-Z0-9]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 80)
        .replace(/_+$/, '');
    return cleaned.length > 1 ? cleaned : `Candidate_${Date.now()}`;
}

function isHiringPageUrl(url) {
    if (!url) return false;
    const u = url.toLowerCase();
    return u.includes('/hiring/') || u.includes('/applicants');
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

async function ensureOnHiringPage(page, lastHiringUrl) {
    if (isHiringPageUrl(page.url())) return true;
    console.log(`-> Guard: drifted to "${page.url()}". Returning to Hiring Applicants...`);
    await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
    await new Promise(r => setTimeout(r, 1800));
    if (isHiringPageUrl(page.url())) return true;

    if (lastHiringUrl) {
        await page.goto(lastHiringUrl, { waitUntil: 'networkidle2' }).catch(() => {});
        await new Promise(r => setTimeout(r, 2000));
    }
    return isHiringPageUrl(page.url());
}

async function closeOpenModals(page) {
    const isResumeModalOpen = async () => {
        return page.evaluate(() => {
            const isDetailsDrawer = (el) => {
                const txt = (el.textContent || '').slice(0, 200).toLowerCase();
                return txt.includes('applicant details');
            };

            const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .artdeco-modal, [data-test-modal]'));
            if (dialogs.some(d => {
                if (isDetailsDrawer(d)) return false;
                const r = d.getBoundingClientRect();
                return r.width > 120 && r.height > 120;
            })) return true;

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

    await page.keyboard.press('Escape').catch(() => {});
    await new Promise(r => setTimeout(r, 350));
    if (!(await isResumeModalOpen())) return;

    const xBtnCoords = await page.evaluate(() => {
        const vw = window.innerWidth;
        const buttons = Array.from(document.querySelectorAll('button, [role="button"]'));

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

    if (xBtnCoords) {
        await page.mouse.click(xBtnCoords.x, xBtnCoords.y).catch(() => {});
        await new Promise(r => setTimeout(r, 350));
        if (!(await isResumeModalOpen())) return;
    }

    await page.mouse.click(12, 300).catch(() => {});
    await new Promise(r => setTimeout(r, 350));
}

async function scrollOuterPage(page, mode) {
    await page.evaluate((scrollMode) => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const targets = [document.scrollingElement || document.documentElement];

        for (const el of document.querySelectorAll('*')) {
            if (el === document.body || el === document.documentElement) continue;
            const style = window.getComputedStyle(el);
            const canScroll = (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay') &&
                el.scrollHeight > el.clientHeight + 20;
            if (!canScroll) continue;
            const r = el.getBoundingClientRect();
            if (r.width >= vw * 0.45 && r.height >= vh * 0.45) {
                targets.push(el);
            }
        }

        for (const t of targets) {
            t.scrollTop = scrollMode === 'bottom' ? t.scrollHeight : 0;
            t.dispatchEvent(new Event('scroll', { bubbles: true }));
        }
        window.scrollTo(0, scrollMode === 'bottom' ? document.body.scrollHeight : 0);
    }, mode).catch(() => {});

    if (mode === 'bottom') {
        await page.mouse.move(640, 260).catch(() => {});
        await page.mouse.wheel({ deltaY: 1200 }).catch(() => {});
    }
}

async function getDetailsPanelCandidate(page) {
    return page.evaluate(() => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        const findDetailsPanel = () => {
            const labels = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p')).filter(el => {
                if (el.children.length > 1) return false;
                const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
                if (txt !== 'applicant details') return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && r.top > -300 && r.top < 240 && r.left > vw * 0.22;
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

        const cleanName = (raw) => {
            let s = (raw || '').replace(/\s+/g, ' ').trim();
            if (s.length >= 6 && s.length % 2 === 0) {
                const half = s.slice(0, s.length / 2);
                if (s.slice(s.length / 2) === half) s = half;
            }
            const parts = s.split(' ');
            if (parts.length >= 2 && parts.length % 2 === 0) {
                const mid = parts.length / 2;
                if (parts.slice(0, mid).join(' ') === parts.slice(mid).join(' ')) {
                    s = parts.slice(0, mid).join(' ');
                }
            }
            s = s.replace(/\s*[·•]\s*[123](st|nd|rd)\+?\b.*$/i, '').trim();
            return s;
        };

        const panel = findDetailsPanel();
        if (!panel) return { open: false, name: '', key: '', panelLeft: 0 };

        const pr = panel.getBoundingClientRect();

        const candidates = [];
        const nodes = Array.from(panel.querySelectorAll('h1, h2, h3, a[href*="/in/"], .artdeco-entity-lockup__title'));
        for (const el of nodes) {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            if (r.top < pr.top + 35 || r.top > pr.top + 320) continue;

            const ariaSpan = el.querySelector('span[aria-hidden="true"]');
            const rawTxt = ariaSpan ? ariaSpan.textContent : el.textContent;
            const txt = cleanName(rawTxt);
            if (txt.length < 2 || txt.length > 90) continue;
            if (/^(applicant details|resume|view resume|shortlist|contact|reject|qualifications|screening questions|interview with ai|mutual connections?)$/i.test(txt)) continue;
            if (/(mutual connection|applied \d|connections$)/i.test(txt)) continue;

            const tag = el.tagName.toLowerCase();
            const fontSize = parseFloat(window.getComputedStyle(el).fontSize) || 14;
            const priority = tag === 'h1' ? 4 : tag === 'h2' ? 3.5 : (tag === 'a' && (el.getAttribute('href') || '').includes('/in/')) ? 3 : tag === 'h3' ? 2.5 : 2;
            candidates.push({ el, txt, top: r.top, fontSize, priority });
        }

        candidates.sort((a, b) => {
            if (Math.abs(a.fontSize - b.fontSize) > 2) return b.fontSize - a.fontSize;
            if (Math.abs(a.priority - b.priority) > 0.1) return b.priority - a.priority;
            return a.top - b.top;
        });

        const topMatch = candidates.length > 0 ? candidates[0] : null;
        const name = topMatch ? topMatch.txt : '';

        let uniqueId = '';
        const urlMatch = window.location.href.match(/(?:applicants\/|selectedApplicant=|applicantId=)(\d{5,})/i);
        if (urlMatch) {
            uniqueId = `app_${urlMatch[1]}`;
        } else if (topMatch) {
            const ownLink = topMatch.el.closest('a[href*="/in/"]') || topMatch.el.querySelector('a[href*="/in/"]');
            if (ownLink) {
                uniqueId = (ownLink.getAttribute('href') || '').split('?')[0];
            }
        }

        let subline = '';
        if (topMatch) {
            const headerBlock = topMatch.el.parentElement;
            if (headerBlock) {
                subline = (headerBlock.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90).toLowerCase();
            }
        }

        const key = uniqueId || `${name.toLowerCase()}::${subline}`;

        return {
            open: true,
            name,
            key,
            panelLeft: Math.round(pr.left),
            panelTop: Math.round(pr.top),
            panelWidth: Math.round(pr.width)
        };
    }).catch(() => ({ open: false, name: '', key: '', panelLeft: 0 }));
}

async function scrollDetailsPanelTop(page) {
    await page.evaluate(() => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const labels = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p')).filter(el => {
            if (el.children.length > 1) return false;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            const r = el.getBoundingClientRect();
            return txt === 'applicant details' && r.width > 0 && r.top > -300 && r.top < 240 && r.left > vw * 0.22;
        });

        let panel = null;
        for (const label of labels) {
            let cur = label.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const r = cur.getBoundingClientRect();
                if (r.left < vw * 0.20 || r.width > vw * 0.72) break;
                if (r.width >= 280 && r.height >= vh * 0.45) panel = cur;
                cur = cur.parentElement;
            }
            if (panel) break;
        }
        if (!panel) return;

        panel.scrollTop = 0;
        for (const el of panel.querySelectorAll('*')) {
            if (el.scrollTop > 0) el.scrollTop = 0;
        }
    }).catch(() => {});
}

async function findResumeButtonInPanel(page) {
    return page.evaluate(() => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        const labels = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p')).filter(el => {
            if (el.children.length > 1) return false;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            const r = el.getBoundingClientRect();
            return txt === 'applicant details' && r.width > 0 && r.top > -300 && r.top < 240 && r.left > vw * 0.22;
        });

        let panel = null;
        for (const label of labels) {
            let cur = label.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const r = cur.getBoundingClientRect();
                if (r.left < vw * 0.20 || r.width > vw * 0.72) break;
                if (r.width >= 280 && r.height >= vh * 0.45) panel = cur;
                cur = cur.parentElement;
            }
            if (panel) break;
        }
        if (!panel) return { found: false };

        const isVisibleOnTop = (el) => {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            const cx = Math.min(Math.max(r.left + r.width / 2, 1), vw - 1);
            const cy = Math.min(Math.max(r.top + r.height / 2, 1), vh - 1);
            const hit = document.elementFromPoint(cx, cy);
            return Boolean(hit && (el === hit || el.contains(hit) || hit.contains(el)));
        };

        const scoreResumeEl = (el) => {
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

        const matches = Array.from(panel.querySelectorAll('a, button, [role="button"]'))
            .map(el => ({ el, score: scoreResumeEl(el) }))
            .filter(item => item.score > 0)
            .sort((a, b) => b.score - a.score);

        for (const item of matches) {
            if (!isVisibleOnTop(item.el)) {
                item.el.scrollIntoView({ behavior: 'instant', block: 'nearest' });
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
    }).catch(() => ({ found: false }));
}

async function getPanelHeaderButtons(page) {
    return page.evaluate(() => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        const labels = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p')).filter(el => {
            if (el.children.length > 1) return false;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            const r = el.getBoundingClientRect();
            return txt === 'applicant details' && r.width > 0 && r.top > -300 && r.top < 240 && r.left > vw * 0.22;
        });

        let panel = null;
        for (const label of labels) {
            let cur = label.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const r = cur.getBoundingClientRect();
                if (r.left < vw * 0.20 || r.width > vw * 0.72) break;
                if (r.width >= 280 && r.height >= vh * 0.45) panel = cur;
                cur = cur.parentElement;
            }
            if (panel) break;
        }
        if (!panel) return { foundPanel: false, next: null, close: null };

        const pr = panel.getBoundingClientRect();
        const headerBtns = Array.from(panel.querySelectorAll('button, [role="button"]'))
            .map(el => {
                const r = el.getBoundingClientRect();
                const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                const title = (el.getAttribute('title') || '').toLowerCase();
                const style = window.getComputedStyle(el);
                const disabled = Boolean(
                    el.disabled ||
                    el.getAttribute('aria-disabled') === 'true' ||
                    style.pointerEvents === 'none' ||
                    parseFloat(style.opacity || '1') < 0.45
                );
                return { el, r, aria, title, disabled };
            })
            .filter(b =>
                b.r.width >= 14 && b.r.width <= 68 &&
                b.r.height >= 14 && b.r.height <= 68 &&
                b.r.top >= pr.top - 5 && b.r.top <= pr.top + 90 &&
                b.r.left >= pr.left + pr.width * 0.55
            )
            .sort((a, b) => a.r.left - b.r.left);

        let nextBtn = headerBtns.find(b =>
            (b.aria.includes('next') || b.title.includes('next')) &&
            !b.aria.includes('close') && !b.aria.includes('dismiss')
        );
        let closeBtn = headerBtns.find(b =>
            b.aria.includes('close') || b.aria.includes('dismiss') || b.title.includes('close')
        );

        if (!nextBtn && headerBtns.length >= 3) {
            nextBtn = headerBtns[headerBtns.length - 2];
        }
        if (!closeBtn && headerBtns.length >= 1) {
            closeBtn = headerBtns[headerBtns.length - 1];
        }

        const toInfo = (b) => b ? {
            disabled: b.disabled,
            x: Math.round(b.r.left + b.r.width / 2),
            y: Math.round(b.r.top + b.r.height / 2),
            aria: b.aria
        } : null;

        return {
            foundPanel: true,
            next: toInfo(nextBtn),
            close: toInfo(closeBtn)
        };
    }).catch(() => ({ foundPanel: false, next: null, close: null }));
}

async function advanceWithNextArrow(page, prevKey, prevName) {
    await scrollOuterPage(page, 'top');
    await new Promise(r => setTimeout(r, 150));

    let btns = await getPanelHeaderButtons(page);
    if (!btns.foundPanel || !btns.next) {
        return { moved: false, reason: 'no-arrow' };
    }
    if (btns.next.disabled) {
        await new Promise(r => setTimeout(r, 800));
        btns = await getPanelHeaderButtons(page);
        if (!btns.next || btns.next.disabled) {
            return { moved: false, reason: 'disabled' };
        }
    }

    const waitForChange = async (tries) => {
        for (let i = 0; i < tries; i++) {
            await new Promise(r => setTimeout(r, 400));
            const curr = await getDetailsPanelCandidate(page);
            if (!curr.open) return { moved: false, reason: 'panel-closed' };
            if (curr.name && (curr.key !== prevKey || curr.name !== prevName)) {
                return { moved: true, candidate: curr };
            }
        }
        return null;
    };

    if (btns.next.y > 0) {
        await page.mouse.click(btns.next.x, btns.next.y).catch(() => {});
        const res1 = await waitForChange(12);
        if (res1) return res1;
    }

    await page.evaluate(() => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const labels = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p')).filter(el => {
            if (el.children.length > 1) return false;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            const r = el.getBoundingClientRect();
            return txt === 'applicant details' && r.width > 0 && r.top > -300 && r.top < 240 && r.left > vw * 0.22;
        });
        let panel = null;
        for (const label of labels) {
            let cur = label.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const r = cur.getBoundingClientRect();
                if (r.left < vw * 0.20 || r.width > vw * 0.72) break;
                if (r.width >= 280 && r.height >= vh * 0.45) panel = cur;
                cur = cur.parentElement;
            }
            if (panel) break;
        }
        if (!panel) return;
        const pr = panel.getBoundingClientRect();
        const headerBtns = Array.from(panel.querySelectorAll('button, [role="button"]'))
            .filter(el => {
                const r = el.getBoundingClientRect();
                return r.width >= 14 && r.width <= 68 && r.height >= 14 && r.height <= 68 &&
                       r.top >= pr.top - 5 && r.top <= pr.top + 90 && r.left >= pr.left + pr.width * 0.55;
            })
            .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);

        let nextBtn = headerBtns.find(el => {
            const aria = (el.getAttribute('aria-label') || '').toLowerCase();
            const title = (el.getAttribute('title') || '').toLowerCase();
            return (aria.includes('next') || title.includes('next')) && !aria.includes('close') && !aria.includes('dismiss');
        });
        if (!nextBtn && headerBtns.length >= 3) nextBtn = headerBtns[headerBtns.length - 2];
        if (nextBtn && !nextBtn.disabled && nextBtn.getAttribute('aria-disabled') !== 'true') {
            nextBtn.click();
        }
    }).catch(() => {});

    const res2 = await waitForChange(10);
    if (res2) return res2;

    return { moved: false, reason: 'no-change' };
}

async function getLeftListRows(page) {
    return page.evaluate(() => {
        const url = window.location.href.toLowerCase();
        if (!url.includes('/hiring/') && !url.includes('/applicants')) return [];

        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const noise = /^(must-have|preferred|top fit|good fit|maybe|not a fit|review|in review|auto-rejected|shortlisted|hiring pro|applicants|filter and sort|name|title|company|location|qualifications|view resume|resume|download|message|call|more|messaging|search|hiring dashboard|candidate search|next|previous|applicant details)$/i;

        const isInsideHiringPro = (el) => {
            let cur = el;
            let depth = 0;
            while (cur && cur !== document.body && depth < 12) {
                const r = cur.getBoundingClientRect();
                if (r.width > 180 && r.width < vw * 0.45 && r.left < 80) {
                    const head = (cur.textContent || '').slice(0, 140).toLowerCase();
                    if (head.includes('hiring pro') && head.includes('chat')) return true;
                }
                cur = cur.parentElement;
                depth++;
            }
            return false;
        };

        let detailsPanel = null;
        const labels = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p')).filter(el => {
            if (el.children.length > 1) return false;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            const r = el.getBoundingClientRect();
            return txt === 'applicant details' && r.width > 0 && r.top > -300 && r.top < 240 && r.left > vw * 0.22;
        });
        for (const label of labels) {
            let cur = label.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const r = cur.getBoundingClientRect();
                if (r.left < vw * 0.20 || r.width > vw * 0.72) break;
                if (r.width >= 280 && r.height >= vh * 0.45) detailsPanel = cur;
                cur = cur.parentElement;
            }
            if (detailsPanel) break;
        }
        const maxLeftX = detailsPanel ? detailsPanel.getBoundingClientRect().left - 10 : vw * 0.78;

        // Primary detector: Hiring Pro applicant cards anchored strictly by "Applied on:"
        const appliedEls = Array.from(document.querySelectorAll('span, p, div, time')).filter(el => {
            if (el.children.length > 2) return false;
            if (el.closest('header, nav, [role="dialog"], .artdeco-modal, .msg-overlay-container, #msg-overlay')) return false;
            if (detailsPanel && detailsPanel.contains(el)) return false;
            if (isInsideHiringPro(el)) return false;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (txt.length < 10 || txt.length > 40) return false;
            if (!/^applied\s+on\s*:/i.test(txt)) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.top >= 95 && r.top <= vh - 5 && r.left < maxLeftX;
        });

        const cardRows = [];
        const seenCards = new Set();
        const seenSigs = new Set();

        for (const appEl of appliedEls) {
            const ar = appEl.getBoundingClientRect();
            let card = null;
            let cur = appEl.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const style = window.getComputedStyle(cur);
                if ((style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay') && cur.scrollHeight > cur.clientHeight + 10) break;
                const r = cur.getBoundingClientRect();
                if (r.height > 260) break;
                const appliedMatches = (cur.textContent || '').match(/applied\s+on\s*:/gi);
                if (appliedMatches && appliedMatches.length > 1) break;
                if (r.width >= 240 && r.height >= 48 && r.height <= 240) {
                    card = cur;
                }
                cur = cur.parentElement;
            }
            if (!card) card = appEl.parentElement;
            if (!card || seenCards.has(card)) continue;
            seenCards.add(card);

            const cr = card.getBoundingClientRect();
            if (cr.top > vh - 10 || cr.bottom < 100) continue;

            const nameCandidates = Array.from(card.querySelectorAll('span, p, div, a, h1, h2, h3, strong')).filter(el => {
                if (el === appEl || el.contains(appEl) || appEl.contains(el)) return false;
                if (el.children.length > 3) return false;
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) return false;
                if (Math.abs(r.left - ar.left) > 130) return false;
                if (r.bottom > ar.top + 14 || r.top < cr.top - 5) return false;
                const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
                if (txt.length < 2 || txt.length > 90) return false;
                if (/^(applied|updated)\b/i.test(txt) || noise.test(txt)) return false;
                return true;
            });

            nameCandidates.sort((a, b) => {
                const fa = parseFloat(window.getComputedStyle(a).fontSize) || 14;
                const fb = parseFloat(window.getComputedStyle(b).fontSize) || 14;
                if (Math.abs(fa - fb) > 1.5) return fb - fa;
                if (a.children.length !== b.children.length) return a.children.length - b.children.length;
                const ta = (a.textContent || '').replace(/\s+/g, ' ').trim();
                const tb = (b.textContent || '').replace(/\s+/g, ' ').trim();
                return tb.length - ta.length;
            });

            const nameEl = nameCandidates[0] || null;
            let name = nameEl ? (nameEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
            if (!name) {
                const img = card.querySelector('img[alt]');
                if (img && img.alt && img.alt.trim().length >= 2) {
                    name = img.alt
                        .replace(/^photo of\s+/i, '')
                        .replace(/\s+is\s+(open\s+to\s+work|hiring)\b.*$/i, '')
                        .trim();
                }
            }
            if (!name) continue;

            const targetEl = nameEl || appEl;
            const tr = targetEl.getBoundingClientRect();
            const link = card.tagName === 'A' ? card : card.querySelector('a[href*="/hiring/applicants/"]');
            const href = link ? (link.getAttribute('href') || '').split('?')[0] : '';
            const cardSnippet = (card.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 110).toLowerCase();
            const rowSig = href || cardSnippet;
            if (seenSigs.has(rowSig)) continue;
            seenSigs.add(rowSig);

            cardRows.push({
                name,
                rowSig,
                x: Math.round(tr.left + Math.min(tr.width / 2, 75)),
                y: Math.round(tr.top + tr.height / 2),
                appX: Math.round(ar.left + Math.min(ar.width / 2, 60)),
                appY: Math.round(ar.top + ar.height / 2),
                top: Math.round(cr.top)
            });
        }

        if (cardRows.length > 0) {
            cardRows.sort((a, b) => a.top - b.top);
            return cardRows;
        }

        // Fallback detector: classic LinkedIn Hiring list selectors
        const rawEls = Array.from(document.querySelectorAll(
            'a[href*="/hiring/applicants/"] span[aria-hidden="true"], .hiring-applicants__list-item .artdeco-entity-lockup__title span[aria-hidden="true"], .artdeco-entity-lockup__title strong, .artdeco-entity-lockup__title span[aria-hidden="true"]'
        ));

        const items = [];
        for (const el of rawEls) {
            if (el.closest('header, nav, [role="dialog"], .artdeco-modal, .msg-overlay-container, #msg-overlay')) continue;
            if (detailsPanel && detailsPanel.contains(el)) continue;
            if (isInsideHiringPro(el)) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || r.left > maxLeftX) continue;
            if (r.top < 100 || r.top > vh - 5) continue;

            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (txt.length < 3 || txt.length > 90 || noise.test(txt)) continue;
            if (/^(applied|updated)\b/i.test(txt) || /^\d+\/\d+$/.test(txt) || /^\d+$/.test(txt)) continue;
            items.push({ el, r, txt });
        }

        const rows = [];
        const seen = new Set();
        for (const item of items.sort((a, b) => a.r.top - b.r.top)) {
            const card = item.el.closest('a[href*="/hiring/applicants/"], li.hiring-applicants__list-item, li, div[role="row"], div[role="button"], div[tabindex]') || item.el.parentElement;
            const link = (card && card.tagName === 'A' ? card : (card && card.querySelector ? card.querySelector('a[href*="/hiring/applicants/"]') : null));
            const href = link ? (link.getAttribute('href') || '').split('?')[0] : '';
            const cardSnippet = card ? (card.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 110).toLowerCase() : item.txt.toLowerCase();
            const rowSig = href || cardSnippet;
            if (seen.has(rowSig)) continue;
            seen.add(rowSig);

            rows.push({
                name: item.txt,
                rowSig,
                x: Math.round(item.r.left + Math.min(item.r.width / 2, 75)),
                y: Math.round(item.r.top + item.r.height / 2),
                appX: Math.round(item.r.left + Math.min(item.r.width / 2, 75)),
                appY: Math.round(item.r.top + item.r.height / 2),
                top: Math.round(item.r.top)
            });
        }
        return rows;
    }).catch(() => []);
}

async function scrollInnerListStep(page, direction = 'down', fallbackPoint = null) {
    const res = await page.evaluate((dir) => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        const isInsideHiringPro = (el) => {
            let cur = el;
            let depth = 0;
            while (cur && cur !== document.body && depth < 12) {
                const r = cur.getBoundingClientRect();
                if (r.width > 180 && r.width < vw * 0.45 && r.left < 80) {
                    const head = (cur.textContent || '').slice(0, 140).toLowerCase();
                    if (head.includes('hiring pro') && head.includes('chat')) return true;
                }
                cur = cur.parentElement;
                depth++;
            }
            return false;
        };

        let detailsPanel = null;
        const labels = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p')).filter(el => {
            if (el.children.length > 1) return false;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            const r = el.getBoundingClientRect();
            return txt === 'applicant details' && r.width > 0 && r.top > -300 && r.top < 240 && r.left > vw * 0.22;
        });
        for (const label of labels) {
            let cur = label.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const r = cur.getBoundingClientRect();
                if (r.left < vw * 0.20 || r.width > vw * 0.72) break;
                if (r.width >= 280 && r.height >= vh * 0.45) detailsPanel = cur;
                cur = cur.parentElement;
            }
            if (detailsPanel) break;
        }
        const maxLeftX = detailsPanel ? detailsPanel.getBoundingClientRect().left - 10 : vw * 0.78;

        let sampleEls = Array.from(document.querySelectorAll('span, p, div, time')).filter(el => {
            if (el.children.length > 2) return false;
            if (el.closest('header, nav, [role="dialog"], .artdeco-modal, .msg-overlay-container, #msg-overlay')) return false;
            if (detailsPanel && detailsPanel.contains(el)) return false;
            if (isInsideHiringPro(el)) return false;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (txt.length < 10 || txt.length > 40) return false;
            if (!/^applied\s+on\s*:/i.test(txt)) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.left < maxLeftX && r.top > 95;
        });

        if (sampleEls.length === 0) {
            sampleEls = Array.from(document.querySelectorAll(
                'a[href*="/hiring/applicants/"] span[aria-hidden="true"], .hiring-applicants__list-item .artdeco-entity-lockup__title span[aria-hidden="true"]'
            )).filter(el => {
                if (el.closest('header, nav, [role="dialog"], .artdeco-modal, .msg-overlay-container, #msg-overlay')) return false;
                if (detailsPanel && detailsPanel.contains(el)) return false;
                if (isInsideHiringPro(el)) return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && r.left < maxLeftX && r.top > 100;
            });
        }

        const containerVotes = new Map();
        for (const el of sampleEls) {
            let cur = el.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const style = window.getComputedStyle(cur);
                const scrollableStyle = style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay';
                const canScroll = scrollableStyle && cur.scrollHeight > cur.clientHeight + 10;
                if (canScroll && cur.clientHeight >= 100 && cur.getBoundingClientRect().width > 180) {
                    containerVotes.set(cur, (containerVotes.get(cur) || 0) + 1);
                    break;
                }
                cur = cur.parentElement;
            }
        }

        let inner = null;
        let bestVotes = 0;
        for (const [el, votes] of containerVotes.entries()) {
            if (votes > bestVotes) {
                bestVotes = votes;
                inner = el;
            }
        }

        if (!inner) {
            return { found: false, moved: false, atBottom: true, before: 0, after: 0, scrollHeight: 0, wheelPoint: null };
        }

        const before = inner.scrollTop;
        if (dir === 'top') {
            inner.scrollTop = 0;
        } else {
            const step = Math.min(Math.max(Math.round(inner.clientHeight * 0.7), 220), 360);
            inner.scrollTop = Math.min(inner.scrollHeight, inner.scrollTop + step);
        }
        inner.dispatchEvent(new Event('scroll', { bubbles: true }));

        const after = inner.scrollTop;
        const atBottom = (after + inner.clientHeight) >= (inner.scrollHeight - 12);
        const cr = inner.getBoundingClientRect();
        return {
            found: true,
            moved: Math.abs(after - before) > 4,
            atBottom,
            before: Math.round(before),
            after: Math.round(after),
            scrollHeight: Math.round(inner.scrollHeight),
            wheelPoint: {
                x: Math.round(cr.left + Math.min(cr.width * 0.4, 240)),
                y: Math.round(cr.top + Math.min(cr.height / 2, 220))
            }
        };
    }, direction).catch(() => ({ found: false, moved: false, atBottom: true, before: 0, after: 0, scrollHeight: 0, wheelPoint: null }));

    if (direction === 'down') {
        const pt = fallbackPoint || res.wheelPoint;
        if (pt && pt.x > 0 && pt.y > 0) {
            await page.mouse.move(pt.x, pt.y).catch(() => {});
            await page.mouse.wheel({ deltaY: 420 }).catch(() => {});
        }
    }

    return res;
}

async function clickLeftListRow(page, targetRowSig, targetName) {
    const rows = await getLeftListRows(page);
    const match = rows.find(r => r.rowSig === targetRowSig || r.name === targetName) || rows[0];
    if (!match) return false;

    const isSafeClickPoint = async (x, y) => {
        return page.evaluate((px, py) => {
            const el = document.elementFromPoint(px, py);
            if (!el) return false;
            if (el.closest('header, nav, .msg-overlay-container, #msg-overlay')) return false;
            const a = el.closest('a[href]');
            if (a) {
                const href = (a.getAttribute('href') || '').toLowerCase();
                if (href.includes('/jobs/view/') || href.includes('/company/') || href.includes('/school/') || href.includes('/in/')) {
                    return false;
                }
            }
            return true;
        }, x, y).catch(() => false);
    };

    const waitPanelOpen = async (tries) => {
        for (let i = 0; i < tries; i++) {
            await new Promise(r => setTimeout(r, 400));
            const curr = await getDetailsPanelCandidate(page);
            if (curr.open && curr.name) return true;
        }
        return false;
    };

    // Attempt 1: click directly on the safe "Applied on:" label inside the row card
    if (match.appX && match.appY && await isSafeClickPoint(match.appX, match.appY)) {
        await new Promise(r => setTimeout(r, 150));
        await page.mouse.click(match.appX, match.appY).catch(() => {});
        if (await waitPanelOpen(8)) return true;
    }

    // Attempt 2: click on the candidate name if it is not an external link
    if (await isSafeClickPoint(match.x, match.y)) {
        await page.mouse.click(match.x, match.y).catch(() => {});
        if (await waitPanelOpen(8)) return true;
    }

    // Attempt 3: direct JS click on the row card container (ignoring external links)
    await page.evaluate((x, y) => {
        const el = document.elementFromPoint(x, y);
        if (!el || el.closest('header, nav')) return;
        const a = el.closest('a[href]');
        if (a && /(\/jobs\/view\/|\/company\/|\/school\/|\/in\/)/i.test(a.getAttribute('href') || '')) return;
        const clickable = el.closest('[role="button"], [role="row"], li, div[tabindex]') || el;
        if (typeof clickable.click === 'function') clickable.click();
    }, match.appX || match.x, match.appY || match.y).catch(() => {});

    return waitPanelOpen(8);
}

async function closeDetailsPanel(page) {
    await scrollOuterPage(page, 'top');
    await new Promise(r => setTimeout(r, 200));

    for (let attempt = 0; attempt < 3; attempt++) {
        const btns = await getPanelHeaderButtons(page);
        if (!btns.foundPanel) return true;
        if (btns.close) {
            await page.mouse.click(btns.close.x, btns.close.y).catch(() => {});
            await new Promise(r => setTimeout(r, 500));
            const check = await getDetailsPanelCandidate(page);
            if (!check.open) return true;
            await page.evaluate((x, y) => {
                const el = document.elementFromPoint(x, y);
                const btn = el ? (el.closest('button, [role="button"]') || el) : null;
                if (btn) btn.click();
            }, btns.close.x, btns.close.y).catch(() => {});
            await new Promise(r => setTimeout(r, 500));
        }
    }
    const finalCheck = await getDetailsPanelCandidate(page);
    return !finalCheck.open;
}

async function sweepInnerListForNextCandidate(page, pageProcessedNames, attemptedLeftRowSigs, prevKey) {
    let noProgressRounds = 0;
    let lastDiag = '';

    for (let round = 0; round < 20; round++) {
        if (!isHiringPageUrl(page.url())) break;
        await scrollOuterPage(page, 'top');
        const rows = await getLeftListRows(page);

        const nextRow = rows.find(row => {
            if (attemptedLeftRowSigs.has(row.rowSig)) return false;
            for (const doneName of pageProcessedNames) {
                if (namesRoughlyMatch(row.name, doneName)) return false;
            }
            return true;
        });

        if (nextRow) {
            attemptedLeftRowSigs.add(nextRow.rowSig);
            console.log(`-> Inner-list recovery found candidate: "${nextRow.name}". Opening...`);
            const clicked = await clickLeftListRow(page, nextRow.rowSig, nextRow.name);
            if (clicked) {
                await scrollOuterPage(page, 'top');
                const curr = await getDetailsPanelCandidate(page);
                if (curr.open && curr.name && curr.key !== prevKey) {
                    return { found: true, candidate: curr };
                }
            }
            continue;
        }

        const beforeSig = rows.map(r => r.rowSig).join('|');
        const anchorPt = rows.length > 0 ? { x: rows[rows.length - 1].x, y: rows[rows.length - 1].y } : null;
        const scrollRes = await scrollInnerListStep(page, 'down', anchorPt);
        await new Promise(r => setTimeout(r, 1000));

        const afterRows = await getLeftListRows(page);
        const afterSig = afterRows.map(r => r.rowSig).join('|');
        const listChanged = afterSig !== beforeSig;

        lastDiag = `rows=${afterRows.length}, innerScroller=${scrollRes.found} (${scrollRes.before}->${scrollRes.after}/${scrollRes.scrollHeight})`;

        if (!scrollRes.moved && !listChanged) {
            noProgressRounds++;
            if (noProgressRounds >= 3) break;
        } else {
            noProgressRounds = 0;
        }
    }

    console.log(`-> Inner-list recovery finished (${lastDiag || 'no rows detected'}).`);
    return { found: false };
}

async function getListSignature(page) {
    const rows = await getLeftListRows(page);
    return rows.slice(0, 6).map(r => r.name).join('|');
}

async function clickFirstCandidateRow(page) {
    for (let attempt = 0; attempt < 4; attempt++) {
        await scrollOuterPage(page, 'top');
        await scrollInnerListStep(page, 'top');
        await new Promise(r => setTimeout(r, 700));

        let rows = [];
        for (let wait = 0; wait < 10; wait++) {
            rows = await getLeftListRows(page);
            if (rows.length > 0) break;
            await new Promise(r => setTimeout(r, 500));
        }

        if (rows.length === 0) {
            console.log(`-> Waiting for candidates on new page (attempt ${attempt + 1}/4)...`);
            continue;
        }

        console.log(`-> Opening first candidate on new page: "${rows[0].name}"...`);
        const opened = await clickLeftListRow(page, rows[0].rowSig, rows[0].name);
        if (opened) return true;
    }

    return false;
}

async function detectCurrentPageNum(page, fallbackNum = 1) {
    return page.evaluate((fallback) => {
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
            if (!el || el.closest('header, [role="dialog"], .artdeco-modal')) continue;
            const parsed = parseInt((el.textContent || '').trim(), 10);
            if (!isNaN(parsed) && parsed > 0) return parsed;
        }

        const darkBtn = Array.from(document.querySelectorAll('button, a[href], [role="button"]')).find(el => {
            if (el.closest('header, [role="dialog"], .artdeco-modal, .msg-overlay-container, #msg-overlay')) return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || r.top < 180) return false;
            if (!/^\d{1,3}$/.test((el.textContent || '').trim())) return false;
            const bg = window.getComputedStyle(el).backgroundColor || '';
            const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
            if (!m) return false;
            const alpha = m[4] !== undefined ? parseFloat(m[4]) : 1;
            if (alpha < 0.5) return false;
            return ((parseInt(m[1], 10) + parseInt(m[2], 10) + parseInt(m[3], 10)) / 3) < 90;
        });
        if (darkBtn) {
            const parsed = parseInt((darkBtn.textContent || '').trim(), 10);
            if (!isNaN(parsed) && parsed > 0) return parsed;
        }
        return fallback;
    }, fallbackNum).catch(() => fallbackNum);
}

async function clickNextPagination(page, currentPageNum) {
    const info = await page.evaluate((fallbackPageNum) => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        const tabEl = Array.from(document.querySelectorAll('a, button, span, div')).find(el => {
            if (el.children.length > 1) return false;
            return /^applicants\s*\(\d+\)$/i.test((el.textContent || '').replace(/\s+/g, ' ').trim());
        });
        const filterEl = Array.from(document.querySelectorAll('button')).find(el =>
            /\(\d+\)/.test((el.textContent || '').trim()) && el.getBoundingClientRect().top < 260
        );
        const tabLabel = [
            tabEl ? tabEl.textContent.replace(/\s+/g, ' ').trim() : '',
            filterEl ? filterEl.textContent.replace(/\s+/g, ' ').trim() : ''
        ].filter(Boolean).join(' | ');

        let activeNum = fallbackPageNum;
        let detectedActive = false;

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
            if (el.closest('header, [role="dialog"], .artdeco-modal, .msg-overlay-container, #msg-overlay')) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || r.top < 150) continue;
            const parsed = parseInt((el.textContent || '').trim(), 10);
            if (!isNaN(parsed) && parsed > 0) {
                activeNum = parsed;
                detectedActive = true;
                break;
            }
        }

        const usable = Array.from(document.querySelectorAll('button, a[href], [role="button"]')).filter(el => {
            if (el.closest('header, [role="dialog"], .artdeco-modal, .msg-overlay-container, #msg-overlay')) return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || r.top < 180) return false;
            if (r.top > vh - 60 && r.left > vw * 0.72) return false;
            if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
            return true;
        });

        if (!detectedActive) {
            const darkBtn = usable.find(el => {
                if (!/^\d{1,3}$/.test((el.textContent || '').trim())) return false;
                const bg = window.getComputedStyle(el).backgroundColor || '';
                const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
                if (!m) return false;
                const alpha = m[4] !== undefined ? parseFloat(m[4]) : 1;
                if (alpha < 0.5) return false;
                const brightness = (parseInt(m[1], 10) + parseInt(m[2], 10) + parseInt(m[3], 10)) / 3;
                return brightness < 90;
            });
            if (darkBtn) {
                const parsed = parseInt((darkBtn.textContent || '').trim(), 10);
                if (!isNaN(parsed) && parsed > 0) {
                    activeNum = parsed;
                    detectedActive = true;
                }
            }
        }

        const nextTargetNum = String(activeNum + 1);

        const pageLabels = usable
            .map(el => (el.textContent || '').replace(/\s+/g, ' ').trim())
            .filter(t => /^\d{1,3}$/.test(t) || /^next\b/i.test(t) || /^previous\b/i.test(t));

        let nextBtn = usable.find(el => {
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            const aria = (el.getAttribute('aria-label') || '').toLowerCase();
            return txt === nextTargetNum || aria === `page ${nextTargetNum}`;
        });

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
            const r = nextBtn.getBoundingClientRect();
            nextBtn.click();
            return {
                clicked: true,
                targetPage: activeNum + 1,
                x: Math.round(r.left + r.width / 2),
                y: Math.round(r.top + r.height / 2),
                debug: `tab="${tabLabel}", active=${activeNum}, buttons=[${pageLabels.join(', ')}]`
            };
        }

        return {
            clicked: false,
            targetPage: activeNum,
            x: 0,
            y: 0,
            debug: `tab="${tabLabel}", active=${activeNum}, buttons=[${pageLabels.join(', ')}]`
        };
    }, currentPageNum).catch(() => ({ clicked: false, targetPage: currentPageNum, x: 0, y: 0, debug: 'eval-error' }));

    return info;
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
    const savedFileHashes = new Map();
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
    console.log('1. Close the "Hiring Pro" left sidebar for full candidate names.');
    console.log('2. Open your job post -> Applicants -> click the FIRST candidate.');
    console.log('======================================================\n');

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    await new Promise(resolve => {
        const ask = () => {
            rl.question('Type "go" and press ENTER once "Applicant details" is open: ', (ans) => {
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
        console.log('>>> RUNNING V82 UNIVERSAL RESUME DOWNLOADER <<<');
        await new Promise(r => setTimeout(r, 1000));

        const allOpenPages = await browser.pages();
        for (const p of allOpenPages) {
            await attachListeners(p);
            if (isHiringPageUrl(p.url())) {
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

        let lastHiringUrl = isHiringPageUrl(page.url()) ? page.url() : '';

        await scrollOuterPage(page, 'top');
        await new Promise(r => setTimeout(r, 400));

        let currentCandidate = await getDetailsPanelCandidate(page);
        if (!currentCandidate.open || !currentCandidate.name) {
            console.log('-> "Applicant details" not open yet. Clicking first candidate automatically...');
            const opened = await clickFirstCandidateRow(page);
            if (!opened) {
                console.log('-> Could not open Applicant details automatically. Please click the first candidate and re-run.');
                return;
            }
            currentCandidate = await getDetailsPanelCandidate(page);
        }

        let currentPageNum = await detectCurrentPageNum(page, 1);
        console.log(`-> Starting on Page ${currentPageNum} from: "${currentCandidate.name}"`);

        const processedKeys = new Set();
        const pageProcessedNames = new Set();
        const attemptedLeftRowSigs = new Set();
        let pageProcessedCount = 0;

        let totalProcessed = 0;
        let totalSaved = 0;
        let totalSkipped = 0;
        let totalDuplicates = 0;
        let totalFailed = 0;
        let consecutiveRepeatHits = 0;

        while (true) {
            try {
                captureActive = false;

                await pageClient.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
                await pageClient.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});

                const openTabs = await browser.pages();
                for (const p of openTabs) {
                    if (p !== page) await p.close().catch(() => {});
                }

                if (page.url().includes('/dms/') || page.url().includes('/ambry/')) {
                    await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
                    await new Promise(r => setTimeout(r, 2000));
                }

                const onHiring = await ensureOnHiringPage(page, lastHiringUrl);
                if (!onHiring) {
                    console.log('-> Unable to stay on LinkedIn Hiring Applicants page. Stopping.');
                    break;
                }
                lastHiringUrl = page.url();

                await closeOpenModals(page);
                await scrollOuterPage(page, 'top');

                currentCandidate = await getDetailsPanelCandidate(page);
                if (!currentCandidate.open || !currentCandidate.name) {
                    console.log('-> Applicant details closed unexpectedly. Searching left list for next candidate...');
                    const recovered = await sweepInnerListForNextCandidate(page, pageProcessedNames, attemptedLeftRowSigs, '');
                    if (recovered.found) {
                        currentCandidate = recovered.candidate;
                    } else {
                        break;
                    }
                }

                const candidateName = currentCandidate.name;
                const candidateKey = currentCandidate.key || candidateName.toLowerCase();

                if (!processedKeys.has(candidateKey)) {
                    consecutiveRepeatHits = 0;
                    processedKeys.add(candidateKey);
                    pageProcessedNames.add(candidateName);
                    pageProcessedCount++;
                    totalProcessed++;

                    const sanitizedName = cleanFileName(candidateName);
                    const existing = findExistingResume(downloadPath, sanitizedName);
                    if (existing.exists) {
                        savedFileHashes.set(existing.hash, sanitizedName);
                        totalSkipped++;
                        console.log(`[P${currentPageNum} #${pageProcessedCount}] Skipping ${candidateName} (Already downloaded: ${sanitizedName}${existing.ext})`);
                    } else {
                        console.log(`\n[P${currentPageNum} #${pageProcessedCount}] Processing candidate #${totalProcessed}: ${candidateName}`);
                        await scrollDetailsPanelTop(page);
                        await new Promise(r => setTimeout(r, 350));

                        let resumeBtn = { found: false };
                        for (let attempt = 0; attempt < 5; attempt++) {
                            resumeBtn = await findResumeButtonInPanel(page);
                            if (resumeBtn.found) break;
                            await new Promise(r => setTimeout(r, 350));
                        }

                        if (!resumeBtn.found) {
                            console.log('-> No attached resume found for this candidate. Moving on.');
                            totalFailed++;
                        } else {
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

                            await new Promise(r => setTimeout(r, 150));
                            await page.mouse.click(resumeBtn.x, resumeBtn.y).catch(() => {});
                            await new Promise(r => setTimeout(r, 1600));

                            const checkActivity = async () => {
                                const allP = await browser.pages();
                                const modalOpen = await page.evaluate(() => {
                                    return Array.from(document.querySelectorAll('[role="dialog"], .artdeco-modal, [data-test-modal]'))
                                        .some(d => {
                                            if ((d.textContent || '').slice(0, 200).toLowerCase().includes('applicant details')) return false;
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
                                await page.evaluate((x, y) => {
                                    const el = document.elementFromPoint(x, y);
                                    const clickable = el ? (el.closest('a, button, [role="button"]') || el) : null;
                                    if (clickable && typeof clickable.click === 'function') clickable.click();
                                }, resumeBtn.x, resumeBtn.y).catch(() => {});
                                await new Promise(r => setTimeout(r, 2200));
                                act = await checkActivity();
                            } else {
                                await new Promise(r => setTimeout(r, 1400));
                                act = await checkActivity();
                            }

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

                                            const roots = Array.from(document.querySelectorAll('[role="dialog"], .artdeco-modal, [data-test-modal]'))
                                                .filter(d => !(d.textContent || '').slice(0, 200).toLowerCase().includes('applicant details'));
                                            let scanList = roots;

                                            if (scanList.length === 0 && !scanWholeDoc) {
                                                const vw = window.innerWidth;
                                                const vh = window.innerHeight;
                                                const labels = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p')).filter(el => {
                                                    if (el.children.length > 1) return false;
                                                    const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
                                                    const r = el.getBoundingClientRect();
                                                    return txt === 'applicant details' && r.width > 0 && r.top > -300 && r.top < 240 && r.left > vw * 0.22;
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

                            if (validResumeBuf && trySaveBuffer(validResumeBuf, validResumeUrl, 'network')) {
                                savedSuccess = true;
                            }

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

                            const afterPages = await browser.pages();
                            for (const p of afterPages) {
                                if (p !== page) await p.close().catch(() => {});
                            }
                            await closeOpenModals(page);
                        }
                    }
                } else {
                    consecutiveRepeatHits++;
                }

                // Step 1: Try the '>' arrow inside Applicant details
                const adv = await advanceWithNextArrow(page, candidateKey, candidateName);
                if (adv.moved && adv.candidate) {
                    if (!processedKeys.has(adv.candidate.key)) {
                        consecutiveRepeatHits = 0;
                        continue;
                    }
                    if (consecutiveRepeatHits < 2) {
                        consecutiveRepeatHits++;
                        continue;
                    }
                }

                // Step 2: Close Applicant details to uncover the pagination bar
                console.log(`\n-> End of Page ${currentPageNum} reached after ${pageProcessedCount} candidates (${adv.reason || 'repeat'}). Closing details panel...`);
                const closedOk = await closeDetailsPanel(page);
                await new Promise(r => setTimeout(r, 600));

                // Step 3: Only sweep the inner list if '>' failed unexpectedly mid-page (NOT when disabled at page end)
                if (adv.reason !== 'disabled' && pageProcessedCount < 30) {
                    const sweep = await sweepInnerListForNextCandidate(page, pageProcessedNames, attemptedLeftRowSigs, candidateKey);
                    if (sweep.found) {
                        consecutiveRepeatHits = 0;
                        continue;
                    }
                }

                // Guard against accidental navigation before paginating
                if (!(await ensureOnHiringPage(page, lastHiringUrl))) break;

                // Step 4: Scroll outer page down and move to the next page
                console.log(`-> Page ${currentPageNum} complete (${pageProcessedCount} candidates processed, panelClosed=${closedOk}). Checking pagination...`);
                const sigBefore = await getListSignature(page);
                const urlBefore = page.url();

                await scrollOuterPage(page, 'bottom');
                await new Promise(r => setTimeout(r, 800));

                const navRes = await clickNextPagination(page, currentPageNum);
                console.log(`-> Pagination scan: ${navRes.debug}`);

                if (!navRes.clicked) {
                    console.log('\n======================================================');
                    console.log(`DONE! Processed: ${totalProcessed} | Saved: ${totalSaved} | Already existed: ${totalSkipped} | Duplicates blocked: ${totalDuplicates} | Failed/No resume: ${totalFailed}`);
                    console.log('======================================================');
                    break;
                }

                console.log(`\n=== Moving to Page ${navRes.targetPage} ===`);
                currentPageNum = navRes.targetPage;
                pageProcessedNames.clear();
                attemptedLeftRowSigs.clear();
                pageProcessedCount = 0;
                consecutiveRepeatHits = 0;

                let pageChanged = false;
                for (let w = 0; w < 24; w++) {
                    await new Promise(r => setTimeout(r, 500));
                    if (w === 5 && navRes.x > 0 && navRes.y > 0) {
                        await page.mouse.click(navRes.x, navRes.y).catch(() => {});
                    }
                    const sigAfter = await getListSignature(page);
                    if (sigAfter && sigAfter !== sigBefore) {
                        pageChanged = true;
                        break;
                    }
                }

                if (!pageChanged && page.url() !== urlBefore) {
                    console.log('-> Blank page detected on pagination. Reloading once to recover...');
                    await page.reload({ waitUntil: 'networkidle2' }).catch(() => {});
                    await new Promise(r => setTimeout(r, 2500));
                    const retrySig = await getListSignature(page);
                    if (retrySig && retrySig !== sigBefore) {
                        pageChanged = true;
                    }
                }

                if (!pageChanged) {
                    console.log('-> Next page did not load new candidates. Stopping.');
                    console.log('\n======================================================');
                    console.log(`DONE! Processed: ${totalProcessed} | Saved: ${totalSaved} | Already existed: ${totalSkipped} | Duplicates blocked: ${totalDuplicates} | Failed/No resume: ${totalFailed}`);
                    console.log('======================================================');
                    break;
                }

                lastHiringUrl = page.url();
                await new Promise(r => setTimeout(r, 1200));
                await scrollOuterPage(page, 'top');
                await scrollInnerListStep(page, 'top');
                await new Promise(r => setTimeout(r, 600));

                const openedNext = await clickFirstCandidateRow(page);
                if (!openedNext) {
                    console.log('-> Could not open first candidate on the new page. Stopping.');
                    console.log('\n======================================================');
                    console.log(`DONE! Processed: ${totalProcessed} | Saved: ${totalSaved} | Already existed: ${totalSkipped} | Duplicates blocked: ${totalDuplicates} | Failed/No resume: ${totalFailed}`);
                    console.log('======================================================');
                    break;
                }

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