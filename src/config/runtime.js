const isProduction = process.env.NODE_ENV === 'production';
const port = Number.parseInt(process.env.PORT, 10) || 3000;
const SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

function allowedOrigins() {
    return String(process.env.CORS_ORIGINS || process.env.SITE_URL || '')
        .split(',')
        .map(origin => origin.trim().replace(/\/$/, ''))
        .filter(Boolean);
}

function corsOrigin(origin, callback) {
    const origins = allowedOrigins();
    if (!origin || !isProduction || origins.includes(origin.replace(/\/$/, ''))) {
        return callback(null, true);
    }
    const error = new Error('Origin không được phép truy cập!');
    error.status = 403;
    callback(error);
}

function sessionOptions(store) {
    if (isProduction && (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32)) {
        throw new Error('SESSION_SECRET phải có ít nhất 32 ký tự khi chạy production.');
    }
    return {
        secret: process.env.SESSION_SECRET || 'development-only-secret',
        name: 'ats.sid',
        store,
        resave: false,
        // Refresh the server-side expiry on activity while keeping the browser
        // cookie session-only, so closing Chrome requires a new login.
        rolling: true,
        saveUninitialized: false,
        cookie: {
            httpOnly: true,
            secure: isProduction,
            sameSite: 'lax'
        }
    };
}

module.exports = { isProduction, port, allowedOrigins, corsOrigin, sessionOptions, SESSION_IDLE_TIMEOUT_MS };
