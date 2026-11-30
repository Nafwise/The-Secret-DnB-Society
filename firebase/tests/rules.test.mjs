// Tests for the database security rules and the shared ticket logic.
// Run with `npm test` in this folder: it starts the local Firestore emulator, so nothing touches the real database.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import * as F from 'firebase/firestore';
import { issueTickets, scanTicket, parseScannedCode, ticketLink, makeTicketCode, formatCode } from '../../js/tickets-core.mjs';

const fs = {
  doc: F.doc,
  collection: F.collection,
  runTransaction: F.runTransaction,
  serverTimestamp: F.serverTimestamp,
  addDoc: F.addDoc,
  writeBatch: F.writeBatch
};
const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

const SEED = 'ABCD2345EFGH6789';
const SEED_SECOND = 'WXYZ2345EFGH6789';
const ADMIN = { uid: 'admin1', name: 'Motze' };
const DAVE = { uid: 'bouncer1', name: 'Dave' };
const SAM = { uid: 'bouncer2', name: 'Sam' };
const GOOGLE_MOTZE = { email: 'motze@example.com', email_verified: true };

let env;
const dbFor = (uid, token) => (uid ? env.authenticatedContext(uid, token).firestore() : env.unauthenticatedContext().firestore());

const doorRecord = (fields = {}) => ({ eventId: 'evt_1', eventTitle: 'Rise of Aquarians', holderName: 'Jo Bloggs', status: 'valid', issuedAt: F.Timestamp.now(), ...fields });
const privateRecord = (fields = {}) => ({ email: 'jo@example.com', paymentRef: 'pi_test_1', issuedBy: 'admin1', issuedByName: 'Motze', issuedAt: F.Timestamp.now(), ...fields });

async function cancel(db, code, me, reason = 'Refunded') {
  const batch = F.writeBatch(db);
  batch.update(F.doc(db, 'tickets', code), { status: 'void', voidedAt: F.serverTimestamp(), voidedBy: me.uid });
  batch.update(F.doc(db, 'ticketPrivate', code), { voidReason: reason });
  await batch.commit();
}

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-tsdnbs',
    firestore: { rules: readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8') }
  });
});

after(async () => {
  await env?.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await F.setDoc(F.doc(db, 'staff/admin1'), { role: 'admin', name: 'Motze' });
    await F.setDoc(F.doc(db, 'staff/bouncer1'), { role: 'bouncer', name: 'Dave' });
    await F.setDoc(F.doc(db, 'staff/bouncer2'), { role: 'bouncer', name: 'Sam' });
    await F.setDoc(F.doc(db, 'staff/staff1'), { role: 'staff', name: 'Editor' });
    for (const code of [SEED, SEED_SECOND]) {
      await F.setDoc(F.doc(db, 'tickets', code), doorRecord(code === SEED_SECOND ? { holderName: 'Second' } : {}));
      await F.setDoc(F.doc(db, 'ticketPrivate', code), privateRecord());
    }
  });
});

describe('ticket codes', () => {
  test('codes are 16 characters and survive the round trip through a link', () => {
    const code = makeTicketCode(randomBytes);
    assert.match(code, /^[0-9A-HJKMNP-TV-Z]{16}$/);
    const link = ticketLink('https://nafwise.github.io/The-Secret-DnB-Society/', code, 'Rise of Aquarians');
    assert.equal(parseScannedCode(link), code);
    assert.equal(parseScannedCode(formatCode(code).toLowerCase()), code);
  });

  test('anything that is not one of our codes is rejected', () => {
    for (const junk of ['', 'hello', 'mock-ticket-0', 'constructor', '__proto__', 'https://example.com/?t=SHORT', 'ABCD2345EFGH678U']) {
      assert.equal(parseScannedCode(junk), null, junk);
    }
  });
});

