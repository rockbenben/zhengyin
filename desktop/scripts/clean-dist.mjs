/**
 * 打包前先清掉 dist/。
 *
 * tsc 只会覆盖它这次编译出来的文件，**不会删掉源文件已经没了的那份产物**。
 * menu.ts 删掉之后，本地 dist/ 里一直留着 menu.js——而 electron-builder 的
 * files 收的是 dist 整个目录，那具尸体就跟着进了 app.asar。CI 从干净 checkout
 * 构建看不出来，只有本机反复构建才会撞上，正是最难发现的那种。
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';

rmSync(join(import.meta.dirname, '..', 'dist'), { recursive: true, force: true });
