// Origins allowed to call the API from a browser.
// Exact host matches only: no wildcard.
const STATIC_ALLOWED_ORIGINS = [
    'https://napstertecgroup.vercel.app',
    'https://www.napstertec.com',
    'https://napstertec.com',
    'http://localhost:3000',
    'http://127.0.0.1:3000'
];

const CORS_ORIGIN_DENIED = 'Origin not allowed by CORS';

function buildAllowedOrigins(frontendOrigin = process.env.FRONTEND_ORIGIN) {
    const extra = String(frontendOrigin || '')
        .split(',')
        .map(origin => origin.trim())
        .filter(Boolean);
    return new Set([...STATIC_ALLOWED_ORIGINS, ...extra]);
}

function createOriginChecker(frontendOrigin) {
    const allowedOrigins = buildAllowedOrigins(frontendOrigin);
    return (origin, callback) => {
        if (!origin || allowedOrigins.has(origin)) return callback(null, true);
        const err = new Error(CORS_ORIGIN_DENIED);
        err.code = 'CORS_ORIGIN_DENIED';
        return callback(err);
    };
}

module.exports = {
    STATIC_ALLOWED_ORIGINS,
    CORS_ORIGIN_DENIED,
    buildAllowedOrigins,
    createOriginChecker
};
