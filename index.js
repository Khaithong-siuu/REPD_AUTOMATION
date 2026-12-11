require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const noblox = require('noblox.js');
const {
    Client, GatewayIntentBits, Events, ChannelType, SlashCommandBuilder,
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType,
    ModalBuilder, TextInputBuilder, TextInputStyle
} = require('discord.js');

const GROUP_ID = parseInt(process.env.GROUP_ID, 10);
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;

// Discord bot (for the /promote, /demote, /setrank and /suspend commands)
const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const DISCORD_GUILD_ID = process.env.DISCORD_GUILD_ID;
// RoWifi API token (RoWifi dashboard > Tokens). Used to find each staff member's linked Roblox account
// so nobody can change their own rank. If it is empty, that check is switched off.
const ROWIFI_TOKEN = process.env.ROWIFI_TOKEN;

// These are looked up by role NAME when the bot starts (and again whenever the group's roles are edited),
// so renumbering roles in Roblox never breaks the bot. See GROUP ROLE SETUP below.
let BASE_RANK_ID = 1; // the "Member" role
let TARGET_RANK_ID = null; // "Police Recruit". Auto-ranking stays paused until this role is found
const CHECK_INTERVAL_MS = 1500;
const RANK_COOLDOWN_MS = 15000;
const REPORT_INTERVAL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_RETRIES = 4;

// Who gets pinged when the bot goes to sleep / shuts down.
// "<@ID>" pings a USER. If this ID is a ROLE, use "<@&ID>" instead (set SLEEP_PING in Render's Environment tab).
const SLEEP_PING = process.env.SLEEP_PING || '<@679398959822929920>';

// Render sets this automatically on web services. Used for the keep-alive ping.
const SELF_URL = process.env.RENDER_EXTERNAL_URL;
const KEEPALIVE_INTERVAL_MS = 5 * 60 * 1000; // Render sleeps free services after ~15 min without web traffic

// Remembers the last reported member count so a restart doesn't reset the change figure.
// On hosts with a temporary disk (Render free tier) this resets on redeploy, which is fine.
// Set DATA_DIR to a Render persistent-disk mount path (e.g. /data) if you add one.
const DATA_DIR = process.env.DATA_DIR || __dirname;
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ==================================================
// CONFIG CHECK
// ==================================================
if (!Number.isInteger(GROUP_ID) || GROUP_ID <= 0) {
    console.error('[CONFIG] GROUP_ID is missing or not a number.');
    process.exit(1);
}
if (!process.env.ROBLOX_COOKIE) {
    console.error('[CONFIG] ROBLOX_COOKIE is missing.');
    process.exit(1);
}
if (!DISCORD_WEBHOOK_URL) {
    console.warn('[CONFIG] DISCORD_WEBHOOK_URL is not set. Reports will only be printed to the console.');
}

// ==================================================
// STATE
// ==================================================
const processingSet = new Set();
const recentlyRanked = new Map();
const roleNames = {}; // rank number -> role name, used for the promotion log
let baseRoleSetId = null;
let isPolling = false;
let pollStartedAt = 0; // when the current auto-rank check started (watchdog)
const bootTime = Date.now();
let isReporting = false;
let isShuttingDown = false;

// ==================================================
// SERVER FOR RENDER (keeps the web service alive)
// ==================================================
const PORT = process.env.PORT || 3000;
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('REPD ranker is running');
});
server.listen(PORT, () => {
    console.log(`[SYSTEM] Web server listening on port ${PORT}`);
});

// Keep-alive: the bot calls its own public URL so Render sees web traffic and does not put it to sleep.
// This only works while the bot is awake. Add an outside pinger (UptimeRobot / cron-job.org) as a backup.
function startKeepAlive() {
    if (!SELF_URL) {
        console.log('[KEEPALIVE] RENDER_EXTERNAL_URL not set (not running on Render?). Self-ping disabled.');
        return;
    }
    setInterval(() => {
        fetch(SELF_URL, { signal: AbortSignal.timeout(20000) })
            .then((r) => r.text())
            .catch((err) => console.warn('[KEEPALIVE] Ping failed:', err.message || err));
    }, KEEPALIVE_INTERVAL_MS);
    console.log(`[KEEPALIVE] Pinging ${SELF_URL} every ${KEEPALIVE_INTERVAL_MS / 60000} minutes`);
}

// ==================================================
// HELPERS
// ==================================================
function getUserId(player) {
    if (!player) return null;
    const id = player.userId || player.id;
    return id ? Number(id) : null;
}

async function withRetry(fn, label = 'API call') {
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            return await fn();
        } catch (err) {
            const msg = err?.message || String(err);
            const status = err?.httpStatusCode || err?.statusCode || err?.response?.status;
            const transient =
                [429, 500, 502, 503, 504].includes(status) ||
                ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN', 'ENOTFOUND'].includes(err?.code) ||
                /InternalServerError|Internal Server Error|Too many requests|socket hang up|timed? ?out/i.test(msg);
            if (transient && attempt < MAX_RETRIES) {
                const delay = (status === 429 ? 5000 : 1200) * attempt;
                console.warn(`[RETRY ${attempt}/${MAX_RETRIES}] ${label}: ${status || err?.code || 'transient error'}. Waiting ${delay}ms`);
                await sleep(delay);
                continue;
            }
            throw err;
        }
    }
}

function loadState() {
    try {
        return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    } catch {
        return null;
    }
}

function saveState(state) {
    try {
        fs.writeFileSync(STATE_FILE, JSON.stringify(state));
    } catch (err) {
        console.warn('[STATE] Could not save state:', err.message || err);
    }
}

// ==================================================
// SAVED DATA: suspensions (with the old rank), rank-change history, cooldowns, the "already ranked" list.
// Where it lives:
//   * UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN set -> a free Upstash Redis database (survives every redeploy)
//   * otherwise a file in DATA_DIR (survives restarts only on your own PC or a Render persistent disk)
// If saved data can't be read at startup, nothing is written until it can, so old data is never overwritten.
// ==================================================
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const USE_UPSTASH = Boolean(UPSTASH_URL && UPSTASH_TOKEN);
const DATA_FILE = path.join(DATA_DIR, 'repd-data.json');
const DATA_KEY = 'repd-ranker-data';
const MAX_HISTORY = 3000;

function emptyData() {
    return { suspensions: {}, cooldowns: {}, history: [], ranked: {}, requests: {}, divAuto: {}, divReport: {} };
}

let data = emptyData();
let dataReady = false; // true once the saved data was read (or there was none)
let dataTimer = null;

async function upstash(command) {
    const res = await fetch(UPSTASH_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(command),
        signal: AbortSignal.timeout(10000)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.error) throw new Error(json.error || `Upstash answered ${res.status}`);
    return json.result;
}

// Returns the saved data, or null if nothing was saved yet. Throws if it could not be read.
async function readSavedData() {
    let raw = null;
    if (USE_UPSTASH) raw = await upstash(['GET', DATA_KEY]);
    else if (fs.existsSync(DATA_FILE)) raw = fs.readFileSync(DATA_FILE, 'utf8');
    return raw ? { ...emptyData(), ...JSON.parse(raw) } : null;
}

// Combines saved data with changes made while it could not be read
function mergeData(saved, local) {
    return {
        suspensions: { ...saved.suspensions, ...local.suspensions },
        cooldowns: { ...saved.cooldowns, ...local.cooldowns },
        history: [...saved.history, ...local.history].sort((a, b) => a.t - b.t).slice(-MAX_HISTORY),
        ranked: { ...saved.ranked, ...local.ranked },
        requests: { ...saved.requests, ...local.requests },
        divAuto: { ...saved.divAuto, ...local.divAuto },
        divReport: { ...saved.divReport, ...local.divReport }
    };
}

async function loadData() {
    if (!USE_UPSTASH && process.env.RENDER) {
        console.warn('[DATA] Saved data is kept in a local file, which Render wipes on every deploy. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to keep it permanently.');
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const saved = await readSavedData();
            if (saved) data = saved;
            dataReady = true;
            console.log(
                `[DATA] Loaded saved data (${USE_UPSTASH ? 'Upstash' : 'local file'}): ` +
                `${Object.keys(data.suspensions).length} suspension(s), ${data.history.length} history entries.`
            );
            return;
        } catch (err) {
            console.error(`[DATA] Could not read saved data (attempt ${attempt}/3):`, err?.message || err);
            await sleep(2000 * attempt);
        }
    }
    console.error('[DATA] Running WITHOUT saved data. Nothing will be written until it can be read, so old data is not overwritten.');
    retryLoadLater();
}

function retryLoadLater() {
    const timer = setTimeout(async () => {
        try {
            const saved = await readSavedData();
            if (saved) data = mergeData(saved, data);
            dataReady = true;
            console.log('[DATA] Saved data could be read now. Saving is back on.');
            await saveDataNow();
        } catch (err) {
            console.error('[DATA] Still can not read saved data:', err?.message || err);
            retryLoadLater();
        }
    }, 2 * 60 * 1000);
    timer.unref?.();
}

function saveDataSoon() {
    if (dataTimer) return;
    dataTimer = setTimeout(() => {
        dataTimer = null;
        saveDataNow();
    }, 2000);
    dataTimer.unref?.();
}

async function saveDataNow() {
    if (!dataReady) return;
    if (dataTimer) {
        clearTimeout(dataTimer);
        dataTimer = null;
    }

    // Drop old entries so the saved data stays small
    const now = Date.now();
    for (const [id, ts] of Object.entries(data.cooldowns)) {
        if (now - ts > TARGET_COOLDOWN_MS) delete data.cooldowns[id];
    }
    for (const [id, ts] of Object.entries(data.ranked)) {
        if (now - ts > RANKED_TTL_MS) delete data.ranked[id];
    }

    for (const [id, req] of Object.entries(data.requests)) {
        if (now - req.at > REQUEST_TTL_MS) delete data.requests[id];
    }

    try {
        const body = JSON.stringify(data);
        if (USE_UPSTASH) await upstash(['SET', DATA_KEY, body]);
        else fs.writeFileSync(DATA_FILE, body);
    } catch (err) {
        console.error('[DATA] Could not save:', err?.message || err);
    }
}

// One line of rank history (who changed whom, when). Kept to the newest MAX_HISTORY entries.
function addHistory(entry) {
    data.history.push({ t: Date.now(), ...entry });
    if (data.history.length > MAX_HISTORY) data.history.splice(0, data.history.length - MAX_HISTORY);
    saveDataSoon();
}

// ==================================================
// DISCORD (plain text only)
// options.ping     - true lets the message actually ping users/roles (normal logs never ping)
// options.attempts - how many times to try (shutdown uses fewer so it finishes in time)
// ==================================================
async function sendDiscord(content, options = {}) {
    const ping = Boolean(options.ping);
    const attempts = options.attempts || MAX_RETRIES;

    if (!DISCORD_WEBHOOK_URL) {
        console.log(`[REPORT] ${content}`);
        return true;
    }

    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            const res = await fetch(DISCORD_WEBHOOK_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    content,
                    allowed_mentions: { parse: ping ? ['users', 'roles'] : [] }
                })
            });

            if (res.status === 429) {
                const retryAfter = Math.min(Number(res.headers.get('Retry-After') || 5), 60);
                console.warn(`[DISCORD] Rate limited. Waiting ${retryAfter}s`);
                await sleep(retryAfter * 1000);
                continue;
            }
            if (!res.ok) {
                throw new Error(`Discord ${res.status}: ${await res.text()}`);
            }
            return true;
        } catch (err) {
            console.error(`[DISCORD] Send failed (attempt ${attempt}/${attempts}):`, err.message || err);
            if (attempt < attempts) await sleep(options.attempts ? 700 : 2000 * attempt);
        }
    }
    return false;
}

// Rank change line: "username: Old -> New (promotion)".
// Discord only colors text inside an ansi code block: green for a promotion, red for a demotion.
// Lines are collected and posted together as ONE message every minute.
const LOG_FLUSH_MS = 60 * 1000;
const logQueue = []; // { name, text, color }
let isFlushing = false;

function queueLog(name, text, color) {
    logQueue.push({ name, text, color });
}

function queueRankLog(username, fromName, toName, type) {
    const red = type === 'demotion' || type === 'suspension'; // 31 = red, 32 = green
    queueLog(username, `${fromName} -> ${toName} (${type})`, red ? 31 : 32);
}

async function flushLogQueue() {
    if (isFlushing || logQueue.length === 0) return;
    isFlushing = true;

    try {
        const batch = logQueue.splice(0, logQueue.length);

        // Discord allows 2000 characters per message, so a very large batch is split in chunks
        const chunks = [];
        let current = [];
        let length = 0;
        for (const entry of batch) {
            const size = entry.name.length + entry.text.length + 20;
            if (current.length && length + size > 1800) {
                chunks.push(current);
                current = [];
                length = 0;
            }
            current.push(entry);
            length += size;
        }
        if (current.length) chunks.push(current);

        for (let i = 0; i < chunks.length; i++) {
            const body = chunks[i]
                .map((e) => `${e.name}: \u001b[0;${e.color}m${e.text}\u001b[0m`)
                .join('\n');
            const ok = await sendDiscord('```ansi\n' + body + '\n```');
            if (!ok) {
                // Keep the unsent lines and try again on the next flush
                logQueue.unshift(...chunks.slice(i).flat());
                break;
            }
        }
    } finally {
        isFlushing = false;
    }
}