describe('RSVPs', () => {
  const rsvp = (fields = {}) => ({ eventId: 'evt_1', eventTitle: 'Rise of Aquarians', name: 'Sam', phone: '+44 7700 900000', createdAt: F.serverTimestamp(), status: 'new', ...fields });

  test('a visitor can send an RSVP', async () => {
    await assertSucceeds(F.addDoc(F.collection(dbFor(null), 'rsvps'), rsvp()));
  });

  test('a visitor cannot read RSVPs', async () => {
    await assertFails(F.getDocs(F.collection(dbFor(null), 'rsvps')));
  });

  test('a bad phone number, a made-up time or extra fields are refused', async () => {
    const db = dbFor(null);
    await assertFails(F.addDoc(F.collection(db, 'rsvps'), rsvp({ phone: 'call me maybe' })));
    await assertFails(F.addDoc(F.collection(db, 'rsvps'), rsvp({ createdAt: F.Timestamp.fromDate(new Date('2020-01-01')) })));
    await assertFails(F.addDoc(F.collection(db, 'rsvps'), rsvp({ vip: true })));
    await assertFails(F.addDoc(F.collection(db, 'rsvps'), rsvp({ status: 'contacted' })));
  });

  test('bouncers and staff cannot read RSVPs, admins can and can mark them contacted', async () => {
    const ref = await F.addDoc(F.collection(dbFor(null), 'rsvps'), rsvp());
    await assertFails(F.getDocs(F.collection(dbFor('bouncer1'), 'rsvps')));
    await assertFails(F.getDocs(F.collection(dbFor('staff1'), 'rsvps')));
    const adminDb = dbFor('admin1');
    await assertSucceeds(F.getDocs(F.collection(adminDb, 'rsvps')));
    await assertSucceeds(F.updateDoc(F.doc(adminDb, 'rsvps', ref.id), { status: 'contacted' }));
    await assertFails(F.updateDoc(F.doc(adminDb, 'rsvps', ref.id), { phone: '07700900001' }));
  });
});

describe('issuing tickets', () => {
  const order = { eventId: 'evt_1', eventTitle: 'Rise of Aquarians', holderName: 'Jo', email: 'jo@example.com', paymentRef: 'pi_123', count: 3 };

  test('an admin can issue tickets for an order', async () => {
    const db = dbFor('admin1');
    const codes = await assertSucceeds(issueTickets(fs, db, order, ADMIN, randomBytes));
    assert.equal(codes.length, 3);
    for (const code of codes) {
      assert.equal((await F.getDoc(F.doc(db, 'tickets', code))).data().status, 'valid');
      const details = (await F.getDoc(F.doc(db, 'ticketPrivate', code))).data();
      assert.equal(details.email, 'jo@example.com');
      assert.equal(details.paymentRef, 'pi_123');
      assert.equal(details.issuedBy, 'admin1');
    }
  });

  test('bouncers, staff, strangers and visitors cannot issue tickets', async () => {
    for (const uid of ['bouncer1', 'staff1', 'stranger', null]) {
      await assertFails(issueTickets(fs, dbFor(uid), order, { uid: uid || 'x', name: 'x' }, randomBytes));
    }
  });

  test('a ticket and its private record can only be created together, valid, and never overwritten', async () => {
    const db = dbFor('admin1');
    const fresh = 'QQQQ2345EFGH6789';
    const door = { eventId: 'evt_1', eventTitle: 'Rise of Aquarians', holderName: 'Jo', status: 'valid', issuedAt: F.serverTimestamp() };
    const secret = { email: 'jo@example.com', paymentRef: 'pi_1', issuedBy: 'admin1', issuedByName: 'Motze', issuedAt: F.serverTimestamp() };
    await assertFails(F.setDoc(F.doc(db, 'tickets', fresh), door));
    await assertFails(F.setDoc(F.doc(db, 'ticketPrivate', fresh), secret));
    const usedBatch = F.writeBatch(db);
    usedBatch.set(F.doc(db, 'tickets', fresh), { ...door, status: 'used' });
    usedBatch.set(F.doc(db, 'ticketPrivate', fresh), secret);
    await assertFails(usedBatch.commit());
    const leakBatch = F.writeBatch(db);
    leakBatch.set(F.doc(db, 'tickets', fresh), { ...door, email: 'jo@example.com' });
    leakBatch.set(F.doc(db, 'ticketPrivate', fresh), secret);
    await assertFails(leakBatch.commit());
    const overwrite = F.writeBatch(db);
    overwrite.set(F.doc(db, 'tickets', SEED), door);
    overwrite.set(F.doc(db, 'ticketPrivate', SEED), { ...secret, email: 'thief@example.com' });
    await assertFails(overwrite.commit());
  });

  test('only admins can see buyers\' emails and payments; bouncers can only check one code', async () => {
    await assertSucceeds(F.getDocs(F.collection(dbFor('admin1'), 'tickets')));
    await assertSucceeds(F.getDocs(F.collection(dbFor('admin1'), 'ticketPrivate')));
    await assertSucceeds(F.getDoc(F.doc(dbFor('bouncer1'), 'tickets', SEED)));
    await assertFails(F.getDoc(F.doc(dbFor('bouncer1'), 'ticketPrivate', SEED)));
    await assertFails(F.getDocs(F.collection(dbFor('bouncer1'), 'tickets')));
    await assertFails(F.getDocs(F.collection(dbFor('bouncer1'), 'ticketPrivate')));
    for (const uid of ['staff1', 'stranger', null]) {
      await assertFails(F.getDoc(F.doc(dbFor(uid), 'tickets', SEED)));
      await assertFails(F.getDoc(F.doc(dbFor(uid), 'ticketPrivate', SEED)));
    }
  });

  test('an admin can cancel a ticket and record that it was emailed; bouncers cannot', async () => {
    await assertFails(cancel(dbFor('bouncer1'), SEED, DAVE));
    await assertFails(F.updateDoc(F.doc(dbFor('bouncer1'), 'ticketPrivate', SEED), { sentAt: F.serverTimestamp() }));
    await assertSucceeds(F.updateDoc(F.doc(dbFor('admin1'), 'ticketPrivate', SEED), { sentAt: F.serverTimestamp() }));
    await assertFails(F.updateDoc(F.doc(dbFor('admin1'), 'ticketPrivate', SEED), { email: 'changed@example.com' }));
    await assertSucceeds(cancel(dbFor('admin1'), SEED, ADMIN));
  });
});

