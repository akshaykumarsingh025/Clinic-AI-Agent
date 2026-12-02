import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import QRCode from 'qrcode-terminal';
import axios from 'axios';
import path from 'path';
import fs from 'fs';
import express from 'express';
import dns from 'dns';
import { downloadMedia } from './downloader.js';
import { sendText, sendAudio, sendVideo, sendImage, sendButtons, sendDocument, setActiveSocket, withTimeout, isBotSentId } from './sender.js';

import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const FASTAPI_URL = process.env.FASTAPI_URL || 'http://localhost:8000';
const AUTH_FOLDER = process.env.WHATSAPP_AUTH_FOLDER || path.join(__dirname, 'auth_info');
const KEEPALIVE_PHONE = process.env.KEEPALIVE_PHONE || '919871208803';
// Owner numbers: a video/image they send becomes the app-promo video/poster, and they can
// control the app broadcast with "promo status" / "promo stop" / "promo start".
const PROMO_ADMIN_PHONES = (process.env.PROMO_ADMIN_PHONES || '919871208803')
    .split(',').map(p => p.replace(/[^0-9]/g, '')).filter(Boolean);
const PROMO_VIDEO_PATH = path.join(__dirname, '..', 'promo', 'app_video.mp4');
const PROMO_POSTER_PATH = path.join(__dirname, '..', 'promo', 'app_poster.jpg');
const KEEPALIVE_INTERVAL_MS = parseInt(process.env.KEEPALIVE_INTERVAL_MS) || 3 * 60 * 1000;
// "Bad MAC" / "Failed to decrypt" errors are routine (a contact changed phone,
// group or status messages, messaging new people) and Baileys recovers by
// itself via retry receipts. They used to wipe the whole login after 5 in a
// minute, which logged the bot out (2026-11-30) and forced a re-link. Now a
// burst only triggers a plain reconnect that keeps the login, at most every 15 min.
const MAX_DECRYPTION_FAILS = 20;
const DECRYPTION_FAIL_WINDOW_MS = 60000;
const DECRYPTION_RECONNECT_COOLDOWN_MS = 15 * 60 * 1000;
let lastDecryptionReconnect = 0;

let currentSock = null;
let isReconnecting = false;
let latestQr = null;
let connectionStatus = 'starting';
let decryptionFails = [];
let decryptionResetting = false;
let keepaliveTimer = null;
let healthFailures = 0;
const MAX_HEALTH_FAILURES = 2;
const HEALTH_CHECK_TIMEOUT_MS = 30000;
const MEDIA_DOWNLOAD_TIMEOUT_MS = 120000;
const MAX_STORED_MESSAGES = 2000;
let cachedWaVersion = null;
let pairingPhone = null;
let latestPairingCode = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 10;
let startupTime = Date.now();
// ── Internet connectivity monitoring ──
let internetMonitorTimer = null;
let isInternetDown = false;
const CLINIC_CONTACT = process.env.CLINIC_PHONE || process.env.CLINIC_CONTACT || '+918595954095';

function isHindiText(text) {
    return /[\u0900-\u097F]/.test(text);
}

function getErrorReply(text) {
    const isHindi = isHindiText(text);
    return isHindi
        ? `माफ़ कीजिए, अभी कुछ तकनीकी समस्या आ गई है। कृपया थोड़ी देर में दोबारा प्रयास करें। अगर तुरंत सहायता चाहिए तो हमें ${CLINIC_CONTACT} पर संपर्क करें। हम जल्द ही आपसे संपर्क करेंगे।`
        : `Sorry, we're facing a temporary issue. Please try again shortly. If you need immediate assistance, contact us at ${CLINIC_CONTACT}. We will reach out to you soon.`;
}

const messageStore = new Map();
const errorCooldown = new Map(); // phone -> timestamp
const processedMsgIds = new Set(); // deduplicate incoming messages by ID
const recentMessages = new Map(); // phone -> { text, timestamp } — content-based dedup
const RECENT_WINDOW_MS = 15000; // skip if same phone + same text within 15s
const sentReplies = new Map(); // phone -> { text, timestamp } — prevent sending same reply twice

// Global map for sequential message processing per user
const userLocks = new Map();

function storeMessage(key, msg) {
    const id = key?.id;
    if (!id) return;
    messageStore.set(id, msg);
    // Maps keep insertion order, so the first key is always the oldest.
    // Without a cap this held every message ever seen and grew until the process ran out of memory.
    while (messageStore.size > MAX_STORED_MESSAGES) {
        messageStore.delete(messageStore.keys().next().value);
    }
}

async function getMessage(key) {
    const msg = messageStore.get(key?.id);
    return msg || undefined;
}

function getStatusCode(error) {
    if (!error) return null;
    if (error?.output?.statusCode) return error.output.statusCode;
    const data = error?.data || error?.data?.data;
    if (data?.statusCode) return data.statusCode;
    return null;
}

function recordDecryptionFail() {
    const now = Date.now();
    decryptionFails.push(now);
    decryptionFails = decryptionFails.filter(t => now - t < DECRYPTION_FAIL_WINDOW_MS);
    console.log(`[whatsapp] Decryption failure (${decryptionFails.length}/${MAX_DECRYPTION_FAILS})`);

    if (decryptionFails.length >= MAX_DECRYPTION_FAILS && now - lastDecryptionReconnect > DECRYPTION_RECONNECT_COOLDOWN_MS) {
        lastDecryptionReconnect = now;
        decryptionFails = [];
        restartSocket(`${MAX_DECRYPTION_FAILS} decryption errors in ${DECRYPTION_FAIL_WINDOW_MS / 1000}s (login kept)`);
    }
}