// ==================================================
// SLEEP / SHUTDOWN NOTICE
// Render stops a free service by sending SIGTERM (then force-kills it after a short grace period).
// The bot uses that moment to post one last message that pings SLEEP_PING.
// This also fires on redeploys and restarts, because from the bot's side they look the same.
// A crash or a hard kill gives no warning, so no message can be sent in that case.
// ==================================================
async function handleShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[SYSTEM] Received ${signal}. Sending sleep notice, then exiting.`);

    // Never let the notice delay exit past Render's grace period
    const hardExit = setTimeout(() => process.exit(0), 12000);
    hardExit.unref?.();

    try { await saveDataNow(); } catch {} // keep suspensions, history and cooldowns

    try {
        await flushLogQueue(); // push out any rank lines that were still waiting

        const wake = SELF_URL ? ` Open ${SELF_URL} to wake it.` : '';
        await sendDiscord(
            `${SLEEP_PING} The REPD ranker is going to sleep (or restarting). ` +
            `Auto-ranking and rank logs are paused until it starts again.${wake}`,
            { ping: true, attempts: 3 }
        );
    } catch (err) {
        console.error('[SYSTEM] Sleep notice failed:', err.message || err);
    }

    try { await discordClient?.destroy(); } catch {}
    try { server.close(); } catch {}
    process.exit(0);
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));

// ==================================================
// 2-HOUR MEMBER REPORT
// Format: Redwood Edge Police Department [REPD]: 126[+1]
// ==================================================
async function sendMemberReport() {
    if (isReporting || isShuttingDown) return;
    isReporting = true;

    try {
        const group = await withRetry(() => noblox.getGroup(GROUP_ID), 'getGroup');
        const total = Number(group.memberCount);
        if (!Number.isFinite(total)) {
            throw new Error('Group member count was not returned');
        }

        const previous = loadState();
        const change = previous && Number.isFinite(previous.count) ? total - previous.count : 0;
        const sign = change < 0 ? '-' : '+';

        const line = `${group.name}: ${total}[${sign}${Math.abs(change)}]`;
        // Same colored style as the promotion log: green for + (or no change), red for -
        const color = change < 0 ? 31 : 32;
        const sent = await sendDiscord(
            '```ansi\n' + `${group.name}: \u001b[0;${color}m${total}[${sign}${Math.abs(change)}]\u001b[0m` + '\n```'
        );

        if (sent) {
            // Only move the baseline once the report actually went out
            saveState({ count: total, at: Date.now() });
            console.log(`[REPORT] ${line}`);
        }
    } catch (err) {
        console.error('[REPORT] Failed:', err.message || err);
    } finally {
        isReporting = false;
    }
}

function scheduleReports() {
    const state = loadState();
    const age = state?.at ? Date.now() - state.at : Infinity;

    // First report shortly after start, unless one went out recently (restart / redeploy)
    const firstDelay = age >= REPORT_INTERVAL_MS ? 30 * 1000 : REPORT_INTERVAL_MS - age;
    console.log(`[SYSTEM] Next member report in ${Math.round(firstDelay / 60000)} minute(s)`);

    setTimeout(() => {
        sendMemberReport();
        setInterval(sendMemberReport, REPORT_INTERVAL_MS);
    }, firstDelay);
}

// ==================================================
// GROUP ROLE SETUP
// The group's roles are read ONCE at startup, cached, and read again only when they are edited
// (the audit log shows "Update Roleset Rank" etc.) or the cache is 10 minutes old.
// Ignored on purpose:
//   * separator roles such as "=======Low Ranks=======" (any role whose name starts with "=")
//   * any other role that shares rank 1 with the Member role (only the Member role counts as rank 1)
// Looked up by name: Member (base), Police Recruit (auto-rank target) and Suspended.
// ==================================================
const BASE_ROLE_NAME = process.env.BASE_ROLE_NAME || 'Member';
const TARGET_ROLE_NAME = process.env.TARGET_ROLE_NAME || 'Police Recruit';
const SUSPEND_ROLE_NAME = process.env.SUSPEND_ROLE_NAME || 'Suspended';
const ROLES_TTL_MS = 10 * 60 * 1000;

const isSeparatorRole = (role) => /^\s*=/.test(String(role?.name || ''));
const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

let rolesCache = { at: 0, roles: [] };
let lastRoleSetupTry = 0;
let lastRoleSummary = '';

// Drops separators and every rank-1 role except the Member role
function cleanMainRoles(raw) {
    const rankOne = raw.filter((r) => r.rank === 1 && !isSeparatorRole(r));
    const base = rankOne.find((r) => sameName(r.name, BASE_ROLE_NAME)) || rankOne[0] || null;
    return raw.filter((r) => !isSeparatorRole(r) && (r.rank !== 1 || r === base));
}

function applyRoleSetup(roles, ignoredCount) {
    const base = roles.find((r) => r.rank === 1);
    if (base) {
        baseRoleSetId = base.id;
        BASE_RANK_ID = base.rank;
    } else {
        console.warn('[ROLES] No Member role with rank 1 was found.');
    }

    const target = roles.find((r) => sameName(r.name, TARGET_ROLE_NAME));
    TARGET_RANK_ID = target ? target.rank : null;
    if (!target) console.warn(`[ROLES] No role named "${TARGET_ROLE_NAME}" was found, so auto-ranking is paused.`);

    const suspended = roles.find((r) => sameName(r.name, SUSPEND_ROLE_NAME));
    if (suspended) SUSPEND_RANK = suspended.rank;
    else console.warn(`[ROLES] No role named "${SUSPEND_ROLE_NAME}" was found. /suspend keeps using rank ${SUSPEND_RANK}.`);

    // Safety: never auto-rank new members into the suspended role
    if (TARGET_RANK_ID !== null && TARGET_RANK_ID === SUSPEND_RANK) {
        console.error(`[ROLES] "${TARGET_ROLE_NAME}" and "${SUSPEND_ROLE_NAME}" have the same rank. Auto-ranking is paused.`);
        TARGET_RANK_ID = null;
    }
    // The lowest rank the commands may touch is the auto-rank target (so not Member, not Suspended)
    if (TARGET_RANK_ID !== null) MIN_MANAGED_RANK = TARGET_RANK_ID;

    const summary =
        `${roles.length} roles, ${ignoredCount} ignored (separators / extra rank-1 roles). ` +
        `Auto-rank: ${base ? `${base.name} (rank ${base.rank})` : '?'} -> ${target ? `${target.name} (rank ${target.rank})` : 'NOT FOUND'}. ` +
        `Suspended: ${suspended ? `${suspended.name} (rank ${suspended.rank})` : `rank ${SUSPEND_RANK}`}.`;
    if (summary !== lastRoleSummary) {
        console.log(`[ROLES] ${summary}`);
        lastRoleSummary = summary;
    }
}

async function getGroupRoles(force = false) {
    if (!force && rolesCache.roles.length && Date.now() - rolesCache.at < ROLES_TTL_MS) return rolesCache.roles;
    lastRoleSetupTry = Date.now();
    const raw = await withRetry(() => noblox.getRoles(GROUP_ID), 'getRoles');
    const roles = cleanMainRoles(raw);
    for (const k of Object.keys(roleNames)) delete roleNames[k]; // forget names from the old numbering
    for (const r of roles) roleNames[r.rank] = r.name;
    rolesCache = { at: Date.now(), roles };
    applyRoleSetup(roles, raw.length - roles.length);
    return roles;
}

// ==================================================
// RANKING LOGIC
// ==================================================
async function getRank1Members() {
    try {
        if (!baseRoleSetId || TARGET_RANK_ID === null) {
            // Not set up yet (or the target role is missing). Try again at most once a minute.
            if (Date.now() - lastRoleSetupTry < 60 * 1000) return null;
            await getGroupRoles(true);
            if (!baseRoleSetId) throw new Error('The Member role (rank 1) was not found.');
            if (TARGET_RANK_ID === null) throw new Error(`No role named "${TARGET_ROLE_NAME}" was found, auto-ranking is paused.`);
        }

        const members = await withRetry(
            () => noblox.getPlayers(GROUP_ID, baseRoleSetId),
            'getPlayers'
        );
        return Array.isArray(members) ? members : [];
    } catch (err) {
        console.warn(`[WARN] getRank1Members failed: ${err.message || err}`);
        return null;
    }
}

// Members the bot has already ranked are remembered on disk, so a restart (or a staff
// change that still leaves them showing as rank 1) never makes the bot rank them again.
const RANKED_FILE = path.join(DATA_DIR, 'ranked.json');
const RANKED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
let rankedBefore = {};
try { rankedBefore = JSON.parse(fs.readFileSync(RANKED_FILE, 'utf8')); } catch { rankedBefore = {}; }

function saveRanked() {
    try { fs.writeFileSync(RANKED_FILE, JSON.stringify(rankedBefore)); } catch {}
    data.ranked = rankedBefore;
    saveDataSoon();
}

function markRanked(userId) {
    rankedBefore[userId] = Date.now();
    saveRanked();
}

// How the auto-ranker starts. BASELINE_ON_START in the environment:
//   auto  (default) normal startup: everyone at Rank 1 who is not on the saved "already ranked" list gets ranked, including
//                   people who joined while the bot was off. Only when there is NO saved list (first run, or a host that
//                   wipes its disk like Render) does the first check skip everyone already at Rank 1, so a lost list can't
//                   make the bot rank dozens of people who were left at Rank 1 on purpose.
//   false           always start like the original bot: rank everyone at Rank 1 who is not on the list.
//   true            always skip everyone already at Rank 1 on startup.
const BASELINE_MODE = String(process.env.BASELINE_ON_START || 'auto').toLowerCase();
let baselineDone = BASELINE_MODE === 'false';

// Returns true if it actually called the Roblox API (so the caller can pace itself)
async function rankMember(userId, username) {
    if (TARGET_RANK_ID === null) return false; // target role not found: auto-ranking is paused
    if (processingSet.has(userId)) return false;

    const prev = rankedBefore[userId];
    if (prev && Date.now() - prev < RANKED_TTL_MS) return false;

    const lastRanked = recentlyRanked.get(userId);
    if (lastRanked && Date.now() - lastRanked < RANK_COOLDOWN_MS) return false;

    processingSet.add(userId);

    try {
        const currentRank = await withRetry(
            () => noblox.getRankInGroup(GROUP_ID, userId),
            `getRankInGroup ${userId}`
        );

        if (currentRank === BASE_RANK_ID) {
            console.log(`[RANKING] ${username} (${userId}): Rank ${BASE_RANK_ID} to Rank ${TARGET_RANK_ID}`);

            const result = await withRetry(
                () => noblox.setRank(GROUP_ID, userId, TARGET_RANK_ID),
                `setRank ${userId}`
            );

            const newName = result?.name || result?.newRole?.name || `Rank ${TARGET_RANK_ID}`;
            console.log(`[RANKING] Done: ${username} (${userId}) is now ${newName}`);
            markRanked(userId);

            const fromName = roleNames[BASE_RANK_ID] || `Rank ${BASE_RANK_ID}`;
            const toName = roleNames[TARGET_RANK_ID] || `Rank ${TARGET_RANK_ID}`;
            queueRankLog(username, fromName, toName, 'promotion');
        }
        recentlyRanked.set(userId, Date.now());
    } catch (err) {
        const details = err?.errors || err?.response?.data || err?.message || err;
        console.error(`[RANKING] Failed for ${username} (${userId}):`, details);
    } finally {
        processingSet.delete(userId);
    }
    return true;
}

// ==================================================
// MANUAL RANK CHANGES (read from the group audit log)
// Staff promotions and demotions done on Roblox are logged
// in the same format. The bot's own rank-ups are skipped here
// because rankMember() already logs those.
// ==================================================
const AUDIT_INTERVAL_MS = 30000;
let auditBotId = null;
let lastAuditTime = Date.now(); // only changes made after startup are logged
const seenAudit = new Set();
const pendingRoles = new Map(); // targetId -> { target, assigned, unassigned, updated }
let isAuditing = false;

async function checkAuditLog() {
    if (isAuditing || isShuttingDown) return;
    isAuditing = true;

    try {
        const roles = await getGroupRoles(); // cached, so this no longer calls Roblox every 30 seconds
        const roleById = new Map(roles.map((r) => [Number(r.id), r]));
        let rolesChanged = false;

        const log = await withRetry(
            () => noblox.getAuditLog(GROUP_ID, '', undefined, 'Desc', 25),
            'getAuditLog'
        );
        const entries = (Array.isArray(log) ? log : log?.data || []).slice().reverse(); // oldest first

        let newest = lastAuditTime;
        for (const entry of entries) {
            const ts = Date.parse(entry.created);
            if (!Number.isFinite(ts) || ts <= lastAuditTime) continue;
            newest = Math.max(newest, ts);

            const d = entry.description || {};
            const key = `${entry.created}|${d.TargetId}|${d.NewRoleSetId}|${entry.actionType}`;
            if (seenAudit.has(key)) continue;
            seenAudit.add(key);

            const kind = String(entry.actionType).replace(/[^a-z]/gi, '').toLowerCase();

            // The Roles system records a staff promotion as two entries: "Unassign Role" (old role)
            // and "Assign Role" (new role). They are collected per member and paired up after this loop.
            if (kind === 'assignrole' || kind === 'unassignrole') {
                const aId = Number(entry.actor?.user?.userId || entry.actor?.user?.id);
                if (aId && aId === auditBotId) continue;
                if (!d.TargetId || !d.RoleSetName) continue;

                const p = pendingRoles.get(d.TargetId) || {};
                const info = { id: Number(d.RoleSetId), name: d.RoleSetName };
                if (kind === 'assignrole') p.assigned = info;
                else p.unassigned = info;
                p.target = d.TargetName;
                p.updated = Date.now();
                pendingRoles.set(d.TargetId, p);
                continue;
            }

            // Edits to the role list itself (e.g. "Update Roleset Rank"): reload the roles once, no log line
            if (kind.includes('roleset')) {
                rolesChanged = true;
                continue;
            }

            if (kind !== 'changerank') {
                console.log(`[AUDIT RAW] ${entry.actionType} | actor=${entry.actor?.user?.username} | ${JSON.stringify(d)}`);
                continue;
            }

            const actorId = Number(entry.actor?.user?.userId || entry.actor?.user?.id);
            if (actorId && actorId === auditBotId) continue;

            const oldRole = roleById.get(Number(d.OldRoleSetId));
            const newRole = roleById.get(Number(d.NewRoleSetId));
            const fromName = d.OldRoleSetName || oldRole?.name;
            const toName = d.NewRoleSetName || newRole?.name;
            const target = d.TargetName;
            if (!target || !fromName || !toName) continue;

            const type = oldRole && newRole && newRole.rank < oldRole.rank ? 'demotion' : 'promotion';
            console.log(`[AUDIT] ${target}: ${fromName} -> ${toName} (${type})`);
            queueRankLog(target, fromName, toName, type);
        }
        if (rolesChanged) {
            await getGroupRoles(true);
            console.log('[ROLES] The group roles were edited, so the role list was reloaded.');
        }

        // Pair up assigned/unassigned roles into one "Old -> New" line
        for (const [tid, p] of pendingRoles) {
            const both = p.assigned && p.unassigned;
            if (!both && Date.now() - p.updated < 90000) continue; // wait up to 90s for the other half
            pendingRoles.delete(tid);

            if (both) {
                if (p.assigned.id === p.unassigned.id) continue; // removed and re-added, no net change
                const oldRole = roleById.get(p.unassigned.id) || roles.find((r) => r.name === p.unassigned.name);
                const newRole = roleById.get(p.assigned.id) || roles.find((r) => r.name === p.assigned.name);
                const type = oldRole && newRole && newRole.rank < oldRole.rank ? 'demotion' : 'promotion';
                console.log(`[AUDIT] ${p.target}: ${p.unassigned.name} -> ${p.assigned.name} (${type})`);
                queueRankLog(p.target, p.unassigned.name, p.assigned.name, type);
            } else {
                // Only one half arrived, so there is no "from" or "to" role to show
                const added = Boolean(p.assigned);
                const role = (p.assigned || p.unassigned).name;
                const color = added ? 32 : 31;
                console.log(`[AUDIT] ${p.target}: ${role} (${added ? 'role added' : 'role removed'})`);
                queueLog(p.target, `${role} (${added ? 'role added' : 'role removed'})`, color);
            }
        }
        lastAuditTime = newest;
    } catch (err) {
        console.warn(`[AUDIT] Check failed: ${err?.message || err}`);
    } finally {
        isAuditing = false;
    }
}

let discordClient = null;

// ==================================================
// DISCORD COMMANDS: /promote  /demote  /setrank  /suspend
//
// WHO CAN DO WHAT is defined in PERMISSION_TIERS below. Nothing else grants access:
// no admin fallback, no environment variable, no extra roles. If a person has both roles,
// the higher tier (Chief Rank) is used. Everything is checked again on the server side of the
// bot, so hiding or showing a command in Discord never decides who is allowed.
// ==================================================
const EPHEMERAL = 64; // only the person who used the command sees the reply

let MIN_MANAGED_RANK = 3; // nobody below this rank can be changed with the commands (set from the "Police Recruit" role at startup)
let SUSPEND_RANK = 2; // the rank /suspend puts people in (set from the "Suspended" role at startup)
// Where suspension reasons are posted. Set SUSPEND_THREAD_ID in your environment to the ID of the thread
// (the last number in the thread's link). The value below is only used if the variable is missing.
const SUSPEND_TARGET_ID = process.env.SUSPEND_THREAD_ID || '1574647908245045311';
// Thread that records WHO ran each /promote, /demote and /setrank (e.g. "Promotions/demotions by Staff").
// Set STAFF_LOG_THREAD_ID to that thread's ID. If it is empty, this extra log is simply skipped.
const STAFF_LOG_THREAD_ID = process.env.STAFF_LOG_THREAD_ID;
const MIN_REASON_LENGTH = 10; // a suspension reason must be at least this long
const MAX_ACTIONS = 15; // rank changes one Discord user may make...
const RATE_WINDOW_MS = 10 * 60 * 1000; // ...within this window (anti-misuse brake)
const TARGET_COOLDOWN_MS = 10 * 60 * 1000; // the same member can't have their rank changed again for this long

// Highest tier first. skipRanks: never used as a promote/demote step and never set by /setrank.
// setRankOnly: ranks that skip rules hide from /promote and /demote but this tier may set with /setrank.
const PERMISSION_TIERS = [
    {
        key: 'cop',
        label: 'Chief of Police',
        roleId: '1523857551916269568',
        maxRank: 34, // up to Assistant Chief
        skipRanks: [],
        hiddenRanks: [30, 31], // Developer and Head Developer: never shown, never changed
        setRankOnly: [],
        bypassTargetCooldown: true
    },
    {
        key: 'chief',
        label: 'Chief Rank',
        roleId: '1523857118531158136',
        maxRank: 28, // up to Advisor, any role in between
        skipRanks: [],
        hiddenRanks: [],
        setRankOnly: [],
        bypassTargetCooldown: true // Chief Rank can fix a mistake straight away
    },
    {
        key: 'hq',
        label: 'Police HQ',
        roleId: '1523856189983559761',
        maxRank: 22,
        skipRanks: [4, 5, 6],
        hiddenRanks: [],
        setRankOnly: [],
        bypassTargetCooldown: false
    }
];

function getTier(interaction) {
    const roles = interaction.member?.roles;
    const has = (id) => (Array.isArray(roles) ? roles.includes(id) : Boolean(roles?.cache?.has(id)));
    return PERMISSION_TIERS.find((t) => has(t.roleId)) || null;
}

// A rank on the normal promote/demote ladder for this tier
function isLadderRank(tier, rank) {
    return (
        rank >= MIN_MANAGED_RANK &&
        rank <= tier.maxRank &&
        rank !== SUSPEND_RANK &&
        !tier.skipRanks.includes(rank) &&
        !(tier.hiddenRanks || []).includes(rank)
    );
}

// A rank this tier may set with /setrank (ladder + its special ranks)
function isSettableRank(tier, rank) {
    if ((tier.hiddenRanks || []).includes(rank)) return false;
    return isLadderRank(tier, rank) || tier.setRankOnly.includes(rank);
}

// Group roles are cached so commands and autocomplete don't hit Roblox every time

// Simple per-person limit so one account can't mass-change ranks
const actionTimes = new Map();
function isRateLimited(discordUserId) {
    const now = Date.now();
    const recent = (actionTimes.get(discordUserId) || []).filter((t) => now - t < RATE_WINDOW_MS);
    actionTimes.set(discordUserId, recent);
    return recent.length >= MAX_ACTIONS;
}
function recordAction(discordUserId) {
    const list = actionTimes.get(discordUserId) || [];
    list.push(Date.now());
    actionTimes.set(discordUserId, list);
}

// ---- RoWifi: which Roblox account is this Discord user linked to? ----
const linkCache = new Map(); // discordId -> { id, at }
const LINK_CACHE_MS = 10 * 60 * 1000;

// Returns the linked Roblox user ID, or null if the person is not linked. Throws if RoWifi can't be reached.
async function getLinkedRobloxId(discordId, guildId = DISCORD_GUILD_ID, token = ROWIFI_TOKEN) {
    const cacheKey = `${guildId}:${discordId}`;
    const cached = linkCache.get(cacheKey);
    if (cached && Date.now() - cached.at < LINK_CACHE_MS) return cached.id;

    const res = await fetch(`https://api.rowifi.xyz/v3/guilds/${guildId}/members/${discordId}`, {
        headers: { Authorization: `Bot ${token}` },
        signal: AbortSignal.timeout(8000)
    });
    if (res.status === 404) return null; // not linked
    if (!res.ok) throw new Error(`RoWifi answered ${res.status}`);

    const data = await res.json();
    const id = Number(data?.roblox_id) || null;
    if (id) linkCache.set(cacheKey, { id, at: Date.now() });
    return id;
}

// Who the command is about: a picked Discord member (looked up with RoWifi) or a typed Roblox username.
// Call it only after the reply has been deferred, because RoWifi can take a few seconds.
async function getTargetName(interaction) {
    const typed = (interaction.options.getString('username') || '').trim();
    const picked = interaction.options.getUser('member');
    if (typed && picked) return { error: 'Use either **member** or **username**, not both. Nothing was changed.' };
    if (typed) return { name: typed };
    if (!picked) return { error: 'Pick a **member** or type a Roblox **username**. Nothing was changed.' };

    const token = interaction.guildId === DIV_GUILD_ID ? DIV_ROWIFI_TOKEN : ROWIFI_TOKEN;
    if (!token) return { error: 'RoWifi is not set up for this server, so type the Roblox username instead.' };
    try {
        const robloxId = await getLinkedRobloxId(picked.id, interaction.guildId, token);
        if (!robloxId) return { error: `<@${picked.id}> is not verified with RoWifi here. Type their Roblox username instead.` };
        return { name: await withRetry(() => noblox.getUsernameFromId(robloxId), `getUsernameFromId ${robloxId}`) };
    } catch (err) {
        console.error('[ROWIFI] Member lookup failed:', err?.message || err);
        return { error: 'I could not look that member up right now. Type their Roblox username instead.' };
    }
}

// ---- Misuse alerts: pings Chief Rank in the staff-log thread ----
const CHIEF_ROLE_ID = PERMISSION_TIERS.find((t) => t.key === 'chief').roleId;
const MISUSE_RULES = {
    rate_limit: { threshold: 1, text: `hit the rank-change limit (${MAX_ACTIONS} changes in ${RATE_WINDOW_MS / 60000} minutes)` },
    self_rank: { threshold: 1, text: 'tried to change their own rank' },
    over_limit: { threshold: 5, text: 'keeps trying rank changes their role is not allowed to make' }
};
const misuseHits = new Map(); // "discordId:kind" -> timestamps
const misuseLastAlert = new Map(); // "discordId:kind" -> time of the last alert

async function getStaffLogThread(threadId = STAFF_LOG_THREAD_ID) {
    if (!threadId || !discordClient) return null;
    const thread = await discordClient.channels.fetch(threadId);
    if (!thread || !thread.isThread()) {
        console.warn(`[STAFF LOG] ${threadId} is not a thread.`);
        return null;
    }
    if (thread.archived) await thread.setArchived(false).catch(() => {});
    return thread;
}

// kind: a key of MISUSE_RULES. The alert is only sent once the threshold is reached,
// and the same person is not alerted for the same thing more than once per window.
// ctx (optional) = { threadId, pingRoleId } to send the alert somewhere else, e.g. the divisional server
async function flagMisuse(interaction, tier, kind, detail = '', ctx = null) {
    try {
        const rule = MISUSE_RULES[kind];
        const key = `${interaction.user.id}:${kind}`;
        const now = Date.now();

        const hits = (misuseHits.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
        hits.push(now);
        misuseHits.set(key, hits);
        if (hits.length < rule.threshold) return;
        if (now - (misuseLastAlert.get(key) || 0) < RATE_WINDOW_MS) return;
        misuseLastAlert.set(key, now);

        console.warn(`[MISUSE] ${interaction.user.tag} (${interaction.user.id}) ${rule.text} ${detail}`);

        const thread = await getStaffLogThread(ctx?.threadId);
        if (!thread) return;
        const pingRoleId = ctx?.pingRoleId || CHIEF_ROLE_ID;
        await thread.send({
            content:
                `🚨 <@&${pingRoleId}> **Possible misuse:** <@${interaction.user.id}> (${tier ? tier.label : 'no staff role'}) ${rule.text}.` +
                `${detail ? `\n${detail}` : ''}\n<t:${Math.floor(now / 1000)}:f>`,
            allowedMentions: { roles: [pingRoleId], parse: [] }
        });
    } catch (err) {
        console.error('[MISUSE] Could not post alert:', err?.message || err);
    }
}

// Remembers when each member's rank was last changed with a command (resets when the bot restarts)
const targetLastChanged = new Map();
function markTargetChanged(userId) {
    const now = Date.now();
    targetLastChanged.set(userId, now);
    data.cooldowns[userId] = now;
    saveDataSoon();
}

// Posts the suspension record. Returns { channel, url } so follow-up notes can go in the same place.
// Normal case: SUSPEND_THREAD_ID is an existing thread, and the record is posted as a message in it.
// Fallback: if the ID is a forum or text channel instead, a new thread is created in it for each suspension.
async function postSuspensionRecord(title, content) {
    const target = await discordClient.channels.fetch(SUSPEND_TARGET_ID);
    if (!target) throw new Error('Suspension thread/channel not found');

    if (target.isThread()) {
        if (target.archived) await target.setArchived(false).catch(() => {});
        const message = await target.send({ content, allowedMentions: { parse: [] } });
        return { channel: target, url: message.url };
    }

    if (target.type === ChannelType.GuildForum) {
        const thread = await target.threads.create({
            name: title,
            message: { content, allowedMentions: { parse: [] } },
            reason: 'Roblox suspension record'
        });
        return { channel: thread, url: thread.url };
    }
    if (target.type === ChannelType.GuildText) {
        const thread = await target.threads.create({
            name: title,
            autoArchiveDuration: 10080, // 7 days
            type: ChannelType.PublicThread,
            reason: 'Roblox suspension record'
        });
        await thread.send({ content, allowedMentions: { parse: [] } });
        return { channel: thread, url: thread.url };
    }
    throw new Error(`Unsupported suspension target type (${target.type})`);
}

// Writes one line to the staff-log thread: which staff member used which command on whom.
// A problem here never blocks or undoes the rank change.
async function postStaffLog(interaction, tier, command, name, userId, fromName, toName, type) {
    try {
        const thread = await getStaffLogThread();
        if (!thread) return;

        const [icon, label] = type === 'promotion' ? ['🟢', 'Promotion'] : type === 'unsuspension' ? ['🟢', 'Unsuspension'] : ['🔴', 'Demotion'];
        await thread.send({
            content:
                `${icon} **${label}**: **${name}** (Roblox ID ${userId}): ${fromName} → **${toName}**\n` +
                `By <@${interaction.user.id}> (${tier.label}) using /${command} • <t:${Math.floor(Date.now() / 1000)}:f>`,
            allowedMentions: { parse: [] }
        });
    } catch (err) {
        console.error('[STAFF LOG] Could not post:', err?.message || err);
    }
}

// ---- small helpers for suspension lengths ----
const MIN_SUSPEND_MS = 10 * 60 * 1000;
const MAX_SUSPEND_MS = 90 * 24 * 60 * 60 * 1000;

// "12h", "3d", "2 weeks", "30 min" -> milliseconds. Returns null if it can't be read or is out of range.
function parseDuration(text) {
    const m = String(text || '').trim().toLowerCase().match(/^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)$/);
    if (!m) return null;
    const unit = m[2][0] === 'm' ? 60 * 1000 : m[2][0] === 'h' ? 3600 * 1000 : m[2][0] === 'd' ? 86400 * 1000 : 7 * 86400 * 1000;
    const ms = Number(m[1]) * unit;
    return ms >= MIN_SUSPEND_MS && ms <= MAX_SUSPEND_MS ? ms : null;
}