describe('the door', () => {
  test('first scan lets them in, a second scan on another phone says already used', async () => {
    const link = ticketLink('https://nafwise.github.io/The-Secret-DnB-Society/', SEED, 'Rise of Aquarians');
    const first = await scanTicket(fs, dbFor('bouncer1'), link, DAVE);
    assert.equal(first.result, 'admitted');
    assert.equal(first.holderName, 'Jo Bloggs');
    assert.equal(first.paymentRef, undefined);
    const second = await scanTicket(fs, dbFor('bouncer2'), SEED, SAM);
    assert.equal(second.result, 'already_used');
    assert.equal(second.usedByName, 'Dave');
    assert.ok(second.usedAt);
  });

  test('when five phones scan the same ticket at the same moment, exactly one lets them in', async () => {
    const people = [DAVE, SAM, DAVE, SAM, ADMIN];
    const settled = await Promise.allSettled(people.map((me) => scanTicket(fs, dbFor(me.uid), SEED, me)));
    assert.deepEqual(settled.filter((s) => s.status === 'rejected').map((s) => s.reason.message), []);
    const results = settled.map((s) => s.value);
    assert.equal(results.filter((r) => r.result === 'admitted').length, 1);
    assert.equal(results.filter((r) => r.result === 'already_used').length, 4);
    const log = await F.getDocs(F.collection(dbFor('admin1'), 'scans'));
    assert.equal(log.docs.filter((d) => d.data().result === 'admitted').length, 1);
    assert.equal(log.size, 5);
  });

  test('cancelled, unknown and junk codes are refused, and every attempt is logged', async () => {
    await cancel(dbFor('admin1'), SEED, ADMIN);
    assert.equal((await scanTicket(fs, dbFor('bouncer1'), SEED, DAVE)).result, 'cancelled');
    assert.equal((await scanTicket(fs, dbFor('bouncer1'), 'QQQQ2345EFGH6789', DAVE)).result, 'not_found');
    assert.equal((await scanTicket(fs, dbFor('bouncer1'), 'constructor', DAVE)).result, 'unreadable');
    const log = await F.getDocs(F.collection(dbFor('bouncer1'), 'scans'));
    assert.deepEqual(log.docs.map((d) => d.data().result).sort(), ['cancelled', 'not_found', 'unreadable']);
  });

  test('the door log never holds emails or payment details', async () => {
    await scanTicket(fs, dbFor('bouncer1'), SEED, DAVE);
    const log = await F.getDocs(F.collection(dbFor('bouncer1'), 'scans'));
    for (const entry of log.docs) {
      assert.equal(entry.data().paymentRef, undefined);
      assert.equal(entry.data().email, undefined);
    }
    await assertFails(F.addDoc(F.collection(dbFor('bouncer1'), 'scans'), { code: 'x', result: 'not_found', at: F.serverTimestamp(), by: 'bouncer1', byName: 'Dave', paymentRef: 'pi_1' }));
  });

  test('a bouncer cannot reuse a ticket, change its details, or fake an entry in the log', async () => {
    const db = dbFor('bouncer1');
    await scanTicket(fs, db, SEED, DAVE);
    await assertFails(F.updateDoc(F.doc(db, 'tickets', SEED), { status: 'valid' }));
    await assertFails(F.updateDoc(F.doc(db, 'tickets', SEED_SECOND), { holderName: 'Friend' }));
    await assertFails(F.updateDoc(F.doc(db, 'tickets', SEED_SECOND), { status: 'used', usedAt: F.Timestamp.fromDate(new Date('2026-01-01')), usedBy: 'bouncer1', usedByName: 'Dave' }));
    await assertFails(F.addDoc(F.collection(db, 'scans'), { ticketId: SEED_SECOND, code: SEED_SECOND, result: 'admitted', at: F.serverTimestamp(), by: 'bouncer1', byName: 'Dave' }));
    await assertFails(F.addDoc(F.collection(db, 'scans'), { code: 'x', result: 'admitted', at: F.serverTimestamp(), by: 'bouncer2', byName: 'Sam' }));
  });

  test('nobody can edit or delete the door log, and staff cannot read it', async () => {
    await scanTicket(fs, dbFor('bouncer1'), SEED, DAVE);
    const adminDb = dbFor('admin1');
    const entry = (await F.getDocs(F.collection(adminDb, 'scans'))).docs[0];
    await assertFails(F.updateDoc(F.doc(adminDb, 'scans', entry.id), { result: 'not_found' }));
    await assertFails(F.deleteDoc(F.doc(adminDb, 'scans', entry.id)));
    await assertFails(F.getDocs(F.collection(dbFor('staff1'), 'scans')));
    await assertFails(F.getDocs(F.collection(dbFor(null), 'scans')));
  });

  test('a removed bouncer can no longer scan', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await F.updateDoc(F.doc(ctx.firestore(), 'staff/bouncer1'), { role: 'removed' });
    });
    await assertFails(scanTicket(fs, dbFor('bouncer1'), SEED, DAVE));
  });
});

