import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const CONFIG_PATH = "/work/config.json";
const MOBILE_USER_AGENT = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

const VIEWPORTS = [
    {
        name: "desktop",
        contextOptions: {
            viewport: { width: 1440, height: 900 },
            deviceScaleFactor: 1,
            hasTouch: false,
            isMobile: false
        },
        videoSize: { width: 1440, height: 900 }
    },
    {
        name: "phone",
        contextOptions: {
            viewport: { width: 390, height: 844 },
            deviceScaleFactor: 2,
            hasTouch: true,
            isMobile: true,
            userAgent: MOBILE_USER_AGENT
        },
        videoSize: { width: 390, height: 844 }
    }
];

function slugify(name) {
    const slug = String(name)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
    if (!slug) {
        throw new Error(`Invalid step or screenshot name: ${JSON.stringify(name)}`);
    }
    return slug;
}

function installCaCertificate(caPath) {
    if (!existsSync(caPath)) {
        throw new Error(`CA certificate missing at ${caPath}`);
    }
    copyFileSync(caPath, "/usr/local/share/ca-certificates/nook-proof-ca.crt");
    execFileSync("update-ca-certificates", ["--fresh"], { stdio: "pipe" });

    const nssDir = join(process.env.HOME || "/root", ".pki", "nssdb");
    mkdirSync(nssDir, { recursive: true });
    if (!existsSync(join(nssDir, "cert9.db"))) {
        execFileSync("certutil", ["-d", `sql:${nssDir}`, "-N", "--empty-password"], { stdio: "pipe" });
    }
    execFileSync("certutil", ["-d", `sql:${nssDir}`, "-A", "-t", "C,,", "-n", "nook-proof-ca", "-i", caPath], { stdio: "pipe" });
}

function matchesStatus(actual, expected) {
    if (Array.isArray(expected)) {
        return expected.includes(actual);
    }
    return actual === expected;
}

function formatExpectedStatus(expected) {
    return Array.isArray(expected) ? expected.join(" or ") : String(expected);
}

function normalizeUrlKey(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        parsed.hash = "";
        return parsed.toString();
    }
    catch {
        return rawUrl;
    }
}

function isImplicitFavicon(rawUrl) {
    try {
        return new URL(rawUrl).pathname === "/favicon.ico";
    }
    catch {
        return false;
    }
}