function cleanupOldBackups() {
    try {
        const backupDirs = fs.readdirSync(path.join(__dirname))
            .filter(d => d.startsWith('auth_info_backup_'))
            .sort()
            .reverse();
        for (const dir of backupDirs.slice(3)) {
            const dirPath = path.join(__dirname, dir);
            fs.rmSync(dirPath, { recursive: true, force: true });
            console.log(`[whatsapp] Cleaned up old backup: ${dir}`);
        }
    } catch (err) {
        console.error('[whatsapp] Backup cleanup error:', err.message);
    }
}

// Every few minutes, ask WhatsApp a real question and wait for the answer.
// A presence ping is fire-and-forget, so it kept "succeeding" on a connection
// that had silently died — the bot looked online but stopped receiving and
// sending. If the server stops answering, tear the socket down and reconnect.
function startKeepalive() {
    stopKeepalive();
    healthFailures = 0;
    console.log(`[keepalive] Health check every ${KEEPALIVE_INTERVAL_MS / 1000}s`);
    keepaliveTimer = setInterval(checkConnectionHealth, KEEPALIVE_INTERVAL_MS);
}

async function checkConnectionHealth() {
    const sock = currentSock;
    if (!sock || connectionStatus !== 'open') return;
    try {
        const probe = (KEEPALIVE_PHONE || sock.user?.id || '').split('@')[0].split(':')[0];
        await withTimeout(sock.onWhatsApp(probe), HEALTH_CHECK_TIMEOUT_MS, 'Health check');
        if (healthFailures > 0) console.log('[keepalive] Connection is responding again');
        healthFailures = 0;
        sock.sendPresenceUpdate('available').catch(() => {});
    } catch (err) {
        if (sock !== currentSock) return;
        healthFailures++;
        console.error(`[keepalive] Health check failed (${healthFailures}/${MAX_HEALTH_FAILURES}): ${err.message}`);
        if (healthFailures >= MAX_HEALTH_FAILURES) {
            restartSocket('WhatsApp stopped responding to health checks');
        }
    }
}

function stopKeepalive() {
    if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
    }
}

// Close a socket we are done with. currentSock must already point elsewhere,
// so the socket's own 'close' event is recognised as stale and ignored.
function teardownSocket(sock) {
    if (!sock) return;
    try { sock.end(undefined); } catch (e) {}
}

function restartSocket(reason) {
    console.log(`[whatsapp] Restarting connection: ${reason}`);
    const old = currentSock;
    currentSock = null;
    setActiveSocket(null);
    connectionStatus = 'closed';
    stopKeepalive();
    teardownSocket(old);
    isReconnecting = false;
    setTimeout(() => connectWhatsApp(), 3000);
}

// ── Internet Connectivity Monitoring ──────────────────────────────
// When the bot exhausts reconnect attempts, we poll DNS to detect
// when internet comes back, then auto-restart the WhatsApp connection.

function checkInternetConnectivity() {
    return new Promise((resolve) => {
        dns.resolve('web.whatsapp.com', (err) => {
            if (err) {
                // Try a fallback DNS check
                dns.resolve('google.com', (err2) => {
                    resolve(!err2);
                });
            } else {
                resolve(true);
            }
        });
    });
}

function startInternetMonitor() {
    stopInternetMonitor();
    isInternetDown = true;
    console.log('[internet-monitor] Internet appears down. Monitoring for reconnection every 15s...');

    internetMonitorTimer = setInterval(async () => {
        const online = await checkInternetConnectivity();
        if (online) {
            console.log('[internet-monitor] Internet restored! Auto-restarting WhatsApp connection...');
            stopInternetMonitor();
            isInternetDown = false;
            reconnectAttempts = 0;
            isReconnecting = false;
            connectWhatsApp();
        } else {
            console.log(`[internet-monitor] Still offline... checking again in 15s (${new Date().toLocaleTimeString()})`);
        }
    }, 15000);
}

function stopInternetMonitor() {
    if (internetMonitorTimer) {
        clearInterval(internetMonitorTimer);
        internetMonitorTimer = null;
    }
    isInternetDown = false;
}

async function deleteAuthAndReconnect(reason) {
    if (decryptionResetting) return;
    decryptionResetting = true;
    const old = currentSock;
    currentSock = null;
    setActiveSocket(null);
    stopKeepalive();
    teardownSocket(old);
    connectionStatus = 'resetting';
    console.log(`[whatsapp] Resetting auth session: ${reason}`);

    // Move the login aside instead of deleting it, so it can be restored by
    // renaming the backup folder back to auth_info if the reset was a mistake.
    try {
        if (fs.existsSync(AUTH_FOLDER)) {
            const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
            const backup = path.join(path.dirname(AUTH_FOLDER), `auth_info_backup_${stamp}`);
            fs.renameSync(AUTH_FOLDER, backup);
            console.log(`[whatsapp] Moved auth_info to ${backup}`);
        }
    } catch (err) {
        console.error('[whatsapp] Failed to move auth folder aside:', err.message);
    }

    decryptionFails = [];
    decryptionResetting = false;
    isReconnecting = false;
    console.log('[whatsapp] Reconnecting with fresh session in 3 seconds...');
    setTimeout(() => connectWhatsApp(), 3000);
}

