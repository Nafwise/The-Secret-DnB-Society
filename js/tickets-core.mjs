// Ticket logic shared by the website and its tests.
// The Firestore functions are passed in, so exactly the same code runs in the
// browser (loaded from Google's CDN) and in the Node tests (loaded from npm).

// Crockford base32: no I, L, O or U, so codes are easy to read out and type.
export const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{16}$/;
export const MAX_TICKETS_PER_ORDER = 20;

// 16 characters from a 32-letter alphabet is 80 random bits per ticket.
export function makeTicketCode(randomBytes) {
  const bytes = randomBytes(16);
  let code = '';
  for (let i = 0; i < 16; i++) code += CODE_ALPHABET[bytes[i] & 31];
  return code;
}

export function formatCode(code) {
  return String(code || '').replace(/(.{4})(?=.)/g, '$1-');
}

// Accepts a ticket link (the QR holds one), or a code typed in by hand.
export function parseScannedCode(text) {
  let value = String(text || '').trim();
  try {
    const url = new URL(value);
    value = url.searchParams.get('t') || '';
  } catch (e) {
    // Not a link, so treat it as a typed code.
  }
  value = value.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return CODE_PATTERN.test(value) ? value : null;
}

export function ticketLink(baseUrl, code, eventTitle) {
  const url = new URL(baseUrl);
  url.search = '';
  url.hash = '';
  url.searchParams.set('t', code);
  if (eventTitle) url.searchParams.set('e', String(eventTitle).slice(0, 80));
  return url.href;
}

// Creates `count` tickets in one batch. Each ticket is two records: what the door
// needs (tickets), and the buyer's email and payment, which only admins can read
// (ticketPrivate). A code that already exists makes the whole batch fail, because
// the rules refuse overwriting a ticket.
export async function issueTickets(fs, db, input, me, randomBytes) {
  const count = Math.floor(Number(input.count));
  if (!(count >= 1 && count <= MAX_TICKETS_PER_ORDER)) throw new Error('Choose between 1 and ' + MAX_TICKETS_PER_ORDER + ' tickets.');
  const batch = fs.writeBatch(db);
  const codes = [];
  for (let i = 0; i < count; i++) {
    let code = makeTicketCode(randomBytes);
    while (codes.includes(code)) code = makeTicketCode(randomBytes);
    codes.push(code);
    batch.set(fs.doc(db, 'tickets', code), {
      eventId: input.eventId,
      eventTitle: input.eventTitle,
      holderName: input.holderName || '',
      status: 'valid',
      issuedAt: fs.serverTimestamp()
    });
    batch.set(fs.doc(db, 'ticketPrivate', code), {
      email: input.email,
      paymentRef: input.paymentRef || '',
      issuedBy: me.uid,
      issuedByName: me.name,
      issuedAt: fs.serverTimestamp()
    });
  }
  await batch.commit();
  return codes;
}

// Checks a scanned code and, if the ticket is valid, marks it used in the same
// step as writing the door log. If two phones scan one ticket at once, the
// database lets only one of them through.
export async function scanTicket(fs, db, rawText, me) {
  const code = parseScannedCode(rawText);
  const entry = (fields) => ({
    code: String(rawText || '').slice(0, 64),
    at: fs.serverTimestamp(),
    by: me.uid,
    byName: me.name,
    ...fields
  });

  if (!code) {
    await fs.addDoc(fs.collection(db, 'scans'), entry({ result: 'unreadable' }));
    return { result: 'unreadable' };
  }

  const ticketRef = fs.doc(db, 'tickets', code);
  const scanRef = fs.doc(fs.collection(db, 'scans'));

  // A phone that loses a race to another phone has its write refused, because the
  // ticket is no longer valid. Checking again then reads "already used" properly.
  for (let attempt = 1; ; attempt++) {
    try {
      return await checkOnce(fs, db, code, ticketRef, scanRef, entry, me);
    } catch (err) {
      const raced = ['permission-denied', 'aborted', 'failed-precondition'].includes(err && err.code);
      if (!raced || attempt >= 3) throw err;
    }
  }
}

function checkOnce(fs, db, code, ticketRef, scanRef, entry, me) {
  return fs.runTransaction(db, async (tx) => {
    const snap = await tx.get(ticketRef);
    if (!snap.exists()) {
      tx.set(scanRef, entry({ ticketId: code, result: 'not_found' }));
      return { result: 'not_found', code };
    }

    const ticket = snap.data();
    const info = {
      ticketId: code,
      eventTitle: ticket.eventTitle || '',
      holderName: ticket.holderName || ''
    };

    if (ticket.status === 'valid') {
      tx.update(ticketRef, { status: 'used', usedAt: fs.serverTimestamp(), usedBy: me.uid, usedByName: me.name });
      tx.set(scanRef, entry({ ...info, result: 'admitted' }));
      return { result: 'admitted', code, ...info };
    }

    if (ticket.status === 'used') {
      tx.set(scanRef, entry({ ...info, result: 'already_used', firstUsedAt: ticket.usedAt, firstUsedByName: ticket.usedByName || '' }));
      return { result: 'already_used', code, ...info, usedAt: ticket.usedAt, usedBy: ticket.usedBy, usedByName: ticket.usedByName || '' };
    }

    tx.set(scanRef, entry({ ...info, result: 'cancelled' }));
    return { result: 'cancelled', code, ...info };
  });
}
