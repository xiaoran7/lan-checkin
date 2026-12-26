'use strict';

const { createApp } = require('./server');
const { getLocalNetworks } = require('./net');

(async () => {
  const app = createApp();
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '0.0.0.0';
  await app.listen(port, host);
  console.log('局域网签到服务已启动:');
  console.log(`  本机访问: http://127.0.0.1:${port}`);
  for (const n of getLocalNetworks()) console.log(`  组内访问: http://${n.address}:${port}`);
  console.log(`  管理后台: http://127.0.0.1:${port}/admin`);
})();