function createBaileysLogger() {
    const pino = require('pino');
    const logger = pino({ level: 'silent' });

    const origError = logger.error.bind(logger);
    logger.error = function (...args) {
        const msg = args.map(a => typeof a === 'string' ? a : a?.message || a?.msg || '').join(' ');
        if (msg.includes('Bad MAC') || msg.includes('MessageCounterError') || msg.includes('Failed to decrypt')) {
            recordDecryptionFail();
        }
        return origError(...args);
    };

    const origWarn = logger.warn.bind(logger);
    logger.warn = function (...args) {
        const msg = args.map(a => typeof a === 'string' ? a : a?.message || a?.msg || '').join(' ');
        if (msg.includes('Bad MAC') || msg.includes('MessageCounterError') || msg.includes('Failed to decrypt')) {
            recordDecryptionFail();
        }
        return origWarn(...args);
    };

    return logger;
}

function extractSenderJid(msg) {
    let senderId = msg.key?.remoteJid;
    if (senderId && senderId.endsWith('@lid')) {
        if (msg.key?.senderPn) {
            senderId = msg.key.senderPn;
        } else if (msg.key?.remoteJidAlt) {
            senderId = msg.key.remoteJidAlt;
        } else if (msg.messageStubParameters && msg.messageStubParameters[0]) {
            senderId = msg.messageStubParameters[0];
        }
    }
    return senderId;
}

