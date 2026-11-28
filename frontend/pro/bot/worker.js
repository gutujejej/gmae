import { db } from './db.js';
import { getBot } from './bot.js';
import { cronUrl, sleep } from './util.js';

const SEND_DELAY_MS = 40;      // about 25 messages per second, under the Telegram limit of 30
const SAVE_EVERY = 50;         // progress is saved after every 50 people, so a crash can never repeat more than that
const LEASE_MS = 90 * 1000;    // one worker owns a broadcast for 90 seconds, so two can never send the same one

const leaseUntil = () => new Date(Date.now() + LEASE_MS).toISOString();

async function deliver(uid, b) {
  const telegram = getBot().telegram;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (b.photo_file_id) {
        await telegram.sendPhoto(uid, b.photo_file_id, b.text ? { caption: b.text } : {});
      } else {
        await telegram.sendMessage(uid, b.text);
      }
      return 'ok';
    } catch (e) {
      const code = e.response && e.response.error_code;
      const desc = ((e.response && e.response.description) || '').toLowerCase();
      if (code === 429) {
        const wait = (e.response.parameters && e.response.parameters.retry_after) || 5;
        await sleep(Math.min(wait + 1, 20) * 1000);
        continue;
      }
      if (code === 403) return 'blocked';
      if (code === 400 && desc.includes('chat not found')) return 'blocked';
      return 'failed';
    }
  }
  return 'failed';
}

// Take ownership of the next broadcast that needs work: one already being sent, or one that just became due.
async function claimNext() {
  const nowIso = new Date().toISOString();

  // 1) a broadcast that is half sent and whose last worker is gone
  const resume = await db()
    .from('eb_broadcasts')
    .select('id')
    .eq('status', 'sending')
    .or(`lease_until.is.null,lease_until.lt.${nowIso}`)
    .order('id')
    .limit(1);
  if (resume.error) throw resume.error;
  if (resume.data.length) {
    const took = await db()
      .from('eb_broadcasts')
      .update({ lease_until: leaseUntil() })
      .eq('id', resume.data[0].id)
      .eq('status', 'sending')
      .or(`lease_until.is.null,lease_until.lt.${nowIso}`)
      .select();
    if (took.error) throw took.error;
    if (took.data.length) return took.data[0];
  }

  // 2) a scheduled broadcast whose time has come
  const due = await db()
    .from('eb_broadcasts')
    .select('id')
    .eq('status', 'scheduled')
    .lte('scheduled_at', nowIso)
    .order('scheduled_at')
    .limit(1);
  if (due.error) throw due.error;
  if (!due.data.length) return null;

  // Claim it first so it can never be started twice
  const claim = await db()
    .from('eb_broadcasts')
    .update({ status: 'sending', lease_until: leaseUntil() })
    .eq('id', due.data[0].id)
    .eq('status', 'scheduled')
    .select();
  if (claim.error) throw claim.error;
  return claim.data.length ? claim.data[0] : null;
}

// Send to as many people as fit before the deadline. Returns true when everybody has been reached.
async function sendBatch(b, deadline) {
  let cursor = Number(b.cursor_id) || 0;
  let sent = b.sent_count || 0;
  let failed = b.failed_count || 0;
  let finished = false;
  let outOfTime = false;

  console.log(`Sending broadcast #${b.id} from user ${cursor}`);

  while (!finished && !outOfTime) {
    const { data: rows, error } = await db()
      .from('eb_users')
      .select('telegram_id')
      .eq('is_blocked', false)
      .gt('telegram_id', cursor)
      .order('telegram_id')
      .limit(SAVE_EVERY);
    if (error) throw error;
    if (!rows.length) { finished = true; break; }

    const blockedIds = [];
    for (const row of rows) {
      if (Date.now() > deadline) { outOfTime = true; break; }
      const result = await deliver(row.telegram_id, b);
      if (result === 'ok') {
        sent++;
      } else {
        failed++;
        if (result === 'blocked') blockedIds.push(row.telegram_id);
      }
      cursor = row.telegram_id;
      await sleep(SEND_DELAY_MS);
    }

    if (blockedIds.length) {
      await db().from('eb_users').update({ is_blocked: true }).in('telegram_id', blockedIds);
    }
    const save = await db()
      .from('eb_broadcasts')
      .update({ cursor_id: cursor, sent_count: sent, failed_count: failed, lease_until: leaseUntil() })
      .eq('id', b.id);
    if (save.error) throw save.error;
  }

  if (!finished) {
    await db().from('eb_broadcasts').update({ lease_until: null }).eq('id', b.id);
    return false;
  }

  await db()
    .from('eb_broadcasts')
    .update({ status: 'sent', lease_until: null, cursor_id: cursor, sent_count: sent, failed_count: failed })
    .eq('id', b.id);

  const report =
    `Broadcast #${b.id} finished\n` +
    `Delivered: ${sent}\n` +
    `Failed: ${failed}`;
  const { data: controllers } = await db().from('eb_admins').select('telegram_id').eq('role', 'controller');
  const targets = new Set([...(controllers || []).map((r) => r.telegram_id), b.created_by]);
  for (const id of targets) {
    await getBot().telegram.sendMessage(id, report).catch(() => {});
  }
  return true;
}

// Called by the cron route. Works for about budgetMs, then stops and says whether there is more to do.
export async function runWorker({ budgetMs = 45000 } = {}) {
  const deadline = Date.now() + budgetMs;
  let handled = 0;
  let more = false;

  while (Date.now() < deadline) {
    const b = await claimNext();
    if (!b) { more = false; break; }
    handled++;
    const done = await sendBatch(b, deadline);
    more = !done;
    if (!done) break;
  }
  return { handled, more };
}

// Ask the worker to run again right now, without waiting for the timer. Does not wait for the answer.
export async function kickWorker() {
  const secret = process.env.BOT_SECRET;
  if (!secret || !cronUrl().startsWith('https://')) return;
  try {
    await fetch(cronUrl(), {
      headers: { Authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // The request has been sent; it is fine that we stopped waiting for the answer.
  }
}