function formatDuration(ms) {
    const days = Math.floor(ms / 86400000);
    const hours = Math.floor((ms % 86400000) / 3600000);
    const minutes = Math.floor((ms % 3600000) / 60000);
    const parts = [];
    if (days) parts.push(`${days} day${days === 1 ? '' : 's'}`);
    if (hours) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
    if (minutes && !days) parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`);
    return parts.join(' ') || '0 minutes';
}

// Shows "Confirm / Cancel" buttons and waits up to 60 seconds. Only the person who ran the command can answer.
async function askConfirm(interaction, text) {
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('confirm').setLabel('Confirm').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId('cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary)
    );
    const message = await interaction.editReply({
        content: `${text}\n\nConfirm within 60 seconds. Nothing has been changed yet.`,
        components: [row],
        allowedMentions: { parse: [] }
    });
    try {
        const click = await message.awaitMessageComponent({
            componentType: ComponentType.Button,
            time: 60 * 1000,
            filter: (i) => i.user.id === interaction.user.id
        });
        const ok = click.customId === 'confirm';
        await click.update({ content: ok ? '⏳ Working on it...' : 'Cancelled. Nothing was changed.', components: [] });
        return ok;
    } catch {
        await interaction.editReply({ content: 'No answer in time. Nothing was changed.', components: [] }).catch(() => {});
        return false;
    }
}

const CONFIRM_COMMANDS = ['setrank', 'suspend', 'unsuspend']; // commands that ask "are you sure?" first

// For /suspend, /unsuspend and /bulkpromote, which work in both servers: the main server uses PERMISSION_TIERS,
// OPERATIONS uses the same roles as request approvals. RoWifi and misuse alerts follow the server being used.
function staffContext(interaction) {
    if (interaction.guildId === DIV_GUILD_ID) {
        return { tier: getApproverTier(interaction), token: DIV_ROWIFI_TOKEN, alerts: DIV_ALERT_CONTEXT };
    }
    return { tier: interaction.guildId === DISCORD_GUILD_ID ? getTier(interaction) : null, token: ROWIFI_TOKEN, alerts: null };
}

// Adds a note to the thread where a suspension was recorded (if it can still be found)
async function postRecordNote(rec, text) {
    try {
        if (!rec?.recordChannelId || !discordClient) return;
        const channel = await discordClient.channels.fetch(rec.recordChannelId);
        if (channel && channel.isTextBased()) await channel.send({ content: text, allowedMentions: { parse: [] } });
    } catch (err) {
        console.warn('[SUSPEND] Could not post a note in the suspension thread:', err?.message || err);
    }
}

async function handleRankCommand(interaction, command) {
    // ---- 1. Who is asking? ----
    const { tier, token, alerts } = staffContext(interaction);
    const allowedHere = interaction.guildId === DISCORD_GUILD_ID || command === 'suspend' || command === 'unsuspend';
    if (!allowedHere || !tier) {
        await interaction.reply({ content: 'You do not have permission to use this command.', flags: EPHEMERAL });
        return;
    }
    if (isRateLimited(interaction.user.id)) {
        await flagMisuse(interaction, tier, 'rate_limit', `Last command: /${command}`, alerts);
        await interaction.reply({
            content: `Slow down: you can make at most ${MAX_ACTIONS} rank changes every ${RATE_WINDOW_MS / 60000} minutes.`,
            flags: EPHEMERAL
        });
        return;
    }

    await interaction.deferReply();
    const reply = (msg) => interaction.editReply({ content: msg, components: [], allowedMentions: { parse: [] } });

    const target = await getTargetName(interaction);
    if (target.error) return reply(target.error);
    const typedName = target.name;
    const wantedRank =
        command === 'setrank' ? interaction.options.getInteger('rank', true)
        : command === 'unsuspend' ? interaction.options.getInteger('rank')
        : null;
    const reason = command === 'suspend' ? interaction.options.getString('reason', true).trim() : null;
    const durationText = command === 'suspend' ? interaction.options.getString('duration') : null;

    let suspendMs = null;
    if (durationText) {
        suspendMs = parseDuration(durationText);
        if (suspendMs === null) {
            return reply(`I could not read the length "${durationText}". Use something like 12h, 3d or 2w (between 10 minutes and 90 days). Nobody was suspended.`);
        }
    }
    if (reason !== null && reason.length < MIN_REASON_LENGTH) {
        return reply(`Please give a proper reason (at least ${MIN_REASON_LENGTH} characters). Nobody was suspended.`);
    }
    if (wantedRank !== null && !isSettableRank(tier, wantedRank)) {
        await flagMisuse(interaction, tier, 'over_limit', `Tried /${command} to rank ${wantedRank}`, alerts);
        return reply(`Your **${tier.label}** role is not allowed to set rank ${wantedRank}.`);
    }

    try {
        // ---- 2. Find the Roblox user ----
        let userId = null;
        try {
            userId = Number(await withRetry(() => noblox.getIdFromUsername(typedName), `getIdFromUsername ${typedName}`));
        } catch {
            userId = null;
        }
        if (!userId) return reply(`Could not find a Roblox user named **${typedName}**.`);

        // Nobody may change their own rank. Needs RoWifi to know which Roblox account is theirs.
        if (token) {
            let ownRobloxId;
            try {
                ownRobloxId = await getLinkedRobloxId(interaction.user.id, interaction.guildId, token);
            } catch (err) {
                console.error('[ROWIFI] Lookup failed:', err?.message || err);
                return reply('I could not check your linked Roblox account with RoWifi right now, so **nothing was changed**. Try again in a minute.');
            }
            if (!ownRobloxId) {
                return reply('Your Discord account is not linked to Roblox with RoWifi, so I can not allow rank changes. Verify with RoWifi first. Nothing was changed.');
            }
            if (ownRobloxId === userId) {
                await flagMisuse(interaction, tier, 'self_rank', `Command: /${command} on their own account (${typedName})`, alerts);
                return reply("You can't change your own rank.");
            }
        }

        // Same member can't be ranked again too soon (suspending and unsuspending are never blocked by this)
        if (command !== 'suspend' && command !== 'unsuspend' && !tier.bypassTargetCooldown) {
            const last = targetLastChanged.get(userId);
            if (last && Date.now() - last < TARGET_COOLDOWN_MS) {
                const until = Math.ceil((last + TARGET_COOLDOWN_MS) / 1000);
                return reply(
                    `**${typedName}**'s rank was already changed recently, so it is locked for now. ` +
                    `You can change it again <t:${until}:R>. A Chief Rank can override this.`
                );
            }
        }

        // Don't collide with the auto-ranker or another command working on the same user
        if (processingSet.has(userId)) return reply('That user is being processed right now. Try again in a few seconds.');
        processingSet.add(userId);

        try {
            // ---- 3. Look up ranks ----
            const roles = await getGroupRoles();
            const [botRank, currentRank, name] = await Promise.all([
                withRetry(() => noblox.getRankInGroup(GROUP_ID, auditBotId), 'getRankInGroup bot'),
                withRetry(() => noblox.getRankInGroup(GROUP_ID, userId), `getRankInGroup ${userId}`),
                withRetry(() => noblox.getUsernameFromId(userId), `getUsernameFromId ${userId}`).catch(() => typedName)
            ]);
            const roleOf = (rank) => roles.find((r) => r.rank === rank);
            const nameOf = (rank) => roleOf(rank)?.name || `Rank ${rank}`;

            // ---- 4. Safety checks on the target ----
            if (userId === auditBotId) return reply("I can't change my own rank.");
            if (currentRank === 0) return reply(`**${name}** is not in the group.`);
            if (currentRank >= botRank) return reply(`I can't change **${name}**: their rank is equal to or higher than mine.`);

            if (command === 'unsuspend') {
                if (currentRank !== SUSPEND_RANK) return reply(`**${name}** is not suspended (they are ${nameOf(currentRank)}).`);
            } else if (currentRank === SUSPEND_RANK) {
                return reply(
                    command === 'suspend'
                        ? `**${name}** is already suspended.`
                        : `**${name}** is suspended (rank ${SUSPEND_RANK}). Use /unsuspend first.`
                );
            }

            // Promote/demote only work from a rank on the ladder. /setrank and /suspend may also touch special ranks.
            if (command !== 'unsuspend') {
                const canTouchCurrent = command === 'promote' || command === 'demote'
                    ? isLadderRank(tier, currentRank)
                    : isSettableRank(tier, currentRank);
                if (!canTouchCurrent) {
                    await flagMisuse(interaction, tier, 'over_limit', `Tried /${command} on ${name} (rank ${currentRank})`, alerts);
                    return reply(
                        `**${name}** is ${nameOf(currentRank)} (rank ${currentRank}). Your **${tier.label}** role is not allowed to change members at that rank.`
                    );
                }
            }

            // ---- 5. Work out the new rank ----
            const ladder = roles.map((r) => r.rank).filter((r) => isLadderRank(tier, r)).sort((a, b) => a - b);
            let toRank;

            if (command === 'promote') {
                toRank = ladder.find((r) => r > currentRank);
                if (toRank === undefined) return reply(`**${name}** is already at the highest rank you can promote to (${nameOf(currentRank)}).`);
            } else if (command === 'demote') {
                toRank = [...ladder].reverse().find((r) => r < currentRank);
                if (toRank === undefined) return reply(`**${name}** is already at the lowest rank you can demote to (${nameOf(currentRank)}).`);
            } else if (command === 'setrank') {
                toRank = wantedRank;
                if (!roleOf(toRank)) return reply(`There is no rank ${toRank} in the group.`);
                if (toRank === currentRank) return reply(`**${name}** is already ${nameOf(toRank)}.`);
                if (toRank === SUSPEND_RANK) return reply('Use /suspend to suspend someone.');
            } else if (command === 'unsuspend') {
                toRank = wantedRank ?? (data.suspensions[userId] ? resolveSavedRank(data.suspensions[userId], roles) : undefined);
                if (toRank === undefined || toRank === null) {
                    return reply(`I have no saved record of **${name}**'s old rank. Run /unsuspend again and pick the rank to give them.`);
                }
                if (!isSettableRank(tier, toRank)) {
                    return reply(
                        `Their old rank (${nameOf(toRank)}, rank ${toRank}) is above what your **${tier.label}** role can set. Ask a Chief Rank to unsuspend them.`
                    );
                }
                if (!roleOf(toRank)) return reply(`There is no rank ${toRank} in the group.`);
            } else {
                toRank = SUSPEND_RANK;
                if (!roleOf(toRank)) return reply(`The suspension rank (${SUSPEND_RANK}) does not exist in the group.`);
            }

            if (toRank >= botRank) return reply(`I can't set **${name}** to ${nameOf(toRank)}: that rank is equal to or higher than mine.`);

            const type =
                command === 'suspend' ? 'suspension'
                : command === 'unsuspend' ? 'unsuspension'
                : toRank > currentRank ? 'promotion'
                : 'demotion';

            // ---- 6. Big changes ask "are you sure?" first ----
            if (CONFIRM_COMMANDS.includes(command)) {
                const summary =
                    command === 'suspend'
                        ? `Suspend **${name}** (${nameOf(currentRank)}) ${suspendMs ? `for **${formatDuration(suspendMs)}**` : 'until further notice'}?\n**Reason:** ${reason}`
                        : command === 'unsuspend'
                            ? `Unsuspend **${name}** and set them to **${nameOf(toRank)}**?`
                            : `Set **${name}** from **${nameOf(currentRank)}** to **${nameOf(toRank)}**?`;
                const confirmed = await askConfirm(interaction, summary);
                if (!confirmed) return;

                // Their rank may have changed while the buttons were showing
                const rankNow = await withRetry(() => noblox.getRankInGroup(GROUP_ID, userId), `getRankInGroup ${userId}`);
                if (rankNow !== currentRank) return reply(`**${name}**'s rank changed while you were confirming. Nothing was changed. Run the command again.`);
            }

            // ---- 7. Suspensions need a written record BEFORE anything changes ----
            let record = null;
            const endsAt = command === 'suspend' && suspendMs ? Date.now() + suspendMs : null;
            if (command === 'suspend') {
                const date = new Date().toISOString().slice(0, 10);
                const title = `Suspension | ${name} | ${date}`.slice(0, 100);
                const recordText =
                    `**Suspension record**\n` +
                    `**User:** ${name} (Roblox ID ${userId})\n` +
                    `**Rank before:** ${nameOf(currentRank)} (rank ${currentRank})\n` +
                    `**Suspended by:** <@${interaction.user.id}> (${tier.label})\n` +
                    `**Time:** <t:${Math.floor(Date.now() / 1000)}:F>\n` +
                    `**Length:** ${endsAt ? `${formatDuration(suspendMs)} (ends <t:${Math.floor(endsAt / 1000)}:F>)` : 'Until further notice'}\n` +
                    `**Reason:** ${reason}`;
                try {
                    record = await postSuspensionRecord(title, recordText);
                } catch (err) {
                    console.error('[COMMAND] Could not post suspension record:', err?.message || err);
                    return reply(
                        'I could not post in the suspension thread, so **nobody was suspended**. ' +
                        'Check that SUSPEND_THREAD_ID is correct and that I can view that thread and send messages in it.'
                    );
                }
            }

            // ---- 8. Change the rank ----
            try {
                await withRetry(() => noblox.setRank(GROUP_ID, userId, toRank), `setRank ${userId}`);
            } catch (err) {
                console.error(`[COMMAND] setRank failed for ${name} (${userId}):`, err?.message || err);
                if (record) await record.channel.send('⚠️ The rank change FAILED. The user was NOT suspended.').catch(() => {});
                return reply('Roblox refused the rank change, so nothing was changed. Check the console for details.');
            }

            recordAction(interaction.user.id);
            if (command !== 'suspend' && command !== 'unsuspend') markTargetChanged(userId);
            recentlyRanked.set(userId, Date.now());
            if (currentRank === BASE_RANK_ID || toRank === BASE_RANK_ID) markRanked(userId);

            // Remember suspensions so /unsuspend (or the timer) can put the old rank back
            let closedSuspension = null;
            if (command === 'suspend') {
                data.suspensions[userId] = {
                    userId, name,
                    previousRank: currentRank,
                    previousRankName: nameOf(currentRank),
                    by: interaction.user.id,
                    byLabel: tier.label,
                    reason,
                    at: Date.now(),
                    until: endsAt,
                    recordUrl: record.url,
                    recordChannelId: record.channel.id
                };
                saveDataSoon();
            } else if (command === 'unsuspend') {
                closedSuspension = data.suspensions[userId] || null;
                delete data.suspensions[userId];
                saveDataSoon();
            }

            // ---- 9. Log it (same format as the other rank logs; who ran the command goes to the staff log) ----
            queueRankLog(name, nameOf(currentRank), nameOf(toRank), type);
            addHistory({
                userId, name, group: 'main', type,
                from: nameOf(currentRank), to: nameOf(toRank), fromRank: currentRank, toRank,
                by: interaction.user.id, cmd: command
            });
            console.log(
                `[COMMAND] ${interaction.user.tag} (${interaction.user.id}, ${tier.label}) ${type}: ` +
                `${name} (${userId}) ${nameOf(currentRank)} -> ${nameOf(toRank)}`
            );
            if (record) await record.channel.send(`✅ **${name}** was moved to **${nameOf(toRank)}**.`).catch(() => {});
            if (closedSuspension) {
                await postRecordNote(closedSuspension, `✅ Unsuspended by <@${interaction.user.id}> (${tier.label}): **${name}** was set to **${nameOf(toRank)}**.`);
            }
            if (command !== 'suspend') {
                // Suspensions already name the staff member in the suspension thread
                await postStaffLog(interaction, tier, command, name, userId, nameOf(currentRank), nameOf(toRank), type);
            }

            const arrow = `${nameOf(currentRank)} → **${nameOf(toRank)}**`;
            if (command === 'suspend') {
                return reply(
                    `🚫 Suspended **${name}**: ${arrow}\n` +
                    `${endsAt ? `Length: ${formatDuration(suspendMs)}, ends <t:${Math.floor(endsAt / 1000)}:R>` : 'Length: until further notice'}\n` +
                    `Record: ${record.url}`
                );
            }
            if (command === 'unsuspend') return reply(`✅ Unsuspended **${name}**: ${arrow}`);
            return reply(`${type === 'promotion' ? '✅ Promoted' : '⬇️ Demoted'} **${name}**: ${arrow}`);
        } finally {
            processingSet.delete(userId);
        }
    } catch (err) {
        console.error(`[COMMAND] ${command} failed:`, err?.errors || err?.message || err);
        await reply('Something went wrong. Nothing was changed unless a confirmation above says so. Check the console for details.').catch(() => {});
    }
}

// If roles were renumbered since a suspension was saved, find the old rank again by its name
function resolveSavedRank(rec, roles) {
    const byName = rec.previousRankName ? roles.find((r) => sameName(r.name, rec.previousRankName)) : null;
    return byName ? byName.rank : rec.previousRank;
}

// ---- Timed suspensions: ends them automatically and puts the old rank back ----
const autoUnsuspending = new Set();

