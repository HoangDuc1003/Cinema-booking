import assert from 'node:assert/strict';
import test from 'node:test';
import { createUserProfileHandlers } from '../controllers/userController.js';

const response = () => {
  const state = { status: 200, body: null };
  return {
    state,
    status(code) { state.status = code; return this; },
    json(body) { state.body = body; return this; },
  };
};

test('profile controller rejects requests without an authenticated Clerk user', async () => {
  const { getProfiles } = createUserProfileHandlers({ users: {} });
  const res = response();
  await getProfiles({ auth: () => ({ userId: null }) }, res);
  assert.equal(res.state.status, 401);
  assert.equal(res.state.body.success, false);
});

test('a profile write cannot restore an admin role revoked while it was running', async () => {
  // Clerk deep-merges updateUserMetadata, so whatever is sent back overwrites the current value.
  let stored = { role: 'admin', favorites: ['1'], nitrocineProfiles: [{ id: 'p1', name: 'An', avatarId: 'nitro-red' }] };
  const { updateProfile } = createUserProfileHandlers({
    users: {
      getUser: async () => {
        const snapshot = { fullName: 'Nitro User', privateMetadata: structuredClone(stored) };
        stored = { ...stored, role: undefined, favorites: ['1', '2'] };
        return snapshot;
      },
      updateUserMetadata: async (_userId, { privateMetadata }) => { stored = { ...stored, ...privateMetadata }; },
    },
  });
  const res = response();
  await updateProfile({ auth: () => ({ userId: 'user' }), body: { name: 'Binh' }, params: { profileId: 'p1' } }, res);
  assert.equal(res.state.status, 200);
  assert.equal(stored.nitrocineProfiles[0].name, 'Binh');
  assert.equal(stored.role, undefined);
  assert.deepEqual(stored.favorites, ['1', '2']);
});

test('profile writes use authenticated identity and preserve favorites and unrelated private metadata', async () => {
  const calls = { getUserId: '', updateUserId: '', metadata: null };
  const existing = { favorites: ['historical-movie'], role: 'member', unrelated: { safe: true } };
  const { createProfile } = createUserProfileHandlers({
    users: {
      getUser: async (userId) => {
        calls.getUserId = userId;
        return {
          fullName: 'Nitro User',
          privateMetadata: existing,
        };
      },
      updateUserMetadata: async (userId, input) => {
        calls.updateUserId = userId;
        // Same merge as Clerk: keys that are not sent keep their value.
        calls.metadata = { ...existing, ...input.privateMetadata };
      },
    },
  });

  const res = response();
  await createProfile({
    auth: () => ({ userId: 'authenticated-user' }),
    body: { name: 'An', avatarId: 'nitro-blue' },
    params: { userId: 'attacker-controlled-user' },
  }, res);

  assert.equal(res.state.status, 201);
  assert.equal(calls.getUserId, 'authenticated-user');
  assert.equal(calls.updateUserId, 'authenticated-user');
  assert.deepEqual(calls.metadata.favorites, ['historical-movie']);
  assert.equal(calls.metadata.role, 'member');
  assert.deepEqual(calls.metadata.unrelated, { safe: true });
  assert.equal(calls.metadata.nitrocineProfiles.length, 1);
  assert.deepEqual(Object.keys(res.state.body.profile).sort(), ['avatarId', 'id', 'isKids', 'name']);
});
