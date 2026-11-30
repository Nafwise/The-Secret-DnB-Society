// Connects the website to its Firebase database: sign-in, the team, tickets,
// the door log and RSVPs. The settings come from window.FIREBASE_CONFIG in
// index.html. Without them the site still works, minus these parts.
//
// For local testing, open the site on localhost with ?emulator in the address
// to use the Firebase emulators instead of the real database.
import qrcode from './vendor/qrcode.mjs';
import * as core from './tickets-core.mjs';

const SDK = 'https://www.gstatic.com/firebasejs/13.3.0';
const EMULATOR_CONFIG = { apiKey: 'demo-key', authDomain: 'demo-tsdnbs.firebaseapp.com', projectId: 'demo-tsdnbs', appId: 'demo-app' };

const onLocalhost = ['localhost', '127.0.0.1'].includes(location.hostname);
const useEmulator = onLocalhost && new URLSearchParams(location.search).has('emulator');
const config = useEmulator ? EMULATOR_CONFIG : window.FIREBASE_CONFIG;
// The project's database is named "default" (created in the console), not the usual "(default)".
const DATABASE_ID = window.FIREBASE_DATABASE || '(default)';

const api = {
  configured: false,
  error: '',
  formatCode: core.formatCode,
  parseScannedCode: core.parseScannedCode,
  maxTicketsPerOrder: core.MAX_TICKETS_PER_ORDER,

  qrSvg(text) {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize: 6, margin: 4, scalable: true, alt: 'Ticket QR code' });
  },

  ticketLink(code, eventTitle) {
    return core.ticketLink(location.origin + location.pathname, code, eventTitle);
  }
};
window.tsdb = api;

