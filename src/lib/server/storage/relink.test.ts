// paste#17 / #18: sign-in identity is (issuer, subject), never a numeric id
// alone. The operator (id 34 on gitlab.example) could not sign in: a
// row from the retired gitlab-old.example still held `alice.k`. And a fix
// keyed on the bare id would hand them old-instance row 34 if that id belonged
// to someone else there -- Security's fixture in #18, pinned below.
import { describe, expect, it } from 'vitest';
import { hashToken } from '../auth/token';
import { DeactivatedUserError, NotFoundError, USER_SOURCE_GITLAB, UsernameReservedError } from './index';
import { newStore } from './testutil';

const NOW = 'gitlab.example';

function owned(s: ReturnType<typeof newStore>, id: string, ownerId: string, ownerName: string) {
  const w = s.putBlob(id, 'body of ' + id);
  s.createPaste({
    id, kind: 'text', filename: id + '.txt', contentType: 'text/plain', size: w.size, language: '',
    visibility: 'private', ownerId, ownerName, createdAt: new Date(), updatedAt: null, expiresAt: null,
    blobRef: w.ref, passwordHash: '', passwordGenerated: false,
  });
}

/**
 * Two legacy rows from the old instance: 2 is the operator (`alice.k`, admin,
 * two pastes, a token); 34 is a DIFFERENT person there, also admin, with a
 * private paste and a token. The operator is 34 on the current instance.
 */
function legacy() {
  const s = newStore();
  s.upsertUser({ id: '2', username: 'alice.k', name: 'Alice', source: USER_SOURCE_GITLAB });
  s.setUserAdmin('2', true);
  owned(s, 'aaaa1111', '2', 'alice.k');
  owned(s, 'bbbb2222', '2', 'alice.k');
  s.createToken(hashToken('operator-old-token'), '2', 'laptop');

  s.upsertUser({ id: '34', username: 'someone-else', name: 'Someone Else', source: USER_SOURCE_GITLAB });
  s.setUserAdmin('34', true);
  owned(s, 'zzzz9999', '34', 'someone-else');
  s.createToken(hashToken('other-token'), '34', 'theirs');
  return s;
}

