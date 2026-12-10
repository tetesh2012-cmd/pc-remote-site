// Push-уведомления (работают на iPhone, если приложение добавлено на экран «Домой», и на Android).
import fs from 'node:fs';
import path from 'node:path';
import * as webpush from 'web-push';
import { DATA_DIR } from './config.js';

const KEYS_FILE = path.join(DATA_DIR, 'vapid.json');
const SUBS_FILE = path.join(DATA_DIR, 'push-subscriptions.json');

let keys;
if (fs.existsSync(KEYS_FILE)) keys = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8'));
else {
  keys = webpush.generateVAPIDKeys();
  fs.writeFileSync(KEYS_FILE, JSON.stringify(keys, null, 2));
}
webpush.setVapidDetails('mailto:pc-remote@localhost', keys.publicKey, keys.privateKey);

let subs = [];
try {
  subs = JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8'));
} catch {}

function saveSubs() {
  fs.writeFileSync(SUBS_FILE, JSON.stringify(subs, null, 2));
}

export function vapidPublicKey() {
  return keys.publicKey;
}

export function addSubscription(sub) {
  if (!sub?.endpoint) return;
  subs = subs.filter((s) => s.endpoint !== sub.endpoint);
  subs.push(sub);
  saveSubs();
}

export function removeSubscription(endpoint) {
  subs = subs.filter((s) => s.endpoint !== endpoint);
  saveSubs();
}

export async function sendPush(payload) {
  const body = JSON.stringify(payload);
  await Promise.all(
    subs.map((s) =>
      webpush.sendNotification(s, body, { TTL: 600, urgency: 'high' }).catch((e) => {
        if (e.statusCode === 404 || e.statusCode === 410) removeSubscription(s.endpoint);
        else console.warn('Push не отправлен:', e.statusCode || e.message);
      }),
    ),
  );
}
