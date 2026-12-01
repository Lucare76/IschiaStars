import { parseChildAges } from '@/lib/child-age-parser';
import 'server-only';

import { createHash } from 'crypto';
import { ImapFlow } from 'imapflow';
import { AddressObject, simpleParser } from 'mailparser';
import { createQuoteRequest } from '@/lib/repositories/quoteRequests';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';

// ------ Config ------

export function getImapConfig() {
  const host = process.env.MAIL_INBOX_HOST?.trim();
  const user = process.env.MAIL_INBOX_USER?.trim();
  const password = process.env.MAIL_INBOX_PASSWORD?.trim();
  if (!host || !user || !password) return null;

  const portRaw = process.env.MAIL_INBOX_PORT?.trim();
  const secureRaw = process.env.MAIL_INBOX_SECURE?.trim();
  const folder = process.env.MAIL_INBOX_FOLDER?.trim() || 'INBOX';
  const lookbackRaw = parseInt(process.env.MAIL_INBOX_LOOKBACK_DAYS?.trim() ?? '7', 10);

  return {
    host,
    port: portRaw ? parseInt(portRaw, 10) : 993,
    secure: secureRaw !== 'false',
    user,
    password,
    folder,
    lookbackDays: Number.isFinite(lookbackRaw) && lookbackRaw > 0 ? lookbackRaw : 7,
  };
}

// ------ Result type ------

export type PollImapResult = {
  provider: 'imap';
  mailbox: string;
  imported: number;
  skipped: number;
  duplicates: number;
  ignored: number;
  needsReview: number;
  errors: string[];
  details: string[];
};

// ------ Text helpers ------

function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<\/tr>/gi, '\n')
    .replace(/<\/td>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\r/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractAddressTexts(addr: AddressObject | AddressObject[] | undefined): string[] {
  if (!addr) return [];
  return (Array.isArray(addr) ? addr : [addr]).map((a) => a.text).filter(Boolean);
}

// ------ Date parsing (same logic as gmailParser) ------

function normalizeFormDate(value: string, fallbackYear?: number | null): string {
  const trimmed = value.trim();
  const italian = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (italian) {
    const year = Number(italian[3]);
    const safeYear = year >= 2000 ? year : fallbackYear;
    return safeYear
      ? `${safeYear}-${italian[2].padStart(2, '0')}-${italian[1].padStart(2, '0')}`
      : trimmed;
  }
  const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) {
    const year = Number(iso[1]);
    const safeYear = year >= 2000 ? year : fallbackYear;
    return safeYear ? `${safeYear}-${iso[2]}-${iso[3]}` : trimmed;
  }
  return trimmed;
}

function yearFromDate(value: string): number | null {
  const match = value.match(/^(\d{4})-/);
  if (!match) return null;
  const year = Number(match[1]);
  return year >= 2000 ? year : null;
}

// ------ Email body parsing (same field map as gmailParser) ------

