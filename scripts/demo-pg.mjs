/**
 * 起一个带样例数据的本地 PostgreSQL（PGlite + TCP），用来演示和验证平台上的数据库功能。
 *   node scripts/demo-pg.mjs            默认监听 127.0.0.1:54329，数据只放在内存里
 *   连接参数：host 127.0.0.1 · port 54329 · database postgres · user postgres · 密码随便填
 * 只是开发辅助脚本，不属于平台本身。
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(ROOT, 'apps', 'server', 'package.json'));
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');

const port = Number(process.argv[2] ?? 54329);

const db = await PGlite.create();
await db.exec(`
  create table users (
    id serial primary key,
    email text not null unique,
    phone text,
    created_at timestamptz default now()
  );
  comment on table users is '用户主表';
  create table orders (
    id serial primary key,
    user_id int not null references users(id),
    amount numeric(12,2) not null,
    status text not null,
    remark text
  );
  comment on table orders is '订单主表';
  comment on column orders.status is 'paid 已支付 / pending 待支付 / cancelled 已取消';
  comment on column orders.amount is '订单金额，单位元';
  create table order_items (
    order_id int not null references orders(id),
    sku text not null,
    qty int not null default 1,
    primary key (order_id, sku)
  );
  insert into users (email, phone) values
    ('a@example.com', '13800000001'),
    ('b@example.com', '13800000002'),
    ('c@example.com', '13800000003');
  insert into orders (user_id, amount, status, remark) values
    (1, 10.50, 'paid', null),
    (1, 20.00, 'pending', '加急'),
    (2, 99.99, 'paid', null),
    (3, 5.00, 'cancelled', '用户主动取消');
  insert into order_items values (1, 'SKU-1', 2), (1, 'SKU-2', 1), (3, 'SKU-1', 1);
`);

const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1', maxConnections: 8 });
server.addEventListener('listening', () => {
  console.log(`演示数据库已启动：127.0.0.1:${port}（database postgres，user postgres，密码随意）`);
});
await server.start();

const stop = async () => {
  await server.stop();
  await db.close();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
