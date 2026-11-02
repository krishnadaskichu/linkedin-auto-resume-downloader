const puppeteer = require('puppeteer');
const fs = require('fs-extra');
const path = require('path');

(async () => {
    const browser = await puppeteer.launch({ 
        headless: false, 
        defaultViewport: null,
        args: ['--start-maximized']
    });
    
    const page = await browser.newPage();
    const downloadPath = path.resolve('./downloaded_resumes');
    await fs.ensureDir(downloadPath);
    
    const client = await page.target().createCDPSession();
    await client.send('Page.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: downloadPath,
    });

    console.log('Opening LinkedIn...');
    await page.goto('https://www.linkedin.com/login', { waitUntil: 'networkidle2' });

    console.log('\n======================================================');
    console.log('ACTION REQUIRED: Log into LinkedIn.');
    console.log('Navigate to Jobs -> Manage job posts -> Click a job role -> Applicants tab.');
    console.log('======================================================\n');

    console.log('Press ENTER in this terminal once you are viewing the split-screen applicant list...');
    await new Promise(resolve => process.stdin.once('data', resolve));

    try {
        console.log('Scanning for candidate list... (Browser will stay open even if it fails)');

        let currentIndex = 0;
        let keepProcessing = true;

        while (keepProcessing) {
            // Broadest possible selectors to catch the list items
            const candidateCards = await page.$$('li.artdeco-list__item, div[data-test-list-item], .applicant-card, .jobs-applicant-list-item, ul.artdeco-list > li');
            
            if (candidateCards.length === 0) {
                console.log('\nERROR: Could not detect the candidate cards.');
                console.log('LinkedIn has hidden the elements. Right-click a candidate name, click "Inspect", and share a screenshot of the code.');
                break;
            }

            if (currentIndex >= candidateCards.length) {
                console.log('\nFinished processing all loaded candidates.');
                break;
            }

            console.log(`Processing candidate ${currentIndex + 1}...`);
            await candidateCards[currentIndex].click();
            await new Promise(r => setTimeout(r, 2500)); 

            // 1. Extract Name
            const candidateName = await page.evaluate(() => {
                const nameHeader = document.querySelector('.artdeco-entity-lockup__title, h2, h1');
                return nameHeader ? nameHeader.innerText.split('\n')[0].trim() : `Candidate_${Date.now()}`;
            });
            const sanitizedName = candidateName.replace(/[^a-zA-Z0-9]/g, '_');
            console.log(`-> Name extracted: ${candidateName}`);

            // 2. Click the initial "Resume" button to open the modal
            const openedModal = await page.evaluate(() => {
                const btns = Array.from(document.querySelectorAll('button, a'));
                const resumeBtn = btns.find(b => b.innerText.includes('Resume'));
                if (resumeBtn) {
                    resumeBtn.click();
                    return true;
                }
                return false;
            });

            if (openedModal) {
                await new Promise(r => setTimeout(r, 2500)); 

                const filesBefore = new Set(fs.readdirSync(downloadPath));

                // 3. Click the blue "Download" button inside the modal
                await page.evaluate(() => {
                    const btns = Array.from(document.querySelectorAll('button'));
                    const downloadBtn = btns.find(b => b.innerText.includes('Download'));
                    if (downloadBtn) downloadBtn.click();
                });

                let latestFile = null;
                for (let i = 0; i < 8; i++) {
                    await new Promise(r => setTimeout(r, 1000));
                    const filesAfter = fs.readdirSync(downloadPath);
                    const newFiles = filesAfter.filter(f => !filesBefore.has(f) && !f.endsWith('.crdownload') && !f.endsWith('.tmp'));
                    if (newFiles.length > 0) {
                        latestFile = newFiles[0];
                        break;
                    }
                }

                if (latestFile) {
                    const ext = path.extname(latestFile);
                    const newFileName = `${sanitizedName}_Resume${ext}`;
                    fs.renameSync(path.join(downloadPath, latestFile), path.join(downloadPath, newFileName));
                    console.log(`-> Saved as: ${newFileName}`);
                } else {
                    console.log('-> File download timeout or failure.');
                }

                await page.keyboard.press('Escape');
                await new Promise(r => setTimeout(r, 1500));
            } else {
                console.log('-> No "Resume" button found for this candidate. Moving on.');
            }

            currentIndex++;
        }

    } catch (error) {
        console.error('An error occurred:', error.message);
    }

    console.log('\nProcess stopped. The browser will stay open.');
})();