const R = '\x1b[0m';
const BOLD = '\x1b[1m';
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const BLUE = '\x1b[34m';
const MAGENTA = '\x1b[35m';
const CYAN = '\x1b[36m';
const GRAY = '\x1b[90m';

function ts(): string {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

export const logger = {
  info: (msg: string, ...args: unknown[]) =>
    console.log(`${GRAY}[${ts()}]${R} ${BLUE}INFO ${R} ${msg}`, ...args),

  success: (msg: string, ...args: unknown[]) =>
    console.log(`${GRAY}[${ts()}]${R} ${GREEN}${BOLD}OK   ${R} ${msg}`, ...args),

  warn: (msg: string, ...args: unknown[]) =>
    console.log(`${GRAY}[${ts()}]${R} ${YELLOW}WARN ${R} ${msg}`, ...args),

  error: (msg: string, ...args: unknown[]) =>
    console.log(`${GRAY}[${ts()}]${R} ${RED}${BOLD}ERR  ${R} ${msg}`, ...args),

  debug: (msg: string, ...args: unknown[]) => {
    if (process.env.DEBUG === 'true') {
      console.log(`${GRAY}[${ts()}] DBG  ${msg}${R}`, ...args);
    }
  },

  order: (action: 'PLACE' | 'CANCEL' | 'REPOSITION', market: string, price: number, usd: number, earning = false) => {
    const color = action === 'PLACE' ? GREEN : action === 'CANCEL' ? RED : YELLOW;
    const pts = earning ? ` ${MAGENTA}[pts]${R}` : '';
    console.log(
      `${GRAY}[${ts()}]${R} ${color}${BOLD}${action.padEnd(10)}${R} ` +
      `${CYAN}${market.substring(0, 42).padEnd(42)}${R} ` +
      `@ ${BOLD}${price.toFixed(4)}${R}  $${usd.toFixed(2)}${pts}`,
    );
  },

  separator: () =>
    console.log(`${GRAY}${'─'.repeat(80)}${R}`),

  table: (rows: Array<[string, string | number]>) => {
    for (const [label, value] of rows) {
      console.log(`  ${GRAY}${label.padEnd(26)}${R} ${value}`);
    }
  },
};