async function connect() {
  const [appMod, authMod, F] = await Promise.all([
    import(`${SDK}/firebase-app.js`),
    import(`${SDK}/firebase-auth.js`),
    import(`${SDK}/firebase-firestore.js`)
  ]);

  const app = appMod.initializeApp(config);
  const auth = authMod.getAuth(app);
  const db = F.getFirestore(app, DATABASE_ID);
  if (useEmulator) {
    authMod.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    F.connectFirestoreEmulator(db, '127.0.0.1', 8080);
  }

  const fs = {
    doc: F.doc,
    collection: F.collection,
    runTransaction: F.runTransaction,
    serverTimestamp: F.serverTimestamp,
    addDoc: F.addDoc,
    writeBatch: F.writeBatch
  };
  const rows = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
  const live = (q, cb, onError) => F.onSnapshot(q, (snap) => cb(rows(snap)), onError);

  Object.assign(api, {
    configured: true,

    onUser: (cb) => authMod.onAuthStateChanged(auth, cb),
    signIn: (email, password) => authMod.signInWithEmailAndPassword(auth, email, password),
    signOut: () => authMod.signOut(auth),
    resetPassword: (email) => authMod.sendPasswordResetEmail(auth, email),

    signInWithGoogle() {
      const provider = new authMod.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      return authMod.signInWithPopup(auth, provider);
    },

    // Someone signing in with Google for the first time takes up the invite that
    // was made for their email: a staff record with that role, and the invite is used up.
    async claimInvite(user) {
      const email = String(user.email || '').toLowerCase();
      if (!email || !user.emailVerified) return null;
      const inviteRef = F.doc(db, 'invites', email);
      const invite = await F.getDoc(inviteRef);
      if (!invite.exists()) return null;
      const { role, name } = invite.data();
      const batch = F.writeBatch(db);
      batch.set(F.doc(db, 'staff', user.uid), { role, name, email, addedAt: F.serverTimestamp(), addedBy: user.uid });
      batch.delete(inviteRef);
      await batch.commit();
      return { role, name, email };
    },

    watchInvites: (cb, onError) => live(F.collection(db, 'invites'), cb, onError),
    inviteMember: ({ email, name, role }, me) => F.setDoc(F.doc(db, 'invites', String(email).toLowerCase()), {
      role, name, addedAt: F.serverTimestamp(), addedBy: me.uid
    }),
    cancelInvite: (email) => F.deleteDoc(F.doc(db, 'invites', email)),

    async changePassword(current, next) {
      const user = auth.currentUser;
      await authMod.reauthenticateWithCredential(user, authMod.EmailAuthProvider.credential(user.email, current));
      await authMod.updatePassword(user, next);
    },

    async getProfile(uid) {
      const snap = await F.getDoc(F.doc(db, 'staff', uid));
      return snap.exists() ? snap.data() : null;
    },

    watchTeam: (cb, onError) => live(F.collection(db, 'staff'), cb, onError),

    // A second connection creates the new account, so the admin stays signed in.
    async addMember({ name, email, password, role }, me) {
      const second = appMod.initializeApp(config, 'add-member-' + Date.now());
      const secondAuth = authMod.getAuth(second);
      if (useEmulator) authMod.connectAuthEmulator(secondAuth, 'http://127.0.0.1:9099', { disableWarnings: true });
      try {
        const cred = await authMod.createUserWithEmailAndPassword(secondAuth, email, password);
        await F.setDoc(F.doc(db, 'staff', cred.user.uid), { role, name, email, addedAt: F.serverTimestamp(), addedBy: me.uid });
        await authMod.signOut(secondAuth);
        return cred.user.uid;
      } finally {
        await appMod.deleteApp(second);
      }
    },

    setMemberRole: (member, role, me) => F.setDoc(F.doc(db, 'staff', member.id), {
      role, name: member.name || 'Team member', email: member.email || '', addedAt: F.serverTimestamp(), addedBy: me.uid
    }),

    issueTickets: (input, me) => core.issueTickets(fs, db, input, me, (n) => crypto.getRandomValues(new Uint8Array(n))),

    async ticketsForPayment(paymentRef) {
      return rows(await F.getDocs(F.query(F.collection(db, 'ticketPrivate'), F.where('paymentRef', '==', paymentRef))));
    },

    // Admins see each ticket with its private details (email, payment) merged in.
    watchTickets(cb, onError) {
      let tickets = [];
      let details = new Map();
      const emit = () => cb(tickets.map((t) => ({ ...(details.get(t.id) || {}), ...t })));
      const stopTickets = live(F.query(F.collection(db, 'tickets'), F.orderBy('issuedAt', 'desc'), F.limit(2000)), (list) => { tickets = list; emit(); }, onError);
      const stopDetails = live(F.collection(db, 'ticketPrivate'), (list) => { details = new Map(list.map((d) => [d.id, d])); emit(); }, onError);
      return () => { stopTickets(); stopDetails(); };
    },

    async cancelTicket(code, reason, me) {
      const batch = F.writeBatch(db);
      batch.update(F.doc(db, 'tickets', code), { status: 'void', voidedAt: F.serverTimestamp(), voidedBy: me.uid });
      batch.update(F.doc(db, 'ticketPrivate', code), { voidReason: reason || '' });
      await batch.commit();
    },

    markSent: (code) => F.updateDoc(F.doc(db, 'ticketPrivate', code), { sentAt: F.serverTimestamp() }),

    scan: (text, me) => core.scanTicket(fs, db, text, me),
    watchScans: (cb, onError) => live(F.query(F.collection(db, 'scans'), F.orderBy('at', 'desc'), F.limit(500)), cb, onError),

    sendRsvp: ({ eventId, eventTitle, name, phone }) => F.addDoc(F.collection(db, 'rsvps'), {
      eventId, eventTitle, name, phone, createdAt: F.serverTimestamp(), status: 'new'
    }),
    watchRsvps: (cb, onError) => live(F.query(F.collection(db, 'rsvps'), F.orderBy('createdAt', 'desc'), F.limit(2000)), cb, onError),
    setRsvpStatus: (id, status) => F.updateDoc(F.doc(db, 'rsvps', id), { status }),
    deleteRsvp: (id) => F.deleteDoc(F.doc(db, 'rsvps', id))
  });

  // Local testing only: the emulator accepts a made-up Google sign-in.
  if (useEmulator) {
    api.testGoogleSignIn = (email) => authMod.signInWithCredential(auth,
      authMod.GoogleAuthProvider.credential(JSON.stringify({ sub: 'google-' + email, email, email_verified: true })));
  }
}

try {
  if (config) await connect();
} catch (err) {
  console.error('Could not connect to the database:', err);
  api.error = 'The database could not be reached.';
}

if (window.tsdbResolve) window.tsdbResolve(api);
