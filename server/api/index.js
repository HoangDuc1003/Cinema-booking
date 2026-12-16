import 'dotenv/config';
// Vercel's Express preset only accepts an entry file that imports express itself.
import 'express';
import { createApp } from '../core/createApp.js';
import { logFailure } from '../core/logger.js';

const app = createApp();

process.on('unhandledRejection', (reason) => {
    logFailure('unhandled-rejection', reason);
});

process.on('uncaughtException', (error) => {
    logFailure('uncaught-exception', error);
    if (!process.env.VERCEL) process.exit(1);
});

export default app;
