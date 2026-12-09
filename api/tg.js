module.exports = async function handler(req, res) {
  try {
    const TG_TOKEN = (process.env.TG_BOT_TOKEN || '').trim();
    const VK_TOKEN = (process.env.VK_GROUP_TOKEN || '').trim();
    const SB_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
    const SB_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    const APP_URL = 'https://tutor-repetition.vercel.app';

    if (!TG_TOKEN || !SB_URL || !SB_KEY) {
      return res.status(200).json({
        ok: false,
        error: 'Не заданы TG_BOT_TOKEN, SUPABASE_URL или SUPABASE_SERVICE_ROLE_KEY в Vercel'
      });
    }

    const esc = (str) => String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    const fmtDate = (iso) => {
      const d = new Date(iso);
      return d.toLocaleString('ru-RU', {
        timeZone: 'Europe/Moscow',
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit'
      });
    };

    async function sbFetch(path, options = {}) {
      const response = await fetch(`${SB_URL}/rest/v1/${path}`, {
        ...options,
        headers: {
          apikey: SB_KEY,
          Authorization: `Bearer ${SB_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
          ...(options.headers || {})
        }
      });
      const text = await response.text();
      try {
        return text ? JSON.parse(text) : [];
      } catch (_) {
        return { raw: text, status: response.status };
      }
    }

    async function sendTg(chatId, text, replyMarkup = null) {
      if (!chatId) return;
      const body = {
        chat_id: String(chatId),
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      };
      if (replyMarkup) body.reply_markup = replyMarkup;

      await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    }

    async function sendVkAlert(vkUserId, htmlText) {
      if (!VK_TOKEN || !vkUserId) return;
      const plainText = htmlText
        .replace(/<a href="([^"]+)">([^<]+)<\/a>/g, '$2: $1')
        .replace(/<[^>]+>/g, '');

      const params = new URLSearchParams({
        user_id: String(vkUserId),
        random_id: String(Date.now() + Math.floor(Math.random() * 100000)),
        message: plainText,
        access_token: VK_TOKEN,
        v: '5.199'
      });

      await fetch('https://api.vk.com/method/messages.send', {
        method: 'POST',
        body: params
      });
    }

    const mainKeyboard = {
      keyboard: [
        [{ text: '📅 Ближайшие уроки' }, { text: '💳 Мой баланс' }],
        [{ text: '📚 Домашние задания' }, { text: '🎨 Открыть платформу' }]
      ],
      resize_keyboard: true
    };

    const action = req.query?.action;

    // 1. АВТОНАСТРОЙКА WEBHOOK
    if (action === 'setup') {
      const host = req.headers.host;
      const webhookUrl = `https://${host}/api/tg`;
      const r = await fetch(
        `https://api.telegram.org/bot${TG_TOKEN}/setWebhook?url=${encodeURIComponent(webhookUrl)}&drop_pending_updates=true`
      );
      const data = await r.json();
      return res.status(200).json({ webhookUrl, telegramResponse: data });
    }

    // 2. ДИАГНОСТИКА СВЯЗИ TELEGRAM И SUPABASE
    if (action === 'debug') {
      const meRes = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getMe`);
      const me = await meRes.json();

      const whRes = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getWebhookInfo`);
      const webhook = await whRes.json();

      const sbTest = await sbFetch('profiles?select=id,full_name,tg_chat_id&limit=3');

      return res.status(200).json({
        bot: me,
        webhook: webhook.result || webhook,
        supabaseCheck: sbTest
      });
    }

    // 3. ПРОВЕРКА НАПОМИНАНИЙ ЗА 24 ЧАСА И ЗА 1 ЧАС
    if (action === 'cron') {
      const now = Date.now();
      const in24h = new Date(now + 24 * 60 * 60 * 1000).toISOString();
      const nowIso = new Date(now - 5 * 60 * 1000).toISOString();

      const profiles = await sbFetch('profiles?select=id,full_name,role,tg_chat_id,vk_user_id');
      const lessons = await sbFetch(
        `lessons?status=eq.scheduled&scheduled_at=gte.${encodeURIComponent(nowIso)}&scheduled_at=lte.${encodeURIComponent(in24h)}`
      );

      let sentCount = 0;

      if (Array.isArray(lessons) && Array.isArray(profiles)) {
        for (const les of lessons) {
          const st = profiles.find((p) => p.id === les.student_id);
          if (!st || (!st.tg_chat_id && !st.vk_user_id)) continue;

          const diffMs = new Date(les.scheduled_at).getTime() - now;

          if (diffMs <= 65 * 60 * 1000 && !les.notified_1h) {
            const msg1h = `⏰ <b>Урок начнётся меньше чем через час!</b>\n\n📘 <b>Тема:</b> ${esc(les.title)}\n🕒 <b>Время:</b> ${fmtDate(les.scheduled_at)} (МСК)\n\n👉 <a href="${APP_URL}">Открыть интерактивную доску</a>`;
            await sendTg(st.tg_chat_id, msg1h);
            await sendVkAlert(st.vk_user_id, msg1h);

            await sbFetch(`lessons?id=eq.${les.id}`, {
              method: 'PATCH',
              body: JSON.stringify({ notified_1h: true, notified_24h: true })
            });
            sentCount++;
          } else if (diffMs > 65 * 60 * 1000 && !les.notified_24h) {
            const msg24h = `📅 <b>Напоминание о занятии завтра</b>\n\n📘 <b>Тема:</b> ${esc(les.title)}\n🕒 <b>Время:</b> ${fmtDate(les.scheduled_at)} (МСК)\n\nДо встречи на платформе TutorSpace!`;
            await sendTg(st.tg_chat_id, msg24h);
            await sendVkAlert(st.vk_user_id, msg24h);

            await sbFetch(`lessons?id=eq.${les.id}`, {
              method: 'PATCH',
              body: JSON.stringify({ notified_24h: true })
            });
            sentCount++;
          }
        }
      }

      const tomorrowStr = new Date(now + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const todayStr = new Date(now).toISOString().slice(0, 10);
      const homeworks = await sbFetch(
        `homeworks?status=eq.assigned&notified_24h=eq.false&due_date=gte.${todayStr}&due_date=lte.${tomorrowStr}`
      );

      if (Array.isArray(homeworks) && Array.isArray(profiles)) {
        for (const hw of homeworks) {
          const st = profiles.find((p) => p.id === hw.student_id);
          if (!st || (!st.tg_chat_id && !st.vk_user_id)) continue;

          const hwMsg = `📝 <b>Напоминание о домашнем задании</b>\n\nДо сдачи задания <b>«${esc(hw.title)}»</b> осталось меньше 24 часов (дедлайн: ${esc(hw.due_date)}).\n\n👉 <a href="${APP_URL}">Отправить решение в кабинете</a>`;
          await sendTg(st.tg_chat_id, hwMsg);
          await sendVkAlert(st.vk_user_id, hwMsg);

          await sbFetch(`homeworks?id=eq.${hw.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ notified_24h: true })
          });
          sentCount++;
        }
      }

      return res.status(200).json({ ok: true, sentCount });
    }

    // 4. МГНОВЕННЫЕ СОБЫТИЯ С САЙТА
    if (action === 'event' && req.method === 'POST') {
      const { type, studentId, title, extra } = req.body || {};
      const profiles = await sbFetch('profiles?select=id,full_name,role,tg_chat_id,vk_user_id,balance_lessons');
      const list = Array.isArray(profiles) ? profiles : [];
      const student = list.find((p) => p.id === studentId);
      const tutors = list.filter((p) => p.role === 'tutor');

      if (type === 'test_tg' && extra?.chatId) {
        await sendTg(extra.chatId, '✅ <b>Связь работает!</b> Уведомления от TutorSpace успешно настроены.', mainKeyboard);
      }

      if (type === 'homework_assigned' && student) {
        const text = `📚 <b>Новое домашнее задание!</b>\n\n<b>Тема:</b> ${esc(title)}\n${extra?.dueDate ? `<b>Сдать до:</b> ${esc(extra.dueDate)}\n` : ''}${extra?.description ? `\n<i>${esc(extra.description)}</i>\n` : ''}\n👉 <a href="${APP_URL}">Перейти к выполнению</a>`;
        await sendTg(student.tg_chat_id, text);
        await sendVkAlert(student.vk_user_id, text);
      }

      if (type === 'homework_submitted') {
        const text = `✅ <b>Ученик сдал домашнее задание!</b>\n\n👤 <b>Ученик:</b> ${esc(student?.full_name || 'Ученик')}\n📘 <b>Задание:</b> ${esc(title)}\n${extra?.answer ? `💬 <b>Ответ:</b> ${esc(extra.answer)}\n` : ''}\n👉 <a href="${APP_URL}">Проверить в кабинете</a>`;
        for (const t of tutors) {
          await sendTg(t.tg_chat_id, text);
          await sendVkAlert(t.vk_user_id, text);
        }
      }

      if (type === 'lesson_created' && student) {
        const text = `🗓 <b>Назначено новое занятие</b>\n\n📘 <b>Тема:</b> ${esc(title)}\n🕒 <b>Когда:</b> ${fmtDate(extra?.scheduledAt)} (МСК)\n\nЖдём вас на платформе!`;
        await sendTg(student.tg_chat_id, text);
        await sendVkAlert(student.vk_user_id, text);
      }

      if (type === 'low_balance' && student) {
        const left = student.balance_lessons ?? 0;
        const text = `💳 <b>Напоминание об абонементе</b>\n\nЗанятие завершено. На вашем балансе осталось: <b>${left} ур.</b>\nЧтобы сохранить место в расписании, не забудьте пополнить абонемент.`;
        await sendTg(student.tg_chat_id, text);
        await sendVkAlert(student.vk_user_id, text);
      }

      return res.status(200).json({ ok: true });
    }

    // 5. ВХОДЯЩИЕ СООБЩЕНИЯ ОТ ПОЛЬЗОВАТЕЛЕЙ В TELEGRAM (WEBHOOK)
    if (req.method === 'POST' && req.body?.message) {
      const msg = req.body.message;
      const chatId = String(msg.chat.id);
      const text = (msg.text || '').trim();

      if (text.startsWith('/start')) {
        const parts = text.split(/\s+/);
        const profileId = parts[1];

        if (profileId) {
          const updated = await sbFetch(`profiles?id=eq.${encodeURIComponent(profileId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ tg_chat_id: chatId })
          });

          if (Array.isArray(updated) && updated.length > 0) {
            const user = updated[0];
            await sendTg(
              chatId,
              `🎉 <b>Аккаунт успешно привязан!</b>\n\nЗдравствуйте, <b>${esc(user.full_name)}</b>!\nТеперь сюда будут приходить напоминания о занятиях и домашних заданиях.`,
              mainKeyboard
            );
            return res.status(200).json({ ok: true });
          } else {
            await sendTg(
              chatId,
              `⚠️ Код профиля <code>${esc(profileId)}</code> получен, но база Supabase не обновилась.\nОтвет базы: <code>${esc(JSON.stringify(updated).slice(0, 220))}</code>`,
              mainKeyboard
            );
            return res.status(200).json({ ok: true });
          }
        }

        await sendTg(
          chatId,
          `👋 Привет! Это бот платформы <b>TutorSpace</b>.\n\nЧтобы привязать свой профиль, откройте <a href="${APP_URL}">личный кабинет</a> → раздел <b>«Настройки»</b> → нажмите кнопку <b>«Подключить Telegram в 1 клик»</b>.`,
          mainKeyboard
        );
        return res.status(200).json({ ok: true });
      }

      const found = await sbFetch(`profiles?tg_chat_id=eq.${encodeURIComponent(chatId)}&limit=1`);
      const profile = Array.isArray(found) ? found[0] : null;

      if (!profile) {
        await sendTg(
          chatId,
          `Ваш Telegram ещё не привязан к аккаунту.\nЗайдите в <b>Настройки</b> на сайте <a href="${APP_URL}">TutorSpace</a> и нажмите кнопку подключения.`,
          mainKeyboard
        );
        return res.status(200).json({ ok: true });
      }

      if (text === '🎨 Открыть платформу') {
        await sendTg(chatId, `👉 Нажмите для входа в кабинет и на интерактивную доску:\n${APP_URL}`, mainKeyboard);
      } else if (text === '💳 Мой баланс') {
        if (profile.role === 'tutor') {
          const students = await sbFetch('profiles?role=eq.student&select=full_name,balance_lessons');
          const list = Array.isArray(students) ? students : [];
          const low = list.filter((s) => (s.balance_lessons || 0) <= 1);
          const lowList = low.length > 0
            ? low.map((s) => `• ${esc(s.full_name)}: <b>${s.balance_lessons || 0} ур.</b>`).join('\n')
            : 'У всех учеников достаточно оплаченных уроков.';
          await sendTg(
            chatId,
            `👥 <b>Всего учеников:</b> ${list.length}\n\n⚠️ <b>Заканчивается абонемент:</b>\n${lowList}`,
            mainKeyboard
          );
        } else {
          await sendTg(
            chatId,
            `💳 <b>Ваш баланс абонемента:</b> ${profile.balance_lessons || 0} занятий.\nСтавка: ${profile.hourly_rate || 1000} ₽ / урок.`,
            mainKeyboard
          );
        }
      } else if (text === '📅 Ближайшие уроки') {
        const nowIso = new Date().toISOString();
        const query = profile.role === 'tutor'
          ? `lessons?status=eq.scheduled&scheduled_at=gte.${encodeURIComponent(nowIso)}&order=scheduled_at.asc&limit=5`
          : `lessons?student_id=eq.${profile.id}&status=eq.scheduled&scheduled_at=gte.${encodeURIComponent(nowIso)}&order=scheduled_at.asc&limit=5`;
        const upcoming = await sbFetch(query);

        if (!Array.isArray(upcoming) || upcoming.length === 0) {
          await sendTg(chatId, '📅 Запланированных занятий впереди пока нет.', mainKeyboard);
        } else {
          const lines = upcoming.map((l) => `• <b>${fmtDate(l.scheduled_at)}</b> — ${esc(l.title)}`).join('\n');
          await sendTg(chatId, `📅 <b>Ближайшие занятия (МСК):</b>\n\n${lines}`, mainKeyboard);
        }
      } else if (text === '📚 Домашние задания') {
        const query = profile.role === 'tutor'
          ? 'homeworks?status=eq.submitted&order=created_at.desc&limit=5'
          : `homeworks?student_id=eq.${profile.id}&status=eq.assigned&order=created_at.desc&limit=5`;
        const hws = await sbFetch(query);

        if (!Array.isArray(hws) || hws.length === 0) {
          await sendTg(
            chatId,
            profile.role === 'tutor' ? '✅ Непроверенных домашних работ сейчас нет.' : '🎉 Все домашние задания выполнены!',
            mainKeyboard
          );
        } else {
          const lines = hws.map((h) => `• <b>${esc(h.title)}</b>${h.due_date ? ` (до ${esc(h.due_date)})` : ''}`).join('\n');
          await sendTg(
            chatId,
            `${profile.role === 'tutor' ? '📥 <b>Работы на проверке:</b>' : '📝 <b>Активные задания:</b>'}\n\n${lines}\n\n👉 <a href="${APP_URL}">Открыть в кабинете</a>`,
            mainKeyboard
          );
        }
      } else {
        await sendTg(chatId, 'Выберите нужный раздел на клавиатуре ниже 👇', mainKeyboard);
      }

      return res.status(200).json({ ok: true });
    }

    return res.status(200).json({ status: 'TutorSpace Telegram Bot API is running' });
  } catch (err) {
    return res.status(200).json({ ok: false, crashError: err.message });
  }
};
