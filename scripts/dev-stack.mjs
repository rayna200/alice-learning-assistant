import { spawn } from 'node:child_process';

const children = [];
let shuttingDown = false;

function run(name, args) {
  const child = spawn('npm', args, { stdio: 'inherit', shell: true });
  children.push(child);
  child.on('exit', (code) => {
    if (shuttingDown) return;
    console.log(`[${name}] exited with code ${code}`);
    shutdown(code ?? 1);
  });
  return child;
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) child.kill();
  }
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

console.log('starting agent server (8787) + Vite (5173) …');
run('agent', ['run', 'agent']);
run('vite', ['run', 'dev']);