function parseEmailText(text: string, metadata: Record<string, unknown>) {
  const get = (field: string) => {
    const match = text.match(new RegExp(`(?:^|\\n)${field}:[ \t]*([^\\n\\r]*)`, 'i'));
    return match ? match[1].trim() : null;
  };

  // Cattura campi multiriga preservando paragrafi e righe vuote dentro al messaggio.
  const getMultiline = (field: string): string | null => {
    const fieldLabels = [
      'Nome',
      'Cognome',
      'Email',
      'Telefono',
      'Hotel',
      'Data di arrivo',
      'Data di partenza',
      'Adulti',
      'Bambini',
      'Età Bambini',
      'Eta Bambini',
      'EtÃ  Bambini',
      'Numero di Camere',
      'Orario di preferenza chiamata',
      'Page URL',
    ];
    const escapedLabels = fieldLabels
      .filter((label) => label.toLowerCase() !== field.toLowerCase())
      .map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|');
    const match = text.match(new RegExp(`(?:^|\\n)${field}:\\s*([\\s\\S]*?)(?=\\n(?:${escapedLabels}):|$)`, 'i'));
    if (!match) return null;
    return match[1].trim() || null;
  };

  const pageUrl = get('Page URL') ?? '';
  const utmSource = pageUrl.match(/utm_source=([^&]+)/)?.[1] ?? null;
  const utmCampaign = pageUrl.match(/utm_campaign=([^&]+)/)?.[1]?.replace(/\+/g, ' ') ?? null;
  const hotel = get('Hotel');
  const etaBambini = get('Età Bambini') ?? get('Eta Bambini') ?? get('EtÃ  Bambini');
  const bambini = Number(get('Bambini') || '0');
  const adults = Number(get('Adulti') || '2');
  const rooms = Number(get('Numero di Camere') || '1');
  const rawCheckIn = get('Data di arrivo') ?? '';
  const rawCheckOut = get('Data di partenza') ?? '';
  const checkOut = normalizeFormDate(rawCheckOut);
  const checkIn = normalizeFormDate(rawCheckIn, yearFromDate(checkOut));

  const parsedAges = etaBambini && bambini > 0 ? parseChildAges(etaBambini) : [];
  const childAgeNote = etaBambini && bambini > 0 && /\b(mesi|mese|months?)\b/i.test(etaBambini)
    ? `Età bambini indicata nella richiesta: ${etaBambini}. Età nel PMS espressa in anni compiuti.`
    : undefined;

  const parseWarnings: string[] = [];
  if (!Number.isInteger(adults) || adults < 1 || adults > 2147483647) parseWarnings.push('invalid_adults');
  if (!Number.isInteger(rooms) || rooms < 1 || rooms > 2147483647) parseWarnings.push('invalid_rooms');
  if (!Number.isInteger(bambini) || bambini < 0 || bambini > 100) parseWarnings.push('invalid_children_count');
  if (parsedAges.some((age) => !Number.isInteger(age) || age < 0 || age > 17)) parseWarnings.push('invalid_child_age');
  if (bambini > 0 && parsedAges.length !== bambini && parsedAges.length !== 1) parseWarnings.push('missing_children_ages');
  if (bambini > 4 && parsedAges.length === 1) {
    parseWarnings.push('suspicious_children_count_single_age');
  }

  // Una sola età con più bambini dichiarati = gemelli (stessa età per tutti)
  const childAges = parsedAges.length === 1 && bambini > 1 && bambini <= 100
    ? Array(bambini).fill(parsedAges[0])
    : parsedAges;

  if (bambini > 0 && childAges.length < bambini) {
    console.warn(`[mail-inbox] Attenzione: dichiarati ${bambini} bambini ma trovate solo ${childAges.length} età — verificare manualmente`);
  }

  const children = childAges.map((age) => ({ age, firstName: undefined }));

  return {
    firstName: get('Nome') ?? '',
    lastName: get('Cognome') ?? '',
    email: get('Email') ?? '',
    phone: get('Telefono') ?? '',
    destination: 'Ischia',
    checkIn,
    checkOut,
    adults,
    children,
    parseWarnings,
    rooms,
    message: [getMultiline('Messaggio'), childAgeNote].filter(Boolean).join('\n\n') || undefined,
    receivedAt: typeof metadata.email_date === 'string' ? metadata.email_date : undefined,
    metadata: {
      requested_hotel: hotel,
      original_children_ages: etaBambini,
      utm_source: utmSource,
      utm_campaign: utmCampaign,
      source_url: pageUrl,
      orario_chiamata: get('Orario di preferenza chiamata'),
      fonte: 'email_automatica',
      ...metadata,
    },
  };
}

function looksLikeQuoteRequest(text: string, subject: string): boolean {
  const haystack = `${subject} ${text}`.toLowerCase();
  const signals = [
    'data di arrivo', 'data di partenza', 'check-in', 'check-out',
    'arrivo', 'partenza', 'preventivo', 'richiesta',
    'adulti', 'bambini', 'camere', 'numero di camere',
    'hotel', 'nome:', 'cognome:', 'telefono:', 'email:',
    'soggiorno', 'ischia',
  ];
  return signals.filter((s) => haystack.includes(s)).length >= 3;
}

