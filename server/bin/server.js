// Local and container entry point. Vercel imports api/index.js directly and
// would treat a root-level server.js as its entry, so this lives in bin/. It
// is never run there, so the app itself must not call listen().
import 'dotenv/config';
import mongoose from 'mongoose';
import app from '../api/index.js';
import { getRedisClient } from '../configs/redis.js';

const port = Number(process.env.PORT) || 3000;
const SHUTDOWN_TIMEOUT_MS = 10_000;

const server = app.listen(port, () => {
    console.log(`[Server] http://127.0.0.1:${port}`);
});

// Stop taking new connections, let in-flight requests finish (a booking
// transaction must not be cut in half), then close the database and Redis.
const shutdown = (signal) => {
    console.log(JSON.stringify({ event: 'shutdown-started', signal }));
    setTimeout(() => {
        console.error(JSON.stringify({ event: 'shutdown-timeout', timeoutMs: SHUTDOWN_TIMEOUT_MS }));
        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();

    server.close(async () => {
        const redis = getRedisClient();
        const results = await Promise.allSettled([
            mongoose.disconnect(),
            redis?.isOpen ? redis.quit() : null,
        ]);
        const failed = results.filter((result) => result.status === 'rejected');
        console.log(JSON.stringify({ event: 'shutdown-complete', failedClosures: failed.length }));
        process.exit(failed.length ? 1 : 0);
    });
};

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