async function autoUnsuspend(rec) {
    processingSet.add(rec.userId);
    try {
        const roles = await getGroupRoles();
        const nameOf = (rank) => roles.find((r) => r.rank === rank)?.name || `Rank ${rank}`;
        const [botRank, currentRank] = await Promise.all([
            withRetry(() => noblox.getRankInGroup(GROUP_ID, auditBotId), 'getRankInGroup bot'),
            withRetry(() => noblox.getRankInGroup(GROUP_ID, rec.userId), `getRankInGroup ${rec.userId}`)
        ]);

        if (currentRank !== SUSPEND_RANK) {
            // Someone already changed their rank by hand, so there is nothing to restore
            delete data.suspensions[rec.userId];
            saveDataSoon();
            await postRecordNote(rec, `ℹ️ The suspension timer for **${rec.name}** ended, but they are no longer suspended (their rank was changed by hand). Record closed.`);
            return;
        }

        const toRank = resolveSavedRank(rec, roles);
        const canRestore = roles.some((r) => r.rank === toRank) && toRank < botRank;
        let failure = canRestore ? null : `I am not allowed to set rank ${toRank} (${nameOf(toRank)}).`;
        if (!failure) {
            try {
                await withRetry(() => noblox.setRank(GROUP_ID, rec.userId, toRank), `setRank ${rec.userId}`);
            } catch (err) {
                failure = err?.message || 'Roblox refused the change.';
            }
        }

        if (failure) {
            console.error(`[SUSPEND] Auto-unsuspend failed for ${rec.name} (${rec.userId}):`, failure);
            rec.retryAfter = Date.now() + 30 * 60 * 1000;
            if (!rec.alerted) {
                rec.alerted = true;
                const thread = await getStaffLogThread().catch(() => null);
                await thread?.send({
                    content: `⚠️ <@&${CHIEF_ROLE_ID}> The suspension of **${rec.name}** has ended, but I could not restore their rank (${failure}). Please set them to **${nameOf(toRank)}** by hand.`,
                    allowedMentions: { roles: [CHIEF_ROLE_ID], parse: [] }
                }).catch(() => {});
            }
            saveDataSoon();
            return;
        }

        delete data.suspensions[rec.userId];
        saveDataSoon();
        recentlyRanked.set(rec.userId, Date.now());
        queueRankLog(rec.name, nameOf(SUSPEND_RANK), nameOf(toRank), 'unsuspension');
        addHistory({
            userId: rec.userId, name: rec.name, group: 'main', type: 'unsuspension',
            from: nameOf(SUSPEND_RANK), to: nameOf(toRank), fromRank: SUSPEND_RANK, toRank,
            by: null, cmd: 'timer'
        });
        console.log(`[SUSPEND] Suspension ended: ${rec.name} (${rec.userId}) restored to ${nameOf(toRank)}`);
        await postRecordNote(rec, `⏰ The suspension of **${rec.name}** ended automatically. They were set back to **${nameOf(toRank)}**.`);
    } finally {
        processingSet.delete(rec.userId);
    }
}

async function checkExpiredSuspensions() {
    if (!discordClient || isShuttingDown || !dataReady) return;
    const now = Date.now();
    for (const rec of Object.values(data.suspensions)) {
        if (!rec.until || rec.until > now) continue;
        if (rec.retryAfter && rec.retryAfter > now) continue;
        if (autoUnsuspending.has(rec.userId) || processingSet.has(rec.userId)) continue;

        autoUnsuspending.add(rec.userId);
        try {
            await autoUnsuspend(rec);
        } catch (err) {
            console.error('[SUSPEND] Auto-unsuspend error:', err?.message || err);
        } finally {
            autoUnsuspending.delete(rec.userId);
        }
    }
}

// ---- /profile and /promotionhistory ----
// Main server: Police HQ and Chief Rank. Divisional server: anyone with access to at least one unit.
function canViewProfiles(interaction) {
    if (interaction.guildId === DISCORD_GUILD_ID) return Boolean(getTier(interaction));
    if (interaction.guildId === DIV_GUILD_ID) return Object.values(DIVISIONS).some((d) => divAccessFor(interaction.member, d));
    return false;
}

async function findRobloxUser(typedName) {
    try {
        const id = Number(await withRetry(() => noblox.getIdFromUsername(typedName), `getIdFromUsername ${typedName}`));
        if (!id) return null;
        const name = await withRetry(() => noblox.getUsernameFromId(id), `getUsernameFromId ${id}`).catch(() => typedName);
        return { userId: id, name };
    } catch {
        return null;
    }
}

const HISTORY_LABELS = {
    promotion: ['🟢', 'Promotion'],
    demotion: ['🔴', 'Demotion'],
    suspension: ['🚫', 'Suspension'],
    unsuspension: ['🟢', 'Unsuspension']
};

// How long since the bot last promoted this person in the main group (changes made on Roblox itself are not recorded)
function lastPromotionText(userId) {
    const last = [...data.history].reverse().find((h) => h.userId === userId && h.group === 'main' && h.type === 'promotion');
    if (!last) return 'none recorded by the bot';
    const days = Math.floor((Date.now() - last.t) / 86400000);
    return `${days === 0 ? 'less than a day' : `${days} day${days === 1 ? '' : 's'}`} ago (<t:${Math.floor(last.t / 1000)}:d>)`;
}

async function handleProfile(interaction) {
    if (!canViewProfiles(interaction)) {
        await interaction.reply({ content: 'You do not have permission to use this command.', flags: EPHEMERAL });
        return;
    }
    await interaction.deferReply({ flags: EPHEMERAL });
    const reply = (msg) => interaction.editReply({ content: msg, allowedMentions: { parse: [] } });

    try {
        const target = await getTargetName(interaction);
        if (target.error) return reply(target.error);
        const user = await findRobloxUser(target.name);
        if (!user) return reply('Could not find that Roblox user.');

        const groups = [
            { label: 'Main REPD', groupId: GROUP_ID, getRoles: () => getGroupRoles() },
            ...Object.values(DIVISIONS).map((d) => ({ label: d.short, groupId: d.groupId, getRoles: () => getRolesFor(d.groupId) }))
        ];
        const results = await Promise.all(
            groups.map(async (g) => {
                try {
                    const [rank, roles] = await Promise.all([
                        withRetry(() => noblox.getRankInGroup(g.groupId, user.userId), `getRankInGroup ${g.label} ${user.userId}`),
                        g.getRoles()
                    ]);
                    if (rank === 0) return { label: g.label, rank, text: 'not a member' };
                    return { label: g.label, rank, text: `${roles.find((r) => r.rank === rank)?.name || 'Rank ' + rank} (rank ${rank})` };
                } catch {
                    return { label: g.label, rank: null, text: 'could not be checked' };
                }
            })
        );

        const lines = [`**${user.name}** (Roblox ID ${user.userId})`, ...results.map((r) => `**${r.label}:** ${r.text}`)];

        const mainRank = results[0].rank;
        const sus = data.suspensions[user.userId];
        if (mainRank === SUSPEND_RANK || sus) {
            lines.push('');
            if (sus) {
                lines.push(
                    `🚫 **Suspended**${mainRank !== SUSPEND_RANK && mainRank !== null ? ' (record exists, but their rank is no longer the suspension rank)' : ''}`,
                    `Since <t:${Math.floor(sus.at / 1000)}:R> by <@${sus.by}> (${sus.byLabel})`,
                    `Length: ${sus.until ? `ends <t:${Math.floor(sus.until / 1000)}:R>` : 'until further notice'}`,
                    `Old rank: ${sus.previousRankName} (rank ${sus.previousRank})`,
                    `Reason: ${sus.reason}`,
                    `Record: ${sus.recordUrl}`
                );
            } else {
                lines.push('🚫 **Suspended** (no saved record, so the old rank is unknown)');
            }
        }

        lines.push('', `**Last main promotion:** ${lastPromotionText(user.userId)}`);

        const last = [...data.history].reverse().find((h) => h.userId === user.userId);
        if (last) {
            const [icon, label] = HISTORY_LABELS[last.type] || ['•', last.type];
            lines.push('', `Last change: ${icon} ${label}${last.group !== 'main' ? ` (${last.group})` : ''}: ${last.from} → ${last.to}${last.by ? ` by <@${last.by}>` : ' (automatic)'} <t:${Math.floor(last.t / 1000)}:R>`);
        }
        return reply(lines.join('\n'));
    } catch (err) {
        console.error('[COMMAND] profile failed:', err?.message || err);
        return reply('Something went wrong while looking that up. Check the console for details.').catch(() => {});
    }
}

async function handlePromotionHistory(interaction) {
    if (!canViewProfiles(interaction)) {
        await interaction.reply({ content: 'You do not have permission to use this command.', flags: EPHEMERAL });
        return;
    }
    await interaction.deferReply({ flags: EPHEMERAL });
    const reply = (msg) => interaction.editReply({ content: msg, allowedMentions: { parse: [] } });

    try {
        const target = await getTargetName(interaction);
        if (target.error) return reply(target.error);
        const user = await findRobloxUser(target.name);
        if (!user) return reply('Could not find that Roblox user.');

        const limit = interaction.options.getInteger('count') || 10;
        const entries = data.history.filter((h) => h.userId === user.userId).slice(-limit).reverse();
        const note = !USE_UPSTASH && !process.env.DATA_DIR ? '\n(Saved history is lost whenever the bot restarts on this host.)' : '';

        if (entries.length === 0) {
            return reply(`No saved changes for **${user.name}**. History only covers changes made with the bot's commands since saving was set up.${note}`);
        }

        const lines = entries.map((h) => {
            const [icon, label] = HISTORY_LABELS[h.type] || ['•', h.type];
            return `<t:${Math.floor(h.t / 1000)}:d> ${icon} ${label}${h.group !== 'main' ? ` (${h.group})` : ''}: ${h.from} → ${h.to}${h.by ? ` by <@${h.by}>` : ' (automatic)'}`;
        });
        let text = `**History for ${user.name}** (last ${entries.length})\n${lines.join('\n')}`;
        if (text.length > 1800) text = text.slice(0, 1800) + '\n...';
        return reply(text + note);
    } catch (err) {
        console.error('[COMMAND] promotionhistory failed:', err?.message || err);
        return reply('Something went wrong while looking that up. Check the console for details.').catch(() => {});
    }
}

// /rankinfo: read-only look at a member and what the person asking could do with them
async function handleRankInfo(interaction) {
    const tier = getTier(interaction);
    if (interaction.guildId !== DISCORD_GUILD_ID || !tier) {
        await interaction.reply({ content: 'You do not have permission to use this command.', flags: EPHEMERAL });
        return;
    }

    await interaction.deferReply({ flags: EPHEMERAL });
    const reply = (msg) => interaction.editReply({ content: msg, allowedMentions: { parse: [] } });
    const target = await getTargetName(interaction);
    if (target.error) return reply(target.error);
    const typedName = target.name;

    try {
        let userId = null;
        try {
            userId = Number(await withRetry(() => noblox.getIdFromUsername(typedName), `getIdFromUsername ${typedName}`));
        } catch {
            userId = null;
        }
        if (!userId) return reply(`Could not find a Roblox user named **${typedName}**.`);

        const roles = await getGroupRoles();
        const [currentRank, name] = await Promise.all([
            withRetry(() => noblox.getRankInGroup(GROUP_ID, userId), `getRankInGroup ${userId}`),
            withRetry(() => noblox.getUsernameFromId(userId), `getUsernameFromId ${userId}`).catch(() => typedName)
        ]);
        const nameOf = (rank) => roles.find((r) => r.rank === rank)?.name || `Rank ${rank}`;

        if (currentRank === 0) return reply(`**${name}** (Roblox ID ${userId}) is not in the group.`);

        const lines = [`**${name}** (Roblox ID ${userId})`, `Rank: **${nameOf(currentRank)}** (rank ${currentRank})`];

        if (currentRank === SUSPEND_RANK) {
            lines.push('Status: suspended. Their rank can not be changed with the commands.');
        } else if (!isSettableRank(tier, currentRank)) {
            lines.push(`Your **${tier.label}** role is not allowed to change members at this rank.`);
        } else {
            const ladder = roles.map((r) => r.rank).filter((r) => isLadderRank(tier, r)).sort((a, b) => a - b);
            if (isLadderRank(tier, currentRank)) {
                const up = ladder.find((r) => r > currentRank);
                const down = [...ladder].reverse().find((r) => r < currentRank);
                lines.push(`You can promote them to: ${up === undefined ? 'nothing (highest you can reach)' : `**${nameOf(up)}** (rank ${up})`}`);
                lines.push(`You can demote them to: ${down === undefined ? 'nothing (lowest you can reach)' : `**${nameOf(down)}** (rank ${down})`}`);
            } else {
                lines.push('They are at a special rank, so only /setrank can change them.');
            }

            const last = targetLastChanged.get(userId);
            if (!tier.bypassTargetCooldown && last && Date.now() - last < TARGET_COOLDOWN_MS) {
                lines.push(`Locked: their rank was changed recently. Open again <t:${Math.ceil((last + TARGET_COOLDOWN_MS) / 1000)}:R>.`);
            }
        }
        return reply(lines.join('\n'));
    } catch (err) {
        console.error('[COMMAND] rankinfo failed:', err?.errors || err?.message || err);
        await reply('Something went wrong while looking that up. Check the console for details.').catch(() => {});
    }
}

// /staffsummary: counts who did how many promotions, demotions and suspensions, read back from the log threads.
// Discord itself is the storage, so the numbers survive restarts. Chief Rank only.
async function readThreadMessages(thread, sinceMs) {
    const found = [];
    let before;
    for (let page = 0; page < 30; page++) {
        const batch = await thread.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
        if (batch.size === 0) break;
        let reachedOld = false;
        for (const msg of batch.values()) {
            if (msg.createdTimestamp < sinceMs) {
                reachedOld = true;
                continue;
            }
            found.push(msg);
        }
        before = batch.last().id;
        if (reachedOld) break;
    }
    return found;
}

async function handleStaffSummary(interaction) {
    const tier = getTier(interaction);
    if (interaction.guildId !== DISCORD_GUILD_ID || !tier || !['cop', 'chief'].includes(tier.key)) {
        await interaction.reply({ content: 'Only Chief Rank and the Chief of Police can use this command.', flags: EPHEMERAL });
        return;
    }
    if (!STAFF_LOG_THREAD_ID) {
        await interaction.reply({ content: 'STAFF_LOG_THREAD_ID is not set, so there is nothing to summarise.', flags: EPHEMERAL });
        return;
    }

    await interaction.deferReply();
    const days = interaction.options.getInteger('days') || 7;
    const since = Date.now() - days * 24 * 60 * 60 * 1000;
    const stats = new Map(); // discordId -> counts
    const bump = (id, field) => {
        const row = stats.get(id) || { promotions: 0, demotions: 0, suspensions: 0, divPromotions: 0, divDemotions: 0 };
        row[field] += 1;
        stats.set(id, row);
    };

    try {
        // Promotions and demotions come from the staff-log thread
        const staffThread = await getStaffLogThread();
        if (!staffThread) return interaction.editReply('I can not open the staff-log thread. Check STAFF_LOG_THREAD_ID.');
        for (const msg of await readThreadMessages(staffThread, since)) {
            if (msg.author.id !== discordClient.user.id) continue;
            const by = msg.content.match(/By <@(\d+)>/);
            if (!by) continue;
            if (msg.content.startsWith('🟢 **Promotion**')) bump(by[1], 'promotions');
            else if (msg.content.startsWith('🔴 **Demotion**')) bump(by[1], 'demotions');
        }

        // Suspensions come from the suspension thread (only possible when it is an existing thread)
        let suspensionNote = '';
        const suspendThread = await discordClient.channels.fetch(SUSPEND_TARGET_ID).catch(() => null);
        if (suspendThread && suspendThread.isThread()) {
            for (const msg of await readThreadMessages(suspendThread, since)) {
                if (msg.author.id !== discordClient.user.id) continue;
                const by = msg.content.match(/\*\*Suspended by:\*\* <@(\d+)>/);
                if (by) bump(by[1], 'suspensions');
            }
        } else {
            suspensionNote = '\n(Suspensions are not included: SUSPEND_THREAD_ID is not a thread.)';
        }

        // Divisional promotions and demotions come from the divisional log thread
        try {
            const divThread = await getStaffLogThread(DIV_LOG_THREAD_ID);
            if (divThread) {
                for (const msg of await readThreadMessages(divThread, since)) {
                    if (msg.author.id !== discordClient.user.id) continue;
                    const by = msg.content.match(/By <@(\d+)>/);
                    if (!by) continue;
                    if (msg.content.startsWith('🟢 **Promotion** (')) bump(by[1], 'divPromotions');
                    else if (msg.content.startsWith('🔴 **Demotion** (')) bump(by[1], 'divDemotions');
                }
            } else {
                suspensionNote += '\n(Divisional numbers are not included: I could not open the divisional log thread.)';
            }
        } catch (err) {
            console.warn('[COMMAND] staffsummary could not read the divisional log thread:', err?.message || err);
            suspensionNote += '\n(Divisional numbers are not included: I could not read the divisional log thread.)';
        }

        if (stats.size === 0) return interaction.editReply({ content: `No logged staff actions in the last ${days} day(s).${suspensionNote}`, allowedMentions: { parse: [] } });

        const rows = [...stats.entries()]
            .map(([id, r]) => ({ id, ...r, total: r.promotions + r.demotions + r.suspensions + r.divPromotions + r.divDemotions }))
            .sort((a, b) => b.total - a.total);
        const sum = (field) => rows.reduce((n, r) => n + r[field], 0);
        const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

        const lines = rows.slice(0, 25).map(
            (r) =>
                `<@${r.id}>: ${plural(r.promotions, 'promotion')}, ${plural(r.demotions, 'demotion')}, ${plural(r.suspensions, 'suspension')}` +
                ` | divisional: ${plural(r.divPromotions, 'promotion')}, ${plural(r.divDemotions, 'demotion')} (${r.total} total)`
        );
        const content =
            `**Staff summary: last ${days} day(s)**\n${lines.join('\n')}\n\n` +
            `**Totals:** ${plural(sum('promotions'), 'promotion')}, ${plural(sum('demotions'), 'demotion')}, ${plural(sum('suspensions'), 'suspension')}` +
            ` | divisional: ${plural(sum('divPromotions'), 'promotion')}, ${plural(sum('divDemotions'), 'demotion')}` +
            (rows.length > 25 ? `\n(Showing the top 25 of ${rows.length} staff.)` : '') +
            suspensionNote;
        return interaction.editReply({ content, allowedMentions: { parse: [] } });
    } catch (err) {
        console.error('[COMMAND] staffsummary failed:', err?.message || err);
        return interaction.editReply('Could not read the log threads. Check that I can read message history in them.').catch(() => {});
    }
}

// ==================================================
// /promotionrequest and /bulkpromote (MAIN group)
// A request is posted with Approve / Deny buttons. Approving, and every bulk promotion, goes through the
// same rules as the other rank commands: PERMISSION_TIERS (main-server roles), no self-ranking,
// the per-member cooldown and the rank-change limit.
// ==================================================
const PROMO_REQUEST_CHANNEL_ID = process.env.PROMO_REQUEST_CHANNEL_ID || '1524195385134944309';
const PROMO_PING_ROLE_NAME = 'Police Headquarters';
const PROMO_PING_ROLE_ID = process.env.PROMO_PING_ROLE_ID || '1524211160411537488'; // Police Headquarters (Operations server)
const REQUEST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_REQUESTS = 5; // requests one person may post per RATE_WINDOW_MS (each one pings a role)
const MAX_BULK = 10;
const requestTimes = new Map(); // discordId -> timestamps
const busyRequests = new Set(); // message IDs being decided right now

function actionsLeft(discordUserId) {
    isRateLimited(discordUserId); // drops expired entries
    return Math.max(0, MAX_ACTIONS - (actionTimes.get(discordUserId) || []).length);
}

// Returns an error text if this staff member may not make rank changes at all right now
async function checkActorLink(discordId, guildId = DISCORD_GUILD_ID, token = ROWIFI_TOKEN) {
    if (!token) return { robloxId: null };
    try {
        const robloxId = await getLinkedRobloxId(discordId, guildId, token);
        if (!robloxId) return { error: 'Your Discord account is not linked to Roblox with RoWifi in this server. Verify first.' };
        return { robloxId };
    } catch (err) {
        console.error('[ROWIFI] Lookup failed:', err?.message || err);
        return { error: 'I could not check your linked Roblox account with RoWifi right now. Try again in a minute.' };
    }
}