async function connectWhatsApp() {
    if (isReconnecting) return;
    isReconnecting = true;

    try {
        // This fetch has no timeout of its own; if it hung, isReconnecting stayed
        // true and every later reconnect was skipped, leaving the bot offline for good.
        try {
            const latest = await withTimeout(fetchLatestBaileysVersion(), 15000, 'WA version lookup');
            if (latest?.version) cachedWaVersion = latest.version;
        } catch (err) {
            console.warn(`[whatsapp] ${err.message}; using ${cachedWaVersion ? 'last known' : "Baileys' built-in"} version`);
        }
        if (cachedWaVersion) console.log(`Using WA web version: ${cachedWaVersion.join('.')}`);

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);

        const usePairing = Boolean(pairingPhone);

        // Never leave an old socket running alongside the new one.
        const previous = currentSock;
        currentSock = null;
        teardownSocket(previous);

        const sock = makeWASocket({
            ...(cachedWaVersion ? { version: cachedWaVersion } : {}),
            auth: state,
            logger: createBaileysLogger(),
            browser: usePairing ? ['Chrome (Linux)', '', ''] : ['Clinic Agent', 'Chrome', '1.0.0'],
            printQRInTerminal: false,
            getMessage,
        });

        currentSock = sock;

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr && !usePairing) {
                latestQr = qr;
                connectionStatus = 'qr';
                console.log('\nScan this QR code with your clinic WhatsApp:\n');
                QRCode.generate(qr, { small: true });
            }

            if (connection === 'connecting' && usePairing && !state.creds.registered) {
                try {
                    const phoneDigits = pairingPhone.replace(/[^0-9]/g, '');
                    const code = await sock.requestPairingCode(phoneDigits);
                    latestPairingCode = code;
                    connectionStatus = 'pairing';
                    console.log(`\nPairing Code: ${code}`);
                    console.log(`Enter this code on your phone: WhatsApp > Linked Devices > Link with phone number\n`);
                } catch (err) {
                    console.error('[whatsapp] Failed to request pairing code:', err.message);
                    pairingPhone = null;
                    latestPairingCode = null;
                }
            }

            // A socket we already replaced or tore down; its reconnect is handled elsewhere.
            if ((connection === 'close' || connection === 'open') && sock !== currentSock) {
                console.log(`[whatsapp] Ignoring '${connection}' from a replaced socket`);
                return;
            }

            if (connection === 'close') {
                currentSock = null;
                setActiveSocket(null);
                connectionStatus = 'closed';
                stopKeepalive();
                const statusCode = getStatusCode(lastDisconnect?.error);
                const loggedOut = statusCode === DisconnectReason.loggedOut;
                const badSession = statusCode === DisconnectReason.badSession;
                const restartRequired = statusCode === DisconnectReason.restartRequired;
                console.log('Connection closed. Logged out:', loggedOut, '| Status:', statusCode, '| Reconnect attempt:', reconnectAttempts + 1);

                if (loggedOut) {
                    console.log('Logged out. Use Pairing Code or delete auth_info and restart to scan QR again.');
                    return;
                }

                if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
                    console.log(`========================================`);
                    console.log(`  Max reconnect attempts (${MAX_RECONNECT_ATTEMPTS}) reached.`);
                    console.log(`  Starting internet monitor for auto-recovery...`);
                    console.log(`========================================`);
                    startInternetMonitor();
                    return;
                }

                reconnectAttempts++;
                console.log(`Reconnect attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}...`);

                if (badSession) {
                    console.log('Bad session (500). Resetting auth and reconnecting...');
                    deleteAuthAndReconnect(`Bad session: ${statusCode}`);
                } else if (restartRequired) {
                    console.log('Restart required (515). Reconnecting without deleting auth...');
                    isReconnecting = false;
                    setTimeout(() => connectWhatsApp(), 3000);
                } else {
                    console.log(`Reconnecting in 5 seconds (attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})...`);
                    isReconnecting = false;
                    setTimeout(() => connectWhatsApp(), 5000);
                }
            }

            if (connection === 'open') {
                isReconnecting = false;
                reconnectAttempts = 0;
                startupTime = Date.now();
                latestQr = null;
                latestPairingCode = null;
                connectionStatus = 'open';
                setActiveSocket(sock);
                decryptionFails = [];
                stopInternetMonitor();
                startKeepalive();
                cleanupOldBackups();
                console.log('WhatsApp bot connected!');
            }
        });

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            // Process each message in the batch (Baileys can deliver multiple)
            for (const msg of messages) {
            const rawJid = msg.key?.remoteJid;
            const senderJid = extractSenderJid(msg);
            console.log(`[whatsapp] Message upsert: type=${type}, fromMe=${msg.key?.fromMe}, remoteJid=${rawJid}, resolvedJid=${senderJid}, hasMessage=${!!msg.message}`);

            if (!msg.message) continue;

            storeMessage(msg.key, msg);

            if (Date.now() - startupTime < 3000) {
                console.log(`[whatsapp] Skipping message during startup grace period`);
                continue;
            }

            // Skip messages that were sent before the bot started (old/historical messages on reconnect)
            const msgTimestamp = msg.messageTimestamp;
            if (msgTimestamp && typeof msgTimestamp === 'number') {
                const startupSec = Math.floor(startupTime / 1000);
                if (msgTimestamp < startupSec - 5) {
                    console.log(`[whatsapp] Skipping old message (msg time ${msgTimestamp} < startup ${startupSec})`);
                    continue;
                }
            }

            const msgId = msg.key?.id;
            if (msgId && processedMsgIds.has(msgId)) {
                console.log(`[whatsapp] Duplicate message ignored: ${msgId}`);
                continue;
            }
            if (msgId) {
                processedMsgIds.add(msgId);
                if (processedMsgIds.size > 1000) {
                    const toDelete = [...processedMsgIds].slice(0, 500);
                    toDelete.forEach(id => processedMsgIds.delete(id));
                }
            }

            if (msg.key.fromMe) {
                // Messages the bot itself sent are already saved as assistant replies
                // by the backend — tracking them as staff messages again would feed
                // the bot's own words back into its AI history and poison it.
                if (msgId && isBotSentId(msgId)) {
                    console.log(`[whatsapp] Bot's own message ignored for staff tracking: "${String(msgId).slice(0, 20)}"`);
                    continue;
                }
                let staffText = '';
                if (msg.message.conversation) {
                    staffText = msg.message.conversation;
                } else if (msg.message.extendedTextMessage) {
                    staffText = msg.message.extendedTextMessage.text;
                }
                if (staffText && senderJid && !senderJid.endsWith('@g.us')) {
                    const staffPhone = senderJid.split('@')[0];
                    try {
                        await axios.post(`${FASTAPI_URL}/webhook/staff-message`, {
                            phone: staffPhone,
                            message_text: staffText,
                        }, { timeout: 5000 });
                        console.log(`[whatsapp] Staff message tracked for ${staffPhone}: "${staffText.substring(0, 50)}"`);
                    } catch (err) {
                        console.error('[whatsapp] Failed to track staff message:', err.message);
                    }
                }
                continue;
            }

            if (type !== 'notify') {
                console.log(`[whatsapp] Ignoring non-notify message type: ${type}`);
                continue;
            }

            if (senderJid.endsWith('@g.us') || senderJid.endsWith('@newsletter') || senderJid.endsWith('@broadcast')) {
                console.log(`[whatsapp] Ignoring group/newsletter/broadcast: ${senderJid}`);
                continue;
            }

            // Unwrap disappearing / view-once / document-with-caption wrappers, otherwise
            // their content (e.g. a video in a disappearing-messages chat) is silently dropped.
            for (let depth = 0; depth < 3; depth++) {
                const m = msg.message;
                const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message
                    || m.viewOnceMessageV2?.message || m.viewOnceMessageV2Extension?.message
                    || m.documentWithCaptionMessage?.message;
                if (!inner) break;
                msg.message = inner;
            }

            const IGNORE_MESSAGE_TYPES = ['protocolMessage', 'reactionMessage', 'stickerMessage', 'contactMessage', 'contactsArrayMessage', 'locationMessage', 'liveLocationMessage'];
            const msgKeys = Object.keys(msg.message);
            const isOnlyIgnored = msgKeys.every(k => IGNORE_MESSAGE_TYPES.includes(k));
            if (isOnlyIgnored) {
                console.log(`[whatsapp] Ignoring non-content message types: ${msgKeys.join(', ')}`);
                continue;
            }

            const phone = senderJid.split('@')[0];

            // ── Content-based dedup (same text from same user within window) ──
            let rawText = '';
            if (msg.message.conversation) rawText = msg.message.conversation;
            else if (msg.message.extendedTextMessage) rawText = msg.message.extendedTextMessage.text;
            else if (msg.message.buttonsResponseMessage) rawText = msg.message.buttonsResponseMessage.selectedDisplayText;
            else if (msg.message.listResponseMessage) rawText = msg.message.listResponseMessage.singleSelectReply.selectedRowId;
            if (rawText) {
                const now = Date.now();
                const prev = recentMessages.get(phone);
                if (prev && prev.text === rawText && (now - prev.timestamp) < RECENT_WINDOW_MS) {
                    console.log(`[whatsapp] Duplicate content from ${phone}: "${rawText.substring(0, 40)}" skipped`);
                    if (msgId) processedMsgIds.delete(msgId);
                    continue;
                }
                recentMessages.set(phone, { text: rawText, timestamp: now });
                // Keep recentMessages from growing unbounded
                if (recentMessages.size > 5000) {
                    const oldest = [...recentMessages.entries()].slice(0, 1000);
                    oldest.forEach(([k]) => recentMessages.delete(k));
                }
            }

            // ── Sequential Processing Lock ──
            // Guarantee messages from the same user are processed one by one without dropping any
            let releaseLock;
            const lockPromise = new Promise(r => releaseLock = r);
            const isFirst = !userLocks.has(phone);
            const prevLock = userLocks.get(phone) || Promise.resolve();
            const newChain = prevLock.then(() => lockPromise);
            userLocks.set(phone, newChain);

            // Wait for our turn
            if (!isFirst) {
                console.log(`[whatsapp] Queuing message for ${phone}...`);
                await prevLock.catch(() => {});
            }

            try {

            let messageText = '';
            let audioPath = null;
            let imagePath = null;

            if (msg.message.conversation) {
                messageText = msg.message.conversation;
            } else if (msg.message.extendedTextMessage) {
                messageText = msg.message.extendedTextMessage.text;
            } else if (msg.message.buttonsResponseMessage) {
                const selectedId = msg.message.buttonsResponseMessage.selectedDisplayText;
                const buttonMap = { 'Reschedule': '1', 'Found doctor': '2', 'Call back later': '3', 'Unwell - need help': '4' };
                messageText = buttonMap[selectedId] || selectedId;
            } else if (msg.message.listResponseMessage) {
                messageText = msg.message.listResponseMessage.singleSelectReply.selectedRowId;
            }

            if (msg.message.imageMessage) {
                if (!messageText && msg.message.imageMessage.caption) {
                    messageText = msg.message.imageMessage.caption;
                }
            }

            const audioMsg = msg.message.audioMessage || msg.message.voiceNoteMessage?.audioMessage;
            if (audioMsg) {
                try {
                    audioPath = await withTimeout(downloadMedia(sock, msg), MEDIA_DOWNLOAD_TIMEOUT_MS, 'Media download');
                    console.log(`Audio downloaded: ${audioPath}`);
                } catch (err) {
                    console.error('Failed to download audio:', err);
                }
            }

            const imageMsg = msg.message.imageMessage;
            if (imageMsg) {
                try {
                    imagePath = await withTimeout(downloadMedia(sock, msg), MEDIA_DOWNLOAD_TIMEOUT_MS, 'Media download');
                    console.log(`Image downloaded: ${imagePath}`);
                } catch (err) {
                    console.error('Failed to download image:', err);
                }
            }

            const docMsg = msg.message.documentMessage;
            if (docMsg) {
                try {
                    const docPath = await withTimeout(downloadMedia(sock, msg), MEDIA_DOWNLOAD_TIMEOUT_MS, 'Media download');
                    console.log(`Document downloaded: ${docPath}`);
                    imagePath = docPath;
                    if (!messageText) {
                        messageText = docMsg.caption || `[Patient sent a document: ${docMsg.fileName || 'file'}]`;
                    }
                } catch (err) {
                    console.error('Failed to download document:', err);
                }
            }

            const isPromoAdmin = PROMO_ADMIN_PHONES.includes(phone);

            // ── Owner: "promo status|stop|start" controls the app broadcast ──
            const promoCmd = isPromoAdmin && messageText.trim().match(/^promo\s+(status|stop|start)$/i);
            if (promoCmd) {
                try {
                    const r = await axios.post(`${FASTAPI_URL}/promo/command`, { action: promoCmd[1].toLowerCase() }, { timeout: 30000 });
                    await sendText(sock, senderJid, r.data?.reply || 'Done.');
                } catch (err) {
                    console.error('[promo] Command failed:', err.message);
                    await sendText(sock, senderJid, `Promo command failed: ${err.message}`);
                }
                continue;
            }

            const videoMsg = msg.message.videoMessage;
            // ── Owner sent a video or image (also as a file): save it as the app-promo video/poster ──
            const ownerDocMime = msg.message.documentMessage?.mimetype || '';
            const ownerVideo = isPromoAdmin && (videoMsg || (ownerDocMime.startsWith('video/') && imagePath));
            const ownerImage = isPromoAdmin && !ownerVideo && imagePath && (imageMsg || ownerDocMime.startsWith('image/'));
            if (ownerVideo || ownerImage) {
                const kind = ownerVideo ? 'video' : 'poster';
                try {
                    const srcPath = videoMsg
                        ? await withTimeout(downloadMedia(sock, msg), MEDIA_DOWNLOAD_TIMEOUT_MS, 'Media download')
                        : imagePath;
                    const destPath = ownerVideo ? PROMO_VIDEO_PATH : PROMO_POSTER_PATH;
                    fs.mkdirSync(path.dirname(destPath), { recursive: true });
                    fs.copyFileSync(srcPath, destPath);
                    console.log(`[promo] Owner ${kind} saved for the app broadcast: ${destPath}`);
                    await axios.post(`${FASTAPI_URL}/promo/media-saved`, { phone }, { timeout: 30000 });
                } catch (err) {
                    console.error(`[promo] Saving owner ${kind} failed:`, err.message);
                    await sendText(sock, senderJid, `Could not save the app ${kind}: ${err.message}. Please send it again.`);
                }
                continue;
            }
            if (videoMsg) {
                if (!messageText && videoMsg.caption) {
                    messageText = videoMsg.caption;
                } else if (!messageText) {
                    messageText = '[Patient sent a video]';
                }
            }

            if (!messageText && !audioPath && !imagePath) {
                console.log(`[whatsapp] No text/audio/image extracted from message. Message keys: ${Object.keys(msg.message || {}).join(', ')}`);
                if (msgId) processedMsgIds.delete(msgId);
                continue;
            }

            // ── Media content dedup (catch duplicate upserts for same image/audio/doc) ──
            const contentKey = `${phone}|${audioPath || ''}|${imagePath || ''}|${messageText}`;
            if (contentKey.length > 10) {
                const now = Date.now();
                const prevContent = recentMessages.get('content:' + phone);
                if (prevContent && prevContent.key === contentKey && (now - prevContent.timestamp) < RECENT_WINDOW_MS) {
                    console.log(`[whatsapp] Duplicate media content from ${phone}, skipping`);
                    if (msgId) processedMsgIds.delete(msgId);
                    continue;
                }
                recentMessages.set('content:' + phone, { key: contentKey, timestamp: now });
            }

            console.log(`[whatsapp] Processing message from ${phone}: "${messageText}"`);

            // ── Diet Plan Trigger (handle directly, skip backend) ──────────
            // Detect: "I would like to receive the {Category} Diet Plan" anywhere in message
            const dietHeaderMatch = messageText.match(/I would like to receive the (.+?) Diet Plan/i);
            if (dietHeaderMatch) {
                const dietCategory = dietHeaderMatch[1].trim();           // PCOS / Pregnancy / Weight Loss / Postnatal / Fertility Boost
                const categoryFile = dietCategory.replace(/ /g, '-');     // "Weight Loss" -> "Weight-Loss"
                const dietPlansDir = path.join(__dirname, '..', 'diet-plans');

                // Extract fields from multi-line message
                const nameMatch = messageText.match(/My name is (.+?)\.?\s*$/mi);
                const patientName = nameMatch ? nameMatch[1].trim() : 'there';

                // Check if this is a detailed request (has BMI/Diet/Status lines)
                const bmiMatch = messageText.match(/BMI:\s*[\d.]+\s*\((\w+)\)/i);         // (Underweight|Normal|Overweight)
                const dietTypeMatch = messageText.match(/Diet:\s*(Vegetarian|Non-Vegetarian)/i);
                const statusMatch = messageText.match(/Status:\s*(Diabetic|Non-Diabetic)/i);

                const isDetailedRequest = bmiMatch && dietTypeMatch && statusMatch;

                console.log(`[whatsapp] Diet plan request from ${phone}: category='${dietCategory}', name='${patientName}', detailed=${isDetailedRequest}`);

                let filesToSend = [];  // { path, displayName }

                if (isDetailedRequest) {
                    // ── Detailed: send ONE specific PDF based on BMI + Diet + Status ──
                    const bmiCategory = bmiMatch[1];                                       // Underweight / Normal / Overweight
                    const dietPref = dietTypeMatch[1] === 'Vegetarian' ? 'Veg' : 'NonVeg'; // Veg / NonVeg
                    const isDiabetic = statusMatch[1] === 'Diabetic';

                    // Map to actual category folder prefix (Fertility Boost -> Postnatal fallback)
                    let filePrefix = categoryFile;
                    if (filePrefix.toLowerCase() === 'fertility-boost' && !fs.existsSync(path.join(dietPlansDir, `Fertility-Boost-${dietPref}-${bmiCategory}.pdf`))) {
                        filePrefix = 'Postnatal';
                    }

                    // Build filename: e.g. PCOS-Veg-Normal.pdf or PCOS-Veg-Normal-Diabetic.pdf
                    const diabeticSuffix = isDiabetic ? '-Diabetic' : '';
                    const pdfName = `${filePrefix}-${dietPref}-${bmiCategory}${diabeticSuffix}.pdf`;
                    const pdfPath = path.join(dietPlansDir, pdfName);

                    if (fs.existsSync(pdfPath)) {
                        const displayName = `${dietCategory} Diet Plan - ${dietTypeMatch[1]} - ${bmiCategory}${isDiabetic ? ' (Diabetic)' : ''}.pdf`;
                        filesToSend.push({ path: pdfPath, displayName });
                    } else {
                        console.warn(`[whatsapp] Specific diet PDF not found: ${pdfName}`);
                    }
                } else {
                    // ── Simple: send BOTH Veg and Non-Veg generic PDFs ──
                    let filePrefix = categoryFile;
                    // Fertility Boost -> Postnatal fallback
                    if (filePrefix.toLowerCase() === 'fertility-boost') {
                        const fbVeg = path.join(dietPlansDir, `Fertility-Boost-Diet-Plan-Vegetarian.pdf`);
                        if (!fs.existsSync(fbVeg)) filePrefix = 'Postnatal';
                    }

                    const vegPdf = path.join(dietPlansDir, `${filePrefix}-Diet-Plan-Vegetarian.pdf`);
                    const nonVegPdf = path.join(dietPlansDir, `${filePrefix}-Diet-Plan-Non-Vegetarian.pdf`);

                    if (fs.existsSync(vegPdf)) filesToSend.push({ path: vegPdf, displayName: `${dietCategory} Diet Plan - Vegetarian.pdf` });
                    if (fs.existsSync(nonVegPdf)) filesToSend.push({ path: nonVegPdf, displayName: `${dietCategory} Diet Plan - Non-Vegetarian.pdf` });
                }

                if (filesToSend.length > 0) {
                    try {
                        await sock.sendPresenceUpdate('composing', senderJid).catch(() => {});
                        await new Promise(r => setTimeout(r, 1000));

                        // Send greeting + doctor details
                        const planDesc = filesToSend.length === 1
                            ? `your personalized ${dietCategory} Diet Plan`
                            : `your ${dietCategory} Diet Plans (Vegetarian & Non-Vegetarian)`;
                        const dietReply = `Hi ${patientName}! Here is ${planDesc}.\n\nDr. Deepika Singh - Senior Gynecologist (AIIMS)\nPhone: ${CLINIC_CONTACT}\nWebsite: https://drdeepikagyno.in/\nGoogle Reviews: https://share.google/Yp00Re2y1SBrN5NdQ\n\nWould you like to book a consultation with Dr. Deepika? I can help you with the appointment!`;
                        await sendText(sock, senderJid, dietReply);

                        // Send each PDF
                        for (const file of filesToSend) {
                            await new Promise(r => setTimeout(r, 1500));
                            await sendDocument(sock, senderJid, file.path, file.displayName);
                        }

                        await sock.sendPresenceUpdate('paused', senderJid).catch(() => {});
                        console.log(`[whatsapp] Diet plans sent to ${phone}: ${filesToSend.map(f => f.displayName).join(', ')}`);
                    } catch (dietErr) {
                        console.error(`[whatsapp] Failed to send diet plans to ${phone}:`, dietErr.message);
                    }
                    continue; // Done — don't forward to backend
                } else {
                    console.warn(`[whatsapp] No diet plan PDFs found for '${dietCategory}' at ${dietPlansDir}`);
                }
            }
            // ── End Diet Plan Trigger ──────────────────────────────────────

            try {
                // Quick natural read delay (0.5s – 1.5s) — fast but not instant
                const readDelay = 500 + Math.random() * 1000;
                await new Promise(r => setTimeout(r, readDelay));
                await sock.sendPresenceUpdate('composing', senderJid);
            } catch (e) { }

            // ── Send to Backend ──
            const isButtonReply = !audioPath && /^\d$/.test(messageText.trim());

                let response;
                if (isButtonReply) {
                    response = await axios.post(`${FASTAPI_URL}/webhook/button-reply`, {
                        phone: phone,
                        button_number: parseInt(messageText.trim()),
                    }, { timeout: 30000 });
                } else {
                    const reqTimeout = 300000; // 5 min timeout to allow for slow TTS/LLM generation
                    response = await axios.post(`${FASTAPI_URL}/webhook/message`, {
                        phone: phone,
                        message_text: messageText || null,
                        audio_path: audioPath,
                        image_path: imagePath,
                    }, { timeout: reqTimeout });
                }

                if (isButtonReply) {
                    const reply = response.data.reply;
                    if (reply) {
                        await sock.sendPresenceUpdate('paused', senderJid).catch(() => {});
                        await sendText(sock, senderJid, reply);
                    }
                } else {
                    const { text_reply, audio_path: reply_audio } = response.data;
                    console.log(`Backend response: text_reply="${text_reply}", audio_path="${reply_audio}"`);

                    let textSent = false;
                    if (text_reply) {
                        // Check if we already sent this exact reply to this user recently
                        const replyKey = `reply:${phone}`;
                        const prevReply = sentReplies.get(replyKey);
                        const now = Date.now();
                        if (prevReply && prevReply.text === text_reply && (now - prevReply.timestamp) < 30000) {
                            console.log(`[whatsapp] Skipping duplicate reply to ${phone}: "${text_reply.substring(0, 40)}"`);
                        } else {
                            sentReplies.set(replyKey, { text: text_reply, timestamp: now });
                            // Natural typing delay: 0.8s – 2.5s based on reply length
                            const typingTime = Math.max(800, Math.min(text_reply.length * 15, 2500));
                            await new Promise(r => setTimeout(r, typingTime));
                            await sock.sendPresenceUpdate('paused', senderJid).catch(() => {});
                            await new Promise(r => setTimeout(r, 150));
                            await sendText(sock, senderJid, text_reply);
                            textSent = true;
                        }
                    }

                    if (reply_audio) {
                        await new Promise(r => setTimeout(r, 500));
                        await sock.sendPresenceUpdate('composing', senderJid).catch(() => {});
                        await new Promise(r => setTimeout(r, 800));
                        await sock.sendPresenceUpdate('paused', senderJid).catch(() => {});
                        await new Promise(r => setTimeout(r, 200));
                        await sendAudio(sock, senderJid, reply_audio);
                    }
                }
            } catch (err) {
                const errDetail = err.response
                    ? `HTTP ${err.response.status}: ${JSON.stringify(err.response.data)}`
                    : err.code
                        ? `${err.code} - ${err.message || 'Connection failed'}`
                        : err.message || String(err);
                console.error('Error processing message:', errDetail);

                const isConnErr = err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT' || err.code === 'ECONNRESET' || err.code === 'ECONNABORTED';
                if (isConnErr) {
                    console.log('[whatsapp] Connection error — backend may be restarting, skipping error reply');
                } else {
                    const now = Date.now();
                    const lastError = errorCooldown.get(phone) || 0;
                    if (now - lastError < 60000) {
                        console.log(`[whatsapp] Error cooldown active for ${phone}, skipping duplicate error reply`);
                    } else {
                        errorCooldown.set(phone, now);
                        const reply = getErrorReply(messageText);
                        try {
                            await sock.sendPresenceUpdate('paused', senderJid).catch(() => {});
                            await sendText(sock, senderJid, reply);
                            console.log(`[whatsapp] Sent error reply to ${phone}`);
                        } catch (sendErr) {
                            console.error('Failed to send error message:', sendErr.message);
                        }
                    }
                }
            } finally {
                // Always release the lock for this message and clean up memory
                releaseLock();
                if (userLocks.get(phone) === newChain) {
                    userLocks.delete(phone);
                }
            }
            } // end for-each message in batch
        });

    } catch (err) {
        console.error('Failed to connect:', err.message);
        isReconnecting = false;
        // Check if internet is down before retrying
        const online = await checkInternetConnectivity();
        if (!online) {
            console.log('[whatsapp] Internet appears to be down. Starting internet monitor...');
            startInternetMonitor();
        } else {
            console.log('Retrying in 10 seconds...');
            setTimeout(() => connectWhatsApp(), 10000);
        }
    }
}

