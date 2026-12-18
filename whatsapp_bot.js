const { makeWASocket, DisconnectReason, useMultiFileAuthState } = require("@whiskeysockets/baileys");
const { default: axios } = require("axios");
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');
const fs = require('fs');

// --- Configuración (variables de entorno opcionales) ---
const BACKEND_URL = process.env.BACKEND_URL || "http://127.0.0.1:5000/ask";
const BACKEND_TIMEOUT_MS = parseInt(process.env.BACKEND_TIMEOUT_MS || "90000", 10);
const WEB_PORT = parseInt(process.env.BOT_WEB_PORT || "3000", 10);
const WEB_HOST = process.env.BOT_WEB_HOST || "0.0.0.0";
// Si se define, /reset exige ?token=<RESET_TOKEN>
const RESET_TOKEN = process.env.RESET_TOKEN || "";
const AUTH_PATH = path.resolve(__dirname, 'auth');

const ERROR_REPLY = "Disculpa, estoy teniendo problemas para procesar tu solicitud en este momento. Por favor, inténtalo más tarde o contacta a un administrador.";

const app = express();
app.use(express.urlencoded({ extended: false }));

let qrCodeDataURL = null;
let connectionStatus = 'connecting';
let currentSock = null;
let socketGeneration = 0;   // ignora eventos de sockets antiguos tras reconectar/resetear
let reconnectAttempts = 0;
let reconnectTimer = null;

// Mensajes en proceso, para no responder dos veces si WhatsApp reenvía el mismo mensaje.
const processedIds = new Map();
const PROCESSED_TTL_MS = 10 * 60 * 1000;

// Cola por remitente: los mensajes de un mismo usuario se procesan en orden
// (importante para el flujo cédula -> código de empleado).
const senderQueues = new Map();

function rememberMessage(id) {
    const now = Date.now();
    for (const [key, ts] of processedIds) {
        if (now - ts > PROCESSED_TTL_MS) processedIds.delete(key);
    }
    if (processedIds.has(id)) return false;
    processedIds.set(id, now);
    return true;
}

function enqueueForSender(jid, task) {
    const previous = senderQueues.get(jid) || Promise.resolve();
    const next = previous.then(task, task).catch((err) => console.error("Error procesando mensaje:", err));
    senderQueues.set(jid, next);
    next.finally(() => {
        if (senderQueues.get(jid) === next) senderQueues.delete(jid);
    });
    return next;
}

function extractText(message) {
    if (!message) return null;
    // Mensajes temporales / "ver una vez" vienen envueltos
    const inner = message.ephemeralMessage?.message
        || message.viewOnceMessage?.message
        || message.viewOnceMessageV2?.message
        || message;
    return inner.conversation
        || inner.extendedTextMessage?.text
        || inner.imageMessage?.caption
        || inner.videoMessage?.caption
        || null;
}

function isIgnoredJid(jid) {
    return !jid
        || jid === 'status@broadcast'
        || jid.endsWith('@g.us')          // grupos
        || jid.endsWith('@broadcast')
        || jid.endsWith('@newsletter');
}

async function safeSend(sock, jid, text) {
    try {
        await sock.sendMessage(jid, { text });
    } catch (err) {
        console.error(`No se pudo enviar el mensaje a ${jid}:`, err.message);
    }
}

async function handleMessage(sock, msg) {
    const senderJid = msg.key.remoteJid;
    const userText = extractText(msg.message)?.trim();
    if (!userText) return;

    console.log(`Mensaje recibido de ${senderJid}: ${userText}`);

    try {
        const response = await axios.post(BACKEND_URL, {
            question: userText,
            sender: senderJid,
        }, { timeout: BACKEND_TIMEOUT_MS });
        const answer = response.data?.answer;
        await safeSend(sock, senderJid, typeof answer === 'string' && answer.trim() ? answer : ERROR_REPLY);
    } catch (error) {
        console.error("Error al comunicarse con el backend:", error.message);
        if (error.response) {
            console.error("Datos de respuesta del backend:", error.response.data);
            console.error("Estado de respuesta del backend:", error.response.status);
        }
        // Si el backend devolvió un mensaje (p. ej. 400 "Por favor, haz una pregunta."), se usa ese.
        const backendAnswer = error.response?.data?.answer;
        await safeSend(sock, senderJid, typeof backendAnswer === 'string' && backendAnswer ? backendAnswer : ERROR_REPLY);
    }
}

