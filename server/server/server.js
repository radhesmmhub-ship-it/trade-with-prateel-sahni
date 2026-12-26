require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.use(
  cors({
    origin: process.env.ALLOWED_ORIGIN === '*' ? true : process.env.ALLOWED_ORIGIN
  })
);

const {
  PORT = 3000,
  META_PIXEL_ID,
  META_CAPI_TOKEN,
  META_API_VERSION = 'v21.0',
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHANNEL_ID,
  WEBHOOK_SECRET,
  INVITE_EXPIRE_SECONDS = '86400'
} = process.env;

const inviteStore = new Map();
const processedJoins = new Set();

function sha256(value) {
  return crypto.createHash('sha256').update(String(value).trim().toLowerCase()).digest('hex');
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) return String(forwarded).split(',')[0].trim();
  return req.socket?.remoteAddress || '';
}

setInterval(() => {
  const maxAgeMs = Number(INVITE_EXPIRE_SECONDS) * 1000 + 3600 * 1000;
  const now = Date.now();
  for (const [link, record] of inviteStore.entries()) {
    if (now - record.createdAt > maxAgeMs) inviteStore.delete(link);
  }
}, 30 * 60 * 1000).unref();

app.get('/health', (req, res) => {
  res.json({ ok: true, activeLinks: inviteStore.size, processedJoins: processedJoins.size });
});

app.post('/api/create-link', async (req, res) => {
  try {
    if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHANNEL_ID) {
      return res.status(500).json({ error: 'Telegram bot env variables are missing' });
    }
    const { fbp = '', fbc = '', fbclid = '', event_source_url = '' } = req.body || {};
    const expireDate = Math.floor(Date.now() / 1000) + Number(INVITE_EXPIRE_SECONDS);

    const tgRes = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/createChatInviteLink`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: TELEGRAM_CHANNEL_ID,
          name: `ad_${Date.now().toString(36)}`,
          expire_date: expireDate,
          member_limit: 1
        })
      }
    );

    const tgData = await tgRes.json();
    if (!tgData.ok || !tgData.result?.invite_link) {
      return res.status(502).json({ error: 'Failed to create Telegram invite link' });
    }

    const inviteLink = tgData.result.invite_link;
    inviteStore.set(inviteLink, {
      fbp,
      fbc: fbc || (fbclid ? `fb.1.${Date.now()}.${fbclid}` : ''),
      clientIp: getClientIp(req),
      clientUa: req.headers['user-agent'] || '',
      eventSourceUrl: event_source_url,
      createdAt: Date.now()
    });

    res.json({ invite_link: inviteLink });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/webhook/telegram', async (req, res) => {
  if (WEBHOOK_SECRET && req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) {
    return res.status(401).send('Unauthorized');
  }
  res.status(200).send('OK');

  try {
    const chatMember = req.body?.chat_member;
    if (!chatMember) return;

    const oldStatus = chatMember.old_chat_member?.status;
    const newStatus = chatMember.new_chat_member?.status;
    const userId = chatMember.new_chat_member?.user?.id;
    const inviteLink = chatMember.invite_link?.invite_link;

    const joinedNow =
      newStatus === 'member' &&
      oldStatus !== 'member' &&
      oldStatus !== 'administrator' &&
      oldStatus !== 'creator';

    if (!joinedNow || !inviteLink || !userId) return;

    const dedupKey = `${userId}:${inviteLink}`;
    if (processedJoins.has(dedupKey)) return;
    processedJoins.add(dedupKey);

    const tracking = inviteStore.get(inviteLink);
    if (!tracking) return;

    await sendMetaSubscribeEvent({
      userId,
      tracking,
      eventId: `tg_join_${userId}_${Date.now()}`
    });

    inviteStore.delete(inviteLink);
  } catch (err) {
    console.error(err);
  }
});

async function sendMetaSubscribeEvent({ userId, tracking, eventId }) {
  if (!META_PIXEL_ID || !META_CAPI_TOKEN) return;

  const userData = { external_id: [sha256(`tg_${userId}`)] };
  if (tracking.fbp) userData.fbp = tracking.fbp;
  if (tracking.fbc) userData.fbc = tracking.fbc;
  if (tracking.clientIp) userData.client_ip_address = tracking.clientIp;
  if (tracking.clientUa) userData.client_user_agent = tracking.clientUa;

  const url = `https://graph.facebook.com/${META_API_VERSION}/${META_PIXEL_ID}/events?access_token=${encodeURIComponent(
    META_CAPI_TOKEN
  )}`;

  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      data: [
        {
          event_name: 'Subscribe',
          event_time: Math.floor(Date.now() / 1000),
          event_id: eventId,
          action_source: 'website',
          event_source_url: tracking.eventSourceUrl || undefined,
          user_data: userData
        }
      ]
    })
  });
}

app.listen(PORT, () => {
  console.log(`Telegram Meta CAPI tracker running on port ${PORT}`);
});
