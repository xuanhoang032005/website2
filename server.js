require('dotenv').config();

const http = require('http');
const { Server } = require('socket.io');
const { createApp } = require('./src/app');
const pool = require('./src/config/database');
const mail = require('./src/config/mail');
const { corsOrigin, port } = require('./src/config/runtime');
const configureChatSocket = require('./src/realtime/chat-socket');
const logger = require('./src/config/logger');
const { repairBusinessData } = require('./src/services/data-consistency');
const queue = require('./src/services/job-queue');
const { migrate } = require('./src/config/migrate');

function startServer() {
    const { app, sessionMiddleware } = createApp();
    const server = http.createServer(app);
    const io = new Server(server, {
        cors: { origin: corsOrigin, credentials: true },
        transports: ['websocket', 'polling']
    });

    configureChatSocket(io, sessionMiddleware);
    app.set('io', io);

    server.on('error', error => {
        logger.error('server_error', logger.errorFields(error));
        process.exitCode = 1;
    });

    async function shutdown(signal) {
        logger.info('server_stopping', { signal });
        await queue.stop();
        io.close();
        server.close(async () => {
            await pool.end();
            process.exit(0);
        });
    }

    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));

    let startupPhase = 'database_migration';
    server.ready = (async () => {
        await migrate();
        startupPhase = 'business_data_repair';
        await repairBusinessData(pool);
        queue.configure(pool);
        startupPhase = 'http_listener';
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, () => {
                server.removeListener('error', reject);
                resolve();
            });
        });
        queue.start();
        logger.info('server_started', { port });
        startupPhase = 'email_connection';
        await mail.testConnection();
    })().catch(async error => {
        logger.error('server_start_failed', {
            ...logger.errorFields(error),
            phase: startupPhase,
            ...(startupPhase === 'database_migration' ? {
                database_host: process.env.DB_HOST || 'localhost',
                database_port: Number(process.env.DB_PORT) || 3306,
                hint: 'Kiểm tra MySQL đang chạy và DB_HOST, DB_PORT, DB_NAME trong .env.'
            } : {})
        });
        process.exitCode = 1;
        await queue.stop();
        await pool.end();
    });

    return server;
}

// Hosting dùng Passenger có thể nạp startup file bằng require(). Vì vậy entry
// point phải tự khởi động thay vì phụ thuộc vào `require.main === module`.
let runningServer;
try {
    runningServer = startServer();
} catch (error) {
    logger.error('server_start_failed', logger.errorFields(error));
    throw error;
}

module.exports = { startServer, runningServer };
