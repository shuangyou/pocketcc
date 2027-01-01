// 账号目录管理 CLI（/data 或本机 accounts/<别名>/）
// 用法：
//   node scripts/account.mjs list [--accounts-dir dir]
//   node scripts/account.mjs add <alias> --cred <file> [--uid <uid>] [--name <名称>] [--accounts-dir dir]
//   node scripts/account.mjs show <alias> [--accounts-dir dir]
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createAccountStore,
  DEFAULT_ACCOUNTS_DIR,
  listAccounts,
  parseCredText,
  validateAlias,
} from './lib/account-store.mjs';
import { sanitizeName } from '../../extension/src/core/accounts-io.js';

const argv = process.argv.slice(2);
const opt = {};
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) opt[a] = argv[++i];
    else opt[a] = true;
  } else positional.push(a);
}
const rootDir = resolve(opt['--accounts-dir'] || DEFAULT_ACCOUNTS_DIR);
const cmd = positional[0];

function die(msg) {
  console.error(msg);
  process.exit(1);
}

if (cmd === 'list') {
  const rows = listAccounts(rootDir);
  if (!rows.length) {
    console.log(`[account] 无账号目录：${rootDir}`);
    process.exit(0);
  }
  console.log(`[account] ${rootDir}`);
  for (const r of rows) {
    console.log(
      [
        r.alias.padEnd(12),
        (r.uid || '-').padEnd(16),
        `s${r.serverId || '-'}`.padEnd(8),
        (r.platform || '-').padEnd(10),
        (r.name || '-').padEnd(12),
        `ls=${r.localStorageKeys}`,
        `bridge=${r.bridgeKeys}`,
      ].join(' '),
    );
  }
} else if (cmd === 'add') {
  const alias = positional[1];
  if (!alias)
    die('用法：node scripts/account.mjs add <alias> --cred <file> [--uid <uid>] [--name <名称>]');
  let store;
  try {
    store = createAccountStore({ rootDir, alias: validateAlias(alias) });
  } catch (e) {
    die(e.message);
  }
  const credFile = opt['--cred'];
  if (!credFile || credFile === true) die('缺少 --cred <file>');
  const abs = resolve(String(credFile));
  if (!existsSync(abs)) die(`凭证文件不存在：${abs}`);
  let parsed;
  try {
    parsed = parseCredText(readFileSync(abs, 'utf8'));
  } catch (e) {
    die(e.message);
  }
  const records = parsed.records || [];
  if (!records.length) die('凭证文件中没有可识别的账号记录。');
  const uid = opt['--uid'];
  let rec;
  if (uid) {
    rec = records.find((r) => r.uid === String(uid));
    if (!rec)
      die(`凭证文件中没有 UID=${uid} 的记录（可选：${records.map((r) => r.uid).join(', ')}）`);
  } else if (records.length === 1) {
    rec = records[0];
  } else {
    die(`凭证文件包含多个账号，请用 --uid 选择：${records.map((r) => r.uid).join(', ')}`);
  }
  if (opt['--name'] && opt['--name'] !== true) {
    rec = { ...rec, name: sanitizeName(String(opt['--name']), rec.uid) };
  }
  const r = store.mergeRecordsIntoCred([rec]);
  store.updateMeta({
    uid: rec.uid,
    name: rec.name,
    serverId: rec.serverId,
    platform: rec.platform,
  });
  console.log('[account] added:', store.summary(), { added: r.added, updated: r.updated });
} else if (cmd === 'show') {
  const alias = positional[1];
  if (!alias) die('用法：node scripts/account.mjs show <alias>');
  let store;
  try {
    store = createAccountStore({ rootDir, alias: validateAlias(alias) });
  } catch (e) {
    die(e.message);
  }
  console.log(JSON.stringify({ ...store.summary(), meta: store.readMeta() }, null, 2));
} else {
  console.log('用法：node scripts/account.mjs <list|add|show> ...');
  process.exit(1);
}
