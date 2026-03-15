import TelegramBot from 'node-telegram-bot-api';
import { Bot } from './bot';
import { getConfig, getDefaults, isDefaultConfig, updateConfig } from './config';
import { BotConfig } from './types';
import { logger } from './logger';
import { getWeeklyStats } from './stats';

// ── Field metadata ────────────────────────────────────────────────────────────

const NUMBER_FIELDS = new Set<keyof BotConfig>([
  'orderBookPosition', 'minBestBidUsd', 'minDaysToExpiration',
  'minVolumeAllTime', 'minVolume24h', 'minBidPriceCents',
  'maxBidPriceCents', 'orderAmountUsd', 'pollIntervalMs',
]);

const BOOLEAN_FIELDS = new Set<keyof BotConfig>([
  'onlyPointsMarkets', 'tradeBothSides', 'degenMode',
]);

const ARRAY_FIELDS = new Set<keyof BotConfig>(['categories']);

const BOOLEAN_TRUE = new Set(['true', 'on', '1', 'yes', 'да']);
const BOOLEAN_FALSE = new Set(['false', 'off', '0', 'no', 'нет']);

/** Categories available for toggle in Telegram UI (display name → config value) */
const ALL_CATEGORIES: { label: string; value: string }[] = [
  { label: 'Sports',    value: 'sports' },
  { label: 'Politics',  value: 'politics' },
  { label: 'Crypto',    value: 'crypto' },
  { label: 'New',       value: 'new' },
  { label: 'Culture',   value: 'culture' },
  { label: 'Economy',   value: 'economy' },
  { label: 'NBA',       value: 'nba' },
  { label: 'Soccer',    value: 'soccer' },
  { label: 'Esports',   value: 'esports' },
  { label: 'NFL',       value: 'nfl' },
  { label: 'NHL',       value: 'nhl' },
  { label: 'Cricket',   value: 'cricket' },
  { label: 'Olympics',  value: 'olympics' },
  { label: 'Finance',   value: 'finance' },
  { label: 'NCAAM',     value: 'ncaam' },
  { label: 'Oscars',    value: 'oscars' },
];

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmtUptime(ms: number): string {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const parts: string[] = [];
  if (d) parts.push(`${d}д`);
  if (h) parts.push(`${h}ч`);
  if (m) parts.push(`${m} мин`);
  parts.push(`${sec} сек`);
  return parts.join(' ');
}

function fmtNum(n: number): string {
  return n.toLocaleString('en-US').replace(/,/g, ',');
}

function esc(s: string): string {
  return s.replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
}

// ── TelegramUI ────────────────────────────────────────────────────────────────

export class TelegramUI {
  private tgBot: TelegramBot | null = null;
  private allowedChatId: number | null = null;
  /** Chat → config field awaiting text input */
  private pendingInput = new Map<number, keyof BotConfig>();
  /** Ephemeral index for blacklist screen (callback_data is limited to 64 bytes) */
  private blKeys: string[] = [];
  /** Current blacklist page (0-based) */
  private blPage = 0;
  private readonly BL_PAGE_SIZE = 10;
  /** Last bot message ID per chat — used to delete old messages before sending new ones */
  private lastMsgId = new Map<number, number>();

  constructor(private readonly bot: Bot) {}

  start(): void {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) {
      logger.info('TELEGRAM_BOT_TOKEN not set — Telegram UI disabled');
      return;
    }

    const chatIdEnv = process.env.TELEGRAM_CHAT_ID;
    if (chatIdEnv) this.allowedChatId = parseInt(chatIdEnv, 10);

    this.tgBot = new TelegramBot(token, { polling: true });

    // Detect duplicate bot instance
    this.tgBot.on('polling_error', (err: Error) => {
      if (err.message?.includes('409 Conflict')) {
        logger.error('Another bot instance is already running with this token! Shutting down Telegram polling.');
        this.tgBot?.stopPolling();
        return;
      }
      logger.error(`Telegram polling error: ${err.message}`);
    });

    // Register /start command so Telegram shows the Menu button
    this.tgBot.setMyCommands([
      { command: 'start', description: 'Открыть бота' },
      { command: 'status', description: 'Статус бота' },
      { command: 'config', description: 'Настройки' },
      { command: 'cancel_all', description: 'Отменить все ордера' },
    ]).catch(() => {});

