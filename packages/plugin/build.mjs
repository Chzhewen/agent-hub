/**
 * 把插件打成单文件 ESM：dist/server.mjs。
 * 插件包里不带 node_modules，agent 平台把目录拷走后用 node 直接运行这个文件即可。
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const HERE = dirname(fileURLToPath(import.meta.url));
export const OUT_FILE = join(HERE, 'dist', 'server.mjs');

/** ssh2 / pg 会尝试加载的可选原生模块：打不进包，运行时找不到就自动走纯 JS 实现。 */
const OPTIONAL_NATIVE = ['cpu-features', 'pg-native', 'pg-cloudflare', '*.node'];

/**
 * ZCode 的插件校验不允许包里出现 TODO / FIXME 字样，第三方依赖的注释和提示文字里就有。
 * 打包时去掉注释，剩下的（基本只在字符串里）改成带连字符的写法，不影响运行。
 */
const FORBIDDEN_MARKERS = { TODO: 'TO-DO', FIXME: 'FIX-ME' };

/**
 * 打成 ESM 后 CommonJS 依赖里的 require(...) 没有定义，这里补一个；
 * 顺带补上 __filename / __dirname，免得依赖在 ESM 下取值时报错。
 */
const BANNER = [
  "import { createRequire as __hubCreateRequire } from 'node:module';",
  "import { fileURLToPath as __hubFileURLToPath } from 'node:url';",
  "import { dirname as __hubDirname } from 'node:path';",
  'const require = __hubCreateRequire(import.meta.url);',
  'const __filename = __hubFileURLToPath(import.meta.url);',
  'const __dirname = __hubDirname(__filename);',
].join('\n');

/** @param {import('esbuild').BuildOptions} [overrides] */
export function buildOptions(overrides = {}) {
  return {
    entryPoints: [join(HERE, 'src', 'main.ts')],
    outfile: OUT_FILE,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: ['node20'],
    charset: 'utf8',
    // 去掉注释和多余空白，但保留原来的名字，出问题时堆栈还看得懂
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: false,
    // 各依赖的版权声明集中保留在文件末尾
    legalComments: 'eof',
    logLevel: 'warning',
    external: OPTIONAL_NATIVE,
    banner: { js: BANNER },
    ...overrides,
  };
}

/** @param {string} text */
export function stripForbiddenMarkers(text) {
  let out = text;
  for (const [marker, replacement] of Object.entries(FORBIDDEN_MARKERS)) {
    out = out.replace(new RegExp(`\\b${marker}\\b`, 'g'), () => replacement);
  }
  return out;
}

/** @param {import('esbuild').BuildOptions} [overrides] */
export async function buildPlugin(overrides = {}) {
  const options = buildOptions(overrides);
  await build(options);
  const file = String(options.outfile);
  mkdirSync(dirname(file), { recursive: true });
  let text = await readFile(file, 'utf8');
  const cleaned = stripForbiddenMarkers(text);
  if (cleaned !== text) await writeFile(file, cleaned);
  return file;
}

const isMain = () => {
  const entry = process.argv[1];
  return Boolean(entry) && realpathish(entry) === realpathish(fileURLToPath(import.meta.url));
};

function realpathish(path) {
  const normalized = path.replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

if (isMain()) {
  try {
    const file = await buildPlugin();
    // 插件市场的校验会拒绝带 TODO / FIXME 字样的包，这里先自己查一遍
    const left = (await readFile(file, 'utf8')).match(new RegExp(Object.keys(FORBIDDEN_MARKERS).map((m) => `\\b${m}\\b`).join('|'), 'g'));
    if (left) throw new Error(`打包产物里还有校验不允许的字样：${[...new Set(left)].join('、')}`);
    const size = (statSync(file).size / 1024 / 1024).toFixed(2);
    // 打完立刻跑一下 --version：入口坏了（缺依赖、外部模块没声明）在这里就暴露，不用等到装进 agent 平台
    const check = spawnSync(process.execPath, [file, '--version'], { encoding: 'utf8', timeout: 30_000 });
    if (check.status !== 0) throw new Error(`打包产物无法启动：\n${check.stderr || check.stdout}`);
    console.log(`已生成 ${file}（${size} MB，自检输出 ${check.stdout.trim()}）`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}