// Checks one promotion without changing anything. wantedRank null = the next rank on the ladder.
// Returns { userId, name, fromRank, toRank, fromName, toName } or { error }.
async function planPromotion(interaction, tier, ownRobloxId, typedName, wantedRank, cmd, alerts = null) {
    const user = await findRobloxUser(typedName);
    if (!user) return { error: `**${typedName}**: no Roblox user with that name.` };
    const { userId, name } = user;
    const fail = (text) => ({ error: `**${name}**: ${text}` });

    if (userId === auditBotId) return fail("I can't change my own rank.");
    if (ownRobloxId === userId) {
        await flagMisuse(interaction, tier, 'self_rank', `Command: /${cmd} on their own account (${name})`, alerts);
        return fail("you can't change your own rank.");
    }
    const last = targetLastChanged.get(userId);
    if (!tier.bypassTargetCooldown && last && Date.now() - last < TARGET_COOLDOWN_MS) {
        return fail(`changed recently, locked until <t:${Math.ceil((last + TARGET_COOLDOWN_MS) / 1000)}:t>.`);
    }

    const roles = await getGroupRoles();
    const [botRank, fromRank] = await Promise.all([
        withRetry(() => noblox.getRankInGroup(GROUP_ID, auditBotId), 'getRankInGroup bot'),
        withRetry(() => noblox.getRankInGroup(GROUP_ID, userId), `getRankInGroup ${userId}`)
    ]);
    const nameOf = (rank) => roles.find((r) => r.rank === rank)?.name || `Rank ${rank}`;

    if (fromRank === 0) return fail('not in the group.');
    if (fromRank === SUSPEND_RANK) return fail('suspended. Use /unsuspend first.');
    if (fromRank >= botRank) return fail('their rank is equal to or higher than mine.');

    const allowed = wantedRank === null ? isLadderRank : isSettableRank;
    if (!allowed(tier, fromRank)) {
        await flagMisuse(interaction, tier, 'over_limit', `Tried /${cmd} on ${name} (rank ${fromRank})`, alerts);
        return fail(`is ${nameOf(fromRank)}, which your **${tier.label}** role can't change.`);
    }

    let toRank = wantedRank;
    if (toRank === null) {
        toRank = roles.map((r) => r.rank).filter((r) => isLadderRank(tier, r)).sort((a, b) => a - b).find((r) => r > fromRank);
        if (toRank === undefined) return fail(`already at the highest rank you can promote to (${nameOf(fromRank)}).`);
    } else {
        if (!roles.some((r) => r.rank === toRank)) return fail(`there is no rank ${toRank}.`);
        if (!isSettableRank(tier, toRank)) {
            await flagMisuse(interaction, tier, 'over_limit', `Tried /${cmd} to rank ${toRank}`, alerts);
            return fail(`your **${tier.label}** role can't set ${nameOf(toRank)}.`);
        }
        if (toRank <= fromRank) return fail(`is already ${nameOf(fromRank)}, so this would not be a promotion.`);
    }
    if (toRank >= botRank) return fail(`${nameOf(toRank)} is equal to or higher than my rank.`);

    return { userId, name, fromRank, toRank, fromName: nameOf(fromRank), toName: nameOf(toRank) };
}

// Carries out a promotion that planPromotion approved. Returns { ok: true } or { error }.
async function runPromotion(interaction, tier, plan, cmd) {
    const { userId, name, fromRank, toRank, fromName, toName } = plan;
    const fail = (text) => ({ error: `**${name}**: ${text}` });
    if (isRateLimited(interaction.user.id)) return fail('you reached the rank-change limit.');
    if (processingSet.has(userId)) return fail('being processed right now. Try again shortly.');
    processingSet.add(userId);
    try {
        const last = targetLastChanged.get(userId);
        if (!tier.bypassTargetCooldown && last && Date.now() - last < TARGET_COOLDOWN_MS) return fail('changed recently, so it is locked.');
        const rankNow = await withRetry(() => noblox.getRankInGroup(GROUP_ID, userId), `getRankInGroup ${userId}`);
        if (rankNow !== fromRank) return fail('their rank changed in the meantime.');
        try {
            await withRetry(() => noblox.setRank(GROUP_ID, userId, toRank), `setRank ${userId}`);
        } catch (err) {
            console.error(`[COMMAND] setRank failed for ${name} (${userId}):`, err?.message || err);
            return fail('Roblox refused the rank change.');
        }
        recordAction(interaction.user.id);
        markTargetChanged(userId);
        recentlyRanked.set(userId, Date.now());
        queueRankLog(name, fromName, toName, 'promotion');
        addHistory({ userId, name, group: 'main', type: 'promotion', from: fromName, to: toName, fromRank, toRank, by: interaction.user.id, cmd });
        console.log(`[COMMAND] ${interaction.user.tag} (${interaction.user.id}, ${tier.label}) /${cmd}: ${name} (${userId}) ${fromName} -> ${toName}`);
        await postStaffLog(interaction, tier, cmd, name, userId, fromName, toName, 'promotion');
        return { ok: true };
    } finally {
        processingSet.delete(userId);
    }
}

async function handleBulkPromote(interaction) {
    const { tier, token, alerts } = staffContext(interaction);
    if (!tier) {
        await interaction.reply({ content: 'You do not have permission to use this command.', flags: EPHEMERAL });
        return;
    }
    if (isRateLimited(interaction.user.id)) {
        await flagMisuse(interaction, tier, 'rate_limit', 'Last command: /bulkpromote', alerts);
        await interaction.reply({
            content: `Slow down: you can make at most ${MAX_ACTIONS} rank changes every ${RATE_WINDOW_MS / 60000} minutes.`,
            flags: EPHEMERAL
        });
        return;
    }

    await interaction.deferReply();
    const reply = (msg) => interaction.editReply({ content: msg.slice(0, 2000), components: [], allowedMentions: { parse: [] } });

    // Split on commas, spaces or new lines and drop repeats
    const seen = new Set();
    const names = interaction.options.getString('usernames', true).split(/[\s,;]+/).filter((n) => {
        const key = n.toLowerCase();
        if (!n || seen.has(key)) return false;
        seen.add(key);
        return true;
    });
    if (!names.length) return reply('Give me at least one Roblox username.');
    if (names.length > MAX_BULK) return reply(`That is ${names.length} names. The most per command is ${MAX_BULK}. Nobody was promoted.`);
    const bad = names.filter((n) => !/^[A-Za-z0-9_]{3,20}$/.test(n));
    if (bad.length) return reply(`These are not valid Roblox usernames: ${bad.map((n) => `\`${n.replace(/`/g, '').slice(0, 30)}\``).join(', ')}. Nobody was promoted.`);

    try {
        const link = await checkActorLink(interaction.user.id, interaction.guildId, token);
        if (link.error) return reply(`${link.error} Nobody was promoted.`);

        const plans = [];
        const skipped = [];
        for (const typed of names) {
            try {
                const plan = await planPromotion(interaction, tier, link.robloxId, typed, null, 'bulkpromote', alerts);
                if (plan.error) skipped.push(plan.error);
                else if (plans.some((p) => p.userId === plan.userId)) continue;
                else plans.push(plan);
            } catch (err) {
                console.error(`[COMMAND] bulkpromote check failed for ${typed}:`, err?.message || err);
                skipped.push(`**${typed}**: could not be checked.`);
            }
        }
        const skippedText = skipped.length ? `\n\n**Skipped:**\n${skipped.join('\n')}` : '';
        if (!plans.length) return reply(`Nobody can be promoted.${skippedText}`);
        const left = actionsLeft(interaction.user.id);
        if (plans.length > left) return reply(`You can only make ${left} more rank change(s) right now, but this needs ${plans.length}. Nobody was promoted.`);

        const lines = plans.map((p) => `**${p.name}**: ${p.fromName} → **${p.toName}**`).join('\n');
        if (!(await askConfirm(interaction, `Promote these ${plans.length} member(s)?\n${lines}${skippedText}`.slice(0, 1900)))) return;

        const done = [];
        for (const plan of plans) {
            try {
                const result = await runPromotion(interaction, tier, plan, 'bulkpromote');
                if (result.error) skipped.push(result.error);
                else done.push(`**${plan.name}**: ${plan.fromName} → **${plan.toName}**`);
            } catch (err) {
                console.error(`[COMMAND] bulkpromote failed for ${plan.name}:`, err?.message || err);
                skipped.push(`**${plan.name}**: something went wrong. Check /rankinfo.`);
            }
            await sleep(500); // go easy on Roblox
        }
        return reply(
            `✅ Promoted ${done.length} member(s).${done.length ? `\n${done.join('\n')}` : ''}` +
            `${skipped.length ? `\n\n**Skipped:**\n${skipped.join('\n')}` : ''}`
        );
    } catch (err) {
        console.error('[COMMAND] bulkpromote failed:', err?.message || err);
        await reply('Something went wrong. Check the promotions log to see who was promoted.').catch(() => {});
    }
}

// Staff who can already look people up, plus anyone who can approve requests
function canUseRequests(interaction) {
    return canViewProfiles(interaction) || Boolean(getApproverTier(interaction));
}

async function handlePendingRequests(interaction) {
    if (!canUseRequests(interaction)) {
        await interaction.reply({ content: 'You do not have permission to use this command.', flags: EPHEMERAL });
        return;
    }
    await interaction.deferReply({ flags: EPHEMERAL });
    const reply = (msg) => interaction.editReply({ content: msg, allowedMentions: { parse: [] } });

    const channel = await discordClient.channels.fetch(PROMO_REQUEST_CHANNEL_ID).catch(() => null);
    const roles = await getGroupRoles().catch(() => rolesCache.roles);
    const nameOf = (rank) => roles.find((r) => r.rank === rank)?.name || `Rank ${rank}`;

    const open = Object.entries(data.requests).sort(([, a], [, b]) => a.at - b.at); // oldest first
    const lines = [];
    let length = 0;
    let hidden = 0;
    for (const [id, r] of open) {
        // A request whose message was deleted can't be answered any more, so drop it
        if (channel && length < 1700) {
            const gone = await channel.messages.fetch({ message: id, force: true }).then(() => false, (err) => err?.code === 10008);
            if (gone) {
                delete data.requests[id];
                saveDataSoon();
                continue;
            }
        }
        const line =
            `• **${r.name}**: ${nameOf(r.fromRank)} → **${nameOf(r.toRank)}** by <@${r.by}> <t:${Math.floor(r.at / 1000)}:R> ` +
            `[open](https://discord.com/channels/${DIV_GUILD_ID}/${PROMO_REQUEST_CHANNEL_ID}/${id})`;
        if (length + line.length > 1800) hidden++;
        else {
            lines.push(line);
            length += line.length + 1;
        }
    }
    if (!lines.length) return reply('There are no open promotion requests.');
    return reply(`**Open promotion requests (${lines.length + hidden})**\n${lines.join('\n')}${hidden ? `\n…and ${hidden} more.` : ''}`);
}

async function handlePromotionRequest(interaction) {
    if (!canUseRequests(interaction)) {
        await interaction.reply({ content: 'You do not have permission to use this command.', flags: EPHEMERAL });
        return;
    }
    const recent = (requestTimes.get(interaction.user.id) || []).filter((t) => Date.now() - t < RATE_WINDOW_MS);
    if (recent.length >= MAX_REQUESTS) {
        await interaction.reply({ content: `You can post at most ${MAX_REQUESTS} requests every ${RATE_WINDOW_MS / 60000} minutes.`, flags: EPHEMERAL });
        return;
    }

    await interaction.deferReply({ flags: EPHEMERAL });
    const reply = (msg) => interaction.editReply({ content: msg, allowedMentions: { parse: [] } });
    const target = await getTargetName(interaction);
    if (target.error) return reply(target.error);
    const typedName = target.name;
    const toRank = interaction.options.getInteger('newrank', true);
    const reason = interaction.options.getString('reason', true).trim();
    if (reason.length < MIN_REASON_LENGTH) return reply(`Please give a proper reason (at least ${MIN_REASON_LENGTH} characters).`);

    try {
        const user = await findRobloxUser(typedName);
        if (!user) return reply(`Could not find a Roblox user named **${typedName}**.`);
        const { userId, name } = user;

        const roles = await getGroupRoles();
        const fromRank = await withRetry(() => noblox.getRankInGroup(GROUP_ID, userId), `getRankInGroup ${userId}`);
        const nameOf = (rank) => roles.find((r) => r.rank === rank)?.name || `Rank ${rank}`;
        if (fromRank === 0) return reply(`**${name}** is not in the group.`);
        if (fromRank === SUSPEND_RANK) return reply(`**${name}** is suspended.`);
        // The highest tier decides what can be requested at all
        if (!roles.some((r) => r.rank === toRank) || !isSettableRank(PERMISSION_TIERS[0], toRank)) return reply('That rank can not be requested. Pick one from the list.');
        if (toRank <= fromRank) return reply(`**${name}** is already ${nameOf(fromRank)}, so that would not be a promotion.`);
        if (Object.values(data.requests).some((r) => r.userId === userId)) return reply(`There is already an open request for **${name}**.`);

        const channel = await discordClient.channels.fetch(PROMO_REQUEST_CHANNEL_ID).catch(() => null);
        if (!channel || !channel.isTextBased()) return reply('I can not open the promotion-requests channel. Check that I can view it.');

        const content =
            `**Username:** ${name}\n` +
            `**Current Rank:** ${nameOf(fromRank)}\n` +
            `**New Rank:** ${nameOf(toRank)}\n` +
            `**Reason:** ${reason}\n` +
            `**Ping:** <@&${PROMO_PING_ROLE_ID}>\n` +
            `-# Last promotion: ${lastPromotionText(userId)} • Requested by <@${interaction.user.id}>`;
        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('promoreq:approve').setLabel('Approve').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId('promoreq:deny').setLabel('Deny').setStyle(ButtonStyle.Danger)
        );
        let message;
        try {
            message = await channel.send({ content, components: [row], allowedMentions: { parse: [], roles: [PROMO_PING_ROLE_ID] } });
        } catch (err) {
            console.error('[REQUEST] Could not post:', err?.message || err);
            return reply('I could not post in the promotion-requests channel. Check that I can send messages there.');
        }

        data.requests[message.id] = { userId, name, fromRank, toRank, by: interaction.user.id, at: Date.now(), content };
        saveDataSoon();
        requestTimes.set(interaction.user.id, [...recent, Date.now()]);
        return reply(`📨 Request posted: ${message.url}`);
    } catch (err) {
        console.error('[REQUEST] Failed:', err?.message || err);
        await reply('Something went wrong, so the request may not have been posted.').catch(() => {});
    }
}

// Who may decide a request: roles in the OPERATIONS server. Each one gets the rank limits of a tier in PERMISSION_TIERS.
// Highest first, all matched by role ID.
function getApproverTier(interaction) {
    if (interaction.guildId !== DIV_GUILD_ID) return null;
    const member = interaction.member;
    const tierOf = (key, label) => ({ ...PERMISSION_TIERS.find((t) => t.key === key), label });

    if (memberHasRole(member, '1524209420224041080')) return tierOf('cop', 'Chief of Police');
    if (memberHasRole(member, DIV_CHIEF_ROLE_ID)) return tierOf('chief', 'Chief Ranks');
    if (memberHasRole(member, DIV_OWNERSHIP_ROLE_ID)) return tierOf('chief', 'Ownership');
    if (memberHasRole(member, PROMO_PING_ROLE_ID)) return tierOf('hq', PROMO_PING_ROLE_NAME);
    return null;
}

// Handles the Approve / Deny buttons and the "why are you denying?" box that Deny opens
async function handleRequestButton(interaction) {
    const approve = interaction.customId === 'promoreq:approve';
    const fromReasonBox = interaction.customId === 'promoreq:reason';
    const id = interaction.message.id;

    // Approvers must give a reason. The box has to be the first answer to the click, so it comes before anything slow.
    const open = data.requests[id];
    if (interaction.customId === 'promoreq:deny' && open && open.by !== interaction.user.id && getApproverTier(interaction)) {
        const input = new TextInputBuilder()
            .setCustomId('reason').setLabel('Why is this request denied?').setStyle(TextInputStyle.Paragraph)
            .setRequired(true).setMinLength(MIN_REASON_LENGTH).setMaxLength(500);
        await interaction.showModal(
            new ModalBuilder().setCustomId('promoreq:reason').setTitle('Deny promotion request')
                .addComponents(new ActionRowBuilder().addComponents(input))
        );
        return;
    }
    const denyReason = fromReasonBox ? interaction.fields.getTextInputValue('reason').trim() : '';

    await interaction.deferReply({ flags: EPHEMERAL });
    const reply = (msg) => interaction.editReply({ content: msg, allowedMentions: { parse: [] } });

    const request = data.requests[id];
    if (!request) return reply('This request is closed or I no longer have it. Nothing was changed.');
    if (busyRequests.has(id)) return reply('Someone else is handling this request right now.');
    busyRequests.add(id);

    try {
        const own = request.by === interaction.user.id;
        const tier = getApproverTier(interaction);
        // The requester may always withdraw with Deny, but never approve their own request
        if (!tier && !(own && !approve)) return reply('Only Police Headquarters, Chief Ranks, Ownership or the Chief of Police (Operations server roles) can decide requests.');
        if (own && approve) return reply("You can't approve your own request.");

        if (approve) {
            if (isRateLimited(interaction.user.id)) {
                await flagMisuse(interaction, tier, 'rate_limit', 'Last action: approving a promotion request', DIV_ALERT_CONTEXT);
                return reply('You reached the rank-change limit. Try again later.');
            }
            const link = await checkActorLink(interaction.user.id, DIV_GUILD_ID, DIV_ROWIFI_TOKEN);
            if (link.error) return reply(`${link.error} Nothing was changed.`);
            const plan = await planPromotion(interaction, tier, link.robloxId, request.name, request.toRank, 'promotionrequest', DIV_ALERT_CONTEXT);
            if (plan.error) return reply(`${plan.error}\nNothing was changed.`);
            if (plan.userId !== request.userId || plan.fromRank !== request.fromRank) {
                return reply('Their account or rank changed since this was requested. Press Deny and make a new request.');
            }
            const result = await runPromotion(interaction, tier, plan, 'promotionrequest');
            if (result.error) return reply(`${result.error}\nNothing was changed.`);
        }

        delete data.requests[id];
        saveDataSoon();
        const verdict = approve ? '✅ **Approved**' : own ? '↩️ **Withdrawn**' : '❌ **Denied**';
        await interaction.message.edit({
            content: (
                `${request.content}\n\n${verdict} by <@${interaction.user.id}> • <t:${Math.floor(Date.now() / 1000)}:f>` +
                `${denyReason ? `\n**Deny reason:** ${denyReason}` : ''}`
            ).slice(0, 2000),
            components: [],
            allowedMentions: { parse: [] }
        }).catch((err) => console.warn('[REQUEST] Could not update the message:', err?.message || err));
        return reply(approve ? `Done. **${request.name}** was promoted.` : 'Request closed. No rank was changed.');
    } catch (err) {
        console.error('[REQUEST] Decision failed:', err?.message || err);
        await reply('Something went wrong. Check /rankinfo before trying again.').catch(() => {});
    } finally {
        busyRequests.delete(id);
    }
}

async function handleRequestAutocomplete(interaction) {
    if (!canUseRequests(interaction)) return interaction.respond([]);
    const typed = String(interaction.options.getFocused() || '').toLowerCase();
    const choices = rolesCache.roles
        .filter((r) => isSettableRank(PERMISSION_TIERS[0], r.rank))
        .filter((r) => `${r.rank} ${r.name}`.toLowerCase().includes(typed))
        .sort((a, b) => a.rank - b.rank)
        .slice(0, 25)
        .map((r) => ({ name: `${r.rank} - ${r.name}`.slice(0, 100), value: r.rank }));
    return interaction.respond(choices);
}

// /info: a guide to every command. Only the person who runs it sees it. Keep it under Discord's 2000 characters.
const INFO_TEXT = [
    '## REPD Automation commands',
    'For one person, choose **member** (verified with RoWifi) or type a Roblox **username**.',
    '',
    '**Main server: rank changes** (Police HQ and above)',
    '`/promote` up one rank',
    '`/demote` down one rank',
    '`/setrank` set a specific rank',
    '`/rankinfo` check their rank and what you can do',
    '`/staffsummary` rank changes per staff member (Chief Rank and CoP only)',
    '',
    '**Operations server: unit ranks** (unit role plus HR, HQ or higher)',
    '`/divpromotion` up one unit rank',
    '`/divdemotion` down one unit rank',
    '`/divsetrank` set a specific unit rank',
    '`/divaccept` accept a unit join request and give the first rank',
    '',
    '**Both servers**',
    '`/bulkpromote` promote up to 10 people one rank each',
    '`/suspend` suspend with a reason and optional length',
    '`/unsuspend` lift a suspension and restore their rank',
    '`/promotionrequest` ask for a main group promotion',
    '`/pendingrequests` list open requests',
    '`/profile` ranks, suspension and last promotion',
    '`/promotionhistory` their recent rank changes',
    '`/info` this guide',
    '',
    '-# In Operations, bulk promote, suspend and unsuspend need an approver role. Requests are approved or denied there by Police Headquarters, Chief Ranks, Ownership or the Chief of Police. Approving promotes them automatically.'
].join('\n');