function isDuplicateError(errMsg: string): boolean {
  return (
    errMsg.includes('quote_requests_gmail_message_id_uidx') ||
    errMsg.includes('quote_requests_imap_message_id_uidx') ||
    errMsg.includes('duplicate key value violates unique constraint') ||
    errMsg.includes('23505')
  );
}

// Fallback unique key when RFC Message-ID header is absent
function syntheticMessageId(from: string, subject: string, date: string): string {
  const hash = createHash('sha256')
    .update(`${from}|${subject}|${date}`)
    .digest('hex')
    .slice(0, 32);
  return `synthetic:${hash}`;
}

// ------ Supabase helpers — mirror gmailParser, same tables ------
// email_import_ledger.gmail_message_id is repurposed as a provider-agnostic
// unique message key. For IMAP messages we store the RFC Message-ID there.

type LedgerStatus =
  | 'imported'
  | 'duplicate'
  | 'ignored_non_quote'
  | 'needs_review'
  | 'parse_failed'
  | 'deleted_by_admin'
  | 'archived_by_admin';

async function reserveLedgerMessage(input: {
  messageId: string;
  rfcMessageId: string;
  subject: string;
  fromEmail: string;
  toEmails: string[];
  ccEmails: string[];
  receivedAt: string | null;
  metadata?: Record<string, unknown>;
}): Promise<{ exists: boolean; status?: string; error?: string }> {
  const supabase = createSupabaseAdminClient();
  if (!supabase) return { exists: false };

  const existing = await supabase
    .from('email_import_ledger')
    .select('status,metadata')
    .eq('gmail_message_id', input.messageId)
    .maybeSingle();
  if (existing.error) return { exists: false, error: existing.error.message };
  if (existing.data) {
    const metadata = existing.data.metadata as Record<string, unknown> | null;
    const interrupted = existing.data.status === 'needs_review' && metadata?.reserved_at && !metadata?.reason;
    const retryableFailure = existing.data.status === 'parse_failed' && metadata?.error;
    if (interrupted || retryableFailure) return { exists: false };
    return { exists: true, status: String(existing.data.status ?? '') };
  }

  const inserted = await supabase.from('email_import_ledger').insert({
    gmail_message_id: input.messageId,
    rfc_message_id: input.rfcMessageId || null,
    subject: input.subject || null,
    from_email: input.fromEmail || null,
    to_emails: input.toEmails,
    cc_emails: input.ccEmails,
    received_at: input.receivedAt,
    status: 'needs_review',
    metadata: {
      ...(input.metadata ?? {}),
      reserved_at: new Date().toISOString(),
    },
  });

  if (!inserted.error) return { exists: false };
  if (inserted.error.code === '23505') {
    const raced = await supabase
      .from('email_import_ledger')
      .select('status,metadata')
      .eq('gmail_message_id', input.messageId)
      .maybeSingle();
    return { exists: true, status: String(raced.data?.status ?? 'unknown') };
  }
  return { exists: false, error: inserted.error.message };
}

