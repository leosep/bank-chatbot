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
    res.status(403).send(renderPage(cardHeader('err', 'Acceso denegado')
        + '<div class="card-body"><p class="lead">Falta el token de autorización para esta acción.</p></div>', false));
    return false;
}

function renderPage(content, autoRefresh, title = 'Conexión WhatsApp') {
    return `<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    ${autoRefresh ? '<meta http-equiv="refresh" content="5">' : ''}
    <title>${title} · Banco</title>
    <style>
        *, *::before, *::after { box-sizing: border-box; }
        body {
            font-family: "Segoe UI", system-ui, -apple-system, Roboto, Arial, sans-serif;
            font-size: 14px;
            background: #f7f9fc;
            color: #1b2430;
            margin: 0;
            min-height: 100vh;
            display: grid;
            place-items: center;
            padding: 24px;
        }
        .card {
            background: #fff;
            border: 1px solid #e3e8ef;
            border-radius: 6px;
            box-shadow: 0 1px 2px rgba(16, 24, 40, 0.06);
            width: 100%;
            max-width: 460px;
        }
        .card-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 14px 18px;
            border-bottom: 1px solid #e3e8ef;
        }
        .card-header h1 { font-size: 15px; font-weight: 600; margin: 0; }
        .card-body { padding: 24px 18px; text-align: center; }
        .badge {
            display: inline-flex; align-items: center; gap: 6px;
            padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 600;
        }
        .badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
        .badge.ok { background: #e3f4ea; color: #237a4b; }
        .badge.wait { background: #fdf3e1; color: #b7791f; }
        .badge.info { background: #e7f0fc; color: #1f5fbf; }
        .badge.err { background: #fdecea; color: #b42318; }
        .lead { margin: 0 0 16px; color: #3d4a5c; }
        .qr-code img { width: 100%; max-width: 240px; height: auto; border: 1px solid #e3e8ef; border-radius: 6px; padding: 8px; }
        ol.steps { text-align: left; color: #5b6879; margin: 16px auto 0; padding-left: 20px; max-width: 340px; line-height: 1.7; }
        .note { color: #7a8699; font-size: 12px; margin-top: 12px; }
        .btn {
            display: inline-flex; align-items: center; justify-content: center;
            height: 36px; padding: 0 16px; border-radius: 6px; border: 1px solid transparent;
            font: inherit; font-weight: 600; cursor: pointer; text-decoration: none;
            background: #1f5fbf; color: #fff;
        }
        .btn:hover { background: #1a4078; }
        .btn.secondary { background: #fff; color: #3d4a5c; border-color: #cfd6e0; }
        .btn.secondary:hover { background: #f1f4f8; }
        .btn.danger { background: #b42318; }
        .btn.danger:hover { background: #8f1c13; }
        .actions { display: flex; gap: 10px; justify-content: center; margin-top: 16px; }
        .spinner {
            width: 28px; height: 28px; margin: 0 auto 12px; border-radius: 50%;
            border: 3px solid #e3e8ef; border-top-color: #1f5fbf; animation: spin 1s linear infinite;
        }
        @keyframes spin { to { transform: rotate(360deg); } }
    </style>
</head>
<body>
    <div class="card">
        ${content}
    </div>
</body>
</html>`;
}

function cardHeader(badgeClass, badgeText) {
    return `<div class="card-header"><h1>Dispositivo de WhatsApp</h1><span class="badge ${badgeClass}">${badgeText}</span></div>`;
}

const tokenSuffix = (req) => (RESET_TOKEN && req.query.token ? `?token=${encodeURIComponent(req.query.token)}` : '');

app.get('/', (req, res) => {
    let content;
    if (connectionStatus === 'qr' && qrCodeDataURL) {
        content = cardHeader('wait', 'Esperando vinculación')
            + '<div class="card-body"><p class="lead">Escanea este código para vincular el número del bot.</p>'
            + '<div class="qr-code"><img src="' + qrCodeDataURL + '" alt="Código QR de vinculación" /></div>'
            + '<ol class="steps"><li>Abre WhatsApp en el teléfono del bot.</li><li>Ve a <strong>Configuración › Dispositivos vinculados</strong>.</li>'
            + '<li>Toca <strong>Vincular un dispositivo</strong>.</li><li>Apunta la cámara a este código.</li></ol>'
            + '<p class="note">El código se renueva automáticamente cada pocos segundos.</p></div>';
    } else if (connectionStatus === 'connected') {
        content = cardHeader('ok', 'Conectado')
            + '<div class="card-body"><p class="lead">El dispositivo está vinculado y el asistente está respondiendo mensajes.</p>'
            + '<div class="actions"><a href="/reset' + tokenSuffix(req) + '" class="btn secondary">Desvincular dispositivo</a></div></div>';
    } else if (connectionStatus === 'error') {
        content = cardHeader('err', 'Desconectado')
            + '<div class="card-body"><p class="lead">La sesión se cerró desde el teléfono o la conexión falló. Vuelve a vincular el dispositivo.</p>'
            + '<div class="actions"><a href="/reset' + tokenSuffix(req) + '" class="btn">Vincular de nuevo</a></div></div>';
    } else {
        content = cardHeader('info', 'Conectando')
            + '<div class="card-body"><div class="spinner"></div><p class="lead">Conectando con WhatsApp...</p></div>';
    }
    res.set('Cache-Control', 'no-store');
    res.send(renderPage(content, connectionStatus !== 'connected'));
});

app.get('/status', (req, res) => {
    // Lectura pública del estado para el portal de agentes (no expone datos sensibles).
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'no-store');
    res.json({ status: connectionStatus });
});

// GET muestra una confirmación; el reset real se hace por POST para que no se dispare por accidente.
app.get('/reset', (req, res) => {
    if (!checkResetToken(req, res)) return;
    const content = cardHeader('wait', 'Confirmación')
        + '<div class="card-body"><p class="lead">Se cerrará la sesión actual de WhatsApp y el bot dejará de responder hasta que vuelvas a escanear el código QR. ¿Deseas continuar?</p>'
        + '<form method="POST" action="/reset' + tokenSuffix(req) + '" class="actions">'
        + '<a href="/' + tokenSuffix(req) + '" class="btn secondary">Cancelar</a>'
        + '<button type="submit" class="btn danger">Sí, desvincular</button></form></div>';
    res.send(renderPage(content, false, 'Desvincular dispositivo'));
});

app.post('/reset', async (req, res) => {
    if (!checkResetToken(req, res)) return;
    try {
        await resetAuth();
        res.redirect('/' + tokenSuffix(req));
    } catch (err) {
        console.error("Error al resetear la autenticación:", err);
        res.status(500).send(renderPage(cardHeader('err', 'Error')
            + '<div class="card-body"><p class="lead">No se pudo desvincular el dispositivo. Revisa los registros del bot.</p></div>', false));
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