async function handleInfo(interaction) {
    await interaction.reply({ content: INFO_TEXT, flags: EPHEMERAL, allowedMentions: { parse: [] } });
}

// Suggests the ranks the person is allowed to set while they type in /setrank
async function handleRankAutocomplete(interaction) {
    const { tier } = staffContext(interaction);
    if (!tier) return interaction.respond([]);

    const typed = String(interaction.options.getFocused() || '').toLowerCase();
    const choices = rolesCache.roles
        .filter((r) => isSettableRank(tier, r.rank))
        .filter((r) => `${r.rank} ${r.name}`.toLowerCase().includes(typed))
        .sort((a, b) => a.rank - b.rank)
        .slice(0, 25)
        .map((r) => ({ name: `${r.rank} - ${r.name}`.slice(0, 100), value: r.rank }));
    return interaction.respond(choices);
}

async function startDiscordBot() {
    if (!DISCORD_BOT_TOKEN || !DISCORD_CLIENT_ID || !DISCORD_GUILD_ID) {
        console.warn('[DISCORD] DISCORD_BOT_TOKEN, DISCORD_CLIENT_ID or DISCORD_GUILD_ID is missing. The rank commands are disabled.');
        return;
    }

    if (!ROWIFI_TOKEN) {
        console.warn('[ROWIFI] ROWIFI_TOKEN is not set. The "can\'t change your own rank" check is OFF.');
    }
    if (!STAFF_LOG_THREAD_ID) {
        console.warn('[STAFF LOG] STAFF_LOG_THREAD_ID is not set. Staff log lines and misuse alerts will not be posted.');
    }
    if (!DIV_ROWIFI_TOKEN) {
        console.warn('[ROWIFI] DIV_ROWIFI_TOKEN is not set. The "can\'t change your own rank" check is OFF for the divisional commands.');
    }

    const memberOption = (o) => o.setName('member').setDescription('Pick a Discord member (must be verified with RoWifi)');
    const usernameOption = (o) => o.setName('username').setDescription('Or type a Roblox username');
    // Discord wants required options listed before optional ones
    const toCommandJSON = (c) => {
        const json = c.toJSON();
        return { ...json, options: [...(json.options || [])].sort((a, b) => Number(Boolean(b.required)) - Number(Boolean(a.required))) };
    };
    const requestCommand = new SlashCommandBuilder()
        .setName('promotionrequest')
        .setDescription('Ask Police Headquarters to promote someone')
        .addUserOption(memberOption)
            .addStringOption(usernameOption)
        .addIntegerOption((o) => o.setName('newrank').setDescription('Rank you are requesting').setRequired(true).setAutocomplete(true))
        .addStringOption((o) => o.setName('reason').setDescription('Why they should be promoted').setRequired(true).setMaxLength(900));
    const pendingCommand = new SlashCommandBuilder().setName('pendingrequests').setDescription('List open promotion requests');
    const infoCommand = new SlashCommandBuilder().setName('info').setDescription('What every command does (only you see it)');
    const commands = [
        infoCommand,
        requestCommand,
        pendingCommand,
        new SlashCommandBuilder()
            .setName('bulkpromote')
            .setDescription('Promote several people one rank each')
            .addStringOption((o) =>
                o.setName('usernames').setDescription('Up to 10 Roblox usernames, separated by spaces or commas').setRequired(true).setMaxLength(300)
            ),
        new SlashCommandBuilder()
            .setName('promote')
            .setDescription('Promote a Roblox user to the next rank')
            .addUserOption(memberOption)
            .addStringOption(usernameOption),
        new SlashCommandBuilder()
            .setName('demote')
            .setDescription('Demote a Roblox user to the previous rank')
            .addUserOption(memberOption)
            .addStringOption(usernameOption),
        new SlashCommandBuilder()
            .setName('setrank')
            .setDescription('Set a Roblox user to a specific rank')
            .addUserOption(memberOption)
            .addStringOption(usernameOption)
            .addIntegerOption((o) =>
                o.setName('rank').setDescription('Rank to set').setRequired(true).setAutocomplete(true)
            ),
        new SlashCommandBuilder()
            .setName('staffsummary')
            .setDescription('Chief Rank only: promotions, demotions and suspensions per staff member')
            .addIntegerOption((o) =>
                o.setName('days').setDescription('How many days back (default 7)').setMinValue(1).setMaxValue(30)
            ),
        new SlashCommandBuilder()
            .setName('rankinfo')
            .setDescription('Look up a Roblox user\'s rank and what you can do with it (changes nothing)')
            .addUserOption(memberOption)
            .addStringOption(usernameOption),
        new SlashCommandBuilder()
            .setName('suspend')
            .setDescription('Suspend a Roblox user (the reason is recorded in the suspension thread)')
            .addUserOption(memberOption)
            .addStringOption(usernameOption)
            .addStringOption((o) =>
                o.setName('reason').setDescription('Why they are being suspended').setRequired(true).setMaxLength(900)
            )
            .addStringOption((o) =>
                o.setName('duration').setDescription('Optional length, e.g. 12h, 3d, 2w. Leave empty for until further notice').setMaxLength(20)
            ),
        new SlashCommandBuilder()
            .setName('unsuspend')
            .setDescription('Lift a suspension and put the person back at their old rank')
            .addUserOption(memberOption)
            .addStringOption(usernameOption)
            .addIntegerOption((o) =>
                o.setName('rank').setDescription('Rank to give (only needed if I have no saved old rank)').setAutocomplete(true)
            ),
        new SlashCommandBuilder()
            .setName('profile')
            .setDescription('Ranks in the main group and all units, plus any suspension (changes nothing)')
            .addUserOption(memberOption)
            .addStringOption(usernameOption),
        new SlashCommandBuilder()
            .setName('promotionhistory')
            .setDescription('Recent rank changes made with the bot for one person (changes nothing)')
            .addUserOption(memberOption)
            .addStringOption(usernameOption)
            .addIntegerOption((o) => o.setName('count').setDescription('How many entries (default 10)').setMinValue(1).setMaxValue(15))
    ].map(toCommandJSON);

    // Divisional commands live in the divisional server only
    const unitOption = (o) =>
        o.setName('unit').setDescription('Unit (you only see units you have the role for)').setRequired(true).setAutocomplete(true);
    const divCommands = [
        infoCommand,
        requestCommand,
        pendingCommand,
        new SlashCommandBuilder()
            .setName('divpromotion')
            .setDescription('Promote someone one rank in a unit')
            .addStringOption(unitOption)
            .addUserOption(memberOption)
            .addStringOption(usernameOption),
        new SlashCommandBuilder()
            .setName('divdemotion')
            .setDescription('Demote someone one rank in a unit')
            .addStringOption(unitOption)
            .addUserOption(memberOption)
            .addStringOption(usernameOption),
        new SlashCommandBuilder()
            .setName('divsetrank')
            .setDescription('Set someone to a specific rank in a unit')
            .addStringOption(unitOption)
            .addUserOption(memberOption)
            .addStringOption(usernameOption)
            .addIntegerOption((o) =>
                o.setName('rank').setDescription('Unit rank to set').setRequired(true).setAutocomplete(true)
            ),
        new SlashCommandBuilder()
            .setName('profile')
            .setDescription('Ranks in the main group and all units, plus any suspension (changes nothing)')
            .addUserOption(memberOption)
            .addStringOption(usernameOption),
        new SlashCommandBuilder()
            .setName('promotionhistory')
            .setDescription('Recent rank changes made with the bot for one person (changes nothing)')
            .addUserOption(memberOption)
            .addStringOption(usernameOption)
            .addIntegerOption((o) => o.setName('count').setDescription('How many entries (default 10)').setMinValue(1).setMaxValue(15))
    ].map(toCommandJSON);

    divCommands.push(toCommandJSON(
        new SlashCommandBuilder()
            .setName('divaccept')
            .setDescription('Accept someone\'s request to join a unit group')
            .addStringOption(unitOption)
            .addUserOption(memberOption)
            .addStringOption((o) => o.setName('username').setDescription('Pick someone waiting to join, or type a username').setAutocomplete(true))
    ));

    // These three are also offered in OPERATIONS
    divCommands.push(...commands.filter((c) => ['bulkpromote', 'suspend', 'unsuspend'].includes(c.name)));

    const client = new Client({ intents: [GatewayIntentBits.Guilds] });
    discordClient = client;

    client.once(Events.ClientReady, async (c) => {
        try {
            const guild = await c.guilds.fetch(DISCORD_GUILD_ID);
            await guild.commands.set(commands);
            console.log(`[DISCORD] Logged in as ${c.user.tag}. Commands registered: /info /promotionrequest /pendingrequests /bulkpromote /promote /demote /setrank /suspend /unsuspend /rankinfo /profile /promotionhistory /staffsummary`);
        } catch (err) {
            console.error('[DISCORD] Could not register commands:', err?.message || err);
        }
        await getGroupRoles().catch((err) => console.warn('[DISCORD] Could not preload group roles:', err?.message || err));

        try {
            const divGuild = await c.guilds.fetch(DIV_GUILD_ID);
            await divGuild.commands.set(divCommands);
            console.log('[DISCORD] Divisional commands registered: /info /bulkpromote /suspend /unsuspend /promotionrequest /pendingrequests /divpromotion /divdemotion /divsetrank /divaccept /profile /promotionhistory');
        } catch (err) {
            console.warn('[DISCORD] Could not register the divisional commands (is the bot in the divisional server?):', err?.message || err);
        }
        await logDivisionSetup();

        // Timed suspensions: check every minute (and right now, in case some ended while the bot was off)
        const suspensionTimer = setInterval(checkExpiredSuspensions, 60 * 1000);
        suspensionTimer.unref?.();
        checkExpiredSuspensions();
    });

    // If the bot is invited to the divisional server after it has started, register the commands right away
    client.on(Events.GuildCreate, async (guild) => {
        if (guild.id !== DIV_GUILD_ID || !client.isReady()) return;
        try {
            await guild.commands.set(divCommands);
            console.log('[DISCORD] Joined the divisional server. Divisional commands registered.');
        } catch (err) {
            console.error('[DISCORD] Could not register the divisional commands:', err?.message || err);
        }
    });

    client.on(Events.InteractionCreate, async (interaction) => {
        try {
            if (interaction.isModalSubmit()) {
                if (interaction.customId === 'promoreq:reason') await handleRequestButton(interaction);
                return;
            }
            if (interaction.isButton()) {
                // The Confirm/Cancel buttons are handled where they are shown (askConfirm)
                if (interaction.customId.startsWith('promoreq:')) await handleRequestButton(interaction);
                return;
            }
            if (interaction.isAutocomplete()) {
                if (interaction.commandName === 'promotionrequest') return await handleRequestAutocomplete(interaction);
                if (['setrank', 'unsuspend'].includes(interaction.commandName)) await handleRankAutocomplete(interaction);
                else if (['divpromotion', 'divdemotion', 'divsetrank', 'divaccept'].includes(interaction.commandName)) await handleDivAutocomplete(interaction);
                return;
            }
            if (!interaction.isChatInputCommand()) return;
            if (interaction.commandName === 'info') {
                await handleInfo(interaction);
            } else if (interaction.commandName === 'promotionrequest') {
                await handlePromotionRequest(interaction);
            } else if (interaction.commandName === 'pendingrequests') {
                await handlePendingRequests(interaction);
            } else if (interaction.commandName === 'bulkpromote') {
                await handleBulkPromote(interaction);
            } else if (interaction.commandName === 'rankinfo') {
                await handleRankInfo(interaction);
            } else if (interaction.commandName === 'staffsummary') {
                await handleStaffSummary(interaction);
            } else if (interaction.commandName === 'profile') {
                await handleProfile(interaction);
            } else if (interaction.commandName === 'promotionhistory') {
                await handlePromotionHistory(interaction);
            } else if (['promote', 'demote', 'setrank', 'suspend', 'unsuspend'].includes(interaction.commandName)) {
                await handleRankCommand(interaction, interaction.commandName);
            } else if (interaction.commandName === 'divpromotion') {
                await handleDivCommand(interaction, 'promote');
            } else if (interaction.commandName === 'divdemotion') {
                await handleDivCommand(interaction, 'demote');
            } else if (interaction.commandName === 'divsetrank') {
                await handleDivCommand(interaction, 'setrank');
            } else if (interaction.commandName === 'divaccept') {
                await handleDivAccept(interaction);
            }
        } catch (err) {
            console.error('[DISCORD] Interaction error:', err?.message || err);
        }
    });

    client.on('error', (err) => console.error('[DISCORD] Client error:', err?.message || err));

    try {
        await client.login(DISCORD_BOT_TOKEN);
    } catch (err) {
        console.error('[DISCORD] Login failed:', err?.message || err);
    }
}

// ==================================================
// UNIT AUTO-RANK: people who join a unit group (role "Member") are given that unit's first rank.
// The first time it sees a group, it leaves everyone who is ALREADY "Member" alone and only ranks later joiners.
// Set DIV_AUTO_RANK=false to switch it off.
// ==================================================
const DIV_BASE_ROLE_NAME = 'Member';
const DIV_JOIN_ROLES = { edu: 'Pending Instructor', spu: 'Safety Authorized', swat: 'SWAT Trainee', tcu: 'Traffic Officer' };
const DIV_AUTO_EVERY_MS = 10 * 1000; // one unit per tick, so each unit is checked about every 40 seconds
const divAutoProblems = new Map(); // unit key -> last warning, so the log isn't flooded
let divAutoNext = 0;
let divAutoBusy = false;

function divAutoWarn(div, text) {
    if (divAutoProblems.get(div.key) === text) return;
    divAutoProblems.set(div.key, text);
    console.warn(`[DIV AUTO] ${div.short}: ${text}`);
}

async function autoRankUnit(div) {
    const roles = await getRolesFor(div.groupId);
    const byName = (name) => roles.find((r) => r.name.trim().toLowerCase() === name.toLowerCase());
    const base = byName(DIV_BASE_ROLE_NAME);
    const target = byName(DIV_JOIN_ROLES[div.key]);
    if (!base) return divAutoWarn(div, `no role named "${DIV_BASE_ROLE_NAME}". Roles: ${roles.map((r) => `${r.name} (${r.rank})`).join(', ')}`);
    if (!target) return divAutoWarn(div, `no role named "${DIV_JOIN_ROLES[div.key]}". Roles: ${roles.map((r) => `${r.name} (${r.rank})`).join(', ')}`);
    if (target.id === base.id) return divAutoWarn(div, `"${target.name}" and "${base.name}" are the same role.`);
    // Roblox lets two roles share a rank number, so roles are told apart by role ID, never by rank number.

    const players = await withRetry(() => noblox.getPlayers(div.groupId, base.id), `getPlayers ${div.short}`);
    const waiting = new Map();
    for (const player of players || []) {
        const id = getUserId(player);
        if (id && id !== auditBotId) waiting.set(id, player.username || `User ${id}`);
    }

    let state = data.divAuto[div.groupId];
    if (!state) {
        data.divAuto[div.groupId] = { skip: Object.fromEntries([...waiting.keys()].map((id) => [id, 1])), done: {} };
        saveDataSoon();
        console.log(`[DIV AUTO] ${div.short}: watching for new joiners -> ${target.name}. Leaving ${waiting.size} existing "${base.name}" member(s) alone.`);
        return;
    }
    // Forget skipped people once they are no longer "Member", so they are ranked if they rejoin later
    for (const id of Object.keys(state.skip)) {
        if (!waiting.has(Number(id))) delete state.skip[id];
    }

    for (const [userId, username] of waiting) {
        if (isShuttingDown) break;
        if (state.skip[userId] || processingSet.has(userId)) continue;
        if (state.done[userId] && Date.now() - state.done[userId] < RANKED_TTL_MS) continue;
        processingSet.add(userId);
        try {
            const roleNow = await withRetry(() => noblox.getRankNameInGroup(div.groupId, userId), `getRankNameInGroup ${div.short} ${userId}`);
            if (String(roleNow || '').trim().toLowerCase() !== base.name.trim().toLowerCase()) continue;
            await withRetry(() => noblox.setRank(div.groupId, userId, target), `setRank ${div.short} ${userId}`); // role object, so a shared rank number can't confuse it
            state.done[userId] = Date.now();
            divAutoProblems.delete(div.key);
            queueRankLog(`[${div.short}] ${username}`, base.name, target.name, 'promotion');
            addHistory({ userId, name: username, group: div.short, type: 'promotion', from: base.name, to: target.name, fromRank: base.rank, toRank: target.rank });
            console.log(`[DIV AUTO] ${div.short}: ${username} (${userId}) ${base.name} -> ${target.name}`);
        } catch (err) {
            divAutoWarn(div, `could not rank ${username}: ${err?.message || err}. Check that I am in the group with permission to rank.`);
        } finally {
            processingSet.delete(userId);
        }
        await sleep(700); // go easy on Roblox
    }
}

// ==================================================
// UNIT MEMBER REPORT: all four units in ONE message, at 5:30 am and 5:30 pm UTC+5:30 (00:00 and 12:00 UTC).
// Same style as the main report: Group name: total[+change]. Sent to the same Discord webhook as the main report.
// Set DIV_REPORT=false to switch it off.
// ==================================================
const DIV_REPORT_EVERY_MS = 12 * 60 * 60 * 1000;
const DIV_REPORT_OFFSET_MS = 0; // 00:00 and 12:00 UTC = 5:30 am and 5:30 pm in UTC+5:30
let divReportBusy = false;

function nextDivReportDelay(now = Date.now()) {
    const next = Math.floor((now - DIV_REPORT_OFFSET_MS) / DIV_REPORT_EVERY_MS) * DIV_REPORT_EVERY_MS + DIV_REPORT_OFFSET_MS + DIV_REPORT_EVERY_MS;
    return next - now;
}

async function sendDivReport() {
    if (divReportBusy || isShuttingDown || !dataReady) return;
    divReportBusy = true;
    try {
        const lines = [];
        const counts = {};
        for (const div of Object.values(DIVISIONS)) {
            try {
                const group = await withRetry(() => noblox.getGroup(div.groupId), `getGroup ${div.short}`);
                const total = Number(group.memberCount);
                if (!Number.isFinite(total)) throw new Error('member count missing');
                const before = data.divReport[div.groupId];
                const change = Number.isFinite(before) ? total - before : 0;
                const sign = change < 0 ? '-' : '+';
                const color = change < 0 ? 31 : 32;
                lines.push(`${group.name}: \u001b[0;${color}m${total}[${sign}${Math.abs(change)}]\u001b[0m`);
                counts[div.groupId] = total;
            } catch (err) {
                console.error(`[DIV REPORT] ${div.short} failed:`, err?.message || err);
            }
            await sleep(500);
        }
        if (!lines.length) return;
        const sent = await sendDiscord('```ansi\n' + lines.join('\n') + '\n```');
        if (sent) {
            // Only move the baseline once the report went out
            Object.assign(data.divReport, counts);
            saveDataSoon();
            console.log(`[DIV REPORT] Sent ${lines.length} unit(s).`);
        }
    } catch (err) {
        console.error('[DIV REPORT] Failed:', err?.message || err);
    } finally {
        divReportBusy = false;
    }
}

function scheduleDivReports() {
    const delay = nextDivReportDelay();
    console.log(`[DIV REPORT] Next unit report at ${new Date(Date.now() + delay).toISOString()} (in ${Math.round(delay / 60000)} minute(s)), then every 12 hours.`);
    setTimeout(async () => {
        await sendDivReport();
        scheduleDivReports();
    }, delay);
}