async function updateLedgerMessage(
  messageId: string,
  input: {
    status: LedgerStatus;
    quoteRequestId?: string;
    metadata?: Record<string, unknown>;
  }
) {
  const supabase = createSupabaseAdminClient();
  if (!supabase) return;

  const { error } = await supabase
    .from('email_import_ledger')
    .update({
      status: input.status,
      ...(input.quoteRequestId ? { quote_request_id: input.quoteRequestId } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      processed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('gmail_message_id', messageId);
  if (error) throw new Error(`Salvataggio registro email fallito: ${error.message}`);
}

async function saveInboundNeedsReview(input: {
  messageId: string;
  rfcMessageId: string;
  subject: string;
  date: string | null;
  reason: string;
  body: string;
}) {
  const supabase = createSupabaseAdminClient();
  if (!supabase) return;
  const { error } = await supabase
    .from('inbound_emails')
    .upsert(
      {
        gmail_message_id: input.messageId,
        rfc_message_id: input.rfcMessageId || null,
        subject: input.subject || null,
        received_at: input.date,
        status: 'needs_review',
        skipped_reason: input.reason,
        headers: [],
        body_text: input.body.slice(0, 10_000),
      },
      { onConflict: 'gmail_message_id' }
    );
  if (error)
    console.warn(`[mail-inbox] inbound needs_review save failed reason=${error.message}`);
}

async function isDuplicateImapMessage(
  messageId: string
): Promise<{ isDuplicate: boolean; error?: string }> {
  const supabase = createSupabaseAdminClient();
  if (!supabase) return { isDuplicate: false };

  const { data, error } = await supabase
    .from('quote_requests')
    .select('id')
    .contains('metadata', { imap_message_id: messageId })
    .limit(1);
  if (error) return { isDuplicate: false, error: error.message };
  return { isDuplicate: Boolean(data?.length) };
}

// ------ Main export ------

export async function pollImapInbox(): Promise<PollImapResult> {
  const config = getImapConfig();
  const mailbox = config?.user ?? '';

  const result: PollImapResult = {
    provider: 'imap',
    mailbox,
    imported: 0,
    skipped: 0,
    duplicates: 0,
    ignored: 0,
    needsReview: 0,
    errors: [],
    details: [],
  };

  if (!config) {
    result.errors.push('Casella email non configurata. Verifica MAIL_INBOX_*.');
    return result;
  }

  console.info(
    `[mail-inbox] provider=imap host=${config.host} user=${config.user} folder=${config.folder} lookback=${config.lookbackDays}d`
  );

  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.user, pass: config.password },
    logger: false,
    tls: { rejectUnauthorized: false },
    connectionTimeout: 15000,
    greetingTimeout: 10000,
    socketTimeout: 30000,
  });

  try {
    await client.connect();
  } catch (connErr) {
    const errMsg = connErr instanceof Error ? connErr.message : String(connErr);
    const failure = connErr as { authenticationFailed?: boolean; serverResponseCode?: string; responseCode?: string; code?: string; responseStatus?: string };
    // Do not log the error object: it may include executed authentication commands.
    const safeCode = (value: unknown) => typeof value === 'string' && /^[A-Z0-9_-]{1,60}$/i.test(value) ? value : '';
    const codes = [failure.serverResponseCode, failure.responseCode, failure.code, failure.responseStatus].map(safeCode).filter(Boolean);
    const detail = failure.authenticationFailed
      ? `Accesso alla casella rifiutato dal server (autenticazione)${codes.length ? ` [${codes.join(', ')}]` : ''}. Verificare credenziali e autorizzazioni IMAP della casella.`
      : `${errMsg}${codes.length ? ` [${codes.join(', ')}]` : ''}`;
    console.error(`[mail-inbox] connection failed host=${config.host} err=${detail}`);
    result.errors.push(`Connessione IMAP fallita: ${detail}`);
    return result;
  }

  const lock = await client.getMailboxLock(config.folder);

  try {
    const supabase = createSupabaseAdminClient();
    if (!supabase) throw new Error('Database non disponibile: controllo email interrotto senza avanzare.');
    const mailbox = client.mailbox;
    if (!mailbox) throw new Error('Casella IMAP non aperta');
    const uidValidity = String(mailbox.uidValidity);
    const cursorKey = `imap_cursor_${createHash('sha256').update(`${config.host}|${config.user}|${config.folder}`).digest('hex').slice(0, 24)}`;
    const cursorResult = await supabase.from('settings').select('value').eq('key', cursorKey).maybeSingle();
    if (cursorResult.error) throw new Error('Impossibile leggere avanzamento email');
    const saved = cursorResult.data?.value as { uidValidity?: string; lastUid?: number; priorityUid?: number; since?: string } | undefined;
    const validCursor = saved?.uidValidity === uidValidity && Number.isSafeInteger(saved.lastUid) && (saved.lastUid ?? -1) >= 0;
    let lastUid = validCursor ? saved!.lastUid! : 0;
    // Keep the initial recovery window fixed until its backlog is drained.
    const since = validCursor && saved?.since ? new Date(saved.since) : new Date(Date.now() - config.lookbackDays * 86400000);
    const searchResult = await client.search(lastUid > 0 ? { uid: `${lastUid + 1}:*` } : { since }, { uid: true });
    // IMAP n:* can include the last message even when n exceeds UIDNEXT.
    const uids = (searchResult || []).filter(uid => uid > lastUid).sort((a, b) => a - b);
    console.info(`[mail-inbox] incremental candidates=${uids.length} afterUid=${lastUid}`);
    // A separate recent-mail cursor must never move the contiguous backlog cursor.
    let priorityUid = validCursor && Number.isSafeInteger(saved?.priorityUid)
      ? saved!.priorityUid!
      : Math.max(lastUid, (uids.slice(-20)[0] ?? lastUid + 1) - 1);
    const priority = uids.filter(uid => uid > priorityUid).slice(-20);
    const backlog = uids.filter(uid => !priority.includes(uid)).slice(0, 20);
    const batchStartedAt = Date.now();
    let stop = false;
    for (const phase of [{ kind: 'recent', ids: priority }, { kind: 'backlog', ids: backlog }]) {
    if (!phase.ids.length || stop) continue;
    for await (const msg of client.fetch(phase.ids, { source: true }, { uid: true })) {
      if (Date.now() - batchStartedAt > 30_000) { stop = true; break; }
      const errorsBefore = result.errors.length;
      try {
        if (!msg.source) {
          result.errors.push(`Uid ${msg.uid}: source vuoto`);
          continue;
        }

        const parsed = await simpleParser(msg.source);

        const rfcMessageId = (parsed.messageId ?? '').trim();
        const subject = parsed.subject ?? '';
        const date = parsed.date ? parsed.date.toISOString() : null;
        const fromText = parsed.from?.text ?? '';
        const toTexts = extractAddressTexts(parsed.to);
        const ccTexts = extractAddressTexts(parsed.cc);

        // RFC Message-ID is globally unique; fall back to synthetic hash
        const messageId =
          rfcMessageId || syntheticMessageId(fromText, subject, date ?? '');

        console.info(
          `[mail-inbox] candidate uid=${msg.uid} subject="${subject.slice(0, 60)}" msgId=${messageId.slice(0, 40)}`
        );

        // Step 1: ledger reservation (primary dedup gate)
        const ledger = await reserveLedgerMessage({
          messageId,
          rfcMessageId,
          subject,
          fromEmail: fromText,
          toEmails: toTexts,
          ccEmails: ccTexts,
          receivedAt: date,
          metadata: { source: 'imap_poll', uid: msg.uid },
        });

        if (ledger.exists) {
          const status = ledger.status ?? 'unknown';
          console.info(
            `[mail-inbox] skipped already_processed status=${status} uid=${msg.uid}`
          );
          result.duplicates++;
          result.skipped++;
          if (status === 'deleted_by_admin') result.details.push(`uid ${msg.uid}: skipped deleted_by_admin`);
          result.details.push(`uid ${msg.uid}: skipped already_processed status=${status}`);
          continue;
        }
        if (ledger.error) {
          throw new Error(`Registro importazione non disponibile: ${ledger.error}`);
        }

        // Step 2: secondary dedup via quote_requests metadata
        const dupCheck = await isDuplicateImapMessage(messageId);
        if (dupCheck.isDuplicate) {
          console.info(`[mail-inbox] skipped duplicate uid=${msg.uid}`);
          await updateLedgerMessage(messageId, {
            status: 'duplicate',
            metadata: { reason: 'quote_requests_match' },
          });
          result.duplicates++;
          result.skipped++;
          result.details.push(`uid ${msg.uid}: skipped duplicate`);
          continue;
        }
        if (dupCheck.error) {
          console.warn(
            `[mail-inbox] duplicate check failed uid=${msg.uid} reason=${dupCheck.error} — will attempt insert`
          );
        }

        // Step 3: extract body text
        const emailText =
          parsed.text ||
          (parsed.html ? htmlToText(parsed.html) : '');
        const bodyLen = emailText.length;
        const snippet = emailText.slice(0, 120).replace(/\n/g, ' ');

        if (!emailText || !emailText.includes('Data di arrivo')) {
          if (looksLikeQuoteRequest(emailText, subject)) {
            const detail = `uid ${msg.uid}: needs_review reason=parse_failed_quote_candidate body_len=${bodyLen}`;
            console.info(
              `[mail-inbox] needs_review subject="${subject.slice(0, 60)}" body_len=${bodyLen} snippet="${snippet}"`
            );
            await saveInboundNeedsReview({
              messageId,
              rfcMessageId,
              subject,
              date,
              reason: 'parse_failed_quote_candidate',
              body: emailText,
            });
            await updateLedgerMessage(messageId, {
              status: 'needs_review',
              metadata: { reason: 'parse_failed_quote_candidate', body_len: bodyLen },
            });
            result.needsReview++;
            result.skipped++;
            result.details.push(detail);
          } else {
            const detail = `uid ${msg.uid}: ignored reason=non_quote_email body_len=${bodyLen}`;
            console.info(
              `[mail-inbox] ignored subject="${subject.slice(0, 60)}" body_len=${bodyLen}`
            );
            await updateLedgerMessage(messageId, {
              status: 'ignored_non_quote',
              metadata: { reason: 'non_quote_email', body_len: bodyLen },
            });
            result.ignored++;
            result.skipped++;
            result.details.push(detail);
          }
          continue;
        }

        // Step 4: parse quote fields
        const input = parseEmailText(emailText, {
          imap_message_id: messageId,
          imap_rfc_message_id: rfcMessageId,
          email_subject: subject,
          email_date: date,
          source_channel: 'imap',
          imap_uid: msg.uid,
        });

        const missingFields = [
          !input.firstName ? 'firstName' : null,
          !input.lastName ? 'lastName' : null,
          !input.email ? 'email' : null,
          !input.phone ? 'phone' : null,
          !input.checkIn ? 'checkIn' : null,
          !input.checkOut ? 'checkOut' : null,
        ]
          .filter(Boolean)
          .join(',');

        if (missingFields) {
          const detail = `uid ${msg.uid}: skipped parse_failed fields=${missingFields}`;
          console.info(
            `[mail-inbox] skipped parse_failed fields=${missingFields} body_len=${bodyLen} snippet="${snippet}"`
          );
          await saveInboundNeedsReview({
            messageId,
            rfcMessageId,
            subject,
            date,
            reason: `missing_fields:${missingFields}`,
            body: emailText,
          });
          await updateLedgerMessage(messageId, {
            status: 'needs_review',
            metadata: { reason: 'missing_fields', fields: missingFields.split(',') },
          });
          result.needsReview++;
          result.skipped++;
          result.details.push(detail);
          continue;
        }

        if (input.parseWarnings.some((warning) => warning !== 'suspicious_children_count_single_age')) {
          const reason = `parse_warning:${input.parseWarnings.join(',')}`;
          const detail = `uid ${msg.uid}: needs_review reason=${reason}`;
          console.info(
            `[mail-inbox] needs_review reason=${reason} adults=${input.adults} children=${input.children.length} body_len=${bodyLen} snippet="${snippet}"`
          );
          await saveInboundNeedsReview({
            messageId,
            rfcMessageId,
            subject,
            date,
            reason,
            body: emailText,
          });
          await updateLedgerMessage(messageId, {
            status: 'needs_review',
            metadata: {
              reason: 'parse_warning',
              warnings: input.parseWarnings,
              adults: input.adults,
              children: input.children.length,
            },
          });
          result.needsReview++;
          result.skipped++;
          result.details.push(detail);
          continue;
        }

        if (input.parseWarnings.includes('suspicious_children_count_single_age')) {
          const warning = `ATTENZIONE: dati bambini da verificare. La mail dichiara ${input.children.length} bambini ma riporta una sola età. Controllare la richiesta originale prima di preparare il preventivo.`;
          input.message = [warning, input.message].filter(Boolean).join('\n\n');
        }

        // Step 5: persist
        const createResult = await createQuoteRequest({
          ...input,
          metadata: {
            ...input.metadata,
            ...(input.parseWarnings.length ? { import_warnings: input.parseWarnings, requires_guest_review: true } : {})
          },
          children: input.parseWarnings.includes('suspicious_children_count_single_age')
            ? input.children.map((child, index) => ({ ...child, age: index === 0 ? child.age : undefined }))
            : input.children
        });

        if (createResult.data) {
          console.info(
            `[mail-inbox] inserted quote_request id=${createResult.data.id} client="${input.firstName} ${input.lastName}"`
          );
          await updateLedgerMessage(messageId, {
            status: 'imported',
            quoteRequestId: createResult.data.id,
            metadata: { client: `${input.firstName} ${input.lastName}`.trim() },
          });
          result.imported++;
        } else {
          const errMsg = String(createResult.error ?? 'createQuoteRequest returned no data');
          if (isDuplicateError(errMsg)) {
            const detail = `uid ${msg.uid}: skipped duplicate reason=db_unique_conflict`;
            console.info(`[mail-inbox] skipped duplicate reason=db_unique_conflict uid=${msg.uid}`);
            await updateLedgerMessage(messageId, {
              status: 'duplicate',
              metadata: { reason: 'db_unique_conflict' },
            });
            result.duplicates++;
            result.skipped++;
            result.details.push(detail);
          } else {
            console.error(`[mail-inbox] failed to insert quote_request uid=${msg.uid} err=${errMsg}`);
            await updateLedgerMessage(messageId, {
              status: 'parse_failed',
              metadata: { error: errMsg.slice(0, 500) },
            });
            result.errors.push(`Uid ${msg.uid}: ${errMsg}`);
          }
        }
      } catch (msgErr) {
        const errMsg = msgErr instanceof Error ? msgErr.message : String(msgErr);
        console.error(`[mail-inbox] error processing uid ${msg.uid}: ${errMsg}`);
        result.errors.push(`Uid ${msg.uid}: ${errMsg}`);
      } finally {
        // Do not pass a failed message: retries must start from this UID.
        if (result.errors.length > errorsBefore) { stop = true; break; }
        const advancesBacklog = phase.kind === 'backlog' || uids.find(uid => uid > lastUid) === msg.uid;
        const checkpoint = await supabase.from('settings').upsert({
          key: cursorKey,
          value: {
            uidValidity,
            lastUid: advancesBacklog ? msg.uid : lastUid,
            priorityUid: phase.kind === 'recent' ? msg.uid : priorityUid,
            since: since.toISOString()
          },
          updated_at: new Date().toISOString()
        }, { onConflict: 'key' });
        if (checkpoint.error) {
          result.errors.push('Salvataggio avanzamento email non riuscito; il prossimo controllo riproverà.');
          stop = true;
          break;
        }
        if (advancesBacklog) lastUid = msg.uid;
        if (phase.kind === 'recent') priorityUid = msg.uid;
      }
    }
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`[mail-inbox] imap error: ${errMsg}`);
    result.errors.push(errMsg);
  } finally {
    lock.release();
    try {
      await client.logout();
    } catch {
      // best effort
    }
  }

  console.info(
    `[mail-inbox] completed imported=${result.imported} skipped=${result.skipped} duplicates=${result.duplicates} ignored=${result.ignored} needsReview=${result.needsReview} errors=${result.errors.length}`
  );

  return result;
}