function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectAttempts += 1;
    const delay = Math.min(1000 * 2 ** Math.min(reconnectAttempts - 1, 6), 60000);
    console.log(`Reconectando en ${Math.round(delay / 1000)}s (intento ${reconnectAttempts})...`);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startBot().catch((err) => {
            console.error("Error al iniciar el bot:", err);
            connectionStatus = 'connecting';
            scheduleReconnect();
        });
    }, delay);
}

async function startBot() {
    const generation = ++socketGeneration;
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_PATH);
    if (generation !== socketGeneration) return; // un reset ocurrió mientras se cargaba el estado

    const sock = makeWASocket({
        auth: state,
        browser: ['WhatsApp', 'Chrome', '1.0'],
    });
    currentSock = sock;

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", (update) => {
        if (generation !== socketGeneration) return;
        const { connection, lastDisconnect, qr } = update;

        if (connection === "connecting") {
            connectionStatus = 'connecting';
        }
        if (qr) {
            console.log("QR received for scanning");
            connectionStatus = 'qr';
            QRCode.toDataURL(qr, (err, url) => {
                if (err) {
                    console.error("Error generando el QR:", err.message);
                } else if (generation === socketGeneration) {
                    qrCodeDataURL = url;
                }
            });
        }
        if (connection === "close") {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log("Conexión cerrada debido a ", lastDisconnect?.error?.message || lastDisconnect?.error, ", reconectando ", shouldReconnect);
            currentSock = null;
            if (shouldReconnect) {
                connectionStatus = 'connecting';
                // restartRequired (515) es normal justo después de escanear el QR: reconectar de inmediato
                if (statusCode === DisconnectReason.restartRequired) reconnectAttempts = 0;
                scheduleReconnect();
            } else {
                connectionStatus = 'error';
                qrCodeDataURL = null;
            }
        } else if (connection === "open") {
            connectionStatus = 'connected';
            qrCodeDataURL = null;
            reconnectAttempts = 0;
            console.log("¡Conexión abierta!");
        }
    });

    sock.ev.on("messages.upsert", ({ messages, type }) => {
        if (type !== "notify" || !Array.isArray(messages)) return;
        for (const msg of messages) {
            if (!msg?.message || msg.key?.fromMe || isIgnoredJid(msg.key?.remoteJid)) continue;
            if (msg.key.id && !rememberMessage(msg.key.id)) continue;
            enqueueForSender(msg.key.remoteJid, () => handleMessage(sock, msg));
        }
    });
}

async function resetAuth() {
    socketGeneration += 1; // invalida el socket actual
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    const oldSock = currentSock;
    currentSock = null;
    if (oldSock) {
        try { oldSock.end(undefined); } catch (err) { /* ya estaba cerrado */ }
    }
    if (fs.existsSync(AUTH_PATH)) {
        fs.rmSync(AUTH_PATH, { recursive: true, force: true });
    }
    connectionStatus = 'connecting';
    qrCodeDataURL = null;
    reconnectAttempts = 0;
    await startBot();
}

function checkResetToken(req, res) {
    if (!RESET_TOKEN) return true;
    const token = req.query.token || req.body?.token;
    if (token === RESET_TOKEN) return true;
    res.status(403).send('<h1>Forbidden</h1>');
    return false;
}

