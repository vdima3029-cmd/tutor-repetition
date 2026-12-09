module.exports = async function handler(req, res) {
  const VK_TOKEN = process.env.VK_GROUP_TOKEN;
  const VK_CONFIRM = process.env.VK_CONFIRMATION_CODE;
  const SB_URL = process.env.SUPABASE_URL;
  const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const APP_URL = 'https://tutor-repetition.vercel.app';

  if (req.method !== 'POST') {
    return res.status(200).json({ status: 'TutorSpace VK Bot API is running' });
  }

  const body = req.body || {};

  // 1. Подтверждение адреса сервера для VK Callback API
  if (body.type === 'confirmation') {
    return res.status(200).send(String(VK_CONFIRM || ''));
  }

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
      return [];
    }
  }

  async function sendVk(userId, message, withKeyboard = true) {
    if (!VK_TOKEN || !userId) return;
    const params = new URLSearchParams({
      user_id: String(userId),
      random_id: String(Date.now() + Math.floor(Math.random() * 100000)),
      message,
      access_token: VK_TOKEN,
      v: '5.199'
    });

    if (withKeyboard) {
      params.append('keyboard', JSON.stringify({
        one_time: false,
        buttons: [
          [
            { action: { type: 'text', label: '📅 Ближайшие уроки' }, color: 'primary' },
            { action: { type: 'text', label: '💳 Мой баланс' }, color: 'secondary' }
          ],
          [
            { action: { type: 'text', label: '📚 Домашние задания' }, color: 'secondary' },
            { action: { type: 'text', label: '🎨 Открыть платформу' }, color: 'positive' }
          ]
        ]
      }));
    }

    await fetch('https://api.vk.com/method/messages.send', {
      method: 'POST',
      body: params
    });
  }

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

  // 2. Обработка входящего сообщения в группу ВК
  if (body.type === 'message_new' && body.object?.message) {
    const msg = body.object.message;
    const vkUserId = String(msg.from_id);
    const rawText = (msg.text || '').trim();
    const upperText = rawText.toUpperCase();

    // Привязка профиля по коду вида VK-123456
    if (/^VK-\d{4,8}$/.test(upperText)) {
      const updated = await sbFetch(`profiles?vk_link_code=eq.${encodeURIComponent(upperText)}`, {
        method: 'PATCH',
        body: JSON.stringify({ vk_user_id: vkUserId, vk_link_code: null })
      });

      if (updated && updated.length > 0) {
        const user = updated[0];
        await sendVk(
          vkUserId,
          `🎉 Аккаунт успешно привязан!\n\nЗдравствуйте, ${user.full_name}!\nТеперь сюда будут приходить напоминания об уроках за 24 часа и за 1 час, а также уведомления о домашних заданиях.`
        );
        return res.status(200).send('ok');
      } else {
        await sendVk(
          vkUserId,
          '❌ Код привязки не найден или уже использован. Откройте «Настройки» на сайте TutorSpace и скопируйте актуальный код.'
        );
        return res.status(200).send('ok');
      }
    }

    // Поиск привязанного профиля
    const found = await sbFetch(`profiles?vk_user_id=eq.${encodeURIComponent(vkUserId)}&limit=1`);
    const profile = found && found[0];

    if (!profile) {
      await sendVk(
        vkUserId,
        `👋 Привет! Это бот платформы TutorSpace.\n\nЧтобы привязать свой профиль, откройте личный кабинет (${APP_URL}) → раздел «Настройки» → скопируйте ваш код (VK-XXXXXX) и отправьте его сюда в чат.`,
        false
      );
      return res.status(200).send('ok');
    }

    if (rawText === '🎨 Открыть платформу') {
      await sendVk(vkUserId, `👉 Вход в личный кабинет и интерактивную доску:\n${APP_URL}`);
    } else if (rawText === '💳 Мой баланс') {
      if (profile.role === 'tutor') {
        const students = await sbFetch('profiles?role=eq.student&select=full_name,balance_lessons');
        const low = students.filter((s) => (s.balance_lessons || 0) <= 1);
        const lowList = low.length > 0
          ? low.map((s) => `• ${s.full_name}: ${s.balance_lessons || 0} ур.`).join('\n')
          : 'У всех учеников достаточно оплаченных уроков.';
        await sendVk(vkUserId, `👥 Всего учеников: ${students.length}\n\n⚠️ Заканчивается абонемент:\n${lowList}`);
      } else {
        await sendVk(
          vkUserId,
          `💳 Ваш баланс абонемента: ${profile.balance_lessons || 0} занятий.\nСтавка: ${profile.hourly_rate || 1000} ₽ / урок.`
        );
      }
    } else if (rawText === '📅 Ближайшие уроки') {
      const nowIso = new Date().toISOString();
      const query = profile.role === 'tutor'
        ? `lessons?status=eq.scheduled&scheduled_at=gte.${encodeURIComponent(nowIso)}&order=scheduled_at.asc&limit=5`
        : `lessons?student_id=eq.${profile.id}&status=eq.scheduled&scheduled_at=gte.${encodeURIComponent(nowIso)}&order=scheduled_at.asc&limit=5`;
      const upcoming = await sbFetch(query);

      if (!upcoming || upcoming.length === 0) {
        await sendVk(vkUserId, '📅 Запланированных занятий впереди пока нет.');
      } else {
        const lines = upcoming.map((l) => `• ${fmtDate(l.scheduled_at)} — ${l.title}`).join('\n');
        await sendVk(vkUserId, `📅 Ближайшие занятия (МСК):\n\n${lines}`);
      }
    } else if (rawText === '📚 Домашние задания') {
      const query = profile.role === 'tutor'
        ? 'homeworks?status=eq.submitted&order=created_at.desc&limit=5'
        : `homeworks?student_id=eq.${profile.id}&status=eq.assigned&order=created_at.desc&limit=5`;
      const hws = await sbFetch(query);

      if (!hws || hws.length === 0) {
        await sendVk(
          vkUserId,
          profile.role === 'tutor' ? '✅ Непроверенных домашних работ сейчас нет.' : '🎉 Все домашние задания выполнены!'
        );
      } else {
        const lines = hws.map((h) => `• ${h.title}${h.due_date ? ` (до ${h.due_date})` : ''}`).join('\n');
        await sendVk(
          vkUserId,
          `${profile.role === 'tutor' ? '📥 Работы на проверке:' : '📝 Активные задания:'}\n\n${lines}\n\n👉 Открыть в кабинете: ${APP_URL}`
        );
      }
    } else {
      await sendVk(vkUserId, 'Выберите нужный раздел на кнопках ниже 👇');
    }

    return res.status(200).send('ok');
  }

  return res.status(200).send('ok');
};
