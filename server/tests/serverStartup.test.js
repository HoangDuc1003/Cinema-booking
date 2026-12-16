import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';

const execFileAsync = promisify(execFile);
const serverEntryUrl = new URL('../api/index.js', import.meta.url).href;

test('Vercel serverless entrypoint imports without local secrets', async (t) => {
    // Use an empty working directory so dotenv cannot load a developer's local secrets.
    const workingDirectory = await mkdtemp(path.join(tmpdir(), 'nitrocine-startup-'));
    t.after(() => rm(workingDirectory, { recursive: true, force: true }));

    const env = {
        ...process.env,
        VERCEL: '1',
        NODE_ENV: 'test',
        CLIENT_URL: 'https://nitrocine.vercel.app/',
        CORS_ALLOWED_ORIGINS: '',
        REDIS_URL: '',
        MONGODB_URI: '',
        CLERK_SECRET_KEY: '',
        CLERK_PUBLISHABLE_KEY: '',
        INNGEST_EVENT_KEY: '',
        INNGEST_SIGNING_KEY: '',
    };

    const script = `
        import(${JSON.stringify(serverEntryUrl)})
            .then(({ default: app }) => {
                if (typeof app !== 'function') {
                    throw new Error('Express app was not exported');
                }
                process.stdout.write('SERVERLESS_ENTRY_OK');
                process.exit(0);
            })
            .catch((error) => {
                console.error(error?.stack || error);
                process.exit(1);
            });
    `;

    const { stdout, stderr } = await execFileAsync(
        process.execPath,
        ['--input-type=module', '--eval', script],
        { cwd: workingDirectory, env, timeout: 30_000 },
    );

    assert.match(stdout, /SERVERLESS_ENTRY_OK/);
    assert.doesNotMatch(stderr, /SyntaxError|Identifier .* has already been declared/);
});

test('a port that is already taken fails the start instead of reporting a running server', async (t) => {
    const workingDirectory = await mkdtemp(path.join(tmpdir(), 'nitrocine-port-'));
    const occupied = createServer();
    await new Promise((resolve) => { occupied.listen(0, resolve); });
    t.after(async () => {
        occupied.close();
        await rm(workingDirectory, { recursive: true, force: true });
    });
    const env = {
        ...process.env, NODE_ENV: 'test', VERCEL: '', PORT: String(occupied.address().port),
        REDIS_URL: '', MONGODB_URI: '', CLERK_SECRET_KEY: '', CLERK_PUBLISHABLE_KEY: '',
    };
    const entry = fileURLToPath(new URL('../bin/server.js', import.meta.url));
    const started = await execFileAsync(process.execPath, [entry], { cwd: workingDirectory, env, timeout: 30_000 })
        .then((output) => ({ code: 0, ...output }), (error) => error);
    assert.equal(started.code, 1);
    assert.match(started.stderr, /EADDRINUSE/);
    assert.doesNotMatch(started.stdout, /\[Server\]/);
});