describe('signInGitLab: identity is issuer + subject (paste#17, #18)', () => {
  it('a reused numeric id from another instance is never inherited (Security #18 fixture)', () => {
    const s = legacy();
    const before34 = s.getUser('34');
    const r = s.signInGitLab(NOW, '34', { username: 'alice.k', name: 'Alice K' });

    // A new row, not legacy 34.
    expect(r).toEqual({ userId: `${NOW}:34`, created: true, movedAside: { id: '2', username: 'alice.k~2' } });
    const me = s.getUser(`${NOW}:34`);
    expect(me).toMatchObject({ username: 'alice.k', isAdmin: false });
    // Legacy 34 is untouched: profile, admin, pastes, token.
    expect(s.getUser('34')).toEqual(before34);
    expect(s.getPaste('zzzz9999').ownerId).toBe('34');
    expect(s.lookupToken(hashToken('other-token')).userId).toBe('34');
    // Legacy 2 keeps its data under a moved-aside name.
    expect(s.getUser('2').username).toBe('alice.k~2');
    expect(s.getPaste('aaaa1111').ownerId).toBe('2');
    expect(s.lookupToken(hashToken('operator-old-token')).userId).toBe('2');
  });

  it('a local account is never moved aside: the sign-in is refused and the local user is unchanged (paste#19)', () => {
    const s = newStore();
    const admin = s.ensureLocalAdmin('local-admin', 'Local Admin');
    owned(s, 'llll0000', admin.id, 'local-admin');
    s.createToken(hashToken('local-token'), admin.id, 'bootstrap');
    const before = s.getUser(admin.id);

    expect(() => s.signInGitLab(NOW, '77', { username: 'local-admin' })).toThrow(UsernameReservedError);
    expect(s.getUser(admin.id)).toEqual(before);
    expect(s.getUser(admin.id).isAdmin).toBe(true);
    expect(s.getUserByUsername('local-admin').id).toBe(admin.id);
    expect(s.getPaste('llll0000').ownerId).toBe(admin.id);
    expect(s.lookupToken(hashToken('local-token')).userId).toBe(admin.id);
    expect(() => s.getUser(`${NOW}:77`)).toThrow(NotFoundError);
  });

  it('the next sign-in of the same (issuer, subject) is the same row, updated in place', () => {
    const s = legacy();
    s.signInGitLab(NOW, '34', { username: 'alice.k' });
    const r = s.signInGitLab(NOW, '34', { username: 'alice.k', email: 'new@x' });
    expect(r).toEqual({ userId: `${NOW}:34`, created: false, movedAside: null });
    expect(s.getUser(`${NOW}:34`).email).toBe('new@x');
  });

  it('the same subject on another issuer is another person', () => {
    const s = newStore();
    s.signInGitLab(NOW, '34', { username: 'a' });
    expect(s.signInGitLab('gitlab.example.test', '34', { username: 'b' }).userId).toBe('gitlab.example.test:34');
    expect(s.getUser(`${NOW}:34`).username).toBe('a');
  });

  it('moving aside never collides with an earlier moved-aside name', () => {
    const s = legacy();
    s.upsertUser({ id: '99', username: 'alice.k~2', source: USER_SOURCE_GITLAB });
    expect(s.signInGitLab(NOW, '34', { username: 'alice.k' }).movedAside).toEqual({ id: '2', username: 'alice.k~2~2' });
  });

  it('an adopted legacy row is matched from then on, and only by its verified identity', () => {
    const s = legacy();
    s.adoptUser('2', NOW, '34');
    const r = s.signInGitLab(NOW, '34', { username: 'alice.k' });
    expect(r).toEqual({ userId: '2', created: false, movedAside: null });
    expect(s.getUser('2').isAdmin).toBe(true);
    // Legacy 34 still untouched.
    expect(s.getUser('34').username).toBe('someone-else');
  });

  it('a deactivated identity cannot sign in, and its attempt changes no row (paste#23)', () => {
    const s = legacy();
    s.signInGitLab(NOW, '1', { username: 'alice.k' });
    s.setUserActive(`${NOW}:1`, false);
    s.adoptUser('2', NOW, '34');
    s.signInGitLab(NOW, '34', { username: 'alice.k' });
    const before = [s.getUser(`${NOW}:1`), s.getUser('2')];
    expect(() => s.signInGitLab(NOW, '1', { username: 'alice.k' })).toThrow(DeactivatedUserError);
    expect([s.getUser(`${NOW}:1`), s.getUser('2')]).toEqual(before);
    // Reactivated, it signs in again as before.
    s.setUserActive(`${NOW}:1`, true);
    expect(s.signInGitLab(NOW, '1', { username: 'root' }).userId).toBe(`${NOW}:1`);
  });

  it('adoptUser refuses, changing nothing: unknown row, local user, already adopted, identity taken', () => {
    const s = legacy();
    expect(() => s.adoptUser('404', NOW, '1')).toThrow(NotFoundError);
    expect(() => s.adoptUser('local:local-admin', NOW, '1')).toThrow(/local user/);
    s.adoptUser('2', NOW, '34');
    expect(() => s.adoptUser('2', NOW, '35')).toThrow(/already has an identity/);
    expect(() => s.adoptUser('34', NOW, '34')).toThrow(/already user 2/);
    expect(s.signInGitLab(NOW, '35', { username: 'x' }).userId).toBe(`${NOW}:35`);
  });
});

