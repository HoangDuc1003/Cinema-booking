import 'dotenv/config';
// Vercel's Express preset only accepts an entry file that imports express itself.
import 'express';
import { createApp } from '../core/createApp.js';

process.on('unhandledRejection', (reason) => {
    console.error('[Unhandled rejection]', reason);
});

process.on('uncaughtException', (error) => {
    console.error('[Uncaught exception]', error);
    if (!process.env.VERCEL) process.exit(1);
});

const app = createApp();

export default app;
