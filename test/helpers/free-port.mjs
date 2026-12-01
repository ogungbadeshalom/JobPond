// Test-only helper: grab a runtime-discovered free TCP port.
//
// Why: node --test runs test files in parallel, and hardcoded ports
// (3930, 3731-3734, 3999, 3115) collide with a parallel CI shard, a local dev
// daemon, or concurrent runs — spurious reds (issue #37). Spawning on an
// ephemeral port (server on :0, then close) removes the collision.
//
// Note: there is a small TOCTOU window between closing the probe server and
// the daemon binding the port; that is unavoidable with child-process daemons
// and vastly rarer than a fixed-port collision. If a test is flaky, run it
// again before suspecting the helper.
import { createServer } from 'node:net';

export async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => (port ? resolve(port) : reject(new Error('no ephemeral port'))));
    });
  });
}