    // Commands
    this.tgBot.onText(/\/start/, msg => {
      if (!this.guard(msg)) return;
      this.sendReplyKeyboard(msg.chat.id);
      if (isDefaultConfig()) {
        this.send(msg.chat.id, '⚠️ У вас стоят дефолтные настройки — настройте бота через Меню → Настройки');
      }
      this.sendStatusScreen(msg.chat.id);
    });
    this.tgBot.onText(/\/help/, msg => this.guard(msg) && this.sendStatusScreen(msg.chat.id));
    this.tgBot.onText(/\/status/, msg => this.guard(msg) && this.sendStatusScreen(msg.chat.id));
    this.tgBot.onText(/\/config/, msg => this.guard(msg) && this.sendSettingsScreen(msg.chat.id));
    this.tgBot.onText(/\/cancel_all/, msg => this.guard(msg) && this.handleCancelAll(msg.chat.id));

    // Inline buttons
    this.tgBot.on('callback_query', query => this.handleCallback(query));

    // Free-text input + reply keyboard buttons
    this.tgBot.on('message', msg => {
      if (!msg.text || msg.text.startsWith('/')) return;
      if (!this.guard(msg)) return;

      // Handle reply keyboard buttons — delete user's message to keep chat clean
      if (msg.text === '📊 Статус') {
        this.deleteMsg(msg.chat.id, msg.message_id);
        this.sendStatusScreen(msg.chat.id);
        return;
      }
      if (msg.text === '⚙️ Настройки') {
        this.deleteMsg(msg.chat.id, msg.message_id);
        this.sendSettingsScreen(msg.chat.id);
        return;
      }
      if (msg.text === '🚫 Блэклист') {
        this.deleteMsg(msg.chat.id, msg.message_id);
        this.sendBlacklistScreen(msg.chat.id);
        return;
      }
      if (msg.text === '▶️ Старт') {
        this.deleteMsg(msg.chat.id, msg.message_id);
        this.handleReplyStart(msg.chat.id);
        return;
      }
      if (msg.text === '🔴 Стоп') {
        this.deleteMsg(msg.chat.id, msg.message_id);
        this.handleReplyStop(msg.chat.id);
        return;
      }

      this.handleTextInput(msg);
    });

