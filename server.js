require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');
const speech = require('@google-cloud/speech');
const { Translate } = require('@google-cloud/translate').v2;
const helmet = require('helmet');

const basicAuth = require('express-basic-auth');

const app = express();
app.use(helmet({ contentSecurityPolicy: false })); // Use helmet but allow inline styles/scripts
const server = http.createServer(app);

// Same-origin only unless ALLOWED_ORIGINS lists extra hosts (comma separated).
// Note this is a browser-side restriction only — the real gate is the admin
// token checked in the io.use() middleware below.
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
  : false;

const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    credentials: true,
  }
});

// Protect /admin and /admin.html
if (!process.env.ADMIN_PASSWORD) {
  console.error("CRITICAL ERROR: ADMIN_PASSWORD is not set in environment variables. Refusing to start in insecure mode.");
  process.exit(1);
}
const authMiddleware = basicAuth({
  users: { [process.env.ADMIN_USERNAME || 'admin']: process.env.ADMIN_PASSWORD },
  challenge: true,
  unauthorizedResponse: 'Unauthorized'
});

// Signing key for the socket tokens handed to authenticated admins. Without a
// fixed SESSION_SECRET every restart invalidates open admin pages.
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) {
  console.warn('WARNING: SESSION_SECRET is not set. Using a random one - open admin pages must be reloaded after each restart.');
}

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function mintAdminToken() {
  const expiresAt = String(Date.now() + TOKEN_TTL_MS);
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(expiresAt).digest('hex');
  return `${expiresAt}.${signature}`;
}

function verifyAdminToken(token) {
  if (typeof token !== 'string') return false;
  const [expiresAt, signature] = token.split('.');
  if (!expiresAt || !signature) return false;

  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(expiresAt).digest('hex');
  const given = Buffer.from(signature, 'hex');
  const wanted = Buffer.from(expected, 'hex');
  if (given.length !== wanted.length) return false;
  if (!crypto.timingSafeEqual(given, wanted)) return false;

  return Number(expiresAt) > Date.now();
}

// admin.html lives outside the public directory, so it is only ever reachable
// through these authenticated routes. Each request gets a freshly signed token
// injected, which is what the browser then presents on the socket handshake.
const ADMIN_PAGE = path.join(__dirname, 'admin.html');
function serveAdminPage(req, res) {
  fs.readFile(ADMIN_PAGE, 'utf8', (err, html) => {
    if (err) {
      console.error('Could not read admin.html:', err.message);
      return res.status(500).send('Could not load the admin page.');
    }
    res.set('Cache-Control', 'no-store');
    res.type('html').send(html.replace('{{ADMIN_TOKEN}}', mintAdminToken()));
  });
}
app.get('/admin', authMiddleware, serveAdminPage);
app.get('/admin.html', authMiddleware, serveAdminPage);

// Redirect / to /display.html
app.get('/', (req, res) => {
  res.redirect('/display.html');
});

// Only ./public is web-accessible. Secrets (.env, google-key.json) and server
// source stay outside it and can never be fetched over HTTP.
app.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'deny' }));

// Initialize Google Cloud Clients
let speechClient;
let translateClient;

try {
  let credentials = undefined;
  if (process.env.GOOGLE_CREDENTIALS) {
    credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS);
    speechClient = new speech.SpeechClient({ credentials });
    translateClient = new Translate({ credentials });
    console.log('Google Cloud clients initialized using GOOGLE_CREDENTIALS JSON string.');
  } else {
    // Automatically uses process.env.GOOGLE_APPLICATION_CREDENTIALS
    speechClient = new speech.SpeechClient();
    translateClient = new Translate();
    console.log('Google Cloud clients initialized using GOOGLE_APPLICATION_CREDENTIALS path.');
  }
} catch (error) {
  console.error('Error initializing Google Cloud clients:', error.message);
}

const encoding = 'LINEAR16';
const DEFAULT_SAMPLE_RATE = 16000;
const MIN_SAMPLE_RATE = 8000;
const MAX_SAMPLE_RATE = 48000;
const INTERIM_TRANSLATE_MS = 1500;

