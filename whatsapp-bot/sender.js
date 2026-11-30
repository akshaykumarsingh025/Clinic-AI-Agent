import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
const execFileAsync = promisify(execFile);

const MSG_QUEUE = [];
let queueProcessing = false;
const SEND_INTERVAL_MS = 1500;
const MAX_RETRIES = 3;
// A single hung sendMessage() used to block this queue forever, silently
// swallowing every later reply. Every send now has a hard deadline.
const SEND_TIMEOUT_MS = 60000;
const MEDIA_SEND_TIMEOUT_MS = 120000;
const MEDIA_UPLOAD_TIMEOUT_MS = 90000;
const WAIT_FOR_SOCKET_MS = 60000;

// The live socket, set by index.js on every (re)connect. Queued messages are
// sent through whichever socket is live when their turn comes, not the one
// that was current when they were queued (which may be dead by then).
let activeSock = null;

function setActiveSocket(sock) {
    activeSock = sock;
}

function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function waitForSocket(fallback) {
    const deadline = Date.now() + WAIT_FOR_SOCKET_MS;
    while (!activeSock && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 1000));
    }
    return activeSock || fallback;
}

function toJid(phone) {
    if (phone.includes('@')) return phone;
    return `${phone}@s.whatsapp.net`;
}

// Message ids sent by the bot itself. index.js checks this set so the bot's own
// replies are not tracked as "staff messages" (that echo poisons the AI history).
const botSentMsgIds = new Set();
const MAX_BOT_SENT_IDS = 2000;

function trackBotSentId(id) {
    if (!id) return;
    botSentMsgIds.add(id);
    if (botSentMsgIds.size > MAX_BOT_SENT_IDS) {
        const toDelete = [...botSentMsgIds].slice(0, MAX_BOT_SENT_IDS / 2);
        toDelete.forEach(id => botSentMsgIds.delete(id));
    }
}

function isBotSentId(id) {
    return botSentMsgIds.has(id);
}

async function processQueue() {
    if (queueProcessing) return;
    queueProcessing = true;
    while (MSG_QUEUE.length > 0) {
        const entry = MSG_QUEUE.shift();
        const { sock, jid, sendFn, label, retries, timeoutMs, onDone } = entry;
        let delivered = false;
        for (let attempt = 1; attempt <= retries; attempt++) {
            try {
                const liveSock = await waitForSocket(sock);
                const sent = await withTimeout(sendFn(liveSock), timeoutMs, `${label} to ${jid}`);
                if (sent?.key?.id) trackBotSentId(sent.key.id);
                delivered = true;
                break;
            } catch (err) {
                const isRateLimit = err.message && (err.message.includes('rate') || err.message.includes('429') || err.message.includes('too fast'));
                if (attempt < retries) {
                    const backoff = isRateLimit ? 5000 * attempt : 1000 * attempt;
                    console.log(`[queue] ${label} to ${jid} failed (${attempt}/${retries}), retrying in ${backoff}ms: ${err.message}`);
                    await new Promise(r => setTimeout(r, backoff));
                } else {
                    console.error(`[queue] ${label} to ${jid} failed after ${retries} attempts: ${err.message}`);
                }
            }
        }
        onDone(delivered);
        await new Promise(r => setTimeout(r, SEND_INTERVAL_MS));
    }
    queueProcessing = false;
}

// Returns a promise that resolves true once the message is actually sent, or
// false if every retry failed. It never rejects, so callers may ignore it.
function enqueue(sock, jid, sendFn, label, retries = MAX_RETRIES, timeoutMs = SEND_TIMEOUT_MS) {
    let onDone;
    const done = new Promise(resolve => { onDone = resolve; });
    MSG_QUEUE.push({ sock, jid, sendFn, label, retries, timeoutMs, onDone });
    processQueue().catch(err => {
        console.error('[queue] Queue processor crashed:', err.message);
        queueProcessing = false;
    });
    return done;
}

// `wait: true` resolves only after the message is really sent (true) or has
// failed for good (false) — used by the app broadcast to track delivery.
async function sendText(sock, phone, text, { wait = false } = {}) {
    const jid = toJid(phone);
    const done = enqueue(sock, jid, (s) => s.sendMessage(jid, { text }), 'text', 2);
    if (wait) return done;
}

async function sendImage(sock, phone, filePath, caption, { wait = false } = {}) {
    if (!fs.existsSync(filePath)) {
        throw new Error(`Image file not found: ${filePath}`);
    }
    const jid = toJid(phone);
    const imageBuffer = fs.readFileSync(filePath);
    const msgPayload = { image: imageBuffer };
    if (caption) msgPayload.caption = caption;
    const done = enqueue(sock, jid,
        (s) => s.sendMessage(jid, msgPayload, { mediaUploadTimeoutMs: MEDIA_UPLOAD_TIMEOUT_MS }),
        'image', 2, MEDIA_SEND_TIMEOUT_MS
    );
    if (wait) return done;
}

