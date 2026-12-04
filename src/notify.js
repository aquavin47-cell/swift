// Telegram notifications, scoped to AGENT progress only (learning reviews, proposed
// corrections, dry-run graduation status, daily PnL summary, critical events).
// Per-trade messages never go here; trade activity lives in the Mini App.
export async function notify(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) { console.log('[notify]', text); return; }
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
  } catch (e) { console.error('[notify] failed:', e.message); }
}