describe('the team', () => {
  const member = (fields = {}) => ({ role: 'bouncer', name: 'New Person', email: 'new@example.com', addedAt: F.serverTimestamp(), addedBy: 'admin1', ...fields });

  test('an admin can add, remove and restore a team member', async () => {
    const db = dbFor('admin1');
    await assertSucceeds(F.setDoc(F.doc(db, 'staff', 'newuser'), member()));
    await assertSucceeds(F.setDoc(F.doc(db, 'staff', 'newuser'), member({ role: 'removed' })));
    await assertSucceeds(F.setDoc(F.doc(db, 'staff', 'newuser'), member({ role: 'bouncer' })));
    await assertFails(F.deleteDoc(F.doc(db, 'staff', 'newuser')));
  });

  test('nobody can give themselves a role, and an admin cannot remove their own admin role', async () => {
    await assertFails(F.setDoc(F.doc(dbFor('bouncer1'), 'staff', 'bouncer1'), member({ role: 'admin', addedBy: 'bouncer1' })));
    await assertFails(F.setDoc(F.doc(dbFor('stranger'), 'staff', 'stranger'), member({ role: 'admin', addedBy: 'stranger' })));
    await assertFails(F.setDoc(F.doc(dbFor('admin1'), 'staff', 'admin1'), member({ role: 'removed' })));
    await assertFails(F.setDoc(F.doc(dbFor('admin1'), 'staff', 'newuser'), member({ role: 'superuser' })));
  });

  test('people can read their own role, but only admins can see the whole team', async () => {
    await assertSucceeds(F.getDoc(F.doc(dbFor('bouncer1'), 'staff', 'bouncer1')));
    await assertFails(F.getDoc(F.doc(dbFor('bouncer1'), 'staff', 'admin1')));
    await assertFails(F.getDocs(F.collection(dbFor('bouncer1'), 'staff')));
    await assertSucceeds(F.getDocs(F.collection(dbFor('admin1'), 'staff')));
  });
});