describe('relinkUser (paste-admin relink-user)', () => {
  it('after the operator signed in: joins the legacy row into the current identity', () => {
    const s = legacy();
    s.signInGitLab(NOW, '34', { username: 'alice.k' });
    owned(s, 'cccc3333', `${NOW}:34`, 'alice.k');

    expect(s.relinkUser('2', `${NOW}:34`, 'alice.k')).toEqual({ pastes: 2, tokens: 1, dryRun: false });
    expect(s.getUser(`${NOW}:34`)).toMatchObject({ username: 'alice.k', isAdmin: true });
    expect(() => s.getUser('2')).toThrow(NotFoundError);
    for (const id of ['aaaa1111', 'bbbb2222', 'cccc3333']) expect(s.getPaste(id)).toMatchObject({ ownerId: `${NOW}:34`, ownerName: 'alice.k' });
    expect(s.lookupToken(hashToken('operator-old-token')).userId).toBe(`${NOW}:34`);
    // Legacy 34 is a different person and is not part of it.
    expect(s.getUser('34').username).toBe('someone-else');
    expect(s.getPaste('zzzz9999').ownerId).toBe('34');
    // And the next sign-in is the joined row.
    expect(s.signInGitLab(NOW, '34', { username: 'alice.k' })).toEqual({ userId: `${NOW}:34`, created: false, movedAside: null });
  });

  it('refuses a destination without a verified identity, changing nothing (paste#20)', () => {
    const s = legacy();
    const snapshot = () => ({
      u2: s.getUser('2'), u34: s.getUser('34'),
      pastes: ['aaaa1111', 'bbbb2222', 'zzzz9999'].map((id) => s.getPaste(id).ownerId),
      tokens: ['operator-old-token', 'other-token'].map((t) => s.lookupToken(hashToken(t)).userId),
    });
    const before = snapshot();
    expect(() => s.relinkUser('2', '34', 'alice.k')).toThrow(/no verified GitLab identity/);
    expect(() => s.relinkUser('2', '34', 'alice.k', { dryRun: true })).toThrow(/no verified GitLab identity/);
    expect(snapshot()).toEqual(before);
  });

  it('an adopted legacy row with a numeric id is a valid destination', () => {
    const s = legacy();
    s.upsertUser({ id: '7', username: 'alice.k.now', source: USER_SOURCE_GITLAB });
    s.adoptUser('7', NOW, '34');
    expect(s.relinkUser('2', '7', 'alice.k')).toEqual({ pastes: 2, tokens: 1, dryRun: false });
    expect(s.getPaste('aaaa1111').ownerId).toBe('7');
    expect(s.signInGitLab(NOW, '34', { username: 'alice.k' })).toEqual({ userId: '7', created: false, movedAside: null });
  });

  it('a dry run reports the same counts and changes nothing', () => {
    const s = legacy();
    s.signInGitLab(NOW, '34', { username: 'alice.k' });
    expect(s.relinkUser('2', `${NOW}:34`, 'alice.k', { dryRun: true })).toEqual({ pastes: 2, tokens: 1, dryRun: true });
    expect(s.getUser('2').username).toBe('alice.k~2');
    expect(s.getUser(`${NOW}:34`).isAdmin).toBe(false);
    expect(s.getPaste('aaaa1111').ownerId).toBe('2');
    expect(s.lookupToken(hashToken('operator-old-token')).userId).toBe('2');
  });

  it('refuses, changing nothing: same id, a local user, unknown rows, a third user\'s username', () => {
    const s = legacy();
    s.signInGitLab(NOW, '34', { username: 'alice.k' });
    expect(() => s.relinkUser('2', '2', 'alice.k')).toThrow(/same user/);
    expect(() => s.relinkUser('local:local-admin', `${NOW}:34`, 'alice.k')).toThrow(/local user/);
    expect(() => s.relinkUser('404', `${NOW}:34`, 'alice.k')).toThrow(NotFoundError);
    // The target must exist: the person signs in first.
    expect(() => s.relinkUser('2', `${NOW}:99`, 'alice.k')).toThrow(NotFoundError);
    expect(() => s.relinkUser('2', `${NOW}:34`, 'someone-else')).toThrow(/third user/);
    expect(s.getUser('2').username).toBe('alice.k~2');
    expect(s.getPaste('aaaa1111').ownerId).toBe('2');
  });
});