async function sendVideo(sock, phone, filePath, caption, { wait = false } = {}) {
    if (!fs.existsSync(filePath)) {
        throw new Error(`Video file not found: ${filePath}`);
    }
    const jid = toJid(phone);
    const videoBuffer = fs.readFileSync(filePath);
    const msgPayload = { video: videoBuffer, mimetype: 'video/mp4' };
    if (caption) msgPayload.caption = caption;
    const done = enqueue(sock, jid,
        (s) => s.sendMessage(jid, msgPayload, { mediaUploadTimeoutMs: MEDIA_UPLOAD_TIMEOUT_MS }),
        'video', 2, MEDIA_SEND_TIMEOUT_MS
    );
    if (wait) return done;
}

async function convertToOggOpus(inputPath) {
    const outputPath = inputPath.replace(/\.[^.]+$/, '') + '_wa.ogg';

    let ffmpegPath;
    try {
        ffmpegPath = (await import('ffmpeg-static')).default;
    } catch (e) {
        ffmpegPath = 'ffmpeg';
    }

    const ffmpegArgs = [
        '-y', '-i', inputPath,
        '-c:a', 'libopus',
        '-b:a', '64k',
        '-ar', '48000',
        '-ac', '1',
    ];

    try {
        await execFileAsync(ffmpegPath, [...ffmpegArgs, '-application', 'voip', outputPath], { timeout: 30000 });
        if (fs.existsSync(outputPath)) return outputPath;
    } catch (err) {
        console.warn('[sender] ffmpeg with -application voip failed, retrying without it:', err.message);
    }

    try {
        await execFileAsync(ffmpegPath, [...ffmpegArgs, outputPath], { timeout: 30000 });
        if (fs.existsSync(outputPath)) return outputPath;
    } catch (err) {
        console.error('[sender] ffmpeg conversion failed:', err.message);
    }
    return null;
}

async function sendAudio(sock, phone, audioPath) {
    if (!fs.existsSync(audioPath)) {
        throw new Error(`Audio file not found: ${audioPath}`);
    }

    const jid = toJid(phone);
    let sendPath = audioPath;
    const ext = path.extname(audioPath).toLowerCase();

    if (ext !== '.ogg' && ext !== '.opus') {
        console.log(`[sender] Converting ${ext} to OGG Opus for WhatsApp voice note...`);
        const oggPath = await convertToOggOpus(audioPath);
        if (oggPath) {
            sendPath = oggPath;
            console.log(`[sender] Converted to OGG: ${oggPath}`);
        } else {
            console.warn(`[sender] OGG conversion failed, sending as regular audio (not PTT)`);
            const audioBuffer = fs.readFileSync(audioPath);
            const mimeMap = { '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4' };
            enqueue(sock, jid,
                (s) => s.sendMessage(jid, { audio: audioBuffer, mimetype: mimeMap[ext] || 'audio/wav', ptt: false }, { mediaUploadTimeoutMs: MEDIA_UPLOAD_TIMEOUT_MS }),
                'audio', 3, MEDIA_SEND_TIMEOUT_MS
            );
            return;
        }
    }

    const audioBuffer = fs.readFileSync(sendPath);

    enqueue(sock, jid,
        (s) => s.sendMessage(jid, { audio: audioBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { mediaUploadTimeoutMs: MEDIA_UPLOAD_TIMEOUT_MS }),
        'audio', 3, MEDIA_SEND_TIMEOUT_MS
    );

    if (sendPath !== audioPath) {
        try { fs.unlinkSync(sendPath); } catch (e) {}
    }
}

async function sendButtons(sock, phone, text, buttons) {
    const jid = toJid(phone);
    const buttonParams = buttons.map((label, index) => ({
        buttonId: `btn_${index + 1}`,
        buttonText: { displayText: label },
        type: 1,
    }));

    const buttonMessage = {
        text: text,
        buttons: buttonParams,
        headerType: 1,
    };

    enqueue(sock, jid,
        (s) => s.sendMessage(jid, buttonMessage),
        'buttons', 2
    );
}

async function sendDocument(sock, phone, filePath, fileName, caption) {
    if (!fs.existsSync(filePath)) {
        throw new Error(`Document file not found: ${filePath}`);
    }

    const jid = toJid(phone);
    const docBuffer = fs.readFileSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap = {
        '.pdf': 'application/pdf',
        '.doc': 'application/msword',
        '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.xls': 'application/vnd.ms-excel',
    };
    const mimetype = mimeMap[ext] || 'application/octet-stream';

    const msgPayload = {
        document: docBuffer,
        mimetype,
        fileName: fileName || path.basename(filePath),
    };
    if (caption) {
        msgPayload.caption = caption;
    }

    enqueue(sock, jid,
        (s) => s.sendMessage(jid, msgPayload, { mediaUploadTimeoutMs: MEDIA_UPLOAD_TIMEOUT_MS }),
        'document', 3, MEDIA_SEND_TIMEOUT_MS
    );
}

export { sendText, sendAudio, sendVideo, sendImage, sendButtons, sendDocument, setActiveSocket, withTimeout, isBotSentId };