async function divAutoTick() {
    if (divAutoBusy || isShuttingDown || !dataReady) return;
    divAutoBusy = true;
    const units = Object.values(DIVISIONS);
    const div = units[divAutoNext++ % units.length];
    try {
        await autoRankUnit(div);
    } catch (err) {
        divAutoWarn(div, `check failed: ${err?.message || err}`);
    } finally {
        divAutoBusy = false;
    }
}

// ==================================================
// DIVISIONAL COMMANDS: /divpromotion  /divdemotion  /divsetrank
// Rank changes inside a unit's own Roblox group (EDU, SPU, TCU, SWAT), used from the divisional Discord server.
// Some unit ranks also move the person in the MAIN group (Superintendent, Chief Superintendent, Inspectors).
// Who can do what is defined in DIVISIONS below. Nothing else grants access.
// ==================================================
const DIV_GUILD_ID = process.env.DIV_GUILD_ID || '1524191959420243978';
const DIV_LOG_THREAD_ID = process.env.DIV_LOG_THREAD_ID || '1575448141598031872';
const DIV_ROWIFI_TOKEN = process.env.DIV_ROWIFI_TOKEN; // RoWifi token of the divisional server (not the main one)

// <<pure-logic-start>>
// Discord roles in the divisional server
const DIV_OWNERSHIP_ROLE_ID = '1524213696711098428';
const DIV_CHIEF_ROLE_ID = '1524201904152907957';
const INSPECTOR_ROLE_ID = '1527250031890006016';
const DEPUTY_INSPECTOR_ROLE_ID = '1527250131689275473';
const CHIEF_INSPECTOR_ROLE_ID = '1527257243467382814';

// Ranks in the MAIN REPD group that unit ranks are linked to
const MAIN_SUPT_RANK = 21; // Superintendent
const MAIN_CSUPT_RANK = 22; // Chief Superintendent
const MAIN_DINS_RANK = 24; // Deputy Inspector
const MAIN_INS_RANK = 25; // Inspector
const MAIN_CINS_RANK = 26; // Chief Inspector
const MAIN_LINKED_RANKS = [MAIN_SUPT_RANK, MAIN_CSUPT_RANK, MAIN_DINS_RANK, MAIN_INS_RANK, MAIN_CINS_RANK];
const MAIN_COMMANDER_NAME = 'Commander'; // where people drop to when demoted below Superintendent

// Per unit:
//   groupId        the unit's Roblox group
//   unitRoleId     Discord role that shows the person belongs to the unit (needed to see/use the unit at all)
//   ownershipCap / chiefCap   highest rank the Ownership / Chief Ranks roles may set
//   hq / hr        highest rank for the unit's Headquarters / HR roles. HQ is lowered to inspectorCap if the person also
//                  holds the Inspector or Deputy Inspector role, and to cinsCap if they hold the Chief Inspector role.
//   mergeSupt / mergeCsupt   unit ranks that also give Superintendent / Chief Superintendent in the main group
const DIVISIONS = {
    edu: {
        key: 'edu', short: 'EDU', name: 'Education & Discipline Unit', groupId: 122215736,
        unitRoleId: '1524197365609660436', ownershipCap: 10, chiefCap: 9,
        hq: { roleId: '1527810562510164028', cap: 9, inspectorCap: 6, cinsCap: 8 },
        hr: { roleId: '1535196587913908304', cap: 4 },
        mergeSupt: 5, mergeCsupt: 6
    },
    spu: {
        key: 'spu', short: 'SPU', name: 'Safety Protection Unit', groupId: 810808783,
        unitRoleId: '1524197357128782008', ownershipCap: 10, chiefCap: 9,
        hq: { roleId: '1530270371528310925', cap: 8, inspectorCap: 6, cinsCap: 8 },
        hr: { roleId: '1535196059075219457', cap: 4 },
        mergeSupt: 5, mergeCsupt: 6
    },
    tcu: {
        key: 'tcu', short: 'TCU', name: 'Traffic Control Unit', groupId: 98199487,
        unitRoleId: '1524197364955615374', ownershipCap: 9, chiefCap: 8,
        hq: { roleId: '1530271120161509376', cap: 7, inspectorCap: 5, cinsCap: 7 },
        hr: { roleId: '1535195855093628938', cap: 3 },
        mergeSupt: 4, mergeCsupt: 5
    },
    swat: {
        key: 'swat', short: 'SWAT', name: 'Special Weapons and Tactics', groupId: 980008030,
        unitRoleId: '1524197366205386803', ownershipCap: 15, chiefCap: 14,
        hq: { roleId: '1524202423370125525', cap: 13, inspectorCap: 11, cinsCap: 13 },
        hr: { roleId: '1535196453754900480', cap: 8 },
        mergeSupt: 9, mergeCsupt: 11
    }
};

function memberHasRole(member, roleId) {
    const roles = member?.roles;
    return Array.isArray(roles) ? roles.includes(roleId) : Boolean(roles?.cache?.has(roleId));
}

// The best access this person has in one unit, or null. No unit role = no access, whatever else they hold.
function divAccessFor(member, div) {
    const has = (id) => memberHasRole(member, id);
    if (!has(div.unitRoleId)) return null;

    const options = [];
    if (has(DIV_OWNERSHIP_ROLE_ID)) options.push({ cap: div.ownershipCap, label: 'Ownership', bypass: true });
    if (has(DIV_CHIEF_ROLE_ID)) options.push({ cap: div.chiefCap, label: 'Chief Ranks', bypass: true });
    if (has(div.hq.roleId)) {
        let cap = div.hq.cap;
        if (has(INSPECTOR_ROLE_ID) || has(DEPUTY_INSPECTOR_ROLE_ID)) cap = Math.min(cap, div.hq.inspectorCap);
        if (has(CHIEF_INSPECTOR_ROLE_ID)) cap = Math.min(cap, div.hq.cinsCap);
        options.push({ cap, label: `${div.short} Headquarters`, bypass: false });
    }
    if (has(div.hr.roleId)) options.push({ cap: div.hr.cap, label: `${div.short} HR`, bypass: false });

    if (options.length === 0) return null;
    return options.sort((a, b) => b.cap - a.cap)[0];
}

function resolveDivision(input) {
    const v = String(input || '').trim().toLowerCase();
    if (!v) return null;
    return (
        Object.values(DIVISIONS).find(
            (d) => d.key === v || d.short.toLowerCase() === v || d.name.toLowerCase() === v || `${d.name} (${d.short})`.toLowerCase() === v
        ) || null
    );
}

// Works out what the person's MAIN group rank should become after their unit rank changes to newRank.
// Returns { rank: number | null, error?: string }. rank null = leave the main rank alone.
//  - below Superintendent level: only people currently on a unit-linked main rank drop to Commander
//  - from Superintendent level up: Supt, Chief Supt, then Deputy Inspector / Inspector / Chief Inspector (found by role name)
//  - above the last step (e.g. the unit's Chief Ranks role): no main change
//  - a main rank outside the unit-linked ranks is never lowered
function planMainChange(div, unitRoles, newRank, mainRank, mainRoles) {
    const rankOfUnitRole = (regex) => {
        const role = unitRoles.find((r) => regex.test(r.name));
        return role ? role.rank : null;
    };
    const steps = [
        { unit: div.mergeSupt, main: MAIN_SUPT_RANK },
        { unit: div.mergeCsupt, main: MAIN_CSUPT_RANK },
        { unit: rankOfUnitRole(/^Unit Deputy Inspector/i), main: MAIN_DINS_RANK },
        { unit: rankOfUnitRole(/^Unit Inspector/i), main: MAIN_INS_RANK },
        { unit: rankOfUnitRole(/^Unit Chief Inspector/i), main: MAIN_CINS_RANK }
    ]
        .filter((s) => s.unit !== null)
        .sort((a, b) => a.unit - b.unit);

    const linked = MAIN_LINKED_RANKS.includes(mainRank);

    if (newRank < div.mergeSupt) {
        if (!linked) return { rank: null };
        const commander = mainRoles.find((r) => r.name.trim().toLowerCase() === MAIN_COMMANDER_NAME.toLowerCase());
        if (!commander) return { rank: null, error: `The main group has no rank named "${MAIN_COMMANDER_NAME}".` };
        return { rank: commander.rank };
    }

    if (newRank > steps[steps.length - 1].unit) return { rank: null };

    let desired = null;
    for (const step of steps) {
        if (step.unit <= newRank) desired = step.main;
    }
    if (desired === null || desired === mainRank) return { rank: null };
    if (desired < mainRank && !linked) return { rank: null };
    return { rank: desired };
}
// <<pure-logic-end>>

// Group roles of the unit groups (cached, like the main group's)
const divRolesCache = new Map(); // groupId -> { at, roles }
async function getRolesFor(groupId) {
    const cached = divRolesCache.get(groupId);
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.roles;
    const raw = await withRetry(() => noblox.getRoles(groupId), `getRoles ${groupId}`);
    const roles = raw.filter((r) => !isSeparatorRole(r));
    divRolesCache.set(groupId, { at: Date.now(), roles });
    return roles;
}

const DIV_ALERT_CONTEXT = { threadId: DIV_LOG_THREAD_ID, pingRoleId: DIV_CHIEF_ROLE_ID };

async function postDivLog(interaction, access, commandName, div, name, userId, fromName, toName, type, extraLine) {
    try {
        const thread = await getStaffLogThread(DIV_LOG_THREAD_ID);
        if (!thread) return;
        const icon = type === 'promotion' ? '🟢' : '🔴';
        const label = type === 'promotion' ? 'Promotion' : 'Demotion';
        await thread.send({
            content:
                `${icon} **${label}** (${div.short}): **${name}** (Roblox ID ${userId}): ${fromName} → **${toName}**\n` +
                `${extraLine ? `${extraLine}\n` : ''}` +
                `By <@${interaction.user.id}> (${access.label}) using /${commandName} • <t:${Math.floor(Date.now() / 1000)}:f>`,
            allowedMentions: { parse: [] }
        });
    } catch (err) {
        console.error('[DIV LOG] Could not post:', err?.message || err);
    }
}

async function handleDivCommand(interaction, command) {
    const commandName = command === 'promote' ? 'divpromotion' : command === 'demote' ? 'divdemotion' : 'divsetrank';

    if (interaction.guildId !== DIV_GUILD_ID) {
        await interaction.reply({ content: 'You do not have permission to use this command.', flags: EPHEMERAL });
        return;
    }

    // ---- 1. Which unit, and what may this person do there? ----
    const div = resolveDivision(interaction.options.getString('unit', true));
    const access = div ? divAccessFor(interaction.member, div) : null;
    if (!div || !access) {
        await interaction.reply({ content: 'You do not have access to that unit.', flags: EPHEMERAL });
        if (div) {
            await flagMisuse(interaction, { label: 'no access to this unit' }, 'over_limit', `Tried /${commandName} for ${div.short}`, DIV_ALERT_CONTEXT);
        }
        return;
    }
    if (isRateLimited(interaction.user.id)) {
        await flagMisuse(interaction, access, 'rate_limit', `Last command: /${commandName}`, DIV_ALERT_CONTEXT);
        await interaction.reply({
            content: `Slow down: you can make at most ${MAX_ACTIONS} rank changes every ${RATE_WINDOW_MS / 60000} minutes.`,
            flags: EPHEMERAL
        });
        return;
    }

    await interaction.deferReply();
    const reply = (msg) => interaction.editReply({ content: msg, components: [], allowedMentions: { parse: [] } });
    const target = await getTargetName(interaction);
    if (target.error) return reply(target.error);
    const typedName = target.name;
    const wantedRank = command === 'setrank' ? interaction.options.getInteger('rank', true) : null;

    if (wantedRank !== null && (wantedRank < 1 || wantedRank > access.cap)) {
        await flagMisuse(interaction, access, 'over_limit', `Tried /${commandName} to rank ${wantedRank} in ${div.short}`, DIV_ALERT_CONTEXT);
        return reply(`Your **${access.label}** role can only set ranks 1 to ${access.cap} in ${div.short}.`);
    }

    try {
        // ---- 2. Find the Roblox user ----
        let userId = null;
        try {
            userId = Number(await withRetry(() => noblox.getIdFromUsername(typedName), `getIdFromUsername ${typedName}`));
        } catch {
            userId = null;
        }
        if (!userId) return reply(`Could not find a Roblox user named **${typedName}**.`);

        // Nobody may change their own rank (RoWifi tells us which Roblox account is theirs)
        if (DIV_ROWIFI_TOKEN) {
            let ownRobloxId;
            try {
                ownRobloxId = await getLinkedRobloxId(interaction.user.id, DIV_GUILD_ID, DIV_ROWIFI_TOKEN);
            } catch (err) {
                console.error('[ROWIFI] Divisional lookup failed:', err?.message || err);
                return reply('I could not check your linked Roblox account with RoWifi right now, so **nothing was changed**. Try again in a minute.');
            }
            if (!ownRobloxId) {
                return reply('Your Discord account is not linked to Roblox with RoWifi, so I can not allow rank changes. Verify with RoWifi first. Nothing was changed.');
            }
            if (ownRobloxId === userId) {
                await flagMisuse(interaction, access, 'self_rank', `Command: /${commandName} on their own account (${typedName})`, DIV_ALERT_CONTEXT);
                return reply("You can't change your own rank.");
            }
        }

        // Same member can't be ranked again too soon (Ownership and Chief Ranks skip this)
        if (!access.bypass) {
            const last = targetLastChanged.get(userId);
            if (last && Date.now() - last < TARGET_COOLDOWN_MS) {
                const until = Math.ceil((last + TARGET_COOLDOWN_MS) / 1000);
                return reply(
                    `**${typedName}**'s rank was already changed recently, so it is locked for now. ` +
                    `You can change it again <t:${until}:R>. Ownership or Chief Ranks can override this.`
                );
            }
        }

        if (processingSet.has(userId)) return reply('That user is being processed right now. Try again in a few seconds.');
        processingSet.add(userId);

        try {
            // ---- 3. Look up the unit group ----
            const unitRoles = await getRolesFor(div.groupId);
            const [botRank, currentRank, name] = await Promise.all([
                withRetry(() => noblox.getRankInGroup(div.groupId, auditBotId), `getRankInGroup bot ${div.short}`),
                withRetry(() => noblox.getRankInGroup(div.groupId, userId), `getRankInGroup ${div.short} ${userId}`),
                withRetry(() => noblox.getUsernameFromId(userId), `getUsernameFromId ${userId}`).catch(() => typedName)
            ]);
            const unitRoleOf = (rank) => {
                const same = unitRoles.filter((r) => r.rank === rank);
                return same.find((r) => r.name.trim().toLowerCase() !== DIV_BASE_ROLE_NAME.toLowerCase()) || same[0];
            };
            const unitNameOf = (rank) => unitRoleOf(rank)?.name || `Rank ${rank}`;

            if (userId === auditBotId) return reply("I can't change my own rank.");
            if (botRank === 0) return reply(`I am not in the ${div.name} group, so I can't change ranks there.`);
            if (currentRank === 0) return reply(`**${name}** is not in the ${div.name} group.`);
            if (currentRank >= botRank) return reply(`I can't change **${name}**: their rank in ${div.short} is equal to or higher than mine.`);

            if (currentRank < 1 || currentRank > access.cap) {
                await flagMisuse(interaction, access, 'over_limit', `Tried /${commandName} on ${name} (${div.short} rank ${currentRank})`, DIV_ALERT_CONTEXT);
                return reply(
                    `**${name}** is ${unitNameOf(currentRank)} (rank ${currentRank}) in ${div.short}. Your **${access.label}** role is not allowed to change members at that rank.`
                );
            }

            // ---- 4. Work out the new unit rank ----
            const ladder = unitRoles.map((r) => r.rank).filter((r) => r >= 1 && r <= access.cap).sort((a, b) => a - b);
            if (!ladder.includes(currentRank)) return reply(`**${name}** has a ${div.short} rank (${currentRank}) I can't move.`);

            let toRank;
            if (command === 'promote') {
                toRank = ladder.find((r) => r > currentRank);
                if (toRank === undefined) return reply(`**${name}** is already at the highest ${div.short} rank you can promote to (${unitNameOf(currentRank)}).`);
            } else if (command === 'demote') {
                toRank = [...ladder].reverse().find((r) => r < currentRank);
                if (toRank === undefined) return reply(`**${name}** is already at the lowest ${div.short} rank (${unitNameOf(currentRank)}).`);
            } else {
                toRank = wantedRank;
                if (!ladder.includes(toRank)) return reply(`There is no rank ${toRank} in ${div.short}.`);
                if (toRank === currentRank) return reply(`**${name}** is already ${unitNameOf(toRank)}.`);
            }
            if (toRank >= botRank) return reply(`I can't set **${name}** to ${unitNameOf(toRank)}: that rank is equal to or higher than mine.`);

            // ---- 5. Check the main-group change BEFORE changing anything, so we never end up half done ----
            const mainRoles = await getGroupRoles();
            const [botMainRank, mainRank] = await Promise.all([
                withRetry(() => noblox.getRankInGroup(GROUP_ID, auditBotId), 'getRankInGroup bot main'),
                withRetry(() => noblox.getRankInGroup(GROUP_ID, userId), `getRankInGroup main ${userId}`)
            ]);
            const mainNameOf = (rank) => mainRoles.find((r) => r.rank === rank)?.name || `Rank ${rank}`;
            const plan = planMainChange(div, unitRoles, toRank, mainRank, mainRoles);

            if (plan.error) return reply(`${plan.error} Nothing was changed.`);
            if (plan.rank !== null) {
                if (mainRank === 0) return reply(`**${name}** is not in the main REPD group, so their main rank can't be updated. Nothing was changed.`);
                if (mainRank >= botMainRank) return reply(`**${name}**'s main rank is equal to or higher than mine, so I can't update it. Nothing was changed.`);
                if (plan.rank >= botMainRank || !mainRoles.some((r) => r.rank === plan.rank)) {
                    return reply(`I can't set the main rank ${plan.rank} (${mainNameOf(plan.rank)}). Nothing was changed.`);
                }
            }

            // ---- 5b. /divsetrank asks "are you sure?" first ----
            if (command === 'setrank') {
                const confirmed = await askConfirm(
                    interaction,
                    `Set **${name}** in **${div.short}** from **${unitNameOf(currentRank)}** to **${unitNameOf(toRank)}**?` +
                    `${plan.rank !== null ? `\nMain group: ${mainNameOf(mainRank)} → **${mainNameOf(plan.rank)}**` : ''}`
                );
                if (!confirmed) return;
                const rankNow = await withRetry(() => noblox.getRankInGroup(div.groupId, userId), `getRankInGroup ${div.short} ${userId}`);
                if (rankNow !== currentRank) return reply(`**${name}**'s rank changed while you were confirming. Nothing was changed. Run the command again.`);
            }

            // ---- 6. Change the unit rank ----
            try {
                await withRetry(() => noblox.setRank(div.groupId, userId, unitRoleOf(toRank) || toRank), `setRank ${div.short} ${userId}`);
            } catch (err) {
                console.error(`[COMMAND] ${div.short} setRank failed for ${name} (${userId}):`, err?.message || err);
                return reply('Roblox refused the rank change, so nothing was changed. Check the console for details.');
            }

            // ---- 7. Change the main rank if the unit rank calls for it ----
            let mainLine = '';
            let mainFailed = false;
            const type = toRank > currentRank ? 'promotion' : 'demotion';
            if (plan.rank !== null) {
                try {
                    await withRetry(() => noblox.setRank(GROUP_ID, userId, plan.rank), `setRank main ${userId}`);
                    mainLine = `Main group: ${mainNameOf(mainRank)} → **${mainNameOf(plan.rank)}**`;
                    queueRankLog(name, mainNameOf(mainRank), mainNameOf(plan.rank), plan.rank > mainRank ? 'promotion' : 'demotion');
                } catch (err) {
                    mainFailed = true;
                    mainLine = `⚠️ Main group change to ${mainNameOf(plan.rank)} FAILED. Set it by hand.`;
                    console.error(`[COMMAND] Main setRank failed for ${name} (${userId}):`, err?.message || err);
                }
            }

            recordAction(interaction.user.id);
            markTargetChanged(userId);
            recentlyRanked.set(userId, Date.now());

            addHistory({
                userId, name, group: div.short, type,
                from: unitNameOf(currentRank), to: unitNameOf(toRank), fromRank: currentRank, toRank,
                by: interaction.user.id, cmd: commandName
            });
            if (plan.rank !== null && !mainFailed) {
                addHistory({
                    userId, name, group: 'main', type: plan.rank > mainRank ? 'promotion' : 'demotion',
                    from: mainNameOf(mainRank), to: mainNameOf(plan.rank), fromRank: mainRank, toRank: plan.rank,
                    by: interaction.user.id, cmd: commandName
                });
            }

            // ---- 8. Log it ----
            console.log(
                `[COMMAND] ${interaction.user.tag} (${interaction.user.id}, ${access.label}) ${div.short} ${type}: ` +
                `${name} (${userId}) ${unitNameOf(currentRank)} -> ${unitNameOf(toRank)}` +
                `${plan.rank !== null ? ` | main ${mainNameOf(mainRank)} -> ${mainNameOf(plan.rank)}${mainFailed ? ' (FAILED)' : ''}` : ''}`
            );
            await postDivLog(interaction, access, commandName, div, name, userId, unitNameOf(currentRank), unitNameOf(toRank), type, mainLine);

            const verb = type === 'promotion' ? '✅ Promoted' : '⬇️ Demoted';
            return reply(
                `${verb} **${name}** in **${div.short}**: ${unitNameOf(currentRank)} → **${unitNameOf(toRank)}**` +
                `${mainLine ? `\n${mainLine}` : ''}`
            );
        } finally {
            processingSet.delete(userId);
        }
    } catch (err) {
        console.error(`[COMMAND] ${commandName} failed:`, err?.errors || err?.message || err);
        await reply('Something went wrong. Nothing was changed unless a confirmation above says so. Check the console for details.').catch(() => {});
    }
}

