import { writeFileSync } from 'node:fs';
import { secret } from '../server/db.js';
writeFileSync('.dev.vars', 'FORGE_ADMIN_KEY=' + secret() + '\n', { flag: 'wx', mode: 0o600 });
console.log('管理员密钥已保存至本地 .dev.vars，勿提交或分享。');