function renderPage(content, autoRefresh) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    ${autoRefresh ? '<meta http-equiv="refresh" content="5">' : ''}
    <title>WhatsApp Bot Device Linking</title>
    <style>
        body {
            font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
            background-color: #f0f2f5;
            margin: 0;
            padding: 0;
            display: flex;
            justify-content: center;
            align-items: center;
            height: 100vh;
            color: #333;
        }
        .container {
            background: white;
            border-radius: 8px;
            box-shadow: 0 2px 10px rgba(0,0,0,0.1);
            padding: 40px;
            text-align: center;
            max-width: 400px;
            width: 100%;
        }
        h1 {
            color: #25D366;
            margin-bottom: 20px;
        }
        .status {
            margin: 20px 0;
        }
        .qr-code {
            margin: 20px 0;
        }
        .qr-code img {
            max-width: 256px;
            width: 100%;
            height: auto;
        }
        .instructions {
            font-size: 14px;
            color: #666;
            margin: 20px 0;
            line-height: 1.5;
        }
        .reset-link {
            display: inline-block;
            background: #25D366;
            color: white;
            padding: 10px 20px;
            text-decoration: none;
            border: none;
            border-radius: 4px;
            margin-top: 20px;
            font-size: 16px;
            cursor: pointer;
        }
        .reset-link:hover {
            background: #128C7E;
        }
    </style>
</head>
<body>
    <div class="container">
        <h1>WhatsApp Bot</h1>
        ${content}
    </div>
</body>
</html>`;
}

const tokenSuffix = (req) => (RESET_TOKEN && req.query.token ? `?token=${encodeURIComponent(req.query.token)}` : '');

app.get('/', (req, res) => {
    let content;
    if (connectionStatus === 'qr' && qrCodeDataURL) {
        content = '<div class="status"><p>To link your device:</p><div class="qr-code"><img src="' + qrCodeDataURL + '" alt="QR Code" /></div><div class="instructions">1. Open WhatsApp on your phone<br>2. Tap Menu or Settings and select Linked Devices<br>3. Tap on Link a Device<br>4. Point your phone at this screen to scan the code<br><br>Note: The QR code refreshes automatically. If scanning fails, reset and try again.</div></div>';
    } else if (connectionStatus === 'connected') {
        content = '<div class="status"><p>Device linked successfully! The bot is now connected.</p></div>';
    } else if (connectionStatus === 'error') {
        content = '<div class="status"><p>Connection failed or device was logged out. Please reset and try again.</p><a href="/reset' + tokenSuffix(req) + '" class="reset-link">Reset Auth and Link Device</a></div>';
    } else {
        content = '<div class="status"><p>Connecting to WhatsApp...</p></div>';
    }
    res.set('Cache-Control', 'no-store');
    res.send(renderPage(content, connectionStatus !== 'connected'));
});

app.get('/status', (req, res) => {
    res.json({ status: connectionStatus });
});

// GET muestra una confirmación; el reset real se hace por POST para que no se dispare por accidente.
app.get('/reset', (req, res) => {
    if (!checkResetToken(req, res)) return;
    const content = '<div class="status"><p>This will unlink the current WhatsApp session. Continue?</p>'
        + '<form method="POST" action="/reset' + tokenSuffix(req) + '"><button type="submit" class="reset-link">Yes, reset</button></form>'
        + '<p><a href="/">Cancel</a></p></div>';
    res.send(renderPage(content, false));
});

app.post('/reset', async (req, res) => {
    if (!checkResetToken(req, res)) return;
    try {
        await resetAuth();
        res.redirect('/' + tokenSuffix(req));
    } catch (err) {
        console.error("Error al resetear la autenticación:", err);
        res.status(500).send('<h1>Reset failed</h1><p>Check the bot logs.</p>');
    }
});

process.on('unhandledRejection', (reason) => {
    console.error('Promesa rechazada sin manejar:', reason);
});
process.on('uncaughtException', (err) => {
    console.error('Excepción no capturada:', err);
});

app.listen(WEB_PORT, WEB_HOST, () => console.log(`Web app running on http://${WEB_HOST}:${WEB_PORT}`));

startBot().catch((err) => {
    console.error("Error al iniciar el bot:", err);
    scheduleReconnect();
});