async function runViewport(browser, viewport, config, flowFn) {
    const viewportDir = join(config.outDir, viewport.name);
    const videoTmpDir = join(viewportDir, ".video-tmp");
    mkdirSync(videoTmpDir, { recursive: true });

    const context = await browser.newContext({
        ...viewport.contextOptions,
        ignoreHTTPSErrors: false,
        colorScheme: "dark",
        recordVideo: {
            dir: videoTmpDir,
            size: viewport.videoSize
        }
    });

    const page = await context.newPage();
    page.setDefaultTimeout(config.timeoutMs);

    let activeStepName = "setup";
    let stepErrors = [];
    let expectedNavStatus = null;
    let allowedErrorUrls = new Set();
    let lastSecurity = null;
    let stepIndex = 0;
    const stepReports = [];

    page.on("pageerror", (error) => {
        stepErrors.push(`pageerror: ${error.message}`);
    });

    page.on("requestfailed", (request) => {
        const failure = request.failure()?.errorText ?? "unknown failure";
        stepErrors.push(`requestfailed: ${request.method()} ${request.url()} (${failure})`);
    });

    page.on("response", (response) => {
        const status = response.status();
        if (status < 400) {
            return;
        }
        const url = response.url();
        const urlKey = normalizeUrlKey(url);
        if (response.request().isNavigationRequest() && expectedNavStatus !== null && matchesStatus(status, expectedNavStatus)) {
            allowedErrorUrls.add(urlKey);
            return;
        }
        if (status === 404 && !response.request().isNavigationRequest() && isImplicitFavicon(url)) {
            allowedErrorUrls.add(urlKey);
            return;
        }
        stepErrors.push(`http ${status}: ${response.request().method()} ${url}`);
    });

    page.on("console", (msg) => {
        if (msg.type() !== "error") {
            return;
        }
        const text = msg.text();
        const locUrl = msg.location()?.url ?? "";
        if (
            text.startsWith("Failed to load resource: the server responded with a status of ") &&
            locUrl &&
            allowedErrorUrls.has(normalizeUrlKey(locUrl))
        ) {
            return;
        }
        stepErrors.push(`console.error: ${text}${locUrl ? ` (${locUrl})` : ""}`);
    });

    const flow = {
        viewport: {
            name: viewport.name,
            width: viewport.contextOptions.viewport.width,
            height: viewport.contextOptions.viewport.height,
            isMobile: viewport.contextOptions.isMobile,
            hasTouch: viewport.contextOptions.hasTouch
        },
        env: {
            baseUrl: config.baseUrl,
            signInUrl: config.signInUrl,
            appUrlTemplate: config.appUrlTemplate,
            ownerLogin: config.ownerLogin,
            ownerPassword: config.ownerPassword,
            appUrl(slug) {
                return config.appUrlTemplate.replace("{app}", slug);
            }
        },
        async step(name, fn, options = {}) {
            stepIndex += 1;
            const prefix = String(stepIndex).padStart(2, "0");
            const slug = slugify(name);
            activeStepName = `${prefix}-${slug}`;
            stepErrors = [];
            expectedNavStatus = null;
            allowedErrorUrls = new Set();
            const screenshots = [];
            const startedAt = Date.now();

            async function takeScreenshot(shotName, shotOptions = {}) {
                const filename = shotName === slug ? `${prefix}-${slug}.png` : `${prefix}-${slug}-${slugify(shotName)}.png`;
                const outPath = join(viewportDir, filename);
                await page.screenshot({ path: outPath, fullPage: Boolean(shotOptions.fullPage) });
                screenshots.push(filename);
                return filename;
            }

            const helpers = {
                page,
                async goto(target, gotoOptions = {}) {
                    const expectStatus = gotoOptions.expectStatus ?? 200;
                    const waitUntil = gotoOptions.waitUntil ?? "load";
                    const resolved = new URL(target, config.baseUrl).toString();
                    if (!resolved.startsWith("https://")) {
                        throw new Error(`Refusing non-HTTPS navigation target: ${resolved}`);
                    }
                    expectedNavStatus = expectStatus;
                    let response;
                    try {
                        response = await page.goto(resolved, { waitUntil, timeout: config.timeoutMs });
                    }
                    finally {
                        expectedNavStatus = null;
                    }
                    if (!response) {
                        throw new Error(`Navigation to ${resolved} returned no response`);
                    }
                    const actualStatus = response.status();
                    if (!matchesStatus(actualStatus, expectStatus)) {
                        throw new Error(`GET ${resolved} returned HTTP ${actualStatus}, expected ${formatExpectedStatus(expectStatus)}`);
                    }
                    const security = await response.securityDetails();
                    if (!page.url().startsWith("https://") || !security || !security.protocol || !security.subjectName) {
                        throw new Error(`Expected verified TLS for ${resolved}, got ${JSON.stringify(security)}`);
                    }
                    lastSecurity = security;
                    return response;
                },
                async expectTls() {
                    if (!page.url().startsWith("https://")) {
                        throw new Error(`Expected https:// page URL, got ${page.url()}`);
                    }
                    if (!lastSecurity || !lastSecurity.protocol || !lastSecurity.subjectName) {
                        throw new Error(`No verified TLS security details recorded for ${page.url()}`);
                    }
                    return lastSecurity;
                },
                async expectText(expected, expectOptions = {}) {
                    const selector = expectOptions.selector ?? "body";
                    const timeoutMs = expectOptions.timeoutMs ?? config.timeoutMs;
                    const deadline = Date.now() + timeoutMs;
                    let lastText = "";
                    while (true) {
                        try {
                            lastText = await page.locator(selector).first().innerText({ timeout: Math.min(1000, Math.max(100, deadline - Date.now())) });
                            const matched = expected instanceof RegExp ? expected.test(lastText) : lastText.includes(String(expected));
                            if (matched) {
                                return;
                            }
                        }
                        catch {
                            // Element not ready yet; retry until deadline.
                        }
                        if (Date.now() >= deadline) {
                            const snippet = lastText.replace(/\s+/g, " ").trim().slice(0, 200);
                            throw new Error(`Expected text ${expected instanceof RegExp ? expected.toString() : JSON.stringify(expected)} not found in ${selector} at ${page.url()} (saw: ${JSON.stringify(snippet)})`);
                        }
                        await page.waitForTimeout(100);
                    }
                },
                async expectVisible(selector, expectOptions = {}) {
                    await page.locator(selector).first().waitFor({ state: "visible", timeout: expectOptions.timeoutMs ?? config.timeoutMs });
                },
                async expectNotVisible(selector, expectOptions = {}) {
                    await page.locator(selector).first().waitFor({ state: "hidden", timeout: expectOptions.timeoutMs ?? config.timeoutMs });
                },
                async expectUrl(expected, expectOptions = {}) {
                    const timeoutMs = expectOptions.timeoutMs ?? config.timeoutMs;
                    const deadline = Date.now() + timeoutMs;
                    while (true) {
                        const current = page.url();
                        const matched = expected instanceof RegExp ? expected.test(current) : current.includes(String(expected));
                        if (matched) {
                            return;
                        }
                        if (Date.now() >= deadline) {
                            throw new Error(`Expected URL matching ${expected instanceof RegExp ? expected.toString() : JSON.stringify(expected)}, got ${current}`);
                        }
                        await page.waitForTimeout(100);
                    }
                },
                async fill(selector, value) {
                    await page.locator(selector).first().fill(String(value));
                },
                async click(selector) {
                    await page.locator(selector).first().click();
                },
                async press(selector, key) {
                    await page.locator(selector).first().press(key);
                },
                async waitForLoad(state = "networkidle") {
                    await page.waitForLoadState(state);
                },
                async wait(ms) {
                    await page.waitForTimeout(ms);
                },
                async screenshot(shotName = slug, shotOptions = {}) {
                    return takeScreenshot(shotName, shotOptions);
                }
            };

            try {
                await fn(helpers);
                await page.waitForTimeout(100);
                if (stepErrors.length > 0) {
                    throw new Error(`Browser errors during step:\n  - ${stepErrors.join("\n  - ")}`);
                }
                if (screenshots.length === 0 && options.screenshot !== false) {
                    await takeScreenshot(slug, { fullPage: options.fullPage });
                }
                if (config.stepDwellMs > 0) {
                    await page.waitForTimeout(config.stepDwellMs);
                }
            }
            catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                throw new Error(`[${viewport.name}] step "${activeStepName}" failed: ${detail}`);
            }

            const tlsSummary = lastSecurity
                ? { protocol: lastSecurity.protocol, subjectName: lastSecurity.subjectName, issuer: lastSecurity.issuer }
                : null;
            stepReports.push({
                name: activeStepName,
                url: page.url(),
                screenshots,
                tls: tlsSummary,
                durationMs: Date.now() - startedAt
            });
            console.log(`[pass] ${viewport.name} ${activeStepName} (${page.url()}${tlsSummary ? `, ${tlsSummary.protocol} ${tlsSummary.subjectName}` : ""}) -> ${screenshots.join(", ")}`);
        }
    };

    const video = page.video();
    let failed = false;
    try {
        await flowFn(flow);
    }
    catch (error) {
        failed = true;
        throw error;
    }
    finally {
        await context.close();
        if (!failed && video) {
            const videoPath = await video.path();
            if (existsSync(videoPath)) {
                renameSync(videoPath, join(viewportDir, "video.webm"));
            }
        }
        rmSync(videoTmpDir, { recursive: true, force: true });
    }

    if (stepReports.length === 0) {
        throw new Error(`[${viewport.name}] flow completed without running any flow.step(...)`);
    }

    const webmExists = existsSync(join(viewportDir, "video.webm"));
    if (!webmExists) {
        const files = readdirSync(viewportDir);
        throw new Error(`[${viewport.name}] expected recorded video.webm in ${viewportDir}, found: ${files.join(", ")}`);
    }

    return {
        viewport: flow.viewport,
        video: "video.webm",
        steps: stepReports
    };
}

async function main() {
    const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    installCaCertificate(config.caPath);

    const flowModule = await import(pathToFileURL(config.flowPath).href);
    const flowFn = typeof flowModule.default === "function" ? flowModule.default : flowModule.run;
    if (typeof flowFn !== "function") {
        throw new Error(`Flow file ${config.flowPath} must export a default async function(flow) or named run(flow).`);
    }

    mkdirSync(config.outDir, { recursive: true });

    const browser = await chromium.launch({
        headless: true,
        args: ["--no-sandbox", "--disable-dev-shm-usage"]
    });

    const results = [];
    try {
        for (const viewport of VIEWPORTS) {
            results.push(await runViewport(browser, viewport, config, flowFn));
        }
    }
    finally {
        await browser.close();
    }

    writeFileSync(
        join(config.outDir, "report.json"),
        JSON.stringify({ baseUrl: config.baseUrl, viewports: results }, null, 2) + "\n",
        "utf8"
    );
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