process.on('unhandledRejection', (reason) => {
    const str = String(reason);
    if (str.includes('Bad MAC') || str.includes('MessageCounterError')) {
        recordDecryptionFail();
    }
});

const app = express();
app.use(express.json());

app.get('/status', (req, res) => {
    res.json({
        connected: Boolean(currentSock && connectionStatus === 'open'),
        status: connectionStatus,
        qr: latestQr,
        pairing_code: latestPairingCode,
        auth_folder: AUTH_FOLDER,
        decryption_fails: decryptionFails.length,
        internet_monitor_active: isInternetDown,
        reconnect_attempts: reconnectAttempts,
    });
});

app.post('/send/text', async (req, res) => {
    try {
        const { phone, text } = req.body;
        if (!currentSock) return res.status(503).json({ error: 'WhatsApp not connected' });
        const jid = phone.includes('@') ? phone : `${phone}@s.whatsapp.net`;
        try { await currentSock.sendPresenceUpdate('composing', jid); } catch (e) {}
        await new Promise(r => setTimeout(r, 800));
        await sendText(currentSock, jid, text);
        try { await currentSock.sendPresenceUpdate('paused', jid); } catch (e) {}
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/send/audio', async (req, res) => {
    try {
        const { phone, audio_path } = req.body;
        if (!currentSock) return res.status(503).json({ error: 'WhatsApp not connected' });
        const jid = phone.includes('@') ? phone : `${phone}@s.whatsapp.net`;
        try { await currentSock.sendPresenceUpdate('composing', jid); } catch (e) {}
        await new Promise(r => setTimeout(r, 500));
        await sendAudio(currentSock, jid, audio_path);
        try { await currentSock.sendPresenceUpdate('paused', jid); } catch (e) {}
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/send/buttons', async (req, res) => {
    try {
        const { phone, text, buttons } = req.body;
        if (!currentSock) return res.status(503).json({ error: 'WhatsApp not connected' });
        await sendButtons(currentSock, phone, text, buttons);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Used by the app broadcast: with wait=true the response says whether the
// message really went out ({ delivered: true|false }), not just that it was queued.
app.post('/send/text-confirmed', async (req, res) => {
    try {
        const { phone, text } = req.body;
        if (!currentSock || connectionStatus !== 'open') return res.status(503).json({ error: 'WhatsApp not connected' });
        const jid = phone.includes('@') ? phone : `${phone}@s.whatsapp.net`;
        try { await currentSock.sendPresenceUpdate('composing', jid); } catch (e) {}
        await new Promise(r => setTimeout(r, 2000 + Math.random() * 3000));
        const delivered = await sendText(currentSock, jid, text, { wait: true });
        try { await currentSock.sendPresenceUpdate('paused', jid); } catch (e) {}
        res.json({ delivered });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/send/image', async (req, res) => {
    try {
        const { phone, file_path, caption } = req.body;
        if (!currentSock || connectionStatus !== 'open') return res.status(503).json({ error: 'WhatsApp not connected' });
        if (!file_path) return res.status(400).json({ error: 'file_path is required' });
        const jid = phone.includes('@') ? phone : `${phone}@s.whatsapp.net`;
        const delivered = await sendImage(currentSock, jid, file_path, caption, { wait: true });
        res.json({ delivered });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/send/video', async (req, res) => {
    try {
        const { phone, file_path, caption } = req.body;
        if (!currentSock || connectionStatus !== 'open') return res.status(503).json({ error: 'WhatsApp not connected' });
        if (!file_path) return res.status(400).json({ error: 'file_path is required' });
        const jid = phone.includes('@') ? phone : `${phone}@s.whatsapp.net`;
        const delivered = await sendVideo(currentSock, jid, file_path, caption, { wait: true });
        res.json({ delivered });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/send/document', async (req, res) => {
    try {
        const { phone, file_path, file_name, caption } = req.body;
        if (!currentSock) return res.status(503).json({ error: 'WhatsApp not connected' });
        if (!file_path) return res.status(400).json({ error: 'file_path is required' });
        const jid = phone.includes('@') ? phone : `${phone}@s.whatsapp.net`;
        try { await currentSock.sendPresenceUpdate('composing', jid); } catch (e) {}
        await new Promise(r => setTimeout(r, 500));
        await sendDocument(currentSock, jid, file_path, file_name, caption);
        try { await currentSock.sendPresenceUpdate('paused', jid); } catch (e) {}
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/reset-session', async (req, res) => {
    await deleteAuthAndReconnect('Manual reset via API');
    res.json({ message: 'Session reset initiated', status: connectionStatus });
});

app.post('/pairing-code', async (req, res) => {
    try {
        const { phone } = req.body;
        if (!phone) return res.status(400).json({ error: 'Phone number required (e.g. 919871208803)' });

        const phoneDigits = phone.replace(/[^0-9]/g, '');
        if (phoneDigits.length < 10) return res.status(400).json({ error: 'Invalid phone number' });

        pairingPhone = phoneDigits;
        latestPairingCode = null;
        latestQr = null;

        const old = currentSock;
        currentSock = null;
        setActiveSocket(null);
        teardownSocket(old);
        stopKeepalive();

        isReconnecting = false;
        connectWhatsApp();

        const deadline = Date.now() + 15000;
        while (!latestPairingCode && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 500));
        }

        if (latestPairingCode) {
            res.json({ success: true, pairing_code: latestPairingCode, phone: phoneDigits });
        } else {
            res.json({ success: false, error: 'Pairing code not generated yet. Check the log.' });
        }
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const PORT = process.env.BOT_PORT || 3001;
app.listen(PORT, () => {
    console.log(`Bot HTTP server running on port ${PORT}`);
});

connectWhatsApp().catch(console.error);