    logger.success('Telegram bot started');
  }

  // ── Guard ───────────────────────────────────────────────────────────────────

  private guard(msg: TelegramBot.Message): boolean {
    if (this.allowedChatId === null) return true;
    return msg.chat.id === this.allowedChatId;
  }

  private guardQuery(query: TelegramBot.CallbackQuery): boolean {
    const chatId = query.message?.chat.id;
    if (!chatId) return false;
    if (this.allowedChatId !== null && chatId !== this.allowedChatId) {
      this.tgBot?.answerCallbackQuery(query.id, { text: 'Нет доступа' });
      return false;
    }
    return true;
  }

  // ── Send helpers ────────────────────────────────────────────────────────────

  /** Delete a message silently (ignore errors). */
  private deleteMsg(chatId: number, msgId: number): void {
    this.tgBot?.deleteMessage(chatId, msgId).catch(() => {});
  }

  /** Send a one-off notification message (not tracked as "last message"). */
  private send(chatId: number, text: string, opts?: TelegramBot.SendMessageOptions): void {
    this.tgBot?.sendMessage(chatId, text, { parse_mode: 'Markdown', ...opts }).catch(err => {
      logger.error(`Telegram send error: ${(err as Error).message}`);
    });
  }

  /**
   * Show a screen message.
   *
   * - **Callback context** (`cbMsgId` provided): edit the inline-button message
   *   in-place — standard Telegram UX, no flicker.
   * - **Text / command context** (no `cbMsgId`): delete the previous bot message
   *   and send a fresh one at the bottom of the chat so the user always sees it.
   */
  private async upsert(
    chatId: number,
    text: string,
    opts?: TelegramBot.SendMessageOptions,
    cbMsgId?: number,
  ): Promise<void> {
    if (cbMsgId) {
      // Callback context → edit the message that carries the inline buttons
      try {
        const editOpts: TelegramBot.EditMessageTextOptions = {
          chat_id: chatId,
          message_id: cbMsgId,
          parse_mode: 'Markdown',
        };
        const rm = opts?.reply_markup;
        if (rm && 'inline_keyboard' in rm) {
          editOpts.reply_markup = rm as TelegramBot.InlineKeyboardMarkup;
        }
        await this.tgBot?.editMessageText(text, editOpts);
        this.lastMsgId.set(chatId, cbMsgId);
        return;
      } catch {
        // Message may have been deleted or too old — fall through to fresh send
      }
    }

    // Text / command context → delete old message, send new one at the bottom
    const oldMsgId = this.lastMsgId.get(chatId);
    if (oldMsgId) {
      this.deleteMsg(chatId, oldMsgId);
    }
    try {
      const sent = await this.tgBot?.sendMessage(chatId, text, { parse_mode: 'Markdown', ...opts });
      if (sent) this.lastMsgId.set(chatId, sent.message_id);
    } catch (err) {
      logger.error(`Telegram send error: ${(err as Error).message}`);
    }
  }

  /** Send persistent reply keyboard (bottom buttons). */
  private sendReplyKeyboard(chatId: number): void {
    this.tgBot?.sendMessage(chatId, '👋', {
      reply_markup: {
        keyboard: [
          [{ text: '📊 Статус' }, { text: '⚙️ Настройки' }],
          [{ text: '🚫 Блэклист' }],
          [{ text: '▶️ Старт' }, { text: '🔴 Стоп' }],
        ],
        resize_keyboard: true,
        is_persistent: true,
      },
    }).catch(() => {});
  }

  private async handleReplyStart(chatId: number): Promise<void> {
    if (this.bot.isRunning) {
      this.send(chatId, 'Уже работает');
      return;
    }
    this.send(chatId, '▶️ *Бот запускается…*');
    try {
      await this.bot.resume();
      this.send(chatId, '🟢 *Бот запущен*');
    } catch (err) {
      this.send(chatId, `Ошибка запуска: ${(err as Error).message}`);
    }
  }

  private async handleReplyStop(chatId: number): Promise<void> {
    if (!this.bot.isRunning) {
      this.send(chatId, 'Уже остановлен');
      return;
    }
    this.send(chatId, '⏹ *Остановка бота и отмена всех ордеров…*');
    try {
      const count = await this.bot.stopAndCancelAll();
      this.send(chatId, `🔴 *Бот остановлен.* Отменено ордеров: \`${count}\``);
    } catch (err) {
      this.send(chatId, `Ошибка остановки: ${(err as Error).message}`);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  SCREEN 1: STATUS (15.png)
  // ══════════════════════════════════════════════════════════════════════════════

  private async sendStatusScreen(chatId: number, cbMsgId?: number): Promise<void> {
    const running = this.bot.isRunning;
    const cfg = getConfig();

    let orderCount = 0;
    let uptimeMs = 0;
    try {
      const s = await this.bot.getStatus();
      orderCount = s.openOrders;
      uptimeMs = s.uptimeMs;
    } catch {}

    const pollSec = (cfg.pollIntervalMs / 1000).toFixed(0);
    const minPrice = cfg.minBidPriceCents > 0 ? `${cfg.minBidPriceCents}¢` : 'Отключено';
    const maxPrice = cfg.maxBidPriceCents < 100 ? `${cfg.maxBidPriceCents}¢` : 'Отключено';

    const lines = [
      '📊 *Статус мониторинга*',
      '',
      running ? '✅ Мониторинг активен' : '🔴 Мониторинг остановлен',
      `✅ Отслеживается ордеров: *${orderCount}*`,
      `✅ Проверка позиций: каждые *${pollSec} секунд*`,
      '',
      '⚙️ *Настройки:*',
      `• Позиция в orderbook: ${cfg.orderBookPosition}`,
      `• Мин. сумма на лучшем биде: ${fmtNum(cfg.minBestBidUsd)}$`,
      `• Мин. цена бида: ${minPrice}`,
      `• Макс. цена бида: ${maxPrice}`,
      '',
      `🕐 Работает: ${uptimeMs > 0 ? fmtUptime(uptimeMs) : '—'}`,
    ];

    if (isDefaultConfig()) {
      lines.push('', '⚠️ _У вас стоят дефолтные настройки_');
    }

    const startStopBtn = running
      ? { text: '🔴 Стоп 🔴', callback_data: 'bot_stop' }
      : { text: '▶️ Старт ▶️', callback_data: 'bot_start' };

    await this.upsert(chatId, lines.join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [startStopBtn],
          [{ text: 'Меню', callback_data: 'menu' }],
        ],
      },
    }, cbMsgId);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  SCREEN: MENU
  // ══════════════════════════════════════════════════════════════════════════════

  private async sendMenuScreen(chatId: number, cbMsgId?: number): Promise<void> {
    await this.upsert(chatId, '📋 *Меню*', {
      reply_markup: {
        inline_keyboard: [
          [{ text: '⚙️ Настройки', callback_data: 'screen_settings' }],
          [{ text: '📊 Статистика', callback_data: 'screen_stats' }],
          [{ text: `🚫 Блэклист (${(getConfig().blacklist ?? []).length})`, callback_data: 'screen_blacklist' }],
          [{ text: '🗑 Отменить все ордера', callback_data: 'cancel_all_orders' }],
          [
            { text: '▶️ Старт', callback_data: 'bot_start' },
            { text: '🔴 Стоп', callback_data: 'bot_stop' },
          ],
          [{ text: 'Назад', callback_data: 'screen_status' }],
        ],
      },
    }, cbMsgId);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  SCREEN 2: SETTINGS (16.png)
  // ══════════════════════════════════════════════════════════════════════════════

  private async sendSettingsScreen(chatId: number, cbMsgId?: number): Promise<void> {
    const cfg = getConfig();

    const minPrice = cfg.minBidPriceCents > 0 ? `${cfg.minBidPriceCents}¢` : 'disabled';
    const maxPrice = cfg.maxBidPriceCents < 100 ? `${cfg.maxBidPriceCents}¢` : 'disabled';
    const vol24h = cfg.minVolume24h > 0 ? `$${fmtNum(cfg.minVolume24h)}` : 'disabled';
    const onlyCrypto = cfg.onlyPointsMarkets ? '✅ Включен' : '❌ Выключен';
    const degen = cfg.degenMode ? '✅ Включен' : '❌ Выключен';

    const lines = [
      '*Ордербук*',
      `Позиция в стакане: *${cfg.orderBookPosition}*`,
      `Сумма ордера: *$${cfg.orderAmountUsd}*`,
      '',
      '*Режимы/настройки маркетов*',
      `Мин. дней до окончания: *${cfg.minDaysToExpiration} дней*`,
      `Пропускать маркеты на цену крипты: ${onlyCrypto}`,
      `Деген режим: ${degen}`,
      '',
      '*Фильтр по объёму (Volume)*',
      `Мин. total volume USD: *$${fmtNum(cfg.minVolumeAllTime)}*`,
      `Мин. 24h volume USD: *${vol24h}*`,
      '',
      'Бот всегда смотрит на yes/no и выбирает лучший вариант, '
        + 'учитывая ваши настройки деген режима. Если деген режим '
        + 'отключен и ставка yes \\- 80%, а no \\- 20%, то бот будет ставить на '
        + 'yes. Если деген режим включен и ставка yes \\- 80%, а no \\- 20%, то '
        + 'бот будет ставить на no. Если же в моменте ставка развернется, '
        + 'то бот переставит ставку на противоположный outcome.',
      '',
      '✨ _Predict Points условия (всегда включены)_',
      '',
      'Маркеты с бидами вне этих параметров будут игнорироваться.',
    ];

    const keyboard: TelegramBot.InlineKeyboardButton[][] = [
      [
        { text: 'Установить мин. цену', callback_data: 'set_minBidPriceCents' },
        { text: 'Установить макс. цену', callback_data: 'set_maxBidPriceCents' },
      ],
      [{ text: 'Установить мин. сумму $', callback_data: 'set_minBestBidUsd' }],
      [{ text: 'Установить позицию в стакане', callback_data: 'set_orderBookPosition' }],
      [{ text: 'Сумма ордера $', callback_data: 'set_orderAmountUsd' }],
      [{ text: 'Деген режим', callback_data: 'toggle_degenMode' }],
      [{ text: 'Фильтр по окончанию', callback_data: 'set_minDaysToExpiration' }],
      [{ text: 'Пропускать маркеты на цену крипты', callback_data: 'toggle_onlyPointsMarkets' }],
      [{ text: 'Рынки (теги)', callback_data: 'screen_categories' }],
      [
        { text: 'Мин. total volume $', callback_data: 'set_minVolumeAllTime' },
        { text: 'Мин. 24h volume $', callback_data: 'set_minVolume24h' },
      ],
      [{ text: 'Сбросить настройки', callback_data: 'reset_config' }],
      [{ text: 'Назад', callback_data: 'screen_status' }],
    ];

    await this.upsert(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: keyboard } }, cbMsgId);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  SCREEN 3: STATS (14.png)
  // ══════════════════════════════════════════════════════════════════════════════

  private async sendStatsScreen(chatId: number, cbMsgId?: number): Promise<void> {
    const weeks = getWeeklyStats();

    const lines = [
      '*Статистика по неделям*',
    ];

    if (weeks.length === 0) {
      lines.push('', '_Нет данных._');
    } else {
      for (const w of weeks) {
        const avgBalance = w.balanceCount > 0 ? w.balanceSum / w.balanceCount : 0;
        lines.push(
          '',
          `*Неделя ${w.week}*`,
          `• Время работы: ${fmtUptime(w.uptimeMs)}`,
          `• Среднее удержание: ${fmtNum(Math.round(avgBalance * 100) / 100)} USDT`,
          `• Сессий: ${w.sessions}`,
        );
      }
    }

    await this.upsert(chatId, lines.join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Назад', callback_data: 'menu' }],
        ],
      },
    }, cbMsgId);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  SCREEN 4: CATEGORIES (17.png)
  // ══════════════════════════════════════════════════════════════════════════════

  private async sendCategoriesScreen(chatId: number, cbMsgId?: number): Promise<void> {
    const cfg = getConfig();
    const cats = cfg.categories.map(c => c.toLowerCase());
    const isAllMode = cats.length === 0 || cats.includes('all');
    const active = new Set(cats);
    const activeCount = isAllMode
      ? ALL_CATEGORIES.length
      : ALL_CATEGORIES.filter(c => active.has(c.value)).length;

    const lines = [
      '*Фильтрация по рынкам*',
      '',
      isAllMode
        ? `🌐 Все рынки (фильтр отключён)`
        : `Активно: ${activeCount} из ${ALL_CATEGORIES.length}`,
      '',
      'Выберите рынки которые нужно исключить из поиска:',
    ];

    // Build 2-column grid of toggle buttons
    const grid: TelegramBot.InlineKeyboardButton[][] = [];
    for (let i = 0; i < ALL_CATEGORIES.length; i += 2) {
      const row: TelegramBot.InlineKeyboardButton[] = [];
      for (let j = i; j < i + 2 && j < ALL_CATEGORIES.length; j++) {
        const cat = ALL_CATEGORIES[j];
        const isOn = isAllMode || active.has(cat.value);
        row.push({
          text: isOn ? `✓ ${cat.label}` : cat.label,
          callback_data: `cat_${cat.value}`,
        });
      }
      grid.push(row);
    }

    grid.push([{
      text: isAllMode ? '🌐 Все рынки ✓' : '🌐 Все рынки (без фильтра)',
      callback_data: 'cat_all',
    }]);
    grid.push([{ text: 'Включить все', callback_data: 'cat_enable_all' }]);
    grid.push([{ text: 'Выключить все', callback_data: 'cat_disable_all' }]);
    grid.push([{ text: 'Назад', callback_data: 'screen_settings' }]);

    await this.upsert(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: grid } }, cbMsgId);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  SCREEN 5: BLACKLIST
  // ══════════════════════════════════════════════════════════════════════════════

  private async sendBlacklistScreen(chatId: number, cbMsgId?: number): Promise<void> {
    const cfg = getConfig();
    const bl = new Set(cfg.blacklist ?? []);
    const outcomes = this.bot.getActiveOutcomes();

    // Build full key list
    const allKeys = new Set([...outcomes.map(o => o.key), ...bl]);
    this.blKeys = [...allKeys].sort();

    const total = this.blKeys.length;
    const totalPages = Math.max(1, Math.ceil(total / this.BL_PAGE_SIZE));
    if (this.blPage >= totalPages) this.blPage = totalPages - 1;
    if (this.blPage < 0) this.blPage = 0;

    const start = this.blPage * this.BL_PAGE_SIZE;
    const end = Math.min(start + this.BL_PAGE_SIZE, total);
    const pageItems = this.blKeys.slice(start, end);

    const lines = [
      '🚫 *Блэклист*',
      '',
      bl.size === 0
        ? 'Блэклист пуст — все ауткомы доступны.'
        : `Заблокировано: *${bl.size}*`,
    ];

    const keyboard: TelegramBot.InlineKeyboardButton[][] = [];

    if (total === 0) {
      lines.push('', '_Нет активных ордеров._');
    } else {
      if (totalPages > 1) {
        lines.push(`Стр. ${this.blPage + 1}/${totalPages} (${total} шт.)`);
      }
      lines.push('');
      for (let j = 0; j < pageItems.length; j++) {
        const i = start + j; // global index
        const key = pageItems[j];
        const active = outcomes.find(o => o.key === key);
        const isBlocked = bl.has(key);
        const icon = isBlocked ? '🚫' : '✅';

        const title = active ? esc(active.marketTitle) : key.split(':')[0];
        const outcome = active ? active.outcomeName : '?';
        lines.push(`${icon} *${i + 1}.* ${title} / ${esc(outcome)}`);

        keyboard.push([{
          text: `${icon} ${i + 1}. ${outcome}`,
          callback_data: `bl:${i}`,
        }]);
      }
    }

    // Pagination buttons
    if (totalPages > 1) {
      const nav: TelegramBot.InlineKeyboardButton[] = [];
      if (this.blPage > 0) {
        nav.push({ text: '⬅️', callback_data: 'bl_prev' });
      }
      nav.push({ text: `${this.blPage + 1}/${totalPages}`, callback_data: 'bl_noop' });
      if (this.blPage < totalPages - 1) {
        nav.push({ text: '➡️', callback_data: 'bl_next' });
      }
      keyboard.push(nav);
    }

    if (bl.size > 0) {
      keyboard.push([{ text: '🗑 Очистить блэклист', callback_data: 'clear_blacklist' }]);
    }
    keyboard.push([{ text: 'Назад', callback_data: 'menu' }]);

    await this.upsert(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: keyboard } }, cbMsgId);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  CALLBACK ROUTER
  // ══════════════════════════════════════════════════════════════════════════════

  private async handleCallback(query: TelegramBot.CallbackQuery): Promise<void> {
    if (!this.guardQuery(query)) return;

    const chatId = query.message!.chat.id;
    const msgId = query.message!.message_id;
    const data = query.data ?? '';

    // ── Navigation ──────────────────────────────────────────────────────────
    if (data === 'screen_status') {
      this.tgBot?.answerCallbackQuery(query.id);
      await this.sendStatusScreen(chatId, msgId);
      return;
    }
    if (data === 'menu') {
      this.tgBot?.answerCallbackQuery(query.id);
      await this.sendMenuScreen(chatId, msgId);
      return;
    }
    if (data === 'screen_settings') {
      this.tgBot?.answerCallbackQuery(query.id);
      await this.sendSettingsScreen(chatId, msgId);
      return;
    }
    if (data === 'screen_stats') {
      this.tgBot?.answerCallbackQuery(query.id);
      await this.sendStatsScreen(chatId, msgId);
      return;
    }
    if (data === 'screen_categories') {
      this.tgBot?.answerCallbackQuery(query.id);
      await this.sendCategoriesScreen(chatId, msgId);
      return;
    }
    if (data === 'screen_blacklist') {
      this.blPage = 0;
      this.tgBot?.answerCallbackQuery(query.id);
      await this.sendBlacklistScreen(chatId, msgId);
      return;
    }

    // ── Start / Stop ────────────────────────────────────────────────────────
    if (data === 'bot_start') {
      if (this.bot.isRunning) {
        this.tgBot?.answerCallbackQuery(query.id, { text: 'Уже работает' });
        return;
      }
      this.tgBot?.answerCallbackQuery(query.id, { text: 'Запускаю…' });
      this.send(chatId, '▶️ *Бот запускается…*');
      try {
        await this.bot.resume();
        this.send(chatId, '🟢 *Бот запущен*');
      } catch (err) {
        this.send(chatId, `Ошибка запуска: ${(err as Error).message}`);
      }
      return;
    }
    if (data === 'bot_stop') {
      if (!this.bot.isRunning) {
        this.tgBot?.answerCallbackQuery(query.id, { text: 'Уже остановлен' });
        return;
      }
      this.tgBot?.answerCallbackQuery(query.id, { text: 'Останавливаю…' });
      this.send(chatId, '⏹ *Остановка бота и отмена всех ордеров…*');
      try {
        const count = await this.bot.stopAndCancelAll();
        this.send(chatId, `🔴 *Бот остановлен.* Отменено ордеров: \`${count}\``);
      } catch (err) {
        this.send(chatId, `Ошибка остановки: ${(err as Error).message}`);
      }
      return;
    }

    // ── Cancel all orders ─────────────────────────────────────────────────
    if (data === 'cancel_all_orders') {
      this.tgBot?.answerCallbackQuery(query.id, { text: 'Отменяю ордера…' });
      await this.handleCancelAll(chatId);
      return;
    }

    // ── Blacklist pagination ──────────────────────────────────────────────
    if (data === 'bl_prev') {
      this.blPage = Math.max(0, this.blPage - 1);
      this.tgBot?.answerCallbackQuery(query.id);
      await this.sendBlacklistScreen(chatId, msgId);
      return;
    }
    if (data === 'bl_next') {
      this.blPage++;
      this.tgBot?.answerCallbackQuery(query.id);
      await this.sendBlacklistScreen(chatId, msgId);
      return;
    }
    if (data === 'bl_noop') {
      this.tgBot?.answerCallbackQuery(query.id);
      return;
    }

    // ── Blacklist toggles ─────────────────────────────────────────────────
    if (data.startsWith('bl:')) {
      const idx = parseInt(data.slice(3), 10);
      const key = this.blKeys[idx];
      if (!key) {
        this.tgBot?.answerCallbackQuery(query.id, { text: 'Обновите список' });
        await this.sendBlacklistScreen(chatId, msgId);
        return;
      }
      const cfg = getConfig();
      const bl = cfg.blacklist ?? [];
      if (bl.includes(key)) {
        this.bot.unblacklistOutcome(key);
        this.tgBot?.answerCallbackQuery(query.id, { text: 'Разблокировано' });
      } else {
        await this.bot.blacklistOutcome(key);
        this.tgBot?.answerCallbackQuery(query.id, { text: 'Заблокировано и отменено' });
      }
      await this.sendBlacklistScreen(chatId, msgId);
      return;
    }
    if (data === 'clear_blacklist') {
      this.bot.clearBlacklist();
      this.tgBot?.answerCallbackQuery(query.id, { text: 'Блэклист очищен' });
      await this.sendBlacklistScreen(chatId, msgId);
      return;
    }

    // ── Category toggles ──────────────────────────────────────────────────
    if (data === 'cat_all') {
      // Toggle "all markets" mode
      const cfg = getConfig();
      const isAll = cfg.categories.length === 0 || cfg.categories.map(c => c.toLowerCase()).includes('all');
      try {
        if (isAll) {
          // Switch from all → default set
          updateConfig({ categories: ALL_CATEGORIES.map(c => c.value) });
          this.tgBot?.answerCallbackQuery(query.id, { text: 'Фильтр включён' });
        } else {
          // Switch to all
          updateConfig({ categories: ['all'] });
          this.tgBot?.answerCallbackQuery(query.id, { text: 'Все рынки' });
        }
        await this.sendCategoriesScreen(chatId, msgId);
      } catch (err) {
        this.tgBot?.answerCallbackQuery(query.id, { text: (err as Error).message });
      }
      return;
    }
    if (data.startsWith('cat_') && data !== 'cat_enable_all' && data !== 'cat_disable_all') {
      const value = data.slice(4);
      const cfg = getConfig();
      let cats = cfg.categories.map(c => c.toLowerCase());

      // If currently in "all" mode, switching to specific category means
      // enable all individual categories first, then toggle the clicked one off
      const isAll = cats.length === 0 || cats.includes('all');
      if (isAll) {
        cats = ALL_CATEGORIES.map(c => c.value);
      }

      const idx = cats.indexOf(value);
      if (idx >= 0) {
        cats.splice(idx, 1);
      } else {
        cats.push(value);
      }
      try {
        updateConfig({ categories: cats });
        this.tgBot?.answerCallbackQuery(query.id, { text: idx >= 0 ? `${value} выключен` : `${value} включен` });
        await this.sendCategoriesScreen(chatId, msgId);
      } catch (err) {
        this.tgBot?.answerCallbackQuery(query.id, { text: (err as Error).message });
      }
      return;
    }
    if (data === 'cat_enable_all') {
      try {
        updateConfig({ categories: ALL_CATEGORIES.map(c => c.value) });
        this.tgBot?.answerCallbackQuery(query.id, { text: 'Все теги включены' });
        await this.sendCategoriesScreen(chatId, msgId);
      } catch (err) {
        this.tgBot?.answerCallbackQuery(query.id, { text: (err as Error).message });
      }
      return;
    }
    if (data === 'cat_disable_all') {
      try {
        updateConfig({ categories: [] });
        this.tgBot?.answerCallbackQuery(query.id, { text: 'Все теги выключены (= все рынки)' });
        await this.sendCategoriesScreen(chatId, msgId);
      } catch (err) {
        this.tgBot?.answerCallbackQuery(query.id, { text: (err as Error).message });
      }
      return;
    }

    // ── Boolean toggles ─────────────────────────────────────────────────────
    if (data.startsWith('toggle_')) {
      const key = data.slice(7) as keyof BotConfig;
      const cfg = getConfig();
      const newVal = !(cfg[key] as boolean);
      try {
        updateConfig({ [key]: newVal } as Partial<BotConfig>);
        const label = newVal ? '✅ Включен' : '❌ Выключен';
        this.tgBot?.answerCallbackQuery(query.id, { text: `${key}: ${label}` });
        await this.sendSettingsScreen(chatId, msgId);
      } catch (err) {
        this.tgBot?.answerCallbackQuery(query.id, { text: (err as Error).message });
      }
      return;
    }

    // ── Numeric / array input prompts ───────────────────────────────────────
    if (data.startsWith('set_')) {
      const key = data.slice(4) as keyof BotConfig;
      this.pendingInput.set(chatId, key);
      this.tgBot?.answerCallbackQuery(query.id);

      const prompts: Partial<Record<keyof BotConfig, string>> = {
        minBidPriceCents: 'Введите мин. цену бида в центах (0 = отключить):',
        maxBidPriceCents: 'Введите макс. цену бида в центах (100 = отключить):',
        minBestBidUsd: 'Введите мин. сумму на лучшем биде ($):',
        orderBookPosition: 'Введите позицию в стакане (1–5):',
        orderAmountUsd: 'Введите сумму ордера в USD:',
        minDaysToExpiration: 'Введите мин. дней до окончания:',
        minVolumeAllTime: 'Введите мин. total volume ($):',
        minVolume24h: 'Введите мин. 24h volume ($ или 0 = отключить):',
        categories: 'Введите теги через запятую (например: crypto, politics, sports):',
      };

      const cfg = getConfig();
      const current = cfg[key];
      const currentStr = Array.isArray(current) ? current.join(', ') : String(current);

      this.send(chatId, `${prompts[key] ?? `Введите значение для ${key}:`}\n\nТекущее: \`${currentStr}\``, {
        reply_markup: { force_reply: true },
      });
      return;
    }

    // ── Reset config ────────────────────────────────────────────────────────
    if (data === 'reset_config') {
      this.tgBot?.answerCallbackQuery(query.id);
      await this.upsert(chatId, '⚠️ *Сбросить все настройки?*\nВсе параметры вернутся к значениям по умолчанию.', {
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Да, сбросить', callback_data: 'reset_confirm' },
              { text: '❌ Отмена', callback_data: 'screen_settings' },
            ],
          ],
        },
      }, msgId);
      return;
    }
    if (data === 'reset_confirm') {
      try {
        const defaults = getDefaults();
        const { markets, ...rest } = defaults;
        updateConfig(rest);
        this.tgBot?.answerCallbackQuery(query.id, { text: 'Настройки сброшены' });
        await this.sendSettingsScreen(chatId, msgId);
      } catch (err) {
        this.tgBot?.answerCallbackQuery(query.id, { text: (err as Error).message });
      }
      return;
    }

    this.tgBot?.answerCallbackQuery(query.id);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  TEXT INPUT HANDLER (for setting values via reply)
  // ══════════════════════════════════════════════════════════════════════════════

  private async handleTextInput(msg: TelegramBot.Message): Promise<void> {
    const chatId = msg.chat.id;
    const key = this.pendingInput.get(chatId);
    if (!key) return;

    this.pendingInput.delete(chatId);
    const raw = (msg.text ?? '').trim();

    let parsed: unknown;

    if (NUMBER_FIELDS.has(key)) {
      parsed = Number(raw);
      if (isNaN(parsed as number)) {
        this.send(chatId, `❌ \`${key}\` должно быть числом`);
        return;
      }
    } else if (BOOLEAN_FIELDS.has(key)) {
      const lower = raw.toLowerCase();
      if (BOOLEAN_TRUE.has(lower)) parsed = true;
      else if (BOOLEAN_FALSE.has(lower)) parsed = false;
      else {
        this.send(chatId, `❌ Укажите true/false/on/off/да/нет`);
        return;
      }
    } else if (ARRAY_FIELDS.has(key)) {
      parsed = raw.split(',').map(s => s.trim()).filter(Boolean);
    } else {
      parsed = raw;
    }

    try {
      updateConfig({ [key]: parsed } as Partial<BotConfig>);
      const display = Array.isArray(parsed) ? (parsed as string[]).join(', ') : String(parsed);
      this.send(chatId, `✅ \`${key}\` = \`${display}\``);
      // Re-show settings screen
      await this.sendSettingsScreen(chatId);
    } catch (err) {
      this.send(chatId, `❌ Ошибка: ${(err as Error).message}`);
    }
  }

  // ── Legacy command handler ──────────────────────────────────────────────────

  private async handleCancelAll(chatId: number): Promise<void> {
    try {
      const count = await this.bot.cancelAllOrders();
      this.send(chatId, count > 0
        ? `Отменено ордеров: \`${count}\``
        : 'Нет открытых ордеров');
    } catch (err) {
      this.send(chatId, `Ошибка: ${(err as Error).message}`);
    }
  }
}