describe('Google sign-in invites', () => {
  const invite = (fields = {}) => ({ role: 'admin', name: 'Motze', addedAt: F.serverTimestamp(), addedBy: 'admin1', ...fields });
  const claimBatch = (db, uid, email, fields = {}) => {
    const batch = F.writeBatch(db);
    batch.set(F.doc(db, 'staff', uid), { role: 'admin', name: 'Motze', email, addedAt: F.serverTimestamp(), addedBy: uid, ...fields });
    batch.delete(F.doc(db, 'invites', email));
    return batch.commit();
  };

  test('an admin can invite by email, and only admins can see or change invites', async () => {
    await assertSucceeds(F.setDoc(F.doc(dbFor('admin1'), 'invites', 'motze@example.com'), invite()));
    await assertFails(F.setDoc(F.doc(dbFor('admin1'), 'invites', 'Motze@Example.com'), invite()));
    await assertFails(F.setDoc(F.doc(dbFor('admin1'), 'invites', 'motze@example.com'), invite({ role: 'removed' })));
    await assertFails(F.setDoc(F.doc(dbFor('bouncer1'), 'invites', 'friend@example.com'), invite({ addedBy: 'bouncer1' })));
    await assertFails(F.getDocs(F.collection(dbFor('bouncer1'), 'invites')));
  });

  test('the invited person signs in with Google and gets exactly the invited role', async () => {
    await F.setDoc(F.doc(dbFor('admin1'), 'invites', 'motze@example.com'), invite());
    const google = dbFor('g-motze', GOOGLE_MOTZE);
    await assertSucceeds(F.getDoc(F.doc(google, 'invites', 'motze@example.com')));
    await assertSucceeds(claimBatch(google, 'g-motze', 'motze@example.com'));
    const profile = (await F.getDoc(F.doc(google, 'staff', 'g-motze'))).data();
    assert.equal(profile.role, 'admin');
    assert.equal((await F.getDoc(F.doc(dbFor('admin1'), 'invites', 'motze@example.com'))).exists(), false);
    // ...and can then see the private ticket details as an admin.
    await assertSucceeds(F.getDoc(F.doc(google, 'ticketPrivate', SEED)));
  });

  test('an invite made by hand in the Firebase console works too', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await F.setDoc(F.doc(ctx.firestore(), 'invites', 'motze@example.com'), { role: 'admin', name: 'Motze' });
    });
    await assertSucceeds(claimBatch(dbFor('g-motze', GOOGLE_MOTZE), 'g-motze', 'motze@example.com'));
  });

  test('nobody else can use the invite: another email, an unproven email, a different role or name', async () => {
    await F.setDoc(F.doc(dbFor('admin1'), 'invites', 'dave@example.com'), invite({ role: 'bouncer', name: 'Dave' }));
    const other = dbFor('g-other', { email: 'someone@example.com', email_verified: true });
    await assertFails(F.getDoc(F.doc(other, 'invites', 'dave@example.com')));
    await assertFails(claimBatch(other, 'g-other', 'dave@example.com', { role: 'bouncer', name: 'Dave' }));
    const unproven = dbFor('pw-dave', { email: 'dave@example.com', email_verified: false });
    await assertFails(F.getDoc(F.doc(unproven, 'invites', 'dave@example.com')));
    await assertFails(claimBatch(unproven, 'pw-dave', 'dave@example.com', { role: 'bouncer', name: 'Dave' }));
    const dave = dbFor('g-dave', { email: 'dave@example.com', email_verified: true });
    await assertFails(claimBatch(dave, 'g-dave', 'dave@example.com', { role: 'admin', name: 'Dave' }));
    await assertFails(claimBatch(dave, 'g-dave', 'dave@example.com', { role: 'bouncer', name: 'Boss' }));
    await assertFails(claimBatch(dave, 'someone-else', 'dave@example.com', { role: 'bouncer', name: 'Dave' }));
    await assertSucceeds(claimBatch(dave, 'g-dave', 'dave@example.com', { role: 'bouncer', name: 'Dave' }));
  });

  test('someone who was removed cannot rejoin through a new invite; an admin has to restore them', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await F.setDoc(F.doc(ctx.firestore(), 'staff', 'g-dave'), { role: 'removed', name: 'Dave', email: 'dave@example.com' });
    });
    await F.setDoc(F.doc(dbFor('admin1'), 'invites', 'dave@example.com'), invite({ role: 'bouncer', name: 'Dave' }));
    await assertFails(claimBatch(dbFor('g-dave', { email: 'dave@example.com', email_verified: true }), 'g-dave', 'dave@example.com', { role: 'bouncer', name: 'Dave' }));
  });
});