// Google caps a single streamingRecognize call at ~305 s. Rotate well before
// that so the changeover is ours to schedule rather than an error to recover
// from. Audio since the last final result is replayed into the fresh stream so
// a sentence spoken across the boundary is not lost.
const STREAM_ROTATE_MS = Number(process.env.STREAM_ROTATE_MS) || 4 * 60 * 1000;
const REPLAY_LIMIT_SECONDS = 10;

// Browsers are free to ignore a requested AudioContext sample rate - Safari
// routinely hands back 44100 or 48000 - so the client reports what it actually
// got. Audio labelled with the wrong rate is not rejected by Google, it is
// transcribed into confident nonsense, so the value is checked before use.
function resolveSampleRate(reported) {
  const rate = Math.round(Number(reported));
  if (!Number.isFinite(rate) || rate < MIN_SAMPLE_RATE || rate > MAX_SAMPLE_RATE) {
    return null;
  }
  return rate;
}

// Every socket may listen to subtitles, but only a socket carrying a valid
// admin token may spend money on the Google APIs.
io.use((socket, next) => {
  socket.data.isAdmin = verifyAdminToken(socket.handshake.auth && socket.handshake.auth.token);
  next();
});

io.on('connection', (socket) => {
  console.log(`Client connected: ${socket.id} (${socket.data.isAdmin ? 'admin' : 'viewer'})`);

  let recognizeStream = null;
  let rotateTimer = null;
  let replayChunks = [];   // audio since the last final result
  let replayBytes = 0;
  let failureCount = 0;
  let lastFailureAt = 0;
  let translationSeq = 0;
  let lastEmittedTranslationSeq = 0;
  let lastInterimTranslationAt = 0;
  let activeSampleRate = DEFAULT_SAMPLE_RATE;

  socket.on('startGoogleCloudStream', (config) => {
    if (!socket.data.isAdmin) {
      console.warn(`Rejected startGoogleCloudStream from unauthorized socket ${socket.id}`);
      socket.emit('serverError', 'Not authorized to start a stream. Reload /admin.html and sign in again.');
      return;
    }
    const reported = config && config.sampleRate;
    const resolved = resolveSampleRate(reported);
    if (resolved === null && reported !== undefined) {
      console.warn(`Client reported an unusable sample rate (${reported}); falling back to ${DEFAULT_SAMPLE_RATE} Hz.`);
    }
    activeSampleRate = resolved === null ? DEFAULT_SAMPLE_RATE : resolved;

    console.log(`Starting stream: mode=${config && config.mode}, sampleRate=${activeSampleRate} Hz`);
    socket.streamConfig = config;
    replayChunks = [];
    replayBytes = 0;
    failureCount = 0;
    startStream();
  });

  // Tear down the current stream without letting its trailing results through,
  // so a rotation cannot emit the same phrase twice.
  function closeStream() {
    clearTimeout(rotateTimer);
    rotateTimer = null;
    const stream = recognizeStream;
    recognizeStream = null;
    if (!stream) return;
    stream.removeAllListeners('data');
    stream.removeAllListeners('error');
    stream.removeAllListeners('end');
    // A duplex with no 'error' listener throws on the next error event, so the
    // retired stream keeps a no-op one until it finishes closing.
    stream.on('error', (err) => {
      console.log('Ignoring error from retired recognize stream:', err.message);
    });
    try {
      stream.end();
    } catch (err) {
      console.error('Error closing recognize stream:', err.message);
    }
  }

  // Planned changeover before Google's duration limit. Synchronous, so no audio
  // chunk can arrive between the old stream closing and the new one opening.
  function rotateStream() {
    if (!socket.streamConfig) return;
    console.log(`Rotating recognize stream before the duration limit (replaying ${replayChunks.length} chunks).`);
    closeStream();
    startStream({ replay: true });
  }

  function startStream(options = {}) {
    if (!socket.streamConfig || !speechClient) return;

    const languageCode = socket.streamConfig.mode === 'th-en' ? 'th-TH' : 'en-US';
    const targetLang = socket.streamConfig.mode === 'th-en' ? 'en' : 'th';

    const request = {
      config: {
        encoding: encoding,
        sampleRateHertz: activeSampleRate,
        languageCode: languageCode,
        enableAutomaticPunctuation: true,
      },
      interimResults: true,
    };

    try {
        recognizeStream = speechClient
          .streamingRecognize(request)
          .on('error', (err) => {
            console.error('Speech-to-Text API Error:', err.message);
            recognizeStream = null;
          })
          .on('end', () => {
            recognizeStream = null;
          })
          .on('data', async (data) => {
            if (data.results[0] && data.results[0].alternatives[0]) {
              const text = data.results[0].alternatives[0].transcript;
              const isFinal = data.results[0].isFinal;

              failureCount = 0; // the stream is demonstrably working

              if (isFinal) {
                // This phrase is committed, so nothing before it needs replaying.
                replayChunks = [];
                replayBytes = 0;
              }

              io.emit('speechData', { text, isFinal });

              // Interim results are translated at most this often - each call is
              // billed per character.
              if (!isFinal) {
                const now = Date.now();
                if (now - lastInterimTranslationAt < INTERIM_TRANSLATE_MS) return;
                lastInterimTranslationAt = now;
              }

              // These translate() calls overlap and do not necessarily resolve in
              // the order they were made, so each carries a sequence number and a
              // result that a newer one has already overtaken is dropped. Without
              // this a slow interim lands after the final and rolls the subtitle
              // backwards to a half-finished sentence.
              const seq = ++translationSeq;
              try {
                const [translation] = await translateClient.translate(text, targetLang);
                if (seq < lastEmittedTranslationSeq) {
                  console.log(`Discarding out-of-order translation #${seq} (already at #${lastEmittedTranslationSeq}).`);
                  return;
                }
                lastEmittedTranslationSeq = seq;
                io.emit('translationData', { original: text, translation: translation, isFinal });
              } catch (translationError) {
                console.error(`Translation error (${isFinal ? 'final' : 'interim'}):`, translationError.message);
              }
            }
          });

        if (options.replay && replayChunks.length) {
          for (const chunk of replayChunks) {
            recognizeStream.write(chunk);
          }
        }

        rotateTimer = setTimeout(rotateStream, STREAM_ROTATE_MS);
    } catch (err) {
        console.error('Stream initialization error:', err);
        recognizeStream = null;
    }
  }

  socket.on('binaryData', (data) => {
    if (!socket.data.isAdmin) return; // silent: startGoogleCloudStream already reported the rejection
    if (!socket.streamConfig) return;

    const chunk = Buffer.from(data);

    // Safety net for an unplanned drop (API error), as opposed to our own
    // scheduled rotation. Backs off so a hard failure is not retried forever.
    if (!recognizeStream) {
      const now = Date.now();
      if (now - lastFailureAt > 10000) failureCount = 0;
      lastFailureAt = now;
      failureCount++;

      if (failureCount > 5) {
        console.error('Speech-to-Text keeps dropping. Giving up on this socket.');
        socket.emit('serverError', 'Connection to Google Cloud failed repeatedly. Please check the API credentials.');
        socket.streamConfig = null;
        closeStream();
        return;
      }

      console.log(`Recovering recognize stream after an unexpected end (attempt ${failureCount}).`);
      startStream({ replay: true });
    }

    if (recognizeStream) {
      recognizeStream.write(chunk);
    }

    // Remember it, so a rotation can bridge whatever is mid-sentence. The cap is
    // expressed in seconds of audio, so it holds at any sample rate.
    const replayLimitBytes = activeSampleRate * 2 * REPLAY_LIMIT_SECONDS;
    replayChunks.push(chunk);
    replayBytes += chunk.length;
    while (replayBytes > replayLimitBytes && replayChunks.length > 1) {
      replayBytes -= replayChunks.shift().length;
    }
  });

  socket.on('endGoogleCloudStream', () => {
    console.log('Ending stream.');
    socket.streamConfig = null;
    replayChunks = [];
    replayBytes = 0;
    closeStream();
  });

  socket.on('disconnect', () => {
    console.log('Client disconnected:', socket.id);
    socket.streamConfig = null;
    replayChunks = [];
    replayBytes = 0;
    closeStream();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
  console.log(`Open http://localhost:${PORT} in your browser`);
});

// Global Error Handlers for Stability
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});