// /divaccept: accepts a pending join request for a unit group, then gives that unit's first rank.
// Anyone with HR access or higher in the unit can use it.
async function handleDivAccept(interaction) {
    if (interaction.guildId !== DIV_GUILD_ID) {
        await interaction.reply({ content: 'You do not have permission to use this command.', flags: EPHEMERAL });
        return;
    }
    const div = resolveDivision(interaction.options.getString('unit', true));
    const access = div ? divAccessFor(interaction.member, div) : null;
    if (!div || !access) {
        await interaction.reply({ content: 'You do not have access to that unit.', flags: EPHEMERAL });
        if (div) {
            await flagMisuse(interaction, { label: 'no access to this unit' }, 'over_limit', `Tried /divaccept for ${div.short}`, DIV_ALERT_CONTEXT);
        }
        return;
    }
    if (isRateLimited(interaction.user.id)) {
        await flagMisuse(interaction, access, 'rate_limit', 'Last command: /divaccept', DIV_ALERT_CONTEXT);
        await interaction.reply({
            content: `Slow down: you can make at most ${MAX_ACTIONS} rank changes every ${RATE_WINDOW_MS / 60000} minutes.`,
            flags: EPHEMERAL
        });
        return;
    }

    await interaction.deferReply();
    const reply = (msg) => interaction.editReply({ content: msg, components: [], allowedMentions: { parse: [] } });

    try {
        const target = await getTargetName(interaction);
        if (target.error) return reply(target.error);

        let userId = null;
        try {
            userId = Number(await withRetry(() => noblox.getIdFromUsername(target.name), `getIdFromUsername ${target.name}`));
        } catch {
            userId = null;
        }
        if (!userId) return reply(`Could not find a Roblox user named **${target.name}**.`);

        if (processingSet.has(userId)) return reply('That user is being processed right now. Try again in a few seconds.');
        processingSet.add(userId); // also stops the auto-rank from touching them at the same time

        try {
            const name = await withRetry(() => noblox.getUsernameFromId(userId), `getUsernameFromId ${userId}`).catch(() => target.name);
            if (data.suspensions[userId]) return reply(`**${name}** is suspended, so I did not accept them.`);

            const currentRank = await withRetry(() => noblox.getRankInGroup(div.groupId, userId), `getRankInGroup ${div.short} ${userId}`);
            if (currentRank !== 0) return reply(`**${name}** is already in the ${div.name} group.`);
            const request = await withRetry(() => noblox.getJoinRequest(div.groupId, userId), `getJoinRequest ${div.short} ${userId}`);
            if (!request) return reply(`**${name}** has no pending join request for ${div.short}. Ask them to request to join the group first.`);

            try {
                await withRetry(() => noblox.handleJoinRequest(div.groupId, userId, true), `acceptJoin ${div.short} ${userId}`);
            } catch (err) {
                console.error(`[COMMAND] ${div.short} accept failed for ${name} (${userId}):`, err?.message || err);
                return reply(`Roblox refused. Check that I have permission to accept join requests in the ${div.short} group.`);
            }
            recordAction(interaction.user.id);
            divJoinCache.delete(div.groupId); // so they drop out of the suggestions

            // Give the unit's first rank straight away
            let rankLine;
            let joinedAs = DIV_BASE_ROLE_NAME;
            try {
                const roles = await getRolesFor(div.groupId);
                const role = roles.find((r) => r.name.trim().toLowerCase() === DIV_JOIN_ROLES[div.key].toLowerCase());
                if (!role) throw new Error(`no role named "${DIV_JOIN_ROLES[div.key]}"`);
                await withRetry(() => noblox.setRank(div.groupId, userId, role), `setRank ${div.short} ${userId}`);
                joinedAs = role.name;
                rankLine = `Rank given: **${role.name}**`;
                recentlyRanked.set(userId, Date.now());
                queueRankLog(`[${div.short}] ${name}`, DIV_BASE_ROLE_NAME, role.name, 'promotion');
                addHistory({
                    userId, name, group: div.short, type: 'promotion', from: DIV_BASE_ROLE_NAME, to: role.name,
                    toRank: role.rank, by: interaction.user.id, cmd: 'divaccept'
                });
            } catch (err) {
                console.error(`[COMMAND] ${div.short} first rank failed for ${name} (${userId}):`, err?.message || err);
                rankLine = `⚠️ Accepted, but I could not give **${DIV_JOIN_ROLES[div.key]}**. Check their rank and set it with /divsetrank if needed.`;
            }

            console.log(`[COMMAND] ${interaction.user.tag} (${interaction.user.id}, ${access.label}) accepted ${name} (${userId}) into ${div.short} as ${joinedAs}`);
            try {
                const thread = await getStaffLogThread(DIV_LOG_THREAD_ID);
                if (thread) {
                    await thread.send({
                        content:
                            `📥 **Accepted** (${div.short}): **${name}** (Roblox ID ${userId})\n${rankLine}\n` +
                            `By <@${interaction.user.id}> (${access.label}) using /divaccept • <t:${Math.floor(Date.now() / 1000)}:f>`,
                        allowedMentions: { parse: [] }
                    });
                }
            } catch (err) {
                console.error('[DIV LOG] Could not post:', err?.message || err);
            }
            return reply(`✅ Accepted **${name}** into **${div.short}**.\n${rankLine}`);
        } finally {
            processingSet.delete(userId);
        }
    } catch (err) {
        console.error('[COMMAND] divaccept failed:', err?.errors || err?.message || err);
        await reply('Something went wrong. Check whether they were accepted before trying again.').catch(() => {});
    }
}

// Pending join requests per unit (newest 100), kept for 30 seconds so typing doesn't hammer Roblox
const divJoinCache = new Map(); // groupId -> { at, list: Promise }
function getPendingJoins(div) {
    const cached = divJoinCache.get(div.groupId);
    if (cached && Date.now() - cached.at < 30 * 1000) return cached.list;
    const list = noblox.getJoinRequests(div.groupId, 'Desc', 100)
        .then((page) => (page?.data || []).map((r) => r.requester).filter((u) => u?.username))
        .catch((err) => {
            divJoinCache.delete(div.groupId);
            console.warn(`[DIV] Could not list ${div.short} join requests:`, err?.message || err);
            return [];
        });
    divJoinCache.set(div.groupId, { at: Date.now(), list });
    return list;
}

// Shows only the units the person has the unit role for, and only the ranks they may set
async function handleDivAutocomplete(interaction) {
    if (interaction.guildId !== DIV_GUILD_ID) return interaction.respond([]);
    const focused = interaction.options.getFocused(true);
    const typed = String(focused.value || '').toLowerCase();

    if (focused.name === 'unit') {
        const choices = Object.values(DIVISIONS)
            .filter((d) => divAccessFor(interaction.member, d))
            .filter((d) => `${d.name} ${d.short}`.toLowerCase().includes(typed))
            .map((d) => ({ name: `${d.name} (${d.short})`, value: d.key }));
        return interaction.respond(choices);
    }

    // /divaccept: suggest the people waiting to join the chosen unit
    if (focused.name === 'username') {
        const div = resolveDivision(interaction.options.getString('unit'));
        if (!div || !divAccessFor(interaction.member, div)) return interaction.respond([]);
        // Discord only waits 3 seconds for suggestions, so give up early and let the next keypress use the cache
        let timer;
        const waiting = await Promise.race([
            getPendingJoins(div),
            new Promise((resolve) => { timer = setTimeout(resolve, 2000, []); })
        ]);
        clearTimeout(timer);
        const choices = waiting
            .filter((u) => `${u.username} ${u.displayName}`.toLowerCase().includes(typed))
            .slice(0, 25)
            .map((u) => ({
                name: (u.displayName && u.displayName !== u.username ? `${u.username} (${u.displayName})` : u.username).slice(0, 100),
                value: u.username
            }));
        return interaction.respond(choices);
    }

    if (focused.name === 'rank') {
        const div = resolveDivision(interaction.options.getString('unit'));
        const access = div ? divAccessFor(interaction.member, div) : null;
        const cached = div ? divRolesCache.get(div.groupId) : null;
        if (!access || !cached) return interaction.respond([]);
        const choices = cached.roles
            .filter((r) => r.rank >= 1 && r.rank <= access.cap)
            .filter((r) => `${r.rank} ${r.name}`.toLowerCase().includes(typed))
            .sort((a, b) => a.rank - b.rank)
            .slice(0, 25)
            .map((r) => ({ name: `${r.rank} - ${r.name}`.slice(0, 100), value: r.rank }));
        return interaction.respond(choices);
    }
    return interaction.respond([]);
}

// Prints every unit's ranks at startup so you can check the numbers against Roblox
async function logDivisionSetup() {
    for (const div of Object.values(DIVISIONS)) {
        try {
            const roles = await getRolesFor(div.groupId);
            const botRank = await withRetry(() => noblox.getRankInGroup(div.groupId, auditBotId), `getRankInGroup bot ${div.short}`);
            const list = roles
                .filter((r) => r.rank > 0 && r.rank < 255)
                .sort((a, b) => a.rank - b.rank)
                .map((r) => `${r.rank} ${r.name}`)
                .join(', ');
            console.log(`[DIV] ${div.short} (group ${div.groupId}), bot rank ${botRank}: ${list}`);
            if (botRank === 0) console.warn(`[DIV] ${div.short}: the bot is NOT in this group.`);
            for (const need of [div.mergeSupt, div.mergeCsupt, div.hq.cap, div.ownershipCap]) {
                if (!roles.some((r) => r.rank === need)) console.warn(`[DIV] ${div.short}: no role has rank ${need}, which the command rules mention.`);
            }
        } catch (err) {
            console.warn(`[DIV] Could not read ${div.short} group ${div.groupId}:`, err?.message || err);
        }
    }

    try {
        const mainRoles = await getGroupRoles();
        for (const rank of MAIN_LINKED_RANKS) {
            if (!mainRoles.some((r) => r.rank === rank)) console.warn(`[DIV] Main group has no role with rank ${rank}.`);
        }
        if (!mainRoles.some((r) => r.name.trim().toLowerCase() === MAIN_COMMANDER_NAME.toLowerCase())) {
            console.warn(`[DIV] Main group has no role named "${MAIN_COMMANDER_NAME}".`);
        }
    } catch (err) {
        console.warn('[DIV] Could not check the main group roles:', err?.message || err);
    }
}

// ==================================================
// WATCHDOG + HEARTBEAT
// * Every 30 minutes a [HEARTBEAT] line goes into the logs (uptime, memory, Discord ping), so a gap in the logs
//   shows exactly when the bot stopped.
// * If Discord stays disconnected for 5 minutes, or one auto-rank check hangs for 5 minutes, the bot restarts itself
//   (Render starts it again straight away) instead of sitting there doing nothing.
// A bot that is completely dead can't warn anyone. For that, use an outside monitor (UptimeRobot) on the Render URL.
// ==================================================
const HEARTBEAT_EVERY_MS = 30 * 60 * 1000;
const STUCK_AFTER_MS = 5 * 60 * 1000;
let lastHeartbeat = 0;
let discordDownSince = 0;

async function restartSelf(reason) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.error(`[WATCHDOG] Restarting: ${reason}`);
    try { await saveDataNow(); } catch {}
    try { await sendDiscord(`${SLEEP_PING} The REPD ranker restarted itself: ${reason}. It will be back in a minute.`, { ping: true, attempts: 2 }); } catch {}
    process.exit(1);
}

function startWatchdog() {
    const timer = setInterval(() => {
        if (isShuttingDown) return;
        const now = Date.now();

        // Discord connection: only checked if the Discord bot was started
        if (discordClient) {
            if (discordClient.isReady()) {
                discordDownSince = 0;
            } else {
                discordDownSince ||= now;
                if (now - discordDownSince > STUCK_AFTER_MS) return void restartSelf('lost the connection to Discord for 5 minutes');
            }
        }

        // One auto-rank check that never finishes would silently stop the ranker
        if (isPolling && now - pollStartedAt > STUCK_AFTER_MS) return void restartSelf('an auto-rank check was stuck for 5 minutes');

        if (now - lastHeartbeat >= HEARTBEAT_EVERY_MS) {
            lastHeartbeat = now;
            const mem = process.memoryUsage();
            const up = Math.floor((now - bootTime) / 60000);
            console.log(
                `[HEARTBEAT] up ${Math.floor(up / 60)}h ${up % 60}m, memory ${Math.round(mem.rss / 1048576)} MB (heap ${Math.round(mem.heapUsed / 1048576)} MB), ` +
                `Discord ${discordClient ? (discordClient.isReady() ? `ok, ping ${discordClient.ws.ping}ms` : 'DISCONNECTED') : 'off'}, ` +
                `suspensions ${Object.keys(data.suspensions || {}).length}`
            );
        }
    }, 60 * 1000);
    timer.unref?.();
}

// ==================================================
// MAIN
// ==================================================
async function start() {
    try {
        const currentUser = await noblox.setCookie(process.env.ROBLOX_COOKIE);
        const botUserId = Number(currentUser.UserID || currentUser.id);
        const botUsername = currentUser.UserName || currentUser.name;

        console.log(`[SYSTEM] Logged in as ${botUsername} (${botUserId})`);
        // Read the group's roles once now: finds Member, Police Recruit and Suspended, ignores separators
        try {
            await getGroupRoles(true);
        } catch (err) {
            console.warn('[WARN] Could not read the group roles at startup, will retry:', err?.message || err);
        }
        console.log(
            `[SYSTEM] Auto-ranking ${roleNames[BASE_RANK_ID] || 'Member'} -> ` +
            `${TARGET_RANK_ID !== null ? roleNames[TARGET_RANK_ID] : '(target role not found, paused)'} every ${CHECK_INTERVAL_MS}ms`
        );

        // Saved data (suspensions, history, cooldowns, the ranked list)
        await loadData();
        for (const [id, ts] of Object.entries(data.cooldowns || {})) {
            if (Date.now() - ts < TARGET_COOLDOWN_MS) targetLastChanged.set(Number(id), ts);
        }
        // The "already ranked" list can come from ranked.json (read at startup), the saved data, or both
        if (dataReady) Object.assign(rankedBefore, data.ranked || {});
        const savedCount = Object.keys(rankedBefore).length;
        const diskSurvivesRestarts = USE_UPSTASH ? dataReady : !process.env.RENDER; // Upstash, or a normal server/PC disk
        if (BASELINE_MODE === 'auto') baselineDone = savedCount > 0 && diskSurvivesRestarts;

        if (BASELINE_MODE === 'false') {
            console.log('[SYSTEM] Startup like the original bot (BASELINE_ON_START=false): everyone at Rank ' + BASE_RANK_ID + ' who is not on the ranked list gets ranked.');
        } else if (BASELINE_MODE === 'true') {
            console.log(`[SYSTEM] BASELINE_ON_START=true: the first check skips everyone already at Rank ${BASE_RANK_ID}.`);
        } else if (baselineDone) {
            console.log(
                `[SYSTEM] Normal startup: ${savedCount} member(s) are on the ranked list. ` +
                `Everyone at Rank ${BASE_RANK_ID} who is not on it gets ranked now, including people who joined while the bot was off.`
            );
        } else {
            console.log(
                '[SYSTEM] No saved ranked list found, so the first check will skip everyone already at ' +
                `Rank ${BASE_RANK_ID} and only rank people who show up after that. (Set BASELINE_ON_START=false to rank them all instead.)`
            );
        }
        data.ranked = rankedBefore;

        // Every start means the bot was asleep, restarted or just deployed. Say so (no ping).
        await sendDiscord('The REPD ranker is online. Changes made while it was asleep are not logged.');

        startKeepAlive();
        scheduleReports();
        startWatchdog();

        auditBotId = botUserId;
        startDiscordBot(); // runs alongside the ranker; a Discord problem never stops the ranking
        setInterval(checkAuditLog, AUDIT_INTERVAL_MS);
        setInterval(flushLogQueue, LOG_FLUSH_MS);
        if (process.env.DIV_AUTO_RANK !== 'false') setInterval(divAutoTick, DIV_AUTO_EVERY_MS);
        if (process.env.DIV_REPORT !== 'false') scheduleDivReports();

        setInterval(async () => {
            if (isPolling || isShuttingDown) return;
            isPolling = true;
            pollStartedAt = Date.now();

            try {
                const rank1Members = await getRank1Members();
                if (!rank1Members) return;

                // First poll after startup: remember everyone already at Rank 1 and skip them
                if (!baselineDone) {
                    let count = 0;
                    for (const player of rank1Members) {
                        const uid = getUserId(player);
                        if (!uid || uid === botUserId) continue;
                        if (!rankedBefore[uid]) {
                            rankedBefore[uid] = Date.now();
                            count++;
                        }
                    }
                    saveRanked();
                    baselineDone = true;
                    console.log(`[SYSTEM] Baseline: skipping ${count} member(s) who were already Rank ${BASE_RANK_ID} at startup`);
                    return;
                }

                const now = Date.now();
                for (const [id, ts] of recentlyRanked) {
                    if (now - ts > RANK_COOLDOWN_MS * 3) recentlyRanked.delete(id);
                }

                for (const player of rank1Members) {
                    if (isShuttingDown) break;
                    pollStartedAt = Date.now(); // progress: a long backlog is fine, only a check that makes no progress counts as stuck
                    const uid = getUserId(player);
                    if (!uid || uid === botUserId) continue;
                    // One at a time (not all at once) so Roblox doesn't rate-limit us with 429s
                    const calledApi = await rankMember(uid, player.username || `User ${uid}`);
                    if (calledApi) await sleep(700);
                }
            } catch (err) {
                console.warn(`[WARN] Loop error: ${err.message || err}`);
            } finally {
                isPolling = false;
            }
        }, CHECK_INTERVAL_MS);
    } catch (error) {
        console.error('[INIT] Failed to start:', error?.message || error);
        process.exit(1);
    }
}

process.on('exit', (code) => {
    console.log(`[SYSTEM] Process exiting with code ${code}`);
});
process.on('unhandledRejection', (reason) => {
    console.error('[UNHANDLED REJECTION]', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
    console.error('[UNCAUGHT EXCEPTION]', err?.message || err);
});

start();