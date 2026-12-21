/** Run one vp command line and collect its output. The one place the harness starts vp. */
import {spawn} from 'node:child_process';

export type VpResult = {code: number | null; out: string; ms: number};
export type VpOptions = {vp: string[]; cwd: string; agentRun: boolean; timeoutMs?: number; onLine?: (line: string) => void; signal?: AbortSignal; env?: Record<string, string>};

export const runVp = (args: string[], o: VpOptions): Promise<VpResult> => new Promise((done) => {
  const [bin, ...pre] = o.vp, t0 = Date.now();
  const env = {...process.env, ...o.env};
  if (o.agentRun) env.VP_AGENT_RUN = '1'; else delete env.VP_AGENT_RUN;
  const child = spawn(bin, [...pre, ...args], {cwd: o.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], signal: o.signal});
  let out = '', partial = '';
  const take = (b: Buffer) => {
    const s = b.toString(); out += s; if (out.length > 4 << 20) out = out.slice(-(2 << 20));
    if (o.onLine) { partial += s; const lines = partial.split('\n'); partial = lines.pop() ?? ''; lines.forEach(o.onLine); }
  };
  child.stdout.on('data', take); child.stderr.on('data', take);
  const timer = o.timeoutMs ? setTimeout(() => child.kill('SIGTERM'), o.timeoutMs) : undefined;
  child.on('error', (e) => { out += `\n${e.message}`; });
  child.on('close', (code) => { if (timer) clearTimeout(timer); if (partial && o.onLine) o.onLine(partial); done({code, out, ms: Date.now() - t0}); });
});
